import { performance } from 'node:perf_hooks';
import { installNativeComponentShims } from '../native-component-shims.mjs';
import { collectSensitiveValues, redactForEvidence } from '../redaction.mjs';
import { serializeDiagnosticValue } from '../evidence.mjs';
import {
  ensureNodeHandleTriggerFidelity,
  installUniAppVmGlobalsShim,
  syncTaroComponentHostIds,
  normalizeUniAppRenderedTree
} from './framework-shims.mjs';
import {
  patchComponentInstanceFidelity,
  syncSessionEventFidelity,
  installSessionEventDispatchFidelity
} from './event-fidelity-shim.mjs';
import { renderFastRuntimePageTree } from './fast-renderer.mjs';
import { clearFastWxsCache } from './fast-wxml-engine.mjs';
import { ensureSimIdRegistry, attachLazyCompactWxml } from './sim-id-registry.mjs';
import { installSingleRealmCachedModuleLoader } from './cached-module-loader.mjs';

const DEFAULT_SYSTEM_INFO_BASELINE = {
  SDKVersion: '3.5.8',
  version: '8.0.50',
  system: 'iOS 17.0'
};

/**
 * Transparent catalog of built-in `wx.*` fidelity patches, synthetic shims, and no-op stubs
 * installed by `installRuntimeFidelityShims()`. Used by `scanArtifactWxApiGaps()` and
 * `mp_inspect_artifact` / `inspect` so callers know exactly which detected wx APIs are
 * behavior-patched, synthetically shimmed, or no-op stubbed.
 */
export const BUILT_IN_WX_SHIM_CATALOG = [
  { api: 'getStorageSync', kind: 'behavior-patch', note: 'Returns "" instead of undefined for missing keys (real-device WeChat behavior).' },
  { api: 'getSystemInfoSync', kind: 'behavior-patch', note: `Supplies realistic baseline (SDKVersion="${DEFAULT_SYSTEM_INFO_BASELINE.SDKVersion}", version="${DEFAULT_SYSTEM_INFO_BASELINE.version}").` },
  { api: 'getAppBaseInfoSync', kind: 'behavior-patch', note: `Supplies realistic SDKVersion="${DEFAULT_SYSTEM_INFO_BASELINE.SDKVersion}" baseline.` },
  { api: 'getMenuButtonBoundingClientRect', kind: 'behavior-patch', note: 'Aligns capsule geometry with active device profile statusBarHeight and windowWidth.' },
  { api: 'getUpdateManager', kind: 'synthetic-shim', note: 'Triggers onCheckForUpdate({ hasUpdate: false }) asynchronously; applyUpdate/onUpdateReady/onUpdateFailed are no-ops.' },
  { api: 'getRealtimeLogManager', kind: 'noop-stub', note: 'Built-in no-op realtime logger (info/warn/error/setFilterMsg/addFilterMsg/in/tag).' },
  { api: 'getScreenBrightness', kind: 'synthetic-shim', note: 'Returns in-memory screen brightness (default 0.8).' },
  { api: 'setScreenBrightness', kind: 'synthetic-shim', note: 'Stores brightness value in memory and resolves ok.' },
  { api: 'setKeepScreenOn', kind: 'noop-stub', note: 'Resolves ok without controlling hardware screen state.' },
  { api: 'getBatteryInfo', kind: 'synthetic-shim', note: 'Returns synthetic { level: 100, isCharging: false }.' },
  { api: 'getBatteryInfoSync', kind: 'synthetic-shim', note: 'Returns synthetic { level: 100, isCharging: false }.' },
  { api: 'vibrateShort', kind: 'noop-stub', note: 'No-op haptic feedback resolving ok.' },
  { api: 'vibrateLong', kind: 'noop-stub', note: 'No-op haptic feedback resolving ok.' },
  { api: 'hideHomeButton', kind: 'noop-stub', note: 'No-op UI chrome API resolving ok.' },
  { api: 'setEnableDebug', kind: 'noop-stub', note: 'No-op debug toggle resolving ok.' },
  { api: 'authorize', kind: 'synthetic-shim', note: 'Synthetic auth grant resolving ok (handoff-relevant).' },
  { api: 'checkSession', kind: 'synthetic-shim', note: 'Synthetic valid session resolving ok (handoff-relevant).' },
  { api: 'requirePrivacyAuthorize', kind: 'synthetic-shim', note: 'Synthetic privacy approval resolving ok (handoff-relevant).' },
  { api: 'hideKeyboard', kind: 'synthetic-shim', note: 'Resets simulated soft-keyboard height to 0 and dispatches onKeyboardHeightChange listeners.' },
  { api: 'onKeyboardHeightChange', kind: 'synthetic-shim', note: 'Subscribes to simulated soft-keyboard height changes driven by page.setKeyboardHeight / wx.hideKeyboard.' },
  { api: 'offKeyboardHeightChange', kind: 'synthetic-shim', note: 'Unsubscribes simulated soft-keyboard height listeners.' },
  { api: 'makePhoneCall', kind: 'noop-stub', note: 'No-op dialer stub resolving ok (handoff-relevant).' },
  { api: 'preloadAssets', kind: 'noop-stub', note: 'No-op asset preload resolving ok.' },
  { api: 'previewMedia', kind: 'noop-stub', note: 'No-op media preview resolving ok (handoff-relevant).' },
  { api: 'setTabBarStyle', kind: 'noop-stub', note: 'No-op tabBar style API resolving ok.' },
  { api: 'setTabBarItem', kind: 'noop-stub', note: 'No-op tabBar item API resolving ok.' },
  { api: 'showTabBar', kind: 'noop-stub', note: 'No-op tabBar visibility API resolving ok.' },
  { api: 'hideTabBar', kind: 'noop-stub', note: 'No-op tabBar visibility API resolving ok.' },
  { api: 'setTabBarBadge', kind: 'noop-stub', note: 'No-op tabBar badge API resolving ok.' },
  { api: 'removeTabBarBadge', kind: 'noop-stub', note: 'No-op tabBar badge API resolving ok.' },
  { api: 'showTabBarRedDot', kind: 'noop-stub', note: 'No-op tabBar red-dot API resolving ok.' },
  { api: 'hideTabBarRedDot', kind: 'noop-stub', note: 'No-op tabBar red-dot API resolving ok.' },
  { api: 'showShareMenu', kind: 'noop-stub', note: 'No-op share menu API resolving ok.' },
  { api: 'hideShareMenu', kind: 'noop-stub', note: 'No-op share menu API resolving ok.' },
  { api: 'updateShareMenu', kind: 'noop-stub', note: 'No-op share menu API resolving ok.' },
  { api: 'getExtConfigSync', kind: 'synthetic-shim', note: 'Returns empty {} extConfig (handoff-relevant).' },
  { api: 'getExtConfig', kind: 'synthetic-shim', note: 'Returns { extConfig: {} } (handoff-relevant).' },
  { api: 'getAccountInfoSync', kind: 'synthetic-shim', note: 'Returns project appId with envVersion="develop".' },
  { api: 'getNetworkType', kind: 'synthetic-shim', note: 'Returns synthetic { networkType: "wifi", signalStrength: -40 } (handoff-relevant).' },
  { api: 'getUserInfo', kind: 'synthetic-shim', note: 'Returns synthetic placeholder WeChat userInfo (handoff-relevant).' },
  { api: 'getUserProfile', kind: 'synthetic-shim', note: 'Returns synthetic placeholder WeChat userProfile (handoff-relevant).' },
  { api: 'createInnerAudioContext', kind: 'synthetic-shim', note: 'In-memory audio context stub without real audio output.' },
  { api: 'createIntersectionObserver', kind: 'synthetic-shim', note: 'Immediately emits synthetic visible intersection ratio=1.' },
  { api: 'getRecorderManager', kind: 'synthetic-shim', note: 'In-memory RecorderManager event emitter emitting synthetic audio file on stop (handoff-relevant).' },
  { api: 'chooseLocation', kind: 'synthetic-shim', note: 'Returns synthetic location { name, address, latitude, longitude } unless overridden by wxApiMocks (handoff-relevant).' }
];

/**
 * Installs built-in WeChat runtime API & event fidelity shims on a HeadlessSession
 * BEFORE user `wxApiMocks` are applied (so custom mocks can always override defaults):
 *  - UniApp VM globals (`global = globalThis`, `Component`-as-`Page` `triggerEvent`/`groupSetData`)
 *  - P0-1: Runtime Taro `uid`/`sid` -> `componentScope.id` & `hostId` sync on render & selectComponent
 *  - P0-2: Guarantees every dispatched event carries a non-undefined `detail` object
 *  - P1-1: `wx.getStorageSync` returns `""` (not `undefined`) for missing keys
 *  - P1-2: `wx.getUpdateManager` built-in default implementation
 *  - P1-3: `wx.getSystemInfoSync` / `getAppBaseInfoSync` realistic `SDKVersion` baseline (not `'0.0.0'`)
 *  - P1-4: `wx.getRealtimeLogManager` built-in default no-op logger
 */
export function installRuntimeFidelityShims(session, { systemInfo = null } = {}) {
  ensureNodeHandleTriggerFidelity();
  installSingleRealmCachedModuleLoader(session);
  installUniAppVmGlobalsShim(session, {
    onComponentLifecycle: (inst) => {
      if (inst && typeof inst === 'object' && typeof inst.selectOwnerComponent === 'function') {
        patchComponentInstanceFidelity(session, inst);
      }
    }
  });

  if (!Array.isArray(session.__mpConsoleLogs)) {
    session.__mpConsoleLogs = [];
  }
  if (typeof session.on === 'function' && !session.__mpConsolePatched) {
    session.on('console', (entry) => {
      if (session.__mpConsoleLogs.length >= 200) {
        session.__mpConsoleLogs.shift();
      }
      session.__mpConsoleLogs.push({
        at: new Date().toISOString(),
        level: entry?.level || 'log',
        args: Array.isArray(entry?.args) ? entry.args : []
      });
    });
    session.__mpConsolePatched = true;
  }

  // Intercept mini-program console.* so every argument is redacted (both pattern-based and
  // session storage/network/query taint-based) before reaching host console, while preserving
  // full diagnostics recording and consoleLogs() capture.
  if (typeof session.moduleLoader?.evaluate === 'function' && !session.__mpConsoleRedactedHost) {
    try {
      session.moduleLoader.evaluate(
        `function(onConsoleCall) {
          const target = globalThis.console;
          if (!target || typeof target !== 'object') return;
          for (const level of ['debug', 'info', 'log', 'warn', 'error']) {
            target[level] = function(...args) {
              onConsoleCall(level, args);
            };
          }
        }`,
        [
          (level, args) => {
            const safeArgs = Array.isArray(args) ? [...args] : [];
            if (level === 'error' || level === 'warn') {
              session.kernel?.diagnostics?.record?.(level, safeArgs);
            }
            if (typeof session.emit === 'function') {
              session.emit('console', { level, args: safeArgs });
            }
            const hostMethod = typeof console?.[level] === 'function' ? console[level].bind(console) : null;
            if (!hostMethod) return;
            const secretSet = new Set();
            try {
              if (typeof session.getStorageSnapshot === 'function') {
                collectSensitiveValues(session.getStorageSnapshot(), secretSet);
              }
            } catch {
              // ignore storage errors
            }
            try {
              if (typeof session.getRequestLogs === 'function') {
                collectSensitiveValues(session.getRequestLogs(), secretSet);
              }
            } catch {
              // ignore request log errors
            }
            try {
              const pages = typeof session.getCurrentPages === 'function' ? session.getCurrentPages() : [];
              for (const p of pages || []) {
                if (p?.options) collectSensitiveValues(p.options, secretSet);
              }
            } catch {
              // ignore page options errors
            }
            const redactOpts = { extraSecretValues: secretSet };
            const redactedHostArgs = safeArgs.map((arg) => {
              if (typeof arg === 'string') {
                return redactForEvidence(arg, redactOpts);
              }
              if (arg instanceof Error || (arg && typeof arg === 'object' && typeof arg.message === 'string' && typeof arg.stack === 'string')) {
                const safeMsg = redactForEvidence(arg.message || '', redactOpts);
                return `${arg.name || 'Error'}: ${safeMsg}`;
              }
              if (arg === null || arg === undefined || typeof arg === 'number' || typeof arg === 'boolean') {
                return arg;
              }
              return redactForEvidence(serializeDiagnosticValue(arg), redactOpts);
            });
            hostMethod(...redactedHostArgs);
          }
        ]
      );
      session.__mpConsoleRedactedHost = true;
    } catch {
      // ignore if moduleLoader evaluate is unavailable
    }
  }

  // P0-1 + v0.13.1 render memoization + v1.4.6 fast batched renderer & coalesced render queue:
  //  - Runs cached-AST zero-clone `renderFastRuntimePageTree()` (with automatic fallback to
  //    upstream `origRenderCurrentPage()` if any exotic template construct throws)
  //  - Coalesces rapid `setData` bursts within a macrotask turn into a single render pass
  //  - Emits compact short `data-sim-node` / `data-sim-scope` IDs lazily on `.wxml` access
  //  - Memoizes clean `renderCurrentPage()` calls without discarding valid caches before/after taps
  if (typeof session.renderCurrentPage === 'function' && !session.__taroHostIdPatched) {
    const simIdRegistry = ensureSimIdRegistry(session);
    let renderEpoch = 0;
    let renderDirty = true;
    let cachedRender = null;
    let cachedEpoch = -1;
    let cachedPageInstance = null;
    let cachedCompCount = -1;
    let inFastRender = false;
    let lastRenderedForReentry = null;
    let coalescedTimer = null;
    let pendingNextTickCount = 0;
    let totalRenderMs = 0;
    let maxSingleRenderMs = 0;
    const slowRenders = [];
    const pendingRenderCallbacks = [];

    const round2 = (v) => Math.round(v * 100) / 100;
    const recordRenderSample = (durationMs, usedFast, fallbackError, compCount) => {
      totalRenderMs += durationMs;
      if (durationMs > maxSingleRenderMs) maxSingleRenderMs = durationMs;
      if (durationMs >= 20 || fallbackError) {
        slowRenders.push({
          seq: session.__mpRenderExecCount,
          ms: round2(durationMs),
          usedFast,
          ...(fallbackError ? { fallbackError } : {}),
          compCount
        });
        slowRenders.sort((a, b) => b.ms - a.ms);
        if (slowRenders.length > 5) slowRenders.length = 5;
      }
    };

    const bumpRenderEpoch = () => {
      renderEpoch += 1;
      renderDirty = true;
      session.__renderEpoch = renderEpoch;
      cachedRender = null;
    };
    const clearCoalescedTimer = () => {
      if (coalescedTimer !== null) {
        clearTimeout(coalescedTimer);
        coalescedTimer = null;
      }
      if (session.renderQueue) {
        session.renderQueue.pending = false;
      }
    };
    const drainPendingCallbacks = () => {
      if (pendingRenderCallbacks.length === 0) return;
      const cbs = pendingRenderCallbacks.splice(0, pendingRenderCallbacks.length);
      for (let i = 0; i < cbs.length; i += 1) {
        if (session.isClosed) break;
        try {
          cbs[i]();
        } catch (err) {
          session.kernel?.diagnostics?.record?.('exception', [err]);
        }
      }
    };

    session.__renderEpoch = renderEpoch;
    session.__bumpRenderEpoch = bumpRenderEpoch;
    session.__trackNextTickDelta = (delta) => {
      pendingNextTickCount = Math.max(0, pendingNextTickCount + delta);
    };
    session.__getPendingNextTickCount = () => pendingNextTickCount;
    session.__isRenderDirty = () =>
      renderDirty ||
      coalescedTimer !== null ||
      Boolean(session.renderQueue?.pending);
    session.__mpFastRendererActive = true;
    session.__mpRenderExecCount = 0;
    session.__mpFastRenderCount = 0;
    session.__mpFastFallbackCount = 0;
    session.__mpFastLastFallbackError = null;
    session.__getFastRendererStats = () => ({
      active: Boolean(session.__mpFastRendererActive),
      renderExecCount: session.__mpRenderExecCount,
      fastRenderCount: session.__mpFastRenderCount,
      fallbackCount: session.__mpFastFallbackCount,
      lastFallbackError: session.__mpFastLastFallbackError,
      simIdRegistrySize: simIdRegistry.size()
    });
    session.__getRenderTelemetry = () => ({
      fastRendererActive: Boolean(session.__mpFastRendererActive),
      renderCount: session.__mpRenderExecCount,
      fastRenderCount: session.__mpFastRenderCount,
      fallbackCount: session.__mpFastFallbackCount,
      lastFallbackError: session.__mpFastLastFallbackError,
      totalRenderMs: round2(totalRenderMs),
      maxSingleRenderMs: round2(maxSingleRenderMs),
      avgRenderMs:
        session.__mpRenderExecCount > 0 ? round2(totalRenderMs / session.__mpRenderExecCount) : 0,
      slowRenders: slowRenders.slice(0, 5),
      simIdRegistrySize: simIdRegistry.size(),
      vmModuleStats: typeof session.__getVmModuleStats === 'function' ? session.__getVmModuleStats() : null
    });
    installSessionEventDispatchFidelity(session);

    // Track exact initial page lifecycle boundary (`beforeReady`) for fast-renderer's batched ready() flush
    if (typeof session.runInitialPageLifecycles === 'function') {
      session.runInitialPageLifecycles = function fastRunInitialPageLifecycles(pageInstance, query) {
        const isAlive = () =>
          !session.isClosed &&
          (session.pages.includes(pageInstance) || session.tabPages?.get(pageInstance.route) === pageInstance);
        pageInstance.__mpBeforeReady = true;
        try {
          session.renderCurrentPage();
          pageInstance.onLoad?.(query);
          if (!isAlive()) return;
          pageInstance.onShow?.();
          if (!isAlive()) return;
        } finally {
          pageInstance.__mpBeforeReady = false;
        }
        session.renderCurrentPage();
        session.kernel.scheduler.setTimeout(() => {
          if (!isAlive()) return;
          pageInstance.onReady?.();
          if (isAlive()) {
            pageInstance.onRouteDone?.({});
            session.routeEvents?.ready(pageInstance);
          }
        }, 0);
      };
    }

    // Coalesce rapid setData bursts (microtask waves, mock request callbacks) into one render per turn
    if (typeof session.requestRender === 'function') {
      session.requestRender = function coalescedRequestRender(callback) {
        if (session.isClosed) return;
        bumpRenderEpoch();
        if (typeof callback === 'function') {
          pendingRenderCallbacks.push(callback);
        }
        if (inFastRender) return;
        if (session.renderQueue) {
          session.renderQueue.pending = true;
        }
        if (coalescedTimer !== null) return;
        coalescedTimer = setTimeout(() => {
          coalescedTimer = null;
          if (session.isClosed) {
            pendingRenderCallbacks.length = 0;
            if (session.renderQueue) session.renderQueue.pending = false;
            return;
          }
          try {
            if (session.currentPageInstance) {
              session.renderCurrentPage();
            } else {
              if (session.renderQueue) session.renderQueue.pending = false;
              drainPendingCallbacks();
            }
          } catch (err) {
            session.kernel?.diagnostics?.record?.('exception', [err]);
            if (session.renderQueue) session.renderQueue.pending = false;
            drainPendingCallbacks();
          }
        }, 0);
      };
    }

    // Invalidate WXS cache on explicit template reload
    if (typeof session.reloadTemplates === 'function') {
      const origReloadTemplates = session.reloadTemplates.bind(session);
      session.reloadTemplates = (...args) => {
        clearFastWxsCache(session.moduleLoader);
        bumpRenderEpoch();
        return origReloadTemplates(...args);
      };
    }

    // Only state-mutating navigation / scroll / lifecycle operations invalidate the render cache
    for (const mutator of [
      'reLaunch',
      'navigateTo',
      'redirectTo',
      'navigateBack',
      'switchTab',
      'triggerReachBottom',
      'triggerPullDownRefresh',
      'pageScrollTo',
      'reloadPageDefinition',
      'close'
    ]) {
      if (typeof session[mutator] === 'function') {
        const origFn = session[mutator].bind(session);
        session[mutator] = (...args) => {
          if (mutator === 'close') {
            clearCoalescedTimer();
            pendingRenderCallbacks.length = 0;
            simIdRegistry.clear();
          } else if (mutator === 'reLaunch') {
            simIdRegistry.clear();
          }
          bumpRenderEpoch();
          try {
            return origFn(...args);
          } finally {
            bumpRenderEpoch();
          }
        };
      }
    }

    // Direct test invocations of page/component methods may mutate data without setData
    if (typeof session.callScopeMethodDirect === 'function') {
      const origDirect = session.callScopeMethodDirect.bind(session);
      session.callScopeMethodDirect = (...args) => {
        const epochBefore = renderEpoch;
        try {
          return origDirect(...args);
        } finally {
          if (renderEpoch === epochBefore) {
            bumpRenderEpoch();
          }
        }
      };
    }

    const origRenderCurrentPage = session.renderCurrentPage.bind(session);
    session.renderCurrentPage = (...args) => {
      // Prevent O(C^2) recursive re-renders when `attached()` / `ready()` calls `selectComponent()`
      if (inFastRender && lastRenderedForReentry) {
        return lastRenderedForReentry;
      }

      const curPage = session.currentPageInstance ?? null;
      const compCount = session.componentCache instanceof Map ? session.componentCache.size : -1;
      const hasPendingWork = renderDirty || coalescedTimer !== null || Boolean(session.renderQueue?.pending);

      if (
        args.length === 0 &&
        cachedRender &&
        !hasPendingWork &&
        cachedEpoch === renderEpoch &&
        cachedPageInstance === curPage &&
        cachedCompCount === compCount
      ) {
        return cachedRender;
      }

      clearCoalescedTimer();
      let rendered;
      let usedFast = false;

      const tRenderStart = performance.now();
      let thisFallbackError = null;
      if (args.length === 0 && session.__mpFastRendererActive && curPage) {
        inFastRender = true;
        try {
          rendered = renderFastRuntimePageTree(session);
          usedFast = true;
          session.__mpFastRenderCount += 1;
        } catch (fastErr) {
          if (
            fastErr?.fatalWxsError ||
            fastErr?.code === 'MP_WXS_SECURITY_ERROR' ||
            fastErr?.code === 'MP_WXS_TIMEOUT_ERROR'
          ) {
            throw fastErr;
          }
          session.__mpFastFallbackCount += 1;
          thisFallbackError = redactForEvidence(String(fastErr?.message || fastErr)).slice(0, 300);
          session.__mpFastLastFallbackError = thisFallbackError;
          // Safe automatic fallback to upstream simulator renderer on any exotic syntax edge case
          rendered = origRenderCurrentPage(...args);
          if (rendered?.root) {
            attachLazyCompactWxml(rendered, simIdRegistry);
          }
        } finally {
          inFastRender = false;
        }
      } else {
        rendered = origRenderCurrentPage(...args);
        if (rendered?.root) {
          attachLazyCompactWxml(rendered, simIdRegistry);
        }
      }

      session.__mpRenderExecCount += 1;
      lastRenderedForReentry = rendered;
      syncTaroComponentHostIds(session, rendered);
      normalizeUniAppRenderedTree(session, rendered);
      syncSessionEventFidelity(session, rendered);
      const renderDurationMs = performance.now() - tRenderStart;
      const nextCompCount = session.componentCache instanceof Map ? session.componentCache.size : -1;
      recordRenderSample(renderDurationMs, usedFast, thisFallbackError, nextCompCount);

      const epochAfterRender = renderEpoch;
      if (
        args.length === 0 &&
        !session.renderQueue?.pending &&
        coalescedTimer === null &&
        (session.currentPageInstance ?? null) === curPage
      ) {
        renderDirty = false;
        cachedRender = rendered;
        cachedEpoch = epochAfterRender;
        cachedPageInstance = curPage;
        cachedCompCount = nextCompCount;
      } else {
        cachedRender = null;
      }

      // Flush queued setData callbacks after the committed render (real WeChat semantics)
      if (usedFast || pendingRenderCallbacks.length > 0) {
        drainPendingCallbacks();
      }
      return rendered;
    };
    if (typeof session.selectComponentsWithin === 'function') {
      const origSelectComponentsWithin = session.selectComponentsWithin.bind(session);
      session.selectComponentsWithin = (rootScopeId, selector) => {
        syncTaroComponentHostIds(session, null);
        return origSelectComponentsWithin(rootScopeId, selector);
      };
    }
    session.__taroHostIdPatched = true;
  }

  // P0-2: Ensure every event delivered to page/component handlers has `detail` defined
  if (typeof session.resolveScopeMethod === 'function' && !session.__eventDetailPatched) {
    const origResolveScopeMethod = session.resolveScopeMethod.bind(session);
    session.resolveScopeMethod = (current, scopeId, methodName) => {
      const fn = origResolveScopeMethod(current, scopeId, methodName);
      return (event, ...rest) => {
        if (event && typeof event === 'object' && 'type' in event && event.detail === undefined) {
          event.detail = {};
        }
        return fn(event, ...rest);
      };
    };
    session.__eventDetailPatched = true;
  }

  // P1-3: Realistic systemInfo baseline (overrides @mpcore/simulator's '0.0.0' default & fills missing statusBarHeight)
  if (session.systemInfo && typeof session.systemInfo === 'object') {
    if (!session.systemInfo.SDKVersion || session.systemInfo.SDKVersion === '0.0.0') {
      session.systemInfo.SDKVersion = DEFAULT_SYSTEM_INFO_BASELINE.SDKVersion;
    }
    if (!session.systemInfo.version || session.systemInfo.version === '0.0.0') {
      session.systemInfo.version = DEFAULT_SYSTEM_INFO_BASELINE.version;
    }
    if (!session.systemInfo.system || session.systemInfo.system === 'iOS 0.0.0') {
      session.systemInfo.system = DEFAULT_SYSTEM_INFO_BASELINE.system;
    }
    if (systemInfo && typeof systemInfo === 'object') {
      Object.assign(session.systemInfo, systemInfo);
    }
    if (typeof session.systemInfo.statusBarHeight !== 'number' || !Number.isFinite(session.systemInfo.statusBarHeight)) {
      session.systemInfo.statusBarHeight =
        session.systemInfo.safeArea?.top ?? session.systemInfo.safeAreaInsets?.top ?? 20;
    }
    if (typeof session.systemInfo.fontSizeSetting !== 'number') {
      session.systemInfo.fontSizeSetting = 16;
    }
    if (!session.systemInfo.theme) {
      session.systemInfo.theme = 'light';
    }
  }

  const wx = typeof session.getWx === 'function' ? session.getWx() : session.moduleLoader?.wx;
  if (!wx) return;
  if (!session.__mpBuiltInStubHits) {
    session.__mpBuiltInStubHits = new Set();
  }
  const HANDOFF_RELEVANT_BUILT_IN_STUBS = new Set([
    'getUserProfile',
    'getUserInfo',
    'authorize',
    'checkSession',
    'requirePrivacyAuthorize',
    'makePhoneCall',
    'previewMedia',
    'getExtConfig',
    'getExtConfigSync',
    'getNetworkType',
    'getRecorderManager',
    'chooseLocation'
  ]);
  const recordBuiltInStubHit = (apiName) => {
    if (HANDOFF_RELEVANT_BUILT_IN_STUBS.has(apiName)) {
      session.__mpBuiltInStubHits.add(apiName);
    }
  };

  // P1-1: WeChat real-device behavior: getStorageSync returns "" for non-existent keys (not undefined)
  if (typeof wx.getStorageSync === 'function' && !wx.__getStorageSyncPatched) {
    const origGetStorageSync = wx.getStorageSync.bind(wx);
    wx.getStorageSync = (key) => {
      const val = origGetStorageSync(key);
      return val === undefined ? '' : val;
    };
    wx.__getStorageSyncPatched = true;
  }

  // v0.21.0: Align wx.getMenuButtonBoundingClientRect() with session.systemInfo (statusBarHeight & windowWidth)
  // so custom-navbar height formulas stay physically accurate across notch/Dynamic Island phones and tablets.
  if (!wx.__menuButtonRectPatched) {
    const origGetMenuButton =
      typeof wx.getMenuButtonBoundingClientRect === 'function'
        ? wx.getMenuButtonBoundingClientRect.bind(wx)
        : null;
    wx.getMenuButtonBoundingClientRect = () => {
      const base = origGetMenuButton ? origGetMenuButton() : {};
      const sys = session.systemInfo || {};
      const statusBarHeight = Number.isFinite(sys.statusBarHeight)
        ? sys.statusBarHeight
        : Number(sys.safeArea?.top ?? sys.safeAreaInsets?.top ?? 20);
      const windowWidth = Number.isFinite(sys.windowWidth) && sys.windowWidth > 0 ? sys.windowWidth : 375;
      const width = Number.isFinite(base?.width) && base.width > 0 ? base.width : 87;
      const height = Number.isFinite(base?.height) && base.height > 0 ? base.height : 32;
      const top =
        Number.isFinite(base?.top) && base.top >= statusBarHeight + 4
          ? base.top
          : statusBarHeight + 4;
      const right = Math.max(width, windowWidth - 12);
      const left = Math.max(0, right - width);
      const bottom = top + height;
      return { width, height, top, right, bottom, left };
    };
    wx.__menuButtonRectPatched = true;
  }

  // P1-2: wx.getUpdateManager built-in shim
  if (typeof wx.getUpdateManager !== 'function') {
    const updateManager = {
      onCheckForUpdate(cb) {
        if (typeof cb === 'function') {
          queueMicrotask(() => {
            if (!session.isClosed) cb({ hasUpdate: false });
          });
        }
      },
      onUpdateReady() {},
      onUpdateFailed() {},
      applyUpdate() {}
    };
    wx.getUpdateManager = () => updateManager;
  }

  // P1-4: wx.getRealtimeLogManager built-in no-op logger shim
  if (typeof wx.getRealtimeLogManager !== 'function') {
    const createRealtimeLogger = () => ({
      info() {},
      warn() {},
      error() {},
      setFilterMsg() {},
      addFilterMsg() {},
      in() {
        return createRealtimeLogger();
      },
      tag() {
        return createRealtimeLogger();
      }
    });
    const defaultLogger = createRealtimeLogger();
    wx.getRealtimeLogManager = () => defaultLogger;
  }

  // v0.13.1: Additional benign WeChat startup / device / telemetry APIs (supports both callback and Promise styles)
  const invokeAsyncWxDefault = (apiName, buildPayload, option) => {
    recordBuiltInStubHit(apiName);
    const hasCallback =
      option &&
      typeof option === 'object' &&
      (typeof option.success === 'function' ||
        typeof option.fail === 'function' ||
        typeof option.complete === 'function');
    const payload = { errMsg: `${apiName}:ok`, ...(buildPayload ? buildPayload(option || {}) : {}) };
    if (hasCallback) {
      queueMicrotask(() => {
        if (!session.isClosed) {
          option.success?.(payload);
          option.complete?.(payload);
        }
      });
      return undefined;
    }
    return Promise.resolve(payload);
  };

  let screenBrightnessValue = 0.8;
  if (typeof wx.getScreenBrightness !== 'function') {
    wx.getScreenBrightness = (option) =>
      invokeAsyncWxDefault('getScreenBrightness', () => ({ value: screenBrightnessValue }), option);
  }
  if (typeof wx.setScreenBrightness !== 'function') {
    wx.setScreenBrightness = (option = {}) =>
      invokeAsyncWxDefault(
        'setScreenBrightness',
        (opt) => {
          if (typeof opt.value === 'number' && Number.isFinite(opt.value)) {
            screenBrightnessValue = Math.max(0, Math.min(1, opt.value));
          }
          return {};
        },
        option
      );
  }
  if (typeof wx.setKeepScreenOn !== 'function') {
    wx.setKeepScreenOn = (option) => invokeAsyncWxDefault('setKeepScreenOn', null, option);
  }
  if (typeof wx.getBatteryInfo !== 'function') {
    wx.getBatteryInfo = (option) =>
      invokeAsyncWxDefault('getBatteryInfo', () => ({ level: 100, isCharging: false }), option);
  }
  if (typeof wx.getBatteryInfoSync !== 'function') {
    wx.getBatteryInfoSync = () => ({ level: 100, isCharging: false });
  }
  const keyboardHeightListeners = new Set();
  let currentKeyboardHeight = 0;
  session.__getKeyboardHeight = () => currentKeyboardHeight;
  session.__setKeyboardHeight = (heightPx) => {
    const next = Math.max(0, Math.round(Number(heightPx) || 0));
    currentKeyboardHeight = next;
    session.__keyboardHeight = next;
    for (const fn of [...keyboardHeightListeners]) {
      try {
        fn({ height: next });
      } catch (err) {
        session.kernel?.diagnostics?.record?.('exception', [err]);
      }
    }
    return next;
  };
  wx.onKeyboardHeightChange = (cb) => {
    if (typeof cb === 'function') keyboardHeightListeners.add(cb);
  };
  wx.offKeyboardHeightChange = (cb) => {
    if (typeof cb === 'function') keyboardHeightListeners.delete(cb);
    else keyboardHeightListeners.clear();
  };
  wx.hideKeyboard = (option) => {
    session.__setKeyboardHeight(0);
    return invokeAsyncWxDefault('hideKeyboard', null, option);
  };

  for (const okApi of [
    'vibrateShort',
    'vibrateLong',
    'hideHomeButton',
    'setEnableDebug',
    'authorize',
    'checkSession',
    'requirePrivacyAuthorize',
    'makePhoneCall',
    'preloadAssets',
    'previewMedia',
    'setTabBarStyle',
    'setTabBarItem',
    'showTabBar',
    'hideTabBar',
    'setTabBarBadge',
    'removeTabBarBadge',
    'showTabBarRedDot',
    'hideTabBarRedDot',
    'showShareMenu',
    'hideShareMenu',
    'updateShareMenu'
  ]) {
    if (typeof wx[okApi] !== 'function') {
      wx[okApi] = (option) => invokeAsyncWxDefault(okApi, null, option);
    }
  }
  if (typeof wx.getExtConfigSync !== 'function') {
    wx.getExtConfigSync = () => {
      recordBuiltInStubHit('getExtConfigSync');
      return {};
    };
  }
  if (typeof wx.getExtConfig !== 'function') {
    wx.getExtConfig = (option) => invokeAsyncWxDefault('getExtConfig', () => ({ extConfig: {} }), option);
  }
  if (typeof wx.getAccountInfoSync !== 'function') {
    const appId = session.project?.projectConfig?.appid || 'touristappid';
    wx.getAccountInfoSync = () => ({
      miniProgram: { appId, envVersion: 'develop', version: '' },
      plugin: {}
    });
  }
  if (typeof wx.getNetworkType !== 'function') {
    wx.getNetworkType = (option) =>
      invokeAsyncWxDefault('getNetworkType', () => ({ networkType: 'wifi', signalStrength: -40 }), option);
  }
  if (typeof wx.getUserInfo !== 'function') {
    wx.getUserInfo = (option) =>
      invokeAsyncWxDefault(
        'getUserInfo',
        () => ({
          userInfo: {
            nickName: '微信用户',
            avatarUrl: '',
            gender: 0,
            country: '',
            province: '',
            city: '',
            language: 'zh_CN'
          },
          rawData: '{}',
          signature: '',
          encryptedData: '',
          iv: ''
        }),
        option
      );
  }
  if (typeof wx.createInnerAudioContext !== 'function') {
    wx.createInnerAudioContext = () => {
      const ctx = {
        src: '',
        startTime: 0,
        autoplay: false,
        loop: false,
        obeyMuteSwitch: true,
        volume: 1,
        playbackRate: 1,
        duration: 0,
        currentTime: 0,
        paused: true,
        buffered: 0,
        play() { ctx.paused = false; },
        pause() { ctx.paused = true; },
        stop() { ctx.paused = true; ctx.currentTime = 0; },
        seek(pos) { if (typeof pos === 'number') ctx.currentTime = pos; },
        destroy() { ctx.paused = true; }
      };
      for (const ev of ['Canplay', 'Play', 'Pause', 'Stop', 'Ended', 'TimeUpdate', 'Error', 'Waiting', 'Seeking', 'Seeked']) {
        ctx[`on${ev}`] = () => {};
        ctx[`off${ev}`] = () => {};
      }
      return ctx;
    };
  }
  if (typeof wx.getUserProfile !== 'function') {
    wx.getUserProfile = (option) =>
      invokeAsyncWxDefault(
        'getUserProfile',
        () => ({
          userInfo: {
            nickName: '微信用户',
            avatarUrl: '',
            gender: 0,
            country: '',
            province: '',
            city: '',
            language: 'zh_CN'
          },
          rawData: '{}',
          signature: '',
          encryptedData: '',
          iv: ''
        }),
        option
      );
  }
  if (typeof wx.createIntersectionObserver !== 'function') {
    wx.createIntersectionObserver = () => {
      const obs = {
        relativeTo() { return obs; },
        relativeToViewport() { return obs; },
        observe(_selector, cb) {
          if (typeof cb === 'function') {
            queueMicrotask(() => {
              if (!session.isClosed) {
                cb({
                  intersectionRatio: 1,
                  intersectionRect: { left: 0, top: 0, right: 375, bottom: 44, width: 375, height: 44 },
                  boundingClientRect: { left: 0, top: 0, right: 375, bottom: 44, width: 375, height: 44 },
                  relativeRect: { left: 0, top: 0, right: 375, bottom: 812 },
                  time: Date.now()
                });
              }
            });
          }
        },
        disconnect() {}
      };
      return obs;
    };
  }
  if (typeof wx.getRecorderManager !== 'function') {
    // Match real WeChat RecorderManager semantics: each `on*` replaces the single callback slot
    // (there is no `offStop` API; pushing to arrays would accumulate duplicate handlers across recordings).
    const recListeners = {
      start: null,
      pause: null,
      resume: null,
      stop: null,
      frameRecorded: null,
      error: null,
      interruptionBegin: null,
      interruptionEnd: null
    };
    let recStartedAt = 0;
    const emitRec = (name, payload) => {
      const fn = recListeners[name];
      if (typeof fn !== 'function') return;
      try {
        fn(payload);
      } catch {
        // isolate listener errors
      }
    };
    const recorderManager = {
      start(opts = {}) {
        recordBuiltInStubHit('getRecorderManager');
        recStartedAt = Date.now();
        this._format = opts?.format || 'mp3';
        emitRec('start', {});
      },
      pause() {
        emitRec('pause', {});
      },
      resume() {
        emitRec('resume', {});
      },
      stop() {
        recordBuiltInStubHit('getRecorderManager');
        const duration = recStartedAt > 0 ? Math.max(100, Date.now() - recStartedAt) : 1000;
        recStartedAt = 0;
        emitRec('stop', {
          tempFilePath: `wxfile://tmp_recorder_${Date.now()}.${this._format || 'mp3'}`,
          duration,
          fileSize: 4096
        });
      },
      onStart(cb) { recListeners.start = typeof cb === 'function' ? cb : null; },
      onPause(cb) { recListeners.pause = typeof cb === 'function' ? cb : null; },
      onResume(cb) { recListeners.resume = typeof cb === 'function' ? cb : null; },
      onStop(cb) { recListeners.stop = typeof cb === 'function' ? cb : null; },
      onFrameRecorded(cb) { recListeners.frameRecorded = typeof cb === 'function' ? cb : null; },
      onError(cb) { recListeners.error = typeof cb === 'function' ? cb : null; },
      onInterruptionBegin(cb) { recListeners.interruptionBegin = typeof cb === 'function' ? cb : null; },
      onInterruptionEnd(cb) { recListeners.interruptionEnd = typeof cb === 'function' ? cb : null; }
    };
    wx.getRecorderManager = () => {
      recordBuiltInStubHit('getRecorderManager');
      return recorderManager;
    };
  }
  if (typeof wx.chooseLocation !== 'function') {
    wx.chooseLocation = (option) =>
      invokeAsyncWxDefault(
        'chooseLocation',
        (opt) => ({
          name: '天府广场',
          address: '四川省成都市青羊区人民南路一段86号',
          latitude: Number.isFinite(opt?.latitude) ? opt.latitude : 30.657349,
          longitude: Number.isFinite(opt?.longitude) ? opt.longitude : 104.065837
        }),
        option
      );
  }
  if (typeof wx.getSetting !== 'function') {
    wx.getSetting = (option) => invokeAsyncWxDefault('getSetting', () => ({ authSetting: {} }), option);
  }
  if (typeof wx.openSetting !== 'function') {
    wx.openSetting = (option) => invokeAsyncWxDefault('openSetting', () => ({ authSetting: {} }), option);
  }
  if (typeof wx.getPrivacySetting !== 'function') {
    wx.getPrivacySetting = (option) =>
      invokeAsyncWxDefault('getPrivacySetting', () => ({ needAuthorization: false, privacyContractName: '' }), option);
  }
  if (typeof wx.getSystemSetting !== 'function') {
    wx.getSystemSetting = () => ({
      bluetoothEnabled: false,
      locationEnabled: true,
      wifiEnabled: true,
      deviceOrientation: 'portrait'
    });
  }
  if (typeof wx.getAppAuthorizeSetting !== 'function') {
    wx.getAppAuthorizeSetting = () => ({
      albumAuthorized: 'authorized',
      cameraAuthorized: 'authorized',
      locationAuthorized: 'authorized',
      microphoneAuthorized: 'authorized',
      notificationAuthorized: 'authorized'
    });
  }
  if (typeof wx.getPerformance !== 'function') {
    wx.getPerformance = () => ({
      createObserver: () => ({ observe() {}, disconnect() {} }),
      getEntries: () => [],
      setBufferSize() {}
    });
  }
  if (typeof wx.createMediaQueryObserver !== 'function') {
    wx.createMediaQueryObserver = () => ({ observe() {}, disconnect() {} });
  }
  for (const noopApi of [
    'onMemoryWarning',
    'offMemoryWarning',
    'onNetworkStatusChange',
    'offNetworkStatusChange',
    'onThemeChange',
    'offThemeChange',
    'onWindowResize',
    'offWindowResize',
    'onAppShow',
    'offAppShow',
    'onAppHide',
    'offAppHide',
    'onMenuButtonBoundingClientRectWeightChange',
    'offMenuButtonBoundingClientRectWeightChange',
    'onError',
    'offError',
    'onUnhandledRejection',
    'offUnhandledRejection',
    'reportAnalytics',
    'reportEvent',
    'reportMonitor'
  ]) {
    if (typeof wx[noopApi] !== 'function') {
      wx[noopApi] = () => {};
    }
  }

  // v0.13.1 + v1.4.6: Align wx.nextTick with real WeChat time-slice semantics while avoiding
  // redundant full-tree renders when no setData/state mutation occurred before the callback.
  if (typeof wx.nextTick === 'function' && !wx.__nextTickPatched) {
    wx.nextTick = (callback) => {
      if (typeof callback !== 'function') return;
      session.__trackNextTickDelta?.(1);
      setTimeout(() => {
        try {
          if (session.isClosed) return;
          try {
            if (session.currentPageInstance && session.__isRenderDirty?.()) {
              session.renderCurrentPage();
            }
          } catch {
            // ignore render errors prior to callback
          }
          try {
            callback();
          } catch (cbErr) {
            session.kernel?.diagnostics?.record?.('exception', [cbErr]);
          }
        } finally {
          session.__trackNextTickDelta?.(-1);
        }
      }, 0);
    };
    wx.__nextTickPatched = true;
  }

  // v0.16.0: Clean-room native component shims (Canvas 2D + Legacy Canvas, MapContext, VideoContext, Skyline wx.worklet)
  installNativeComponentShims(session);

  // Keep wx.canIUse consistent with built-in shims and user-supplied mocks.wxApi
  if (typeof wx.canIUse === 'function' && !wx.__canIUsePatched) {
    const origCanIUse = wx.canIUse.bind(wx);
    wx.canIUse = (schema) => {
      if (origCanIUse(schema)) return true;
      if (typeof schema === 'string') {
        const key = schema.trim();
        if (key === 'canvas.type.2d' || key === 'createOffscreenCanvas' || key === 'createMapContext') {
          return true;
        }
        if (key && /^[A-Za-z_$][\w$]*$/.test(key) && (typeof wx[key] === 'function' || typeof wx[key] === 'object')) {
          return true;
        }
      }
      return false;
    };
    wx.__canIUsePatched = true;
  }
}
