import { invokeWxAsync } from './common.mjs';

/**
 * 4. Skyline wx.worklet Clean-Room Anti-Crash Shim
 */
export function installWorkletShim(session) {
  const wx = typeof session.getWx === 'function' ? session.getWx() : session.moduleLoader?.wx;
  if (!wx) return;

  if (!wx.worklet || typeof wx.worklet !== 'object') {
    const Easing = {
      linear: (t) => t,
      ease: (t) => t * t * (3 - 2 * t),
      quad: (t) => t * t,
      cubic: (t) => t * t * t,
      poly: (n = 4) => (t) => Math.pow(t, n),
      sin: (t) => 1 - Math.cos((t * Math.PI) / 2),
      circle: (t) => 1 - Math.sqrt(Math.max(0, 1 - t * t)),
      exp: (t) => Math.pow(2, 10 * (t - 1)),
      elastic: () => (t) => t,
      back: () => (t) => t,
      bounce: (t) => t,
      bezier: () => (t) => t,
      in: (fn) => fn || ((t) => t),
      out: (fn) => (t) => 1 - (fn || ((x) => x))(1 - t),
      inOut: (fn) => fn || ((t) => t)
    };

    const resolveAnimatedValue = (targetVal, cb) => {
      if (typeof cb === 'function') {
        queueMicrotask(() => {
          if (!session.isClosed) cb(true);
        });
      }
      return targetVal;
    };

    wx.worklet = {
      shared(initialValue) {
        let current = initialValue;
        return {
          get value() {
            return current;
          },
          set value(next) {
            current = next;
          }
        };
      },
      derived(updater) {
        return {
          get value() {
            return typeof updater === 'function' ? updater() : undefined;
          }
        };
      },
      runOnUI(fn) {
        return function (...args) {
          return typeof fn === 'function' ? fn.apply(this, args) : undefined;
        };
      },
      runOnJS(fn) {
        return function (...args) {
          return typeof fn === 'function' ? fn.apply(this, args) : undefined;
        };
      },
      timing(toValue, _config, cb) {
        return resolveAnimatedValue(toValue, cb);
      },
      spring(toValue, _config, cb) {
        return resolveAnimatedValue(toValue, cb);
      },
      decay(config, cb) {
        const end = typeof config?.clamp?.[1] === 'number' ? config.clamp[1] : 0;
        return resolveAnimatedValue(end, cb);
      },
      delay(_ms, animation) {
        return animation;
      },
      repeat(animation) {
        return animation;
      },
      sequence(...animations) {
        return animations.length > 0 ? animations[animations.length - 1] : 0;
      },
      cancelAnimation() {},
      Easing
    };
  }

  if (typeof wx.getSkylineInfoSync !== 'function') {
    wx.getSkylineInfoSync = () => ({
      isSupported: false,
      version: '',
      reason: 'headless-webview-fallback'
    });
  }
  if (typeof wx.getSkylineInfo !== 'function') {
    wx.getSkylineInfo = (option) =>
      invokeWxAsync(
        session,
        'getSkylineInfo',
        () => ({ isSupported: false, version: '', reason: 'headless-webview-fallback' }),
        option
      );
  }
}
