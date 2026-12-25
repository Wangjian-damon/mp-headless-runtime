/**
 * Simulator Adapter Boundary (`src/core/simulator-adapter.mjs`).
 *
 * This is the SOLE module permitted to import upstream `@mpcore/simulator` and
 * `@mpcore/test` packages directly (enforced by `npm run check`).
 *
 * Isolating upstream engine APIs behind a single thin adapter guarantees that:
 *   1. Upper layers (runner, test-runner, providers, visual projector, CLI, MCP)
 *      never couple directly to `@mpcore/*` package paths.
 *   2. Any future upstream breaking change or alternative clean-room simulator
 *      backend can be swapped or shimmed in one place.
 */

import {
  loadProject,
  createHeadlessSession,
  HeadlessTestingSessionHandle,
  HeadlessTestingNodeHandle,
  resolveMiniProgramEventBinding,
  collectMiniProgramEventBindings,
  querySelectorAll,
  createBrowserVirtualFiles,
  resolveBrowserPageStyles,
  createComponentInstance as rawCreateComponentInstance,
  runComponentLifecycle,
  runComponentObservers as rawRunComponentObservers,
  runComponentPageLifetime,
  normalizeComponentPropertyValue,
  hasComponentPropertyValueChanged,
  cloneValue,
  resolvePluginRequest,
  createLogicalNode
} from '@mpcore/simulator';
import { MiniProgramScreen, MiniProgramUser } from '@mpcore/test';
import {
  expandWeChatObserverChangedKeys,
  hasWildcardObservers,
  invokeMissedWeChatObservers,
  prepareComponentInstanceObservers,
  splitWildcardObservers
} from './shims/observer-fidelity.mjs';

export function runComponentObservers(definition, instance, changedKeys, previousProperties = {}) {
  const resolvedDef = instance?.__definition__ || definition;
  const { upstreamDefinition, fullObservers } = splitWildcardObservers(resolvedDef);
  const effectiveObservers = instance?.__mpFullObservers || fullObservers;
  const expandedKeys = expandWeChatObserverChangedKeys(effectiveObservers, changedKeys);
  rawRunComponentObservers(upstreamDefinition, instance, expandedKeys, previousProperties);
  invokeMissedWeChatObservers(effectiveObservers, instance, changedKeys, expandedKeys);
}

export function createComponentInstance(options) {
  const inputDef = options?.definition;
  // Clone definition when wildcards or Behaviors are present so upstream
  // `normalizeComponentDefinition` / `prepareComponentInstanceObservers` never
  // mutates the shared component registry entry while still letting Behaviors
  // and `definitionFilter` see all original observers before flattening.
  const shouldCloneDef =
    Boolean(inputDef && typeof inputDef === 'object') &&
    (hasWildcardObservers(inputDef) || Array.isArray(inputDef.behaviors));
  const upstreamOptions = shouldCloneDef
    ? { ...options, definition: { ...inputDef } }
    : options;
  const instance = rawCreateComponentInstance(upstreamOptions);
  prepareComponentInstanceObservers(instance, inputDef);
  if (instance && typeof instance.setData === 'function' && !instance.__mpSubpathObserverWrapped) {
    const origSetData = instance.setData.bind(instance);
    const hasAsyncRender = Boolean(options && typeof options.requestRender === 'function');
    instance.setData = function wechatObserverAwareSetData(patch, callback) {
      const rawKeys = patch && typeof patch === 'object' ? Object.keys(patch) : [];
      const deferSyncCallback = !hasAsyncRender && typeof callback === 'function';
      const res = origSetData(patch, deferSyncCallback ? undefined : callback);
      if (rawKeys.length > 0) {
        invokeMissedWeChatObservers(
          instance.__mpFullObservers || instance.__definition__?.observers,
          instance,
          rawKeys,
          rawKeys
        );
      }
      if (deferSyncCallback) callback();
      return res;
    };
    Object.defineProperty(instance, '__mpSubpathObserverWrapped', { value: true });
  }
  return instance;
}

export const SIMULATOR_ADAPTER_ID = 'mpcore';

export function getSimulatorAdapterInfo() {
  return {
    id: SIMULATOR_ADAPTER_ID,
    packages: ['@mpcore/simulator', '@mpcore/test']
  };
}

export function createSimulatorScreen(handle) {
  return new MiniProgramScreen(handle);
}

export function createSimulatorUser(handle) {
  return new MiniProgramUser(handle);
}

export {
  loadProject,
  createHeadlessSession,
  HeadlessTestingSessionHandle,
  HeadlessTestingNodeHandle,
  resolveMiniProgramEventBinding,
  collectMiniProgramEventBindings,
  querySelectorAll,
  createBrowserVirtualFiles,
  resolveBrowserPageStyles,
  createComponentInstance as rawCreateComponentInstance,
  runComponentLifecycle,
  runComponentObservers as rawRunComponentObservers,
  runComponentPageLifetime,
  normalizeComponentPropertyValue,
  hasComponentPropertyValueChanged,
  cloneValue,
  resolvePluginRequest,
  createLogicalNode,
  MiniProgramScreen,
  MiniProgramUser
};
