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
import {
  loadVirtualFilesAndAssets,
  WECHAT_BASE_STYLESHEET,
  convertRpxToPx,
  projectExternalClasses,
  sanitizeWxmlToHtml,
  rewriteWechatCssTags,
  inlineCssUrls,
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

export function createBrowserVisualProvider(options = {}) {
  const deviceProfile = options.device ? resolveDeviceProfile(options.device) : null;
  const viewport = options.viewport ?? deviceProfile?.viewport ?? { width: 375, height: 812 };
  const deviceScaleFactor = options.deviceScaleFactor ?? deviceProfile?.deviceScaleFactor ?? 2;
  const colorScheme = options.colorScheme ?? deviceProfile?.colorScheme ?? 'light';
  const fontScale = options.fontScale ?? deviceProfile?.fontScale ?? 1;
  const safeAreaInsets = deviceProfile?.safeAreaInsets ?? { top: 20, bottom: 0, left: 0, right: 0 };
  const playwrightTrace = Boolean(options.playwrightTrace);
  const logicProvider = createHeadlessLogicProvider();
  let activeRun = null;

  async function loadRunBundle(root) {
    const { virtualFiles, assetDataUris } = await loadVirtualFilesAndAssets(root);
    let appTabBar = null;
    try {
      const appJsonRaw = virtualFiles.get('app.json');
      if (typeof appJsonRaw === 'string') {
        const parsed = JSON.parse(appJsonRaw);
        if (parsed?.tabBar && Array.isArray(parsed.tabBar.list)) {
          appTabBar = parsed.tabBar;
        }
      }
    } catch {
      // ignore
    }
    return { virtualFiles, assetDataUris, appTabBar };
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
        fontScale
      }
    },
    deviceProfile,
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
      if (activeRun && activeRun.root === root) return;
      if (activeRun) await this.dispose();
      await logicProvider.beginRun(root);
      let browser = null;
      try {
        const [{ virtualFiles, assetDataUris, appTabBar }, launchOpts] = await Promise.all([
          loadRunBundle(root),
          resolveBrowserLaunchOptions()
        ]);
        browser = await launchChromiumWithGuidance(launchOpts);
        const unregisterCleanup = registerCleanup('browser-visual:run', () => browser.close());
        activeRun = {
          root,
          virtualFiles,
          assetDataUris,
          appTabBar,
          browser,
          unregisterCleanup,
          styleCache: new Map()
        };
      } catch (err) {
        if (browser) await browser.close().catch(() => {});
        await logicProvider.dispose().catch(() => {});
        throw err;
      }
    },
    async dispose() {
      const run = activeRun;
      activeRun = null;
      run?.unregisterCleanup?.();
      let err = null;
      if (run?.browser) {
        try {
          await run.browser.close();
        } catch (e) {
          err = e;
        }
      }
      await logicProvider.dispose();
      if (err) throw err;
    },
    async open(artifactRoot, testCase, runtimeOptions = {}) {
      const root = path.resolve(artifactRoot);
      const useRunCache = Boolean(activeRun && activeRun.root === root);
      const mergedRuntimeOptions = deviceProfile
        ? {
            ...runtimeOptions,
            systemInfo: {
              ...deviceProfile.systemInfo,
              ...(runtimeOptions.systemInfo || {})
            }
          }
        : runtimeOptions;
      const logicSession = await logicProvider.open(root, testCase, mergedRuntimeOptions);
      let virtualFiles;
      let assetDataUris;
      let appTabBar;
      let browser;
      let ownsBrowser = false;
      let unregisterSessionBrowser = () => {};
      const styleCache = useRunCache ? activeRun.styleCache : new Map();

      try {
        if (useRunCache) {
          ({ virtualFiles, assetDataUris, appTabBar, browser } = activeRun);
        } else {
          ({ virtualFiles, assetDataUris, appTabBar } = await loadRunBundle(root));
          const launchOpts = await resolveBrowserLaunchOptions();
          browser = await launchChromiumWithGuidance(launchOpts);
          ownsBrowser = true;
          unregisterSessionBrowser = registerCleanup('browser-visual:session', () => browser.close());
        }
      } catch (err) {
        unregisterSessionBrowser();
        await logicSession.close().catch(() => {});
        throw err;
      }

      let context;
      let browserPage;
      let tracingActive = false;
      try {
        context = await browser.newContext({
          viewport,
          deviceScaleFactor,
          colorScheme,
          ...(deviceProfile ? { isMobile: deviceProfile.isMobile, hasTouch: deviceProfile.hasTouch } : {}),
          ...(deviceProfile?.userAgent ? { userAgent: deviceProfile.userAgent } : {})
        });
        if (playwrightTrace) {
          await context.tracing.start({ screenshots: true, snapshots: true });
          tracingActive = true;
        }
        browserPage = await context.newPage();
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
      let latestDomGeometry = null;
      const dispatchedImageEvents = new Set();

      installSelectorQueryGeometryBridge(logicSession.session, () => latestDomGeometry);

      async function syncToBrowser({ force = false, _imageFeedbackDepth = 0 } = {}) {
        if (!force && !domDirty && lastSyncedHtml !== null) {
          return;
        }
        const currentPages = logicSession.session.getCurrentPages();
        const top = currentPages[currentPages.length - 1];
        const route = top ? top.route : testCase.route.replace(/^\//, '');
        const routeDir = path.posix.dirname(route.replace(/^\//, ''));
        const rendered = logicSession.session.renderCurrentPage();
        let cachedStyles = styleCache.get(route);
        if (!cachedStyles) {
          const styles = resolveBrowserPageStyles(virtualFiles, route, {
            viewportWidth: viewport.width
          });
          const pageCss = rewriteWechatCssTags(inlineCssUrls(styles.cssText, routeDir, assetDataUris));
          const compCss = collectComponentStyles(virtualFiles, route, viewport.width, assetDataUris);
          cachedStyles = { pageCss, compCss };
          styleCache.set(route, cachedStyles);
        }
        const { pageCss, compCss } = cachedStyles;
        let externalClassesByScope = null;
        let externalClassValuesByScope = null;
        let virtualHostScopes = null;
        if (logicSession.session?.componentCache instanceof Map && logicSession.session.componentCache.size > 0) {
          for (const [scopeId, inst] of logicSession.session.componentCache.entries()) {
            const def = inst?.__definition__;
            if (def?.options?.virtualHost === true) {
              if (!virtualHostScopes) virtualHostScopes = new Set();
              virtualHostScopes.add(scopeId);
            }
            const extList = def?.externalClasses;
            if (Array.isArray(extList) && extList.length > 0) {
              if (!externalClassesByScope) externalClassesByScope = new Map();
              externalClassesByScope.set(scopeId, new Set(extList.map(String)));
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
          { externalClassValuesByScope, virtualHostScopes, mapSnapshots, videoSnapshots }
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
          fontScale !== 1 ? `\nhtml { font-size: ${Math.round(fontScale * 1000) / 10}%; } body { zoom: ${fontScale}; }` : ''
        }`;
        const styleText = `${WECHAT_BASE_STYLESHEET}\n${deviceCss}\n${pageCss}\n${compCss}\n${tabBarHtml ? 'page:not([data-sim-component]) { padding-bottom: 56px; }\n' : ''}${extraCss}`;
        const bodyMarkup = `${htmlBody}${tabBarHtml}${extraHtml}`;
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
        domDirty = false;
        if (!force && fullSyncKey === lastSyncedHtml) {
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
            nodeId: r.nodeId,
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
          latestDomGeometry = await captureBrowserDomGeometry(browserPage);
        } catch {
          // ignore transient navigation errors
        }
        if (_imageFeedbackDepth === 0 && latestDomGeometry?.images?.length > 0) {
          const firedCount = await dispatchBrowserImageEvents(logicSession, latestDomGeometry.images, dispatchedImageEvents);
          if (firedCount > 0) {
            domDirty = true;
            await syncToBrowser({ force: true, _imageFeedbackDepth: 1 });
          }
        }
      }

      async function assertActionable(step) {
        if (step.force) return { skipped: true };
        const actionTimeoutMs = step.actionTimeoutMs ?? 1200;
        const deadline = Date.now() + actionTimeoutMs;
        let lastCheck = null;
        let target = null;

        while (Date.now() <= deadline) {
          target = await logicSession.resolveTarget(step);
          domDirty = true;
          await syncToBrowser();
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
          }, target.nodeId);

          if (lastCheck.ok) return lastCheck;
          // If obscured by a persistent overlay, re-check once after brief pause to avoid flaky transitions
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
      if (!lazySync) {
        await syncToBrowser();
      }

      return {
        session: logicSession.session,
        browserPage,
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
          return ok;
        },
        async hasText(expected) { return logicSession.hasText(expected); },
        async countElements(step) { return logicSession.countElements(step); },
        async tap(step) {
          const actionability = await assertActionable(step);
          await logicSession.tap(step);
          domDirty = true;
          return actionability;
        },
        async longpress(step) {
          const actionability = await assertActionable(step);
          await logicSession.longpress(step);
          domDirty = true;
          return actionability;
        },
        async trigger(step) {
          await logicSession.trigger(step);
          domDirty = true;
        },
        async switchTab(step) {
          await logicSession.switchTab(step);
          domDirty = true;
        },
        async back(step) {
          await logicSession.back(step);
          domDirty = true;
        },
        async input(step) {
          const actionability = await assertActionable(step);
          await logicSession.input(step);
          domDirty = true;
          return actionability;
        },
        async blur(step) {
          await logicSession.blur(step);
          domDirty = true;
        },
        async change(step) {
          const actionability = await assertActionable(step);
          await logicSession.change(step);
          domDirty = true;
          return actionability;
        },
        async confirm(step) {
          await logicSession.confirm(step);
          domDirty = true;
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
        },
        async requestLog() { return logicSession.requestLog(); },
        async usedWxStubs() { return logicSession.usedWxStubs ? logicSession.usedWxStubs() : []; },
        async setDataTelemetry() { return logicSession.setDataTelemetry ? logicSession.setDataTelemetry() : []; },
        async runUxAudit(opts = {}) {
          domDirty = true;
          await syncToBrowser();
          const domAudit = await auditBrowserDomUx(browserPage, {
            ...opts,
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
        async screenshot(filePath) {
          domDirty = true;
          await syncToBrowser();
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
        },
        async elementScreenshot(step, filePath) {
          domDirty = true;
          await syncToBrowser();
          const target = await logicSession.resolveTarget(step);
          if (!target?.nodeId) {
            throw new Error(`elementScreenshot: target not found for ${JSON.stringify(step)}`);
          }
          await fs.mkdir(path.dirname(filePath), { recursive: true });
          const pwLoc = browserPage.locator(`[data-sim-node="${target.nodeId.replace(/"/g, '\\"')}"]`).first();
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
          }, nodeId);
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
          }, { nid: nodeId, prop: String(propertyName || '') });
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
          }, target.nodeId);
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
            { browserPage, syncToBrowser, markDirty: () => { domDirty = true; } },
            step
          );
        },
        async compareScreenshots(baselinePath, currentPath, diffOutPath, opts = {}) {
          return compareBrowserScreenshots(
            { browserPage, deviceScaleFactor, syncToBrowser, markDirty: () => { domDirty = true; } },
            baselinePath,
            currentPath,
            diffOutPath,
            opts
          );
        },
        async layoutCheck(step) {
          return checkBrowserLayout(
            { browserPage, viewport, syncToBrowser, markDirty: () => { domDirty = true; } },
            step
          );
        },
        async close() {
          unregisterSessionBrowser();
          let browserErr = null;
          try {
            if (ownsBrowser) await browser.close();
            else await context.close();
          } catch (err) {
            browserErr = err;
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
