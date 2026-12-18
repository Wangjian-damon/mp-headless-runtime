import fs from 'node:fs/promises';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { resolveBrowserPageStyles } from '../core/simulator-adapter.mjs';
import { createHeadlessLogicProvider } from './headless-logic.mjs';
import {
  checkBrowserVisibility,
  compareBrowserScreenshots,
  checkBrowserLayout
} from './visual/dom-checks.mjs';
import { resolveDeviceProfile } from '../core/devices.mjs';
import { auditBrowserDomUx, buildUxScorecard } from '../core/ux-audit.mjs';
import { buildRouteWxmlBindingsFromVirtualFiles } from '../core/observability.mjs';
import { registerCleanup } from '../core/lifecycle.mjs';
import { parseJsonLenient } from '../core/json-lenient.mjs';
import {
  loadVirtualFilesAndAssets,
  WECHAT_BASE_STYLESHEET,
  convertRpxToPx,
  scaleCssFontSizes,
  projectExternalClasses,
  sanitizeWxmlToHtml,
  rewriteWechatCssTags,
  inlineCssUrls,
  collectWxssImportDeps,
  collectComponentStyles
} from './visual/wxss-projector.mjs';
import {
  patchBrowserDomInPlace,
  captureBrowserDomGeometry,
  installSelectorQueryGeometryBridge,
  dispatchBrowserImageEvents
} from './visual/dom-geometry-bridge.mjs';

export {
  loadVirtualFilesAndAssets,
  WECHAT_BASE_STYLESHEET,
  convertRpxToPx,
  projectExternalClasses,
  sanitizeWxmlToHtml,
  rewriteWechatCssTags,
  inlineCssUrls,
  collectComponentStyles
};

export async function resolveBrowserLaunchOptions() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    // macOS
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    // Windows x64 (Git Bash / PowerShell)
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    // Linux
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean);

  for (const executablePath of candidates) {
    try {
      await fs.access(executablePath);
      return { executablePath, headless: true };
    } catch {
      // try next
    }
  }
  return { headless: true };
}

export async function launchChromiumWithGuidance(launchOpts = { headless: true }) {
  try {
    return await chromium.launch(launchOpts);
  } catch (err) {
    const msg = String(err?.message || err);
    if (/Executable doesn't exist|ENOENT|Failed to launch|browserType\.launch/i.test(msg)) {
      const guided = new Error(
        `MP_BROWSER_NOT_FOUND: Chromium/Chrome executable could not be launched (${launchOpts.executablePath || 'playwright-core default'}).\n` +
          `Fix with one of the following:\n` +
          `  1. Install Playwright Chromium:  npx playwright-core install chromium\n` +
          `  2. Point to local Chrome/Edge:   PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH=/path/to/chrome\n` +
          `  3. Run pure logic mode instead:  --provider headless-logic\n` +
          `Original error: ${msg}`
      );
      guided.code = 'MP_BROWSER_NOT_FOUND';
      guided.cause = err;
      throw guided;
    }
    throw err;
  }
}

export function resolvePageNavConfig(virtualFiles, appWindow, route, liveNavTitle = null) {
  const normRoute = String(route || '').replace(/^\/+/, '');
  let pageCfg = null;
  if (normRoute && virtualFiles) {
    const raw = virtualFiles.get(`${normRoute}.json`);
    if (typeof raw === 'string') {
      try {
        pageCfg = parseJsonLenient(raw);
      } catch {
        pageCfg = null;
      }
    }
  }
  const win = appWindow && typeof appWindow === 'object' ? appWindow : {};
  const pg = pageCfg && typeof pageCfg === 'object' ? pageCfg : {};
  const navigationStyle = pg.navigationStyle === 'custom' || (pg.navigationStyle === undefined && win.navigationStyle === 'custom')
    ? 'custom'
    : 'default';
  const textStyle = (pg.navigationBarTextStyle ?? win.navigationBarTextStyle) === 'white' ? 'white' : 'black';
  const bgColor = pg.navigationBarBackgroundColor || win.navigationBarBackgroundColor || '#ffffff';
  const title = liveNavTitle || pg.navigationBarTitleText || win.navigationBarTitleText || '';
  return {
    navigationStyle,
    title: String(title || ''),
    bgColor: String(bgColor),
    textStyle
  };
}

function buildWeChatChromeOverlay({ navConfig, menuRect, safeTop = 20, viewportWidth = 375, includeWeChatChrome = false }) {
  const cap = menuRect || {
    top: safeTop + 4,
    right: Math.max(87, viewportWidth - 12),
    left: Math.max(0, viewportWidth - 99),
    width: 87,
    height: 32,
    bottom: safeTop + 36
  };
  const isWhiteText = navConfig?.textStyle === 'white';
  const capBg = isWhiteText ? 'rgba(0,0,0,0.22)' : 'rgba(255,255,255,0.72)';
  const capBorder = isWhiteText ? 'rgba(255,255,255,0.28)' : 'rgba(15,23,42,0.12)';
  const capInk = isWhiteText ? '#ffffff' : '#0f172a';
  const capsuleInner = `<svg width="${cap.width}" height="${cap.height}" viewBox="0 0 87 32" style="display:block;width:100%;height:100%;"><circle cx="22" cy="16" r="2.2" fill="${capInk}"/><circle cx="15" cy="16" r="1.5" fill="${capInk}"/><circle cx="29" cy="16" r="1.5" fill="${capInk}"/><line x1="43.5" y1="7" x2="43.5" y2="25" stroke="${capBorder}" stroke-width="1"/><circle cx="65" cy="16" r="7" fill="none" stroke="${capInk}" stroke-width="1.6"/><circle cx="65" cy="16" r="2.5" fill="${capInk}"/></svg>`;

  if (navConfig?.navigationStyle === 'custom') {
    return {
      chromeHtml: `<div class="mp-simulated-capsule" data-nav-style="custom" style="position:fixed;top:${cap.top}px;left:${cap.left}px;width:${cap.width}px;height:${cap.height}px;border-radius:999px;background:${capBg};border:1px solid ${capBorder};box-sizing:border-box;pointer-events:none;z-index:1000;">${capsuleInner}</div>`,
      paddingCss: ''
    };
  }
  if (!includeWeChatChrome) {
    return { chromeHtml: '', paddingCss: '' };
  }
  const navTotalHeight = safeTop + 44;
  const safeTitle = String(navConfig?.title || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const titleColor = isWhiteText ? '#ffffff' : '#0f172a';
  const bg = String(navConfig?.bgColor || '#ffffff').replace(/"/g, '&quot;');
  const chromeHtml = `<div class="mp-simulated-navbar" style="position:fixed;top:0;left:0;right:0;height:${navTotalHeight}px;background:${bg};color:${titleColor};border-bottom:1px solid rgba(15,23,42,0.08);box-sizing:border-box;pointer-events:none;z-index:999;display:flex;align-items:flex-end;justify-content:center;padding-top:${safeTop}px;padding-bottom:10px;font-size:17px;font-weight:600;line-height:24px;"><span class="mp-navbar-title" style="max-width:52%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${safeTitle}</span><div class="mp-simulated-capsule" style="position:fixed;top:${cap.top}px;left:${cap.left}px;width:${cap.width}px;height:${cap.height}px;border-radius:999px;background:${capBg};border:1px solid ${capBorder};box-sizing:border-box;pointer-events:none;z-index:1000;">${capsuleInner}</div></div>`;
  return {
    chromeHtml,
    paddingCss: `page:not([data-sim-component]) { padding-top: ${navTotalHeight}px; }\n`
  };
}

function isBrowserAlive(browser) {
  return Boolean(browser && (typeof browser.isConnected !== 'function' || browser.isConnected()));
}

export function createBrowserVisualProvider(options = {}) {
  const deviceProfile = options.device ? resolveDeviceProfile(options.device) : null;
  const viewport = options.viewport ?? deviceProfile?.viewport ?? { width: 375, height: 812 };
  const deviceScaleFactor = options.deviceScaleFactor ?? deviceProfile?.deviceScaleFactor ?? 2;
  const colorScheme = options.colorScheme ?? deviceProfile?.colorScheme ?? 'light';
  const fontScale = options.fontScale ?? deviceProfile?.fontScale ?? 1;
  const safeAreaInsets = deviceProfile?.safeAreaInsets ?? { top: 20, bottom: 0, left: 0, right: 0 };
  const wechatChrome = Boolean(options.wechatChrome);
  const playwrightTrace = Boolean(options.playwrightTrace);
  const logicProvider = createHeadlessLogicProvider();
  let activeRun = null;
  let runModeRoot = null;

  async function loadRunBundle(root, prevCache = null) {
    const { virtualFiles, assetDataUris, fileCache, stats } = await loadVirtualFilesAndAssets(root, prevCache);
    let appTabBar = null;
    let appWindow = null;
    try {
      const appJsonRaw = virtualFiles.get('app.json');
      if (typeof appJsonRaw === 'string') {
        const parsed = parseJsonLenient(appJsonRaw);
        if (parsed?.tabBar && Array.isArray(parsed.tabBar.list)) {
          appTabBar = parsed.tabBar;
        }
        if (parsed?.window && typeof parsed.window === 'object') {
          appWindow = parsed.window;
        }
      }
    } catch {
      // ignore
    }
    return { virtualFiles, assetDataUris, appTabBar, appWindow, fileCache, stats };
  }

  return {
    name: 'browser-visual',
    evidenceLevel: 'BROWSER_VISUAL',
    _workerSpec: {
      name: 'browser-visual',
      options: {
        viewport,
        deviceScaleFactor,
        ...(options.device ? { device: options.device } : {}),
        colorScheme,
        fontScale,
        ...(wechatChrome ? { wechatChrome: true } : {})
      }
    },
    deviceProfile,
    getLastRefreshStats() {
      return activeRun?.lastRefreshStats || null;
    },
    isBrowserConnected() {
      return isBrowserAlive(activeRun?.browser);
    },
    _getActiveBrowser() {
      return activeRun?.browser || null;
    },
    capabilities() {
      return {
        logic: true,
        navigation: true,
        requestLog: true,
        storage: true,
        runtimeIdentity: true,
        hostFeedback: true,
        screenshot: true,
        layout: true,
        actionabilityHitTest: true,
        nativeFidelity: false,
        parallelSafe: true
      };
    },
    async beginRun(artifactRoot) {
      const root = path.resolve(artifactRoot);
      runModeRoot = root;
      if (activeRun && activeRun.root === root && isBrowserAlive(activeRun.browser)) return;
      if (activeRun) await this.dispose().catch(() => {});
      await logicProvider.beginRun(root);
      let browser = null;
      try {
        const [{ virtualFiles, assetDataUris, appTabBar, appWindow, fileCache }, launchOpts] = await Promise.all([
          loadRunBundle(root),
          resolveBrowserLaunchOptions()
        ]);
        browser = await launchChromiumWithGuidance(launchOpts);
        const unregisterCleanup = registerCleanup('browser-visual:run', () => browser.close().catch(() => {}));
        const runRecord = {
          root,
          virtualFiles,
          assetDataUris,
          appTabBar,
          appWindow,
          fileCache,
          lastRefreshStats: null,
          browser,
          unregisterCleanup,
          styleCache: new Map()
        };
        activeRun = runRecord;
        if (typeof browser.once === 'function') {
          browser.once('disconnected', () => {
            unregisterCleanup();
            if (activeRun === runRecord) {
              activeRun = null;
            }
          });
        }
      } catch (err) {
        if (browser) await browser.close().catch(() => {});
        await logicProvider.dispose().catch(() => {});
        throw err;
      }
    },
    async refreshArtifact(artifactRoot, { forceRefresh = false } = {}) {
      const root = path.resolve(artifactRoot);
      if (!activeRun || activeRun.root !== root || !isBrowserAlive(activeRun.browser)) {
        await this.beginRun(root);
        return;
      }
      const [{ virtualFiles, assetDataUris, appTabBar, appWindow, fileCache, stats }] = await Promise.all([
        loadRunBundle(root, forceRefresh ? null : activeRun.fileCache),
        logicProvider.refreshArtifact(root)
      ]);
      const changed = stats.changedFiles || [];
      if (forceRefresh) {
        activeRun.styleCache.clear();
      } else if (changed.length > 0) {
        const normalizedChanged = changed.map((rel) => String(rel).replace(/\\/g, '/').replace(/^\/+/, ''));
        const changedStems = new Set(
          normalizedChanged.map((c) => c.replace(/\.(?:wxss|wxml|js|json|wxs|css)$/i, ''))
        );
        const hasGlobalStyleImpact = normalizedChanged.some((c) => {
          const stem = c.replace(/\.(?:wxss|wxml|js|json|wxs|css)$/i, '');
          return (
            stem === 'app' ||
            c.startsWith('miniprogram_npm/') ||
            c.startsWith('custom-tab-bar/')
          );
        });
        if (hasGlobalStyleImpact) {
          activeRun.styleCache.clear();
        } else {
          for (const [key, entry] of [...activeRun.styleCache.entries()]) {
            const keyStem = key.split('@')[0].replace(/^\/+/, '');
            const keyDir = path.posix.dirname(keyStem);
            const deps = entry?.deps;
            let hit = changedStems.has(keyStem);
            if (!hit && deps instanceof Set) {
              for (const c of normalizedChanged) {
                if (deps.has(c)) {
                  hit = true;
                  break;
                }
              }
            }
            if (!hit) {
              for (const c of normalizedChanged) {
                const isStyleOrAsset = /\.(?:wxss|css|png|jpe?g|gif|webp|svg|ttf|woff2?|otf|eot)$/i.test(c);
                if (isStyleOrAsset && (path.posix.dirname(c) === keyDir || !(deps instanceof Set))) {
                  hit = true;
                  break;
                }
              }
            }
            if (hit) {
              activeRun.styleCache.delete(key);
            }
          }
        }
      }
      activeRun.virtualFiles = virtualFiles;
      activeRun.assetDataUris = assetDataUris;
      activeRun.appTabBar = appTabBar;
      activeRun.appWindow = appWindow;
      activeRun.fileCache = fileCache;
      activeRun.lastRefreshStats = stats;
    },
    async dispose() {
      runModeRoot = null;
      const run = activeRun;
      activeRun = null;
      run?.unregisterCleanup?.();
      let err = null;
      if (run?.browser) {
        const wasAlive = isBrowserAlive(run.browser);
        try {
          await run.browser.close();
        } catch (e) {
          if (wasAlive) err = e;
        }
      }
      await logicProvider.dispose();
      if (err) throw err;
    },
    async open(artifactRoot, testCase, runtimeOptions = {}) {
      const root = path.resolve(artifactRoot);
      if ((activeRun && activeRun.root === root && !isBrowserAlive(activeRun.browser)) || (!activeRun && runModeRoot === root)) {
        await this.beginRun(root);
      }
      const useRunCache = Boolean(activeRun && activeRun.root === root && isBrowserAlive(activeRun.browser));
      let latestDomGeometry = null;
      let sqController = null;
      const baseRuntimeOptions = deviceProfile
        ? {
            ...runtimeOptions,
            systemInfo: {
              ...deviceProfile.systemInfo,
              ...(runtimeOptions.systemInfo || {})
            }
          }
        : { ...runtimeOptions };
      const prevHook = baseRuntimeOptions.configureSessionHook;
      const mergedRuntimeOptions = {
        ...baseRuntimeOptions,
        configureSessionHook(sess) {
          prevHook?.(sess);
          sqController = installSelectorQueryGeometryBridge(sess, () => latestDomGeometry);
        }
      };
      const logicSession = await logicProvider.open(root, testCase, mergedRuntimeOptions);
      let virtualFiles;
      let assetDataUris;
      let appTabBar;
      let appWindow;
      let browser;
      let ownsBrowser = false;
      let unregisterSessionBrowser = () => {};
      let styleCache = useRunCache ? activeRun.styleCache : new Map();

      try {
        if (useRunCache) {
          ({ virtualFiles, assetDataUris, appTabBar, appWindow, browser } = activeRun);
        } else {
          ({ virtualFiles, assetDataUris, appTabBar, appWindow } = await loadRunBundle(root));
          const launchOpts = await resolveBrowserLaunchOptions();
          browser = await launchChromiumWithGuidance(launchOpts);
          ownsBrowser = true;
          unregisterSessionBrowser = registerCleanup('browser-visual:session', () => browser.close().catch(() => {}));
        }
      } catch (err) {
        unregisterSessionBrowser();
        await logicSession.close().catch(() => {});
        throw err;
      }

      let context;
      let browserPage;
      let tracingActive = false;
      let pageCrashed = false;
      const attachPageCrashGuard = (pg) => {
        pageCrashed = false;
        if (typeof pg?.once === 'function') {
          pg.once('crash', () => {
            pageCrashed = true;
          });
        }
      };
      const initContextAndPage = async (targetBrowser) => {
        const ctx = await targetBrowser.newContext({
          viewport,
          deviceScaleFactor,
          colorScheme,
          ...(deviceProfile ? { isMobile: deviceProfile.isMobile, hasTouch: deviceProfile.hasTouch } : {}),
          ...(deviceProfile?.userAgent ? { userAgent: deviceProfile.userAgent } : {})
        });
        try {
          if (playwrightTrace) {
            await ctx.tracing.start({ screenshots: true, snapshots: true });
            tracingActive = true;
          }
          const pg = await ctx.newPage();
          attachPageCrashGuard(pg);
          return { ctx, pg };
        } catch (ctxErr) {
          tracingActive = false;
          await ctx.close().catch(() => {});
          throw ctxErr;
        }
      };

      try {
        try {
          ({ ctx: context, pg: browserPage } = await initContextAndPage(browser));
        } catch (err) {
          if (useRunCache && !isBrowserAlive(browser)) {
            await this.beginRun(root);
            ({ virtualFiles, assetDataUris, appTabBar, appWindow, browser } = activeRun);
            styleCache = activeRun.styleCache;
            ({ ctx: context, pg: browserPage } = await initContextAndPage(browser));
          } else {
            throw err;
          }
        }
      } catch (err) {
        unregisterSessionBrowser();
        if (ownsBrowser) await browser.close().catch(() => {});
        await logicSession.close().catch(() => {});
        throw err;
      }

      let lastSyncedHtml = null;
      let lastSyncedRoute = null;
      let domDirty = true;
      let syncCount = 0;
      let domPatchCount = 0;
      const dispatchedImageEvents = new Set();

      if (!sqController) {
        sqController = installSelectorQueryGeometryBridge(logicSession.session, () => latestDomGeometry);
      }

      async function syncToBrowser({
        force = false,
        includeWeChatChrome = wechatChrome,
        _imageFeedbackDepth = 0,
        _selectorFlushDepth = 0
      } = {}) {
        const curEpoch = logicSession.session.__renderEpoch ?? 0;
        const pageClosed = pageCrashed || !browserPage || Boolean(browserPage.isClosed?.());
        if (
          !force &&
          !domDirty &&
          !pageClosed &&
          lastSyncedHtml !== null &&
          !sqController?.hasPending() &&
          latestDomGeometry?.renderEpoch === curEpoch
        ) {
          return;
        }
        const currentPages = logicSession.session.getCurrentPages();
        const top = currentPages[currentPages.length - 1];
        const route = top ? top.route : testCase.route.replace(/^\//, '');
        const routeNorm = route.replace(/^\//, '');
        const routeDir = path.posix.dirname(routeNorm);
        const syncedEpoch = logicSession.session.__renderEpoch ?? 0;
        const rendered = logicSession.session.renderCurrentPage();
        const styleCacheKey = `${route}@${fontScale}`;
        let cachedStyles = styleCache.get(styleCacheKey);
        if (!cachedStyles) {
          const styleDeps = new Set([`${routeNorm}.wxss`, `${routeNorm}.json`, 'app.wxss', 'app.json']);
          collectWxssImportDeps(virtualFiles, 'app.wxss', styleDeps);
          collectWxssImportDeps(virtualFiles, `${routeNorm}.wxss`, styleDeps);
          const styles = resolveBrowserPageStyles(virtualFiles, route, {
            viewportWidth: viewport.width
          });
          const pageCss = scaleCssFontSizes(
            rewriteWechatCssTags(inlineCssUrls(styles.cssText, routeDir, assetDataUris, { depsOut: styleDeps })),
            fontScale
          );
          const compCss = scaleCssFontSizes(
            collectComponentStyles(virtualFiles, route, viewport.width, assetDataUris, styleDeps),
            fontScale
          );
          cachedStyles = { pageCss, compCss, deps: styleDeps };
          styleCache.set(styleCacheKey, cachedStyles);
        }
        const { pageCss, compCss } = cachedStyles;
        const toShortScopeId =
          typeof logicSession.session?.__toShortSimScopeId === 'function'
            ? logicSession.session.__toShortSimScopeId
            : (id) => id;
        const toShortNodeId =
          typeof logicSession.session?.__toShortSimNodeId === 'function'
            ? logicSession.session.__toShortSimNodeId
            : (id) => id;
        let externalClassesByScope = null;
        let externalClassValuesByScope = null;
        let virtualHostScopes = null;
        if (logicSession.session?.componentCache instanceof Map && logicSession.session.componentCache.size > 0) {
          for (const [scopeId, inst] of logicSession.session.componentCache.entries()) {
            const shortScopeId = toShortScopeId(scopeId);
            const def = inst?.__definition__;
            if (def?.options?.virtualHost === true) {
              if (!virtualHostScopes) virtualHostScopes = new Set();
              virtualHostScopes.add(scopeId);
              if (shortScopeId && shortScopeId !== scopeId) virtualHostScopes.add(shortScopeId);
            }
            const extList = def?.externalClasses;
            if (Array.isArray(extList) && extList.length > 0) {
              if (!externalClassesByScope) externalClassesByScope = new Map();
              const extSet = new Set(extList.map(String));
              externalClassesByScope.set(scopeId, extSet);
              if (shortScopeId && shortScopeId !== scopeId) externalClassesByScope.set(shortScopeId, extSet);
              // UniApp Vue 3 passes externalClasses via u-p virtual props ($vm.$attrs / $vm.$props / properties)
              for (const rawName of extList) {
                const name = String(rawName);
                const camel = name.replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
                const candidate =
                  inst?.$vm?.$attrs?.[name] ??
                  inst?.$vm?.$attrs?.[camel] ??
                  inst?.$vm?.$props?.[name] ??
                  inst?.$vm?.$props?.[camel] ??
                  inst?.properties?.[name] ??
                  inst?.properties?.[camel];
                if (typeof candidate === 'string' && candidate.trim()) {
                  if (!externalClassValuesByScope) externalClassValuesByScope = new Map();
                  let valMap = externalClassValuesByScope.get(scopeId);
                  if (!valMap) {
                    valMap = new Map();
                    externalClassValuesByScope.set(scopeId, valMap);
                    if (shortScopeId && shortScopeId !== scopeId) externalClassValuesByScope.set(shortScopeId, valMap);
                  }
                  valMap.set(name, candidate.trim());
                }
              }
            }
          }
        }
        const mapSnapshots = logicSession.session?.__getAllMapSnapshots?.() || null;
        const videoSnapshots = logicSession.session?.__getAllVideoSnapshots?.() || null;
        const canvasRecords =
          logicSession.session?.__mpCanvasRegistry instanceof Map
            ? [...logicSession.session.__mpCanvasRegistry.values()].filter((r) => !String(r.key).startsWith('offscreen:'))
            : [];
        const canvasSig = canvasRecords.map((r) => `${r.key}:${r.width}x${r.height}:${r.revision}`).join('|');

        const htmlBody = sanitizeWxmlToHtml(
          rendered.wxml,
          routeDir,
          assetDataUris,
          viewport.width,
          externalClassesByScope,
          { externalClassValuesByScope, virtualHostScopes, mapSnapshots, videoSnapshots, fontScale }
        );
        const extraCss = testCase.injectVisualCss || '';
        const extraHtml = testCase.injectVisualHtml || '';
        let tabBarHtml = '';
        if (appTabBar && !appTabBar.custom && Array.isArray(appTabBar.list) && appTabBar.list.length > 0) {
          const normRoute = route.replace(/^\//, '');
          const isTabPage = appTabBar.list.some((item) => String(item.pagePath || '').replace(/^\//, '') === normRoute);
          const tabSnap = await logicSession.tabBarSnapshot();
          const visible = tabSnap ? tabSnap.visible !== false : true;
          if (isTabPage && visible) {
            const bg = appTabBar.backgroundColor || '#ffffff';
            const color = appTabBar.color || '#666666';
            const selectedColor = appTabBar.selectedColor || '#07c160';
            const itemsHtml = appTabBar.list.map((item, idx) => {
              const active = String(item.pagePath || '').replace(/^\//, '') === normRoute;
              const badge = tabSnap?.items?.[idx]?.badgeText;
              const redDot = tabSnap?.items?.[idx]?.redDot;
              return `<div class="mp-tabbar-item" data-tab-route="/${String(item.pagePath || '').replace(/^\//, '')}" style="flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;position:relative;color:${active ? selectedColor : color};font-weight:${active ? 600 : 400};font-size:11px;padding:6px 0;">
                <span>${String(item.text || `Tab ${idx + 1}`).replace(/</g, '&lt;')}</span>
                ${badge ? `<span style="position:absolute;top:2px;right:18%;background:#fa5151;color:#fff;font-size:10px;padding:0 5px;border-radius:999px;">${String(badge).replace(/</g, '&lt;')}</span>` : redDot ? `<span style="position:absolute;top:4px;right:24%;width:8px;height:8px;border-radius:50%;background:#fa5151;"></span>` : ''}
              </div>`;
            }).join('');
            tabBarHtml = `<div class="mp-simulated-tabbar" data-custom-tabbar="${appTabBar.custom ? 'true' : 'false'}" style="position:fixed;left:0;right:0;bottom:0;height:50px;background:${bg};border-top:1px solid #e5e7eb;display:flex;align-items:center;z-index:999;">${itemsHtml}</div>`;
          }
        }
        const deviceCss = `:root { --mp-safe-top: ${safeAreaInsets.top}px; --mp-safe-bottom: ${safeAreaInsets.bottom}px; }${
          colorScheme === 'dark' ? '\nhtml, body { background: #111111; color: #f1f5f9; }' : ''
        }${
          fontScale !== 1
            ? `\nhtml { font-size: ${Math.round(fontScale * 16 * 10) / 10}px; --mp-font-scale: ${fontScale}; }`
            : ''
        }`;
        const liveNavTitle = typeof logicSession.navTitle === 'function' ? await logicSession.navTitle().catch(() => null) : null;
        const navConfig = resolvePageNavConfig(virtualFiles, appWindow, route, liveNavTitle);
        let menuRect = null;
        try {
          menuRect = logicSession.session?.getWx?.()?.getMenuButtonBoundingClientRect?.() || null;
        } catch {
          menuRect = null;
        }
        const { chromeHtml, paddingCss } = buildWeChatChromeOverlay({
          navConfig,
          menuRect,
          safeTop: safeAreaInsets.top,
          viewportWidth: viewport.width,
          includeWeChatChrome
        });
        const baseCss = fontScale !== 1 ? scaleCssFontSizes(WECHAT_BASE_STYLESHEET, fontScale) : WECHAT_BASE_STYLESHEET;
        const styleText = `${baseCss}\n${deviceCss}\n${pageCss}\n${compCss}\n${paddingCss}${tabBarHtml ? 'page:not([data-sim-component]) { padding-bottom: 56px; }\n' : ''}${extraCss}`;
        const bodyMarkup = `${chromeHtml}${htmlBody}${tabBarHtml}${extraHtml}`;
        const safeRouteAttr = String(route || '').replace(/"/g, '&quot;');
        const fullHtml = `<!DOCTYPE html>
<html lang="zh-CN" data-color-scheme="${colorScheme}" data-device="${deviceProfile?.id || 'default'}">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=${viewport.width}, initial-scale=1.0" />
<style id="mp-runtime-style">${styleText}</style>
</head>
<body data-mp-route="${safeRouteAttr}">${bodyMarkup}</body>
</html>`;
        const fullSyncKey = `${fullHtml}\n<!--canvas:${canvasSig}-->`;
        const pageNeedsRecovery = pageCrashed || !browserPage || Boolean(browserPage.isClosed?.());
        if (pageNeedsRecovery && isBrowserAlive(browser)) {
          try {
            browserPage = await context.newPage();
            attachPageCrashGuard(browserPage);
            lastSyncedHtml = null;
            domDirty = true;
          } catch {
            // Fall through if browser disconnected concurrently.
          }
        }
        domDirty = false;
        if (!force && !pageNeedsRecovery && fullSyncKey === lastSyncedHtml) {
          return;
        }
        const canIncrementalPatch = lastSyncedHtml !== null && lastSyncedRoute === route;
        lastSyncedHtml = fullSyncKey;
        lastSyncedRoute = route;
        syncCount += 1;
        let patchedInPlace = false;
        if (canIncrementalPatch) {
          patchedInPlace = await patchBrowserDomInPlace(browserPage, {
            bodyHtml: bodyMarkup,
            styleText,
            routeKey: route,
            colorScheme,
            deviceId: deviceProfile?.id || 'default'
          });
          if (patchedInPlace) {
            domPatchCount += 1;
          }
        }
        if (!patchedInPlace) {
          await browserPage.setContent(fullHtml, { waitUntil: 'load' });
        }

        // Replay Canvas 2D & legacy Canvas draw commands directly onto real Chromium HTML5 <canvas> elements
        if (canvasRecords.length > 0) {
          const serializedCanvases = canvasRecords.map((r) => ({
            key: r.key,
            id: r.id,
            canvasId: r.canvasId,
            nodeId: r.nodeId ? toShortNodeId(r.nodeId) : r.nodeId,
            width: r.width,
            height: r.height,
            commands: r.commands
          }));
          const renderedUrls = await browserPage.evaluate(async (items) => {
            const loadImg = (src) =>
              new Promise((resolve) => {
                const img = new Image();
                img.onload = () => resolve(img);
                img.onerror = () => resolve(null);
                img.src = src;
              });
            const resolveVal = async (ctx, val) => {
              if (!val || typeof val !== 'object') return val;
              if (val.__mpGradient) {
                const g = val.__mpGradient;
                const grad =
                  g.kind === 'radial'
                    ? ctx.createRadialGradient(...g.args)
                    : ctx.createLinearGradient(...g.args);
                for (const [offset, color] of g.stops || []) {
                  try {
                    grad.addColorStop(offset, color);
                  } catch {
                    // ignore invalid stop
                  }
                }
                return grad;
              }
              if (val.__mpImage) {
                const src = val.dataUri || val.src;
                if (src) return loadImg(src);
                return null;
              }
              if (val.__mpPath2D && typeof Path2D !== 'undefined') {
                const p = new Path2D();
                for (const op of val.ops || []) {
                  if (op.method === 'svgPath') {
                    p.addPath(new Path2D(op.args[0]));
                  } else if (typeof p[op.method] === 'function') {
                    p[op.method](...op.args);
                  }
                }
                return p;
              }
              return val;
            };

            const domCanvases = Array.from(document.querySelectorAll('canvas'));
            const dataUrls = {};
            for (let idx = 0; idx < items.length; idx++) {
              const rec = items[idx];
              let el = null;
              if (rec.id) el = document.getElementById(rec.id);
              if (!el && rec.canvasId) el = document.querySelector(`canvas[canvas-id="${CSS.escape(rec.canvasId)}"]`);
              if (!el && rec.nodeId) el = document.querySelector(`canvas[data-sim-node="${CSS.escape(rec.nodeId)}"]`);
              if (!el) el = domCanvases[idx] || null;
              if (!el || el.tagName.toLowerCase() !== 'canvas') continue;
              el.width = Math.max(1, Number(rec.width) || 300);
              el.height = Math.max(1, Number(rec.height) || 150);
              const ctx = el.getContext('2d');
              if (!ctx) continue;
              for (const cmd of rec.commands || []) {
                try {
                  if (cmd.kind === 'prop') {
                    ctx[cmd.prop] = await resolveVal(ctx, cmd.value);
                  } else if (cmd.kind === 'call' && typeof ctx[cmd.method] === 'function') {
                    const resolvedArgs = [];
                    for (const a of cmd.args || []) {
                      resolvedArgs.push(await resolveVal(ctx, a));
                    }
                    if (cmd.method === 'drawImage' && !resolvedArgs[0]) continue;
                    ctx[cmd.method](...resolvedArgs);
                  }
                } catch {
                  // isolate individual draw call errors
                }
              }
              try {
                dataUrls[rec.key] = el.toDataURL('image/png');
              } catch {
                // ignore tainted canvas
              }
            }
            return dataUrls;
          }, serializedCanvases);
          for (const rec of canvasRecords) {
            if (renderedUrls && renderedUrls[rec.key]) {
              rec.lastDataUrl = renderedUrls[rec.key];
            }
          }
        }

        // Capture real Chromium CSS layout geometry & image decode states for SelectorQuery + bindload feedback
        try {
          latestDomGeometry = await captureBrowserDomGeometry(browserPage, route, logicSession.session);
          if (latestDomGeometry) {
            latestDomGeometry.renderEpoch = syncedEpoch;
          }
        } catch {
          // ignore transient navigation errors
        }
        if (_selectorFlushDepth < 2 && sqController?.hasPending()) {
          const flushed = sqController.flushPending();
          if (flushed > 0) {
            await new Promise((r) => setTimeout(r, 0));
            domDirty = true;
            await syncToBrowser({ force: true, _imageFeedbackDepth, _selectorFlushDepth: _selectorFlushDepth + 1 });
            return;
          }
        }
        if (_imageFeedbackDepth === 0 && latestDomGeometry?.images?.length > 0) {
          const firedCount = await dispatchBrowserImageEvents(logicSession, latestDomGeometry.images, dispatchedImageEvents);
          if (firedCount > 0) {
            domDirty = true;
            await syncToBrowser({ force: true, _imageFeedbackDepth: 1, _selectorFlushDepth });
          }
        }
      }

      const toBrowserSimNodeId = (nodeId) =>
        typeof logicSession.session?.__toShortSimNodeId === 'function'
          ? logicSession.session.__toShortSimNodeId(nodeId)
          : nodeId;

      async function assertActionable(step) {
        if (step.force) return { skipped: true };
        const actionTimeoutMs = step.actionTimeoutMs ?? 1200;
        const deadline = Date.now() + actionTimeoutMs;
        let lastCheck = null;
        let target = null;

        while (Date.now() <= deadline) {
          target = await logicSession.resolveTarget(step);
          const curEpoch = logicSession.session.__renderEpoch ?? 0;
          if (lastSyncedHtml === null || latestDomGeometry?.renderEpoch !== curEpoch || pageCrashed) {
            domDirty = true;
          }
          await syncToBrowser();
          const domNodeId = toBrowserSimNodeId(target.nodeId);
          lastCheck = await browserPage.evaluate((nodeId) => {
            const el = document.querySelector(`[data-sim-node="${CSS.escape(nodeId)}"]`);
            if (!el) return { ok: false, reason: 'ELEMENT_NOT_IN_DOM', nodeId };
            const cs = window.getComputedStyle(el);
            if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) {
              return { ok: false, reason: 'ELEMENT_NOT_VISIBLE', display: cs.display, visibility: cs.visibility, opacity: cs.opacity };
            }
            let targetEl = el;
            let rect = el.getBoundingClientRect();
            let usedRangeRect = false;
            // Handle display:contents (virtualHost: true components like TDesign/WeUI/UniApp, or WXML <block> text wrappers)
            // and 0x0 custom-component host wrappers by projecting onto visible child elements or Range text bounds
            if ((cs.display === 'contents' || el.hasAttribute('data-sim-component')) && (rect.width <= 0 || rect.height <= 0)) {
              const candidates = [...el.querySelectorAll('*')].filter((ch) => {
                const ccs = window.getComputedStyle(ch);
                if (ccs.display === 'none' || ccs.display === 'contents' || ccs.visibility === 'hidden' || Number(ccs.opacity) === 0) {
                  return false;
                }
                const cr = ch.getBoundingClientRect();
                return cr.width > 0 && cr.height > 0;
              });
              if (candidates.length > 0) {
                targetEl =
                  candidates.find((c) => c.tagName.toLowerCase() === 'button' || c.hasAttribute('data-sim-tap')) ||
                  candidates[0];
              } else if (cs.display === 'contents' && el.parentElement) {
                targetEl = el.parentElement;
                const rng = document.createRange();
                rng.selectNodeContents(el);
                const rr = rng.getBoundingClientRect();
                if (rr.width > 0 && rr.height > 0) {
                  usedRangeRect = true;
                  rect = rr;
                }
              }
            }
            targetEl.scrollIntoView({ block: 'center', inline: 'center' });
            if (usedRangeRect) {
              const rng = document.createRange();
              rng.selectNodeContents(el);
              rect = rng.getBoundingClientRect();
            } else {
              rect = targetEl.getBoundingClientRect();
            }
            if (rect.width <= 0 || rect.height <= 0) {
              return { ok: false, reason: 'ELEMENT_ZERO_SIZE', width: rect.width, height: rect.height };
            }
            const cx = rect.left + rect.width / 2;
            const cy = rect.top + rect.height / 2;
            const hit = document.elementFromPoint(cx, cy);
            if (!hit) {
              return { ok: false, reason: 'OUTSIDE_VIEWPORT', cx, cy };
            }
            const hitMatches =
              hit === el || el.contains(hit) || hit.contains(el) ||
              hit === targetEl || targetEl.contains(hit) || hit.contains(targetEl);
            if (!hitMatches) {
              const hitRect = hit.getBoundingClientRect();
              return {
                ok: false,
                reason: 'ACTIONABILITY_OBSCURED',
                point: { x: Math.round(cx), y: Math.round(cy) },
                blockedBy: {
                  tag: hit.tagName.toLowerCase(),
                  id: hit.id || '',
                  className: typeof hit.className === 'string' ? hit.className : '',
                  rect: {
                    width: Math.round(hitRect.width),
                    height: Math.round(hitRect.height)
                  }
                }
              };
            }
            return {
              ok: true,
              point: { x: Math.round(cx), y: Math.round(cy) },
              rect: {
                x: Math.round(rect.left),
                y: Math.round(rect.top),
                width: Math.round(rect.width),
                height: Math.round(rect.height)
              }
            };
          }, domNodeId);

          if (lastCheck.ok) {
            lastCheck._resolvedNodeId = target.nodeId;
            lastCheck._resolvedEpoch = logicSession.session.__renderEpoch ?? 0;
            return lastCheck;
          }
          // If obscured by a persistent overlay, re-check once after brief pause to avoid flaky transitions
          domDirty = true;
          await new Promise((r) => setTimeout(r, 40));
        }

        const detail = lastCheck?.blockedBy
          ? ` blocked by <${lastCheck.blockedBy.tag} class="${lastCheck.blockedBy.className}"> at (${lastCheck.point.x},${lastCheck.point.y})`
          : '';
        throw Object.assign(
          new Error(`${lastCheck?.reason || 'NOT_ACTIONABLE'}: target(${target?.tagName || 'node'} "${target?.textContent?.slice(0, 30) || ''}")${detail}`),
          { code: lastCheck?.reason || 'NOT_ACTIONABLE', actionability: lastCheck }
        );
      }

      const lazySync = Boolean(runtimeOptions.lazySync);
      if (!lazySync || sqController?.hasPending()) {
        await syncToBrowser();
      }

      return {
        session: logicSession.session,
        get browserPage() {
          return browserPage;
        },
        syncToBrowser: async (opts) => {
          domDirty = true;
          return syncToBrowser(opts);
        },
        getBrowserSyncCount: () => syncCount,
        getDomPatchCount: () => domPatchCount,
        getDomGeometry: () => latestDomGeometry,
        getRenderHealth: () => latestDomGeometry?.renderHealth || null,
        renderMeta: {
          renderer: 'mpcore-bidirectional-chromium-v2',
          viewport,
          deviceScaleFactor,
          fontFamily: '-apple-system, BlinkMacSystemFont, PingFang SC, Helvetica Neue, Arial, sans-serif',
          sourceArtifact: 'weapp-wxml-wxss-rpx-assets'
        },
        async resolveTarget(step) { return logicSession.resolveTarget(step); },
        async runtimeIdentity(seed) { return logicSession.runtimeIdentity(seed); },
        async waitText(expected, timeoutMs) {
          const ok = await logicSession.waitText(expected, timeoutMs);
          domDirty = true;
          if (sqController?.hasPending()) await syncToBrowser({ force: true });
          return ok;
        },
        async hasText(expected) { return logicSession.hasText(expected); },
        async countElements(step) { return logicSession.countElements(step); },
        async tap(step) {
          const actionability = await assertActionable(step);
          const resolvedStep = actionability?._resolvedNodeId
            ? { ...step, _resolvedNodeId: actionability._resolvedNodeId, _resolvedEpoch: actionability._resolvedEpoch }
            : step;
          await logicSession.tap(resolvedStep);
          domDirty = true;
          if (sqController?.hasPending()) await syncToBrowser({ force: true });
          return actionability;
        },
        async longpress(step) {
          const actionability = await assertActionable(step);
          const resolvedStep = actionability?._resolvedNodeId
            ? { ...step, _resolvedNodeId: actionability._resolvedNodeId, _resolvedEpoch: actionability._resolvedEpoch }
            : step;
          await logicSession.longpress(resolvedStep);
          domDirty = true;
          if (sqController?.hasPending()) await syncToBrowser({ force: true });
          return actionability;
        },
        async trigger(step) {
          await logicSession.trigger(step);
          domDirty = true;
          if (sqController?.hasPending()) await syncToBrowser({ force: true });
        },
        async switchTab(step) {
          await logicSession.switchTab(step);
          domDirty = true;
          if (sqController?.hasPending()) await syncToBrowser({ force: true });
        },
        async back(step) {
          await logicSession.back(step);
          domDirty = true;
          if (sqController?.hasPending()) await syncToBrowser({ force: true });
        },
        async input(step) {
          const actionability = await assertActionable(step);
          const resolvedStep = actionability?._resolvedNodeId
            ? { ...step, _resolvedNodeId: actionability._resolvedNodeId, _resolvedEpoch: actionability._resolvedEpoch }
            : step;
          await logicSession.input(resolvedStep);
          domDirty = true;
          if (sqController?.hasPending()) await syncToBrowser({ force: true });
          return actionability;
        },
        async blur(step) {
          await logicSession.blur(step);
          domDirty = true;
        },
        async change(step) {
          const actionability = await assertActionable(step);
          const resolvedStep = actionability?._resolvedNodeId
            ? { ...step, _resolvedNodeId: actionability._resolvedNodeId, _resolvedEpoch: actionability._resolvedEpoch }
            : step;
          await logicSession.change(resolvedStep);
          domDirty = true;
          if (sqController?.hasPending()) await syncToBrowser({ force: true });
          return actionability;
        },
        async confirm(step) {
          await logicSession.confirm(step);
          domDirty = true;
          if (sqController?.hasPending()) await syncToBrowser({ force: true });
        },
        async scroll(step) {
          await logicSession.scroll(step);
          domDirty = true;
          if (typeof step.scrollTop === 'number') {
            await syncToBrowser();
            await browserPage.evaluate((y) => window.scrollTo(0, y), step.scrollTop);
          }
        },
        async wait(ms) {
          await logicSession.wait(ms);
          domDirty = true;
          if (sqController?.hasPending()) await syncToBrowser({ force: true });
        },
        async requestLog() { return logicSession.requestLog(); },
        async usedWxStubs() { return logicSession.usedWxStubs ? logicSession.usedWxStubs() : []; },
        async usedBuiltInStubs() { return logicSession.usedBuiltInStubs ? logicSession.usedBuiltInStubs() : []; },
        async setDataTelemetry() { return logicSession.setDataTelemetry ? logicSession.setDataTelemetry() : []; },
        async runUxAudit(opts = {}) {
          domDirty = true;
          await syncToBrowser();
          const domAudit = await auditBrowserDomUx(browserPage, {
            ...opts,
            viewportWidth: opts.viewportWidth ?? viewport.width,
            safeAreaBottom: opts.safeAreaBottom ?? safeAreaInsets.bottom ?? 0
          });
          const setDataLog = logicSession.setDataTelemetry ? await logicSession.setDataTelemetry() : [];
          const requestLogs = logicSession.requestLog ? await logicSession.requestLog() : [];
          const routeInfoNow = await logicSession.routeInfo().catch(() => null);
          const touchedRoutes = [
            ...(routeInfoNow?.routes || []),
            ...setDataLog.map((e) => e?.route).filter(Boolean)
          ];
          const routeWxmlBindings = buildRouteWxmlBindingsFromVirtualFiles(virtualFiles, touchedRoutes);
          return buildUxScorecard({
            domAudit,
            setDataLog,
            interactionMetrics: Array.isArray(opts.interactionMetrics) ? opts.interactionMetrics : [],
            requestLogs,
            routeWxmlBindings,
            options: opts
          });
        },
        async tabBarSnapshot() { return logicSession.tabBarSnapshot ? logicSession.tabBarSnapshot() : null; },
        async routeInfo() { return logicSession.routeInfo(); },
        async pageDataSnapshot() { return logicSession.pageDataSnapshot ? logicSession.pageDataSnapshot() : null; },
        async storageSnapshot() { return logicSession.storageSnapshot(); },
        async toastInfo() { return logicSession.toastInfo(); },
        async modalLogs() { return logicSession.modalLogs(); },
        async navTitle() { return logicSession.navTitle(); },
        async lastWxml() { return logicSession.lastWxml(); },
        async diagnostics() { return logicSession.diagnostics(); },
        async consoleLogs() { return typeof logicSession.consoleLogs === 'function' ? logicSession.consoleLogs() : []; },
        async screenshot(filePath, opts = {}) {
          const overrideChrome =
            opts?.includeWeChatChrome !== undefined && Boolean(opts.includeWeChatChrome) !== wechatChrome;
          if (overrideChrome) {
            domDirty = true;
            await syncToBrowser({ force: true, includeWeChatChrome: Boolean(opts.includeWeChatChrome) });
          } else {
            domDirty = true;
            await syncToBrowser();
          }
          try {
            await fs.mkdir(path.dirname(filePath), { recursive: true });
            await browserPage.screenshot({ path: filePath, fullPage: true });
            const stat = await fs.stat(filePath);
            return {
              path: filePath,
              bytes: stat.size,
              viewport,
              deviceScaleFactor,
              device: deviceProfile?.id || null,
              colorScheme,
              fontFamily: '-apple-system, BlinkMacSystemFont, PingFang SC, Helvetica Neue, Arial, sans-serif'
            };
          } finally {
            if (overrideChrome) {
              domDirty = true;
              await syncToBrowser({ force: true, includeWeChatChrome: wechatChrome }).catch(() => {});
            }
          }
        },
        async elementScreenshot(step, filePath) {
          domDirty = true;
          await syncToBrowser();
          const target = await logicSession.resolveTarget(step);
          if (!target?.nodeId) {
            throw new Error(`elementScreenshot: target not found for ${JSON.stringify(step)}`);
          }
          await fs.mkdir(path.dirname(filePath), { recursive: true });
          const domNodeId = toBrowserSimNodeId(target.nodeId);
          const pwLoc = browserPage.locator(`[data-sim-node="${domNodeId.replace(/"/g, '\\"')}"]`).first();
          let box = await pwLoc.boundingBox().catch(() => null);
          if (box && box.width > 0 && box.height > 0) {
            await pwLoc.scrollIntoViewIfNeeded().catch(() => {});
            await pwLoc.screenshot({ path: filePath });
            box = await pwLoc.boundingBox().catch(() => box);
          } else {
            // Handle display:contents (virtualHost: true) elements via resolved union bounding box
            const resolved = await this.elementBoundingBox(step);
            if (!resolved || resolved.width <= 0 || resolved.height <= 0) {
              throw new Error(`elementScreenshot: element has zero visual bounds for ${JSON.stringify(step)}`);
            }
            await browserPage.screenshot({
              path: filePath,
              clip: {
                x: Math.max(0, resolved.x),
                y: Math.max(0, resolved.y),
                width: Math.max(1, resolved.width),
                height: Math.max(1, resolved.height)
              }
            });
            box = resolved;
          }
          const stat = await fs.stat(filePath);
          return {
            path: filePath,
            bytes: stat.size,
            nodeId: target.nodeId,
            boundingBox: box,
            viewport,
            deviceScaleFactor
          };
        },
        async elementBoundingBox(step) {
          domDirty = true;
          await syncToBrowser();
          let nodeId = null;
          try {
            const target = await logicSession.resolveTarget(step);
            nodeId = target?.nodeId || null;
          } catch {
            nodeId = null;
          }
          if (!nodeId) return null;
          const box = await browserPage.evaluate((nid) => {
            const el = document.querySelector(`[data-sim-node="${CSS.escape(nid)}"]`);
            if (!el) return null;
            const cs = window.getComputedStyle(el);
            if (cs.display === 'none') return null;
            const r = el.getBoundingClientRect();
            if (r.width > 0 && r.height > 0) {
              return { x: r.left, y: r.top, width: r.width, height: r.height };
            }
            if (cs.display === 'contents' || el.hasAttribute('data-sim-component')) {
              let minX = Infinity;
              let minY = Infinity;
              let maxX = -Infinity;
              let maxY = -Infinity;
              for (const ch of el.querySelectorAll('*')) {
                const ccs = window.getComputedStyle(ch);
                if (ccs.display === 'none' || ccs.display === 'contents' || ccs.visibility === 'hidden') continue;
                const cr = ch.getBoundingClientRect();
                if (cr.width <= 0 || cr.height <= 0) continue;
                minX = Math.min(minX, cr.left);
                minY = Math.min(minY, cr.top);
                maxX = Math.max(maxX, cr.right);
                maxY = Math.max(maxY, cr.bottom);
              }
              if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
                return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
              }
              if (cs.display === 'contents') {
                const rng = document.createRange();
                rng.selectNodeContents(el);
                const rr = rng.getBoundingClientRect();
                if (rr.width > 0 && rr.height > 0) {
                  return { x: rr.left, y: rr.top, width: rr.width, height: rr.height };
                }
              }
            }
            return null;
          }, toBrowserSimNodeId(nodeId));
          if (!box) return null;
          const inViewport =
            box.x + box.width > 0 &&
            box.y + box.height > 0 &&
            box.x < viewport.width &&
            box.y < viewport.height;
          return {
            x: Math.round(box.x * 10) / 10,
            y: Math.round(box.y * 10) / 10,
            width: Math.round(box.width * 10) / 10,
            height: Math.round(box.height * 10) / 10,
            inViewport
          };
        },
        async elementComputedStyle(step, propertyName) {
          domDirty = true;
          await syncToBrowser();
          let nodeId = null;
          try {
            const target = await logicSession.resolveTarget(step);
            nodeId = target?.nodeId || null;
          } catch {
            nodeId = null;
          }
          if (!nodeId) return { found: false, value: null };
          return browserPage.evaluate(({ nid, prop }) => {
            const el = document.querySelector(`[data-sim-node="${CSS.escape(nid)}"]`);
            if (!el) return { found: false, value: null };
            const cs = window.getComputedStyle(el);
            const val = cs.getPropertyValue(prop) || cs[prop] || '';
            return { found: true, value: String(val).trim() };
          }, { nid: toBrowserSimNodeId(nodeId), prop: String(propertyName || '') });
        },
        async elementState(step) {
          domDirty = true;
          await syncToBrowser();
          let target = null;
          try {
            target = await logicSession.resolveTarget(step);
          } catch {
            target = null;
          }
          if (!target?.nodeId) {
            return { found: false, visible: false, disabled: false, checked: false, inViewport: false, value: '', text: '', attributes: {}, boundingBox: null };
          }
          const domInfo = await browserPage.evaluate((nid) => {
            const el = document.querySelector(`[data-sim-node="${CSS.escape(nid)}"]`);
            if (!el) return null;
            const cs = window.getComputedStyle(el);
            let r = el.getBoundingClientRect();
            if ((cs.display === 'contents' || el.hasAttribute('data-sim-component')) && (r.width <= 0 || r.height <= 0)) {
              let minX = Infinity;
              let minY = Infinity;
              let maxX = -Infinity;
              let maxY = -Infinity;
              for (const ch of el.querySelectorAll('*')) {
                const ccs = window.getComputedStyle(ch);
                if (ccs.display === 'none' || ccs.display === 'contents' || ccs.visibility === 'hidden' || Number(ccs.opacity) === 0) continue;
                const cr = ch.getBoundingClientRect();
                if (cr.width <= 0 || cr.height <= 0) continue;
                minX = Math.min(minX, cr.left);
                minY = Math.min(minY, cr.top);
                maxX = Math.max(maxX, cr.right);
                maxY = Math.max(maxY, cr.bottom);
              }
              if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
                r = { left: minX, top: minY, right: maxX, bottom: maxY, width: maxX - minX, height: maxY - minY };
              } else if (cs.display === 'contents') {
                const rng = document.createRange();
                rng.selectNodeContents(el);
                const rr = rng.getBoundingClientRect();
                if (rr.width > 0 && rr.height > 0) {
                  r = rr;
                }
              }
            }
            const visible = cs.display !== 'none' && cs.visibility !== 'hidden' && Number(cs.opacity) > 0 && r.width > 0 && r.height > 0;
            const inViewport = visible && r.right > 0 && r.bottom > 0 && r.left < window.innerWidth && r.top < window.innerHeight;
            const attrs = {};
            for (const a of el.attributes || []) {
              if (!a.name.startsWith('data-sim-')) attrs[a.name] = a.value;
            }
            const rawDisabled = el.hasAttribute('disabled') && el.getAttribute('disabled') !== 'false';
            const rawChecked =
              el.hasAttribute('checked') &&
              el.getAttribute('checked') !== 'false' &&
              el.getAttribute('checked') !== '0';
            return {
              visible,
              inViewport,
              disabled: Boolean(el.disabled || rawDisabled),
              checked: Boolean(el.checked || rawChecked),
              value: el.value !== undefined ? String(el.value) : String(attrs.value ?? ''),
              text: (el.textContent || '').trim(),
              attributes: attrs,
              boundingBox: {
                x: Math.round(r.left * 10) / 10,
                y: Math.round(r.top * 10) / 10,
                width: Math.round(r.width * 10) / 10,
                height: Math.round(r.height * 10) / 10
              }
            };
          }, toBrowserSimNodeId(target.nodeId));
          if (!domInfo) {
            return { found: false, visible: false, disabled: false, checked: false, inViewport: false, value: '', text: '', attributes: {}, boundingBox: null };
          }
          const simAttrs = target.attributes || {};
          const mergedAttrs = { ...simAttrs, ...domInfo.attributes };
          const disabled = domInfo.disabled || (simAttrs.disabled !== undefined && simAttrs.disabled !== 'false' && simAttrs.disabled !== false);
          const checked = domInfo.checked || (simAttrs.checked !== undefined && simAttrs.checked !== 'false' && simAttrs.checked !== false && simAttrs.checked !== '0');
          return {
            found: true,
            nodeId: target.nodeId,
            ...domInfo,
            disabled,
            checked,
            value: simAttrs.value !== undefined ? String(simAttrs.value) : domInfo.value,
            attributes: mergedAttrs
          };
        },
        async exportPlaywrightTrace(zipPath) {
          if (!tracingActive) return null;
          await fs.mkdir(path.dirname(zipPath), { recursive: true });
          await context.tracing.stop({ path: zipPath });
          tracingActive = false;
          return zipPath;
        },
        async checkVisibility(step) {
          return checkBrowserVisibility(
            { get browserPage() { return browserPage; }, syncToBrowser, markDirty: () => { domDirty = true; } },
            step
          );
        },
        async compareScreenshots(baselinePath, currentPath, diffOutPath, opts = {}) {
          return compareBrowserScreenshots(
            { get browserPage() { return browserPage; }, deviceScaleFactor, syncToBrowser, markDirty: () => { domDirty = true; } },
            baselinePath,
            currentPath,
            diffOutPath,
            opts
          );
        },
        async layoutCheck(step) {
          return checkBrowserLayout(
            { get browserPage() { return browserPage; }, viewport, syncToBrowser, markDirty: () => { domDirty = true; } },
            step
          );
        },
        async close() {
          unregisterSessionBrowser();
          let browserErr = null;
          try {
            if (ownsBrowser) await browser.close();
            else if (isBrowserAlive(browser)) await context.close();
            else await context.close().catch(() => {});
          } catch (err) {
            if (isBrowserAlive(browser)) browserErr = err;
          }
          try {
            await logicSession.close();
          } catch (err) {
            throw err;
          }
          if (browserErr) throw browserErr;
        }
      };
    }
  };
}
