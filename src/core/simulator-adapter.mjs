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
  createComponentInstance,
  runComponentLifecycle,
  runComponentObservers,
  runComponentPageLifetime,
  normalizeComponentPropertyValue,
  hasComponentPropertyValueChanged,
  cloneValue,
  resolvePluginRequest,
  createLogicalNode
} from '@mpcore/simulator';
import { MiniProgramScreen, MiniProgramUser } from '@mpcore/test';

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
  createComponentInstance,
  runComponentLifecycle,
  runComponentObservers,
  runComponentPageLifetime,
  normalizeComponentPropertyValue,
  hasComponentPropertyValueChanged,
  cloneValue,
  resolvePluginRequest,
  createLogicalNode,
  MiniProgramScreen,
  MiniProgramUser
};
