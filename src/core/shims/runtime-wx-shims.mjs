import { installNativeComponentShims } from '../native-component-shims.mjs';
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

const DEFAULT_SYSTEM_INFO_BASELINE = {
  SDKVersion: '3.5.8',
  version: '8.0.50',
  system: 'iOS 17.0'
};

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

  // P0-1 + v0.13.1 render memoization:
  // Sync Taro uid/sid onto componentScope.id & hostId on renderCurrentPage() and selectComponentsWithin(),
  // and memoize back-to-back renderCurrentPage() calls when no setData / navigation / event mutation
  // has occurred (eliminating 5-6x redundant 1.8MB WXML rebuilds across waitForStable -> snapshot -> syncToBrowser).
  if (typeof session.renderCurrentPage === 'function' && !session.__taroHostIdPatched) {
    let renderEpoch = 0;
    let cachedRender = null;
    let cachedEpoch = -1;
    let cachedPageInstance = null;
    let cachedCompCount = -1;
    const bumpRenderEpoch = () => {
      renderEpoch += 1;
      cachedRender = null;
    };
    session.__bumpRenderEpoch = bumpRenderEpoch;
    installSessionEventDispatchFidelity(session);

    for (const mutator of [
      'requestRender',
      'reLaunch',
      'navigateTo',
      'redirectTo',
      'navigateBack',
      'switchTab',
      'triggerReachBottom',
      'triggerPullDownRefresh',
      'pageScrollTo',
      'dispatchNativeNodeEvent',
      'callScopeMethod',
      'callScopeMethodDirect',
      'close'
    ]) {
      if (typeof session[mutator] === 'function') {
        const origFn = session[mutator].bind(session);
        session[mutator] = (...args) => {
          bumpRenderEpoch();
          try {
            return origFn(...args);
          } finally {
            bumpRenderEpoch();
          }
        };
      }
    }

    const origRenderCurrentPage = session.renderCurrentPage.bind(session);
    session.renderCurrentPage = (...args) => {
      const curPage = session.currentPageInstance ?? null;
      const compCount = session.componentCache instanceof Map ? session.componentCache.size : -1;
      const queuePending = Boolean(session.renderQueue?.pending);
      if (
        args.length === 0 &&
        cachedRender &&
        !queuePending &&
        cachedEpoch === renderEpoch &&
        cachedPageInstance === curPage &&
        cachedCompCount === compCount
      ) {
        return cachedRender;
      }
      const epochBefore = renderEpoch;
      const rendered = origRenderCurrentPage(...args);
      syncTaroComponentHostIds(session, rendered);
      normalizeUniAppRenderedTree(session, rendered);
      syncSessionEventFidelity(session, rendered);
      const nextCompCount = session.componentCache instanceof Map ? session.componentCache.size : -1;
      if (
        args.length === 0 &&
        epochBefore === renderEpoch &&
        !session.renderQueue?.pending &&
        (session.currentPageInstance ?? null) === curPage
      ) {
        cachedRender = rendered;
        cachedEpoch = renderEpoch;
        cachedPageInstance = curPage;
        cachedCompCount = nextCompCount;
      } else {
        cachedRender = null;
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
        session.__bumpRenderEpoch?.();
        if (event && typeof event === 'object' && 'type' in event && event.detail === undefined) {
          event.detail = {};
        }
        try {
          return fn(event, ...rest);
        } finally {
          session.__bumpRenderEpoch?.();
        }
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
    'getNetworkType'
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
  for (const okApi of [
    'vibrateShort',
    'vibrateLong',
    'hideHomeButton',
    'setEnableDebug',
    'authorize',
    'checkSession',
    'requirePrivacyAuthorize',
    'hideKeyboard',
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
    'onKeyboardHeightChange',
    'offKeyboardHeightChange',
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

  // v0.13.1: Align wx.nextTick with real WeChat time-slice semantics (runs after current setData render batch
  // finishes, matching official docs, instead of racing ahead inside a same-turn queueMicrotask).
  if (typeof wx.nextTick === 'function' && !wx.__nextTickPatched) {
    wx.nextTick = (callback) => {
      if (typeof callback !== 'function') return;
      setTimeout(() => {
        if (session.isClosed) return;
        try {
          if (session.currentPageInstance) {
            session.renderCurrentPage();
          }
        } catch {
          // ignore render errors prior to callback
        }
        callback();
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
