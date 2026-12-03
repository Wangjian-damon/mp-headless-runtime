/**
 * Clean-room MIT native component shims facade (Canvas 2D, MapContext, VideoContext, Skyline worklet).
 * Zero node_modules patching: attaches cleanly onto live HeadlessSession & wx instances.
 */
import { installCanvas2dShim } from './native-shims/canvas-shim.mjs';
import { installMapShim } from './native-shims/map-shim.mjs';
import { installVideoShim } from './native-shims/video-shim.mjs';
import { installWorkletShim } from './native-shims/worklet-shim.mjs';

export function installNativeComponentShims(session) {
  if (!session || session.__mpNativeShimsInstalled) return;
  session.__mpNativeShimsInstalled = true;
  session.__mpNativeCleanupFns = [];

  if (typeof session.close === 'function' && !session.__mpNativeClosePatched) {
    const origClose = session.close.bind(session);
    session.close = (...args) => {
      for (const fn of session.__mpNativeCleanupFns || []) {
        try {
          fn();
        } catch {
          // ignore cleanup failure
        }
      }
      return origClose(...args);
    };
    session.__mpNativeClosePatched = true;
  }

  installCanvas2dShim(session);
  installMapShim(session);
  installVideoShim(session);
  installWorkletShim(session);
}
