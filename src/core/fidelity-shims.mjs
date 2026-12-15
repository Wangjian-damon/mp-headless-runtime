import {
  loadProject,
  createHeadlessSession,
  HeadlessTestingSessionHandle
} from './simulator-adapter.mjs';
import { transformWxsSemantics } from './shims/wxs-shim.mjs';
import {
  rewriteWxmlClassArrayValue,
  resolveUniAppScopedSlotsInWxml,
  rewriteTemplateDataShorthand,
  normalizeWxmlFidelity,
  normalizeGlobalUsingComponents,
  wrapArtifactSourceForWxmlFidelity,
  createCachedFidelityProject
} from './shims/wxml-overlay.mjs';
import {
  normalizeTriggerEventArg,
  ensureNodeHandleQueryFidelity,
  ensureNodeHandleTriggerFidelity,
  resolveChangeTargetHandle,
  syncTaroComponentHostIds
} from './shims/framework-shims.mjs';
import { installRuntimeFidelityShims } from './shims/runtime-wx-shims.mjs';

export {
  transformWxsSemantics,
  rewriteWxmlClassArrayValue,
  resolveUniAppScopedSlotsInWxml,
  rewriteTemplateDataShorthand,
  normalizeWxmlFidelity,
  wrapArtifactSourceForWxmlFidelity,
  createCachedFidelityProject,
  normalizeTriggerEventArg,
  ensureNodeHandleQueryFidelity,
  ensureNodeHandleTriggerFidelity,
  resolveChangeTargetHandle,
  syncTaroComponentHostIds,
  installRuntimeFidelityShims
};

function resolveInitialRoute(session) {
  const entryPagePath =
    typeof session.project.appConfig.entryPagePath === 'string'
      ? session.project.appConfig.entryPagePath.trim().replace(/^\/+/, '')
      : '';
  if (entryPagePath && session.project.routes.some((route) => route.route === entryPagePath)) {
    return entryPagePath;
  }
  return session.project.routes[0]?.route ?? null;
}

/**
 * Drop-in replacement for `@mpcore/simulator`'s `launch()` that injects:
 *  - Read-only in-memory WXML fidelity overlay (P0-1: Taro 3.5.7 `selectComponent('#id')`)
 *  - Event `detail` normalization (P0-2: `<picker>` `change` & Taro `FormElement.dispatchEvent`)
 *  - Built-in WeChat startup API shims (P1: `getStorageSync`, `getUpdateManager`, `SDKVersion`, `getRealtimeLogManager`)
 */
export async function launchWithFidelity({
  projectPath,
  project: preloadedProject = null,
  compiledTemplatePaths,
  systemInfo = null,
  initialRoute: requestedRoute = null,
  onSessionCreated,
  configureSession
}) {
  ensureNodeHandleTriggerFidelity();

  const project = preloadedProject || (() => {
    const baseProject = loadProject(projectPath);
    const globalUsingComponents = normalizeGlobalUsingComponents(
      baseProject.appConfig,
      baseProject.miniprogramRootPath,
      baseProject.artifactSource
    );
    return {
      ...baseProject,
      artifactSource: wrapArtifactSourceForWxmlFidelity(baseProject.artifactSource, {
        cacheAllReads: true,
        globalUsingComponents,
        miniprogramRootPath: baseProject.miniprogramRootPath
      })
    };
  })();
  const session = createHeadlessSession({
    compiledTemplatePaths,
    project
  });
  const handle = new HeadlessTestingSessionHandle(session.project, session);

  try {
    installRuntimeFidelityShims(session, { systemInfo });
    await onSessionCreated?.(handle);
    await configureSession?.(session);
    const targetRoute =
      typeof requestedRoute === 'string' && requestedRoute.trim()
        ? requestedRoute.trim().startsWith('/')
          ? requestedRoute.trim()
          : `/${requestedRoute.trim()}`
        : null;
    if (targetRoute) {
      session.reLaunch(targetRoute);
    } else {
      const initialRoute = resolveInitialRoute(session);
      if (initialRoute) session.reLaunch(`/${initialRoute}`);
      else session.bootstrap();
    }
    return handle;
  } catch (error) {
    try {
      session.close();
    } catch {
      // ignore secondary close error during failed launch
    }
    throw error;
  }
}
