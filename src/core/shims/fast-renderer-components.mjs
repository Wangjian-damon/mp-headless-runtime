/**
 * Component Resolution, Property Sync, Lifecycle & Relations Engine for Fast Renderer
 * (`src/core/shims/fast-renderer-components.mjs`).
 *
 * Extracted from `fast-renderer.mjs` to keep module responsibilities cohesive and well
 * below the engineering line-count ceiling.
 */

import path from 'node:path';
import {
  createComponentInstance,
  runComponentLifecycle,
  runComponentObservers,
  normalizeComponentPropertyValue,
  hasComponentPropertyValueChanged,
  cloneValue,
  collectMiniProgramEventBindings,
  resolvePluginRequest
} from '../simulator-adapter.mjs';
import { evalAttributePlan } from './fast-wxml-engine.mjs';
import { patchComponentInstanceFidelity } from './event-fidelity-shim.mjs';

const LEADING_SLASH_RE = /^\/+/;
const JS_FILE_RE = /\.js$/;
const CLASS_SPLIT_RE = /\s+/;
const CAMEL_PROP_RE = /-([a-z])/g;

const RESERVED_COMPONENT_HOST_PROPS = new Set(['id', 'class', 'slot']);
const MODEL_DATA_PATH_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[\d+\])*$/;
const MPCORE_COMPONENT_SCOPE_ID = '__mpcoreComponentScopeId';
const OPPOSITE_RELATION = {
  parent: 'child',
  child: 'parent',
  ancestor: 'descendant',
  descendant: 'ancestor'
};

const configCacheBySource = new WeakMap();
const usingCompCacheBySource = new WeakMap();
const attachedComponentPages = new WeakSet();
const fastInstanceLifecycle = new WeakMap(); // instance -> { attached: boolean, ready: boolean }
const fastRelationsByInstance = new WeakMap(); // instance -> Map<key, { definition, targets }>

export function stripLeadingSlash(str) {
  return String(str ?? '').replace(LEADING_SLASH_RE, '');
}

export function isPrimitive(val) {
  return val === null || (typeof val !== 'object' && typeof val !== 'function');
}

export function wxsScopeData(scope) {
  if (!scope.wxs) return scope.data;
  if (scope._mergedWxsData && scope._mergedWxsDataSrc === scope.data && scope._mergedWxsRef === scope.wxs) {
    return scope._mergedWxsData;
  }
  const merged = { ...scope.data, ...scope.wxs };
  scope._mergedWxsData = merged;
  scope._mergedWxsDataSrc = scope.data;
  scope._mergedWxsRef = scope.wxs;
  return merged;
}

export function readComponentConfigCached(artifactSource, jsonPath) {
  const raw = artifactSource.readText(jsonPath);
  let cache = configCacheBySource.get(artifactSource);
  if (!cache) {
    cache = new Map();
    configCacheBySource.set(artifactSource, cache);
  }
  const hit = cache.get(jsonPath);
  if (hit && hit.raw === raw) return hit.parsed;
  let parsed = {};
  if (typeof raw === 'string' && raw) {
    try {
      const obj = JSON.parse(raw);
      if (obj && typeof obj === 'object' && !Array.isArray(obj)) parsed = obj;
    } catch {
      parsed = {};
    }
  }
  cache.set(jsonPath, { raw, parsed });
  return parsed;
}

function resolveMiniProgramNpmComponent(ownerAbsFile, request, rootDir, hasFile) {
  let curDir = path.dirname(ownerAbsFile);
  const normRoot = path.resolve(rootDir);
  for (;;) {
    const npmBase = path.join(curDir, 'miniprogram_npm', request);
    for (const candidate of [`${npmBase}.js`, path.join(npmBase, 'index.js')]) {
      if (hasFile(candidate)) {
        return path.relative(normRoot, candidate).split(path.sep).join('/').slice(0, -3);
      }
    }
    if (curDir === normRoot || !curDir.startsWith(normRoot)) break;
    const parent = path.dirname(curDir);
    if (parent === curDir) break;
    curDir = parent;
  }
  return null;
}

function resolveMiniProgramComponentPath(ownerFilePath, request, miniprogramRootPath, hasFile) {
  const localPath = request.startsWith('/')
    ? stripLeadingSlash(request)
    : path.posix.normalize(path.posix.join(path.posix.dirname(ownerFilePath.replaceAll('\\', '/')), request));
  const hasCompArtifact = (base) =>
    hasFile(path.join(miniprogramRootPath, `${base}.js`)) ||
    hasFile(path.join(miniprogramRootPath, `${base}.json`)) ||
    hasFile(path.join(miniprogramRootPath, `${base}.wxml`)) ||
    hasFile(path.join(miniprogramRootPath, `${base}.wxss`));

  if (request.startsWith('/') || request.startsWith('.')) {
    if (hasCompArtifact(localPath)) return localPath;
    const dirIndex = path.posix.join(localPath, 'index');
    return hasCompArtifact(dirIndex) ? dirIndex : localPath;
  }
  if (hasFile(path.join(miniprogramRootPath, `${localPath}.js`))) return localPath;
  const npmResolved = resolveMiniProgramNpmComponent(
    path.join(miniprogramRootPath, ownerFilePath),
    request,
    miniprogramRootPath,
    hasFile
  );
  return npmResolved || localPath;
}

export function resolveUsingComponentCached(context, ownerJsonPath, ownerFilePath, alias) {
  const artifactSource = context.artifactSource;
  const rawJson = artifactSource.readText(ownerJsonPath);
  let bySource = usingCompCacheBySource.get(artifactSource);
  if (!bySource) {
    bySource = new Map();
    usingCompCacheBySource.set(artifactSource, bySource);
  }
  const cacheKey = `${ownerJsonPath}\0${ownerFilePath}`;
  let entry = bySource.get(cacheKey);
  if (!entry || entry.rawJson !== rawJson) {
    entry = { rawJson, aliases: new Map() };
    bySource.set(cacheKey, entry);
  }
  if (entry.aliases.has(alias)) {
    return entry.aliases.get(alias);
  }
  let resolved;
  try {
    const cfg = readComponentConfigCached(artifactSource, ownerJsonPath);
    const using = cfg.usingComponents;
    if (using && typeof using === 'object' && !Array.isArray(using)) {
      const rawPath = using[alias];
      if (typeof rawPath === 'string') {
        const pluginHit = resolvePluginRequest(context.project.plugins, rawPath, 'publicComponent')?.resourcePath;
        const target =
          pluginHit ??
          resolveMiniProgramComponentPath(
            ownerFilePath,
            rawPath,
            context.project.miniprogramRootPath,
            (candidate) => artifactSource.has(candidate)
          );
        resolved = stripLeadingSlash(target);
      }
    }
  } catch {
    resolved = undefined;
  }
  entry.aliases.set(alias, resolved);
  return resolved;
}

export function resolveComponentEntry(context, ownerJsonPath, ownerFilePath, alias, genericBasePath) {
  const componentBasePath =
    genericBasePath ?? resolveUsingComponentCached(context, ownerJsonPath, ownerFilePath, alias);
  if (!componentBasePath) return null;
  const filePath = `${componentBasePath}.js`;
  const templatePath = `${componentBasePath}.wxml`;
  const absoluteFilePath = path.resolve(context.project.miniprogramRootPath, filePath);
  const absoluteTemplatePath = path.resolve(context.project.miniprogramRootPath, templatePath);
  return {
    definition: context.moduleLoader.executeComponentModule(absoluteFilePath, componentBasePath),
    filePath,
    templatePath,
    absoluteTemplatePath
  };
}

export function resolveComponentGenerics(
  context,
  hostAttribs,
  ownerJsonPath,
  ownerFilePath,
  componentFilePath,
  ownerGenerics
) {
  const jsonPath = path.resolve(
    context.project.miniprogramRootPath,
    `${componentFilePath.replace(JS_FILE_RE, '')}.json`
  );
  const compGenerics = readComponentConfigCached(context.artifactSource, jsonPath).componentGenerics;
  if (!compGenerics || typeof compGenerics !== 'object' || Array.isArray(compGenerics)) return undefined;
  const resolved = new Map();
  for (const [genericName, def] of Object.entries(compGenerics)) {
    const selectedAlias = hostAttribs?.[`generic:${genericName}`];
    const selectedPath = selectedAlias
      ? ownerGenerics?.get(selectedAlias) ??
        resolveUsingComponentCached(context, ownerJsonPath, ownerFilePath, selectedAlias)
      : undefined;
    if (selectedPath) {
      resolved.set(genericName, selectedPath);
      continue;
    }
    const defaultPath = def && typeof def === 'object' ? def.default : undefined;
    if (typeof defaultPath !== 'string' || !defaultPath) continue;
    const resolvedDefault = defaultPath.startsWith('/')
      ? stripLeadingSlash(defaultPath)
      : path.posix.normalize(path.posix.join(path.posix.dirname(componentFilePath), defaultPath));
    resolved.set(genericName, stripLeadingSlash(resolvedDefault));
  }
  return resolved.size > 0 ? resolved : undefined;
}

export function includesFormFieldBehavior(definition, visited = new Set()) {
  if (!definition || typeof definition !== 'object' || visited.has(definition)) return false;
  visited.add(definition);
  const behaviors = definition.behaviors;
  if (!Array.isArray(behaviors)) return false;
  return behaviors.some(
    (b) =>
      b === 'wx://form-field' ||
      b === 'uni://form-field' ||
      (b && typeof b === 'object' && includesFormFieldBehavior(b, visited))
  );
}

function includesExportBehavior(definition, visited = new Set()) {
  if (!definition || typeof definition !== 'object' || visited.has(definition)) return false;
  visited.add(definition);
  const behaviors = definition.behaviors;
  if (!Array.isArray(behaviors)) return false;
  return behaviors.some(
    (b) => b === 'wx://component-export' || (b && typeof b === 'object' && includesExportBehavior(b, visited))
  );
}

function resolveNativeComponentSelection(instance) {
  if (!instance) return null;
  const def = instance.__definition__;
  if (def && includesExportBehavior(def) && typeof instance.export === 'function') {
    return instance.export();
  }
  return instance;
}

function resolveEventBindingsMap(attribs) {
  const eventBindings = collectMiniProgramEventBindings(attribs);
  return { eventBindings };
}

export function createComponentScopeFast(hostNode, parentScope, componentScopeId, instance, genericComponents, slots) {
  const parentId = parentScope.getScopeId();
  const ownerScopeId = parentId.includes('/') ? parentId : undefined;
  const clsStr = typeof hostNode.attribs?.class === 'string' ? hostNode.attribs.class : '';
  const classList = clsStr ? clsStr.split(CLASS_SPLIT_RE).map((s) => s.trim()).filter(Boolean) : [];
  return {
    alias: hostNode.name,
    classList,
    data: instance?.data ?? {},
    dataOwner: instance,
    dataset: hostNode.dataset ? { ...hostNode.dataset } : {},
    ...resolveEventBindingsMap(hostNode.attribs),
    getMethod: (methodName) => {
      const m = instance?.[methodName];
      return typeof m === 'function' ? m.bind(instance) : undefined;
    },
    getScopeId: () => componentScopeId,
    genericComponents,
    hostId: typeof hostNode.attribs?.id === 'string' ? hostNode.attribs.id : undefined,
    hostNode,
    id: typeof hostNode.attribs?.id === 'string' ? hostNode.attribs.id : undefined,
    listenerScopeId: parentId,
    ownerScopeId,
    slots
  };
}

export function resolveComponentPropertiesFast(templateNode, scope, definition) {
  const nextProperties = {};
  const bindingExpressions = {};
  const modelBindings = {};
  const declaredProps = definition?.properties ?? {};
  const rawAttribs = templateNode.attribs;
  if (!rawAttribs) return { nextProperties, bindingExpressions, modelBindings };
  const plans = templateNode._attrPlans;
  const valueless = templateNode.attributeForms;
  const source = wxsScopeData(scope);

  const keys = Object.keys(rawAttribs);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (
      key.startsWith('bind') ||
      key.startsWith('catch') ||
      key.startsWith('mut-bind') ||
      key.startsWith('capture-') ||
      key.startsWith('generic:') ||
      key.startsWith('wx:') ||
      RESERVED_COMPONENT_HOST_PROPS.has(key)
    ) {
      continue;
    }
    const isModelAttr = key.startsWith('model:') && key.length > 6;
    const rawPropAttr = isModelAttr ? key.slice(6) : key;
    const camel = rawPropAttr.includes('-')
      ? rawPropAttr.replace(CAMEL_PROP_RE, (_, ch) => ch.toUpperCase())
      : rawPropAttr;
    const propKey = rawPropAttr in declaredProps || !(camel in declaredProps) ? rawPropAttr : camel;
    const plan = plans?.[key];
    if (plan?.kind === 'mustache') {
      bindingExpressions[propKey] = plan.rawExpr;
      if (isModelAttr && MODEL_DATA_PATH_RE.test(plan.rawExpr.trim())) {
        modelBindings[propKey] = {
          expr: plan.rawExpr.trim(),
          parentOwner: scope.dataOwner
        };
      }
    }
    if (Object.hasOwn(declaredProps, propKey) && valueless?.has(key)) {
      nextProperties[propKey] = true;
    } else if (plan) {
      const val = evalAttributePlan(plan, source, true);
      nextProperties[propKey] = plan.kind === 'mustache' ? (val ?? null) : val;
    } else {
      nextProperties[propKey] = rawAttribs[key];
    }
  }
  return { nextProperties, bindingExpressions, modelBindings };
}

export function attachComponentModelSync(instance, modelBindings) {
  if (!instance || typeof instance !== 'object') return;
  const hasAny = modelBindings && Object.keys(modelBindings).length > 0;
  instance.__mpModelBindings = hasAny ? modelBindings : null;
  if (!hasAny || instance.__mpModelSetDataWrapped || typeof instance.setData !== 'function') {
    return;
  }
  const origSetData = instance.setData.bind(instance);
  let syncingParent = false;
  instance.setData = function modelSyncedSetData(patch, callback) {
    const res = origSetData(patch, callback);
    if (!syncingParent && patch && typeof patch === 'object' && instance.__mpModelBindings) {
      const parentPatch = {};
      let hasParentUpdates = false;
      let parentOwner = null;
      const patchKeys = Object.keys(patch);
      for (const [propKey, binding] of Object.entries(instance.__mpModelBindings)) {
        if (!binding?.parentOwner || typeof binding.parentOwner.setData !== 'function') continue;
        const touched = patchKeys.some(
          (pk) => pk === propKey || pk.startsWith(`${propKey}.`) || pk.startsWith(`${propKey}[`)
        );
        if (!touched) continue;
        const nextVal = instance.data?.[propKey];
        if (instance.properties && Object.hasOwn(instance.properties, propKey)) {
          instance.properties[propKey] = nextVal;
        }
        parentPatch[binding.expr] = nextVal;
        parentOwner = binding.parentOwner;
        hasParentUpdates = true;
      }
      if (hasParentUpdates && parentOwner) {
        syncingParent = true;
        try {
          parentOwner.setData(parentPatch);
        } finally {
          syncingParent = false;
        }
      }
    }
    return res;
  };
  Object.defineProperty(instance, '__mpModelSetDataWrapped', { value: true });
}

export function syncComponentPropertiesFast(instance, definition, nextProperties, bindingExpressions, changedPageKeys) {
  const declaredProps = definition?.properties ?? {};
  const isFormField = includesFormFieldBehavior(definition);
  if (!definition?.properties && !isFormField) return;
  const freshPageChanges = changedPageKeys.length > 0 && instance.__mpConsumedPageChanges !== changedPageKeys;
  if (freshPageChanges) instance.__mpConsumedPageChanges = changedPageKeys;

  const changedRootKeys = [];
  const previousProperties = {};
  const snapshots = (instance.__propertySnapshots ??= {});
  const keys = Object.keys(nextProperties);

  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    const isBuiltInFormProp = isFormField && (key === 'name' || key === 'value');
    if (!Object.hasOwn(declaredProps, key) && !isBuiltInFormProp) continue;
    const rawValue = nextProperties[key];
    const nextValue = Object.hasOwn(declaredProps, key)
      ? normalizeComponentPropertyValue(definition, key, rawValue)
      : rawValue;
    const bindingExpr = bindingExpressions[key];
    const bindingAffected =
      freshPageChanges &&
      Boolean(bindingExpr) &&
      changedPageKeys.some(
        (ck) => ck === bindingExpr || ck.startsWith(`${bindingExpr}.`) || ck.startsWith(`${bindingExpr}[`)
      );

    // Fast path for unchanged primitives (zero cloneValue allocation)
    const curVal = instance.properties[key];
    if (!bindingAffected && isPrimitive(nextValue) && Object.is(curVal, nextValue) && Object.is(snapshots[key], nextValue)) {
      continue;
    }

    const prevSnap = snapshots[key];
    if (hasComponentPropertyValueChanged(curVal, prevSnap, nextValue, bindingAffected)) {
      previousProperties[key] = curVal;
      const delivered = isPrimitive(nextValue) ? nextValue : cloneValue(nextValue);
      instance.properties[key] = delivered;
      if (isBuiltInFormProp && instance.data && typeof instance.data === 'object') {
        instance.data[key] = delivered;
      }
      snapshots[key] = isPrimitive(nextValue) ? nextValue : cloneValue(nextValue);
      changedRootKeys.push(key);
    }
  }

  if (changedRootKeys.length > 0) {
    runComponentObservers(definition, instance, changedRootKeys, previousProperties);
  }
}

export function createFastComponentInstance(
  componentScopeId,
  context,
  componentEntry,
  nextProperties,
  ownerScopeId,
  hostNode,
  parentScope,
  genericComponents,
  slots
) {
  const instanceOptions = {
    definition: componentEntry.definition,
    requestRender: (callback) => context.session.requestRender(callback)
  };
  const instance = createComponentInstance(instanceOptions);
  Object.defineProperty(instance, MPCORE_COMPONENT_SCOPE_ID, {
    configurable: true,
    enumerable: false,
    value: componentScopeId,
    writable: true
  });
  instance.is = componentEntry.filePath.replace(JS_FILE_RE, '');
  instance.getRelationNodes = (key) => {
    const map = fastRelationsByInstance.get(instance);
    return map?.get(key)?.targets ? [...map.get(key).targets] : [];
  };
  instance.createIntersectionObserver = (options) => context.session.createIntersectionObserver(instance, options);
  instance.createMediaQueryObserver = () => context.session.createMediaQueryObserver(instance);
  instance.createSelectorQuery = () => context.moduleLoader.wx.createSelectorQuery().in(instance);
  instance.selectComponent = (selector) =>
    resolveNativeComponentSelection(context.session.selectComponentWithin(componentScopeId, selector));
  instance.selectAllComponents = (selector) =>
    context.session.selectAllComponentsWithin(componentScopeId, selector).map(resolveNativeComponentSelection);
  instance.selectOwnerComponent = () =>
    ownerScopeId ? resolveNativeComponentSelection(context.componentCache.get(ownerScopeId)) : null;

  context.componentCache.set(componentScopeId, instance);
  context.componentScopes.set(
    componentScopeId,
    createComponentScopeFast(hostNode, parentScope, componentScopeId, instance, genericComponents, slots)
  );
  patchComponentInstanceFidelity(context.session, instance);
  fastInstanceLifecycle.set(instance, { attached: false, ready: false });

  try {
    runComponentLifecycle(instance, 'created');
    const propSnapshots = {};
    for (const [k, v] of Object.entries(instance.properties)) {
      propSnapshots[k] = isPrimitive(v) ? v : cloneValue(v);
    }
    instance.__propertySnapshots = propSnapshots;
    syncComponentPropertiesFast(
      instance,
      instance.__definition__ ?? componentEntry.definition,
      nextProperties,
      {},
      []
    );
    return instance;
  } catch (err) {
    context.componentCache.delete(componentScopeId);
    context.componentScopes.delete(componentScopeId);
    fastInstanceLifecycle.delete(instance);
    throw err;
  }
}

function matchesRelationTarget(instance, key, relation, target) {
  if (typeof relation?.target === 'function' || (relation?.target && typeof relation.target === 'object')) {
    const behaviors = target?.__definition__?.behaviors;
    return Array.isArray(behaviors) && behaviors.includes(relation.target);
  }
  const ownerPath = instance?.is || '';
  const targetPath = target?.is || '';
  if (!ownerPath || !targetPath) return false;
  const resolved = key.startsWith('/')
    ? stripLeadingSlash(key)
    : path.posix.normalize(path.posix.join(path.posix.dirname(ownerPath), key));
  return stripLeadingSlash(targetPath) === resolved;
}

export function syncFastComponentRelations(componentCache, activeScopeIds, pageScopeId, removedEntries = []) {
  const activeEntries = [];
  let anyHasRelations = false;
  for (const [scopeId, instance] of componentCache.entries()) {
    if (activeScopeIds.has(scopeId)) {
      activeEntries.push([scopeId, instance]);
      if (instance?.__definition__?.relations && Object.keys(instance.__definition__.relations).length > 0) {
        anyHasRelations = true;
      }
    }
  }
  if (!anyHasRelations) {
    let hadPrev = false;
    for (const [scopeId, inst] of componentCache.entries()) {
      if (scopeId.startsWith(`${pageScopeId}/`) && fastRelationsByInstance.has(inst)) {
        hadPrev = true;
        break;
      }
    }
    if (!hadPrev && removedEntries.some(([, inst]) => fastRelationsByInstance.has(inst))) {
      hadPrev = true;
    }
    if (!hadPrev) return false;
  }

  const nextStates = new Map();
  for (const [, removedInst] of removedEntries) {
    if (fastRelationsByInstance.has(removedInst)) {
      nextStates.set(removedInst, new Map());
    }
  }
  for (const [scopeId, instance] of componentCache.entries()) {
    if (!scopeId.startsWith(`${pageScopeId}/`) && !activeScopeIds.has(scopeId)) continue;
    const next = new Map();
    nextStates.set(instance, next);
    if (!activeScopeIds.has(scopeId)) continue;
    const relDefs = instance?.__definition__?.relations;
    if (!relDefs || typeof relDefs !== 'object') continue;
    for (const [key, relation] of Object.entries(relDefs)) {
      const upward = relation.type === 'parent' || relation.type === 'ancestor';
      const oppType = OPPOSITE_RELATION[relation.type];
      const candidates = activeEntries.filter(([targetScopeId, target]) => {
        if (target === instance) return false;
        const ancestor = upward ? targetScopeId : scopeId;
        const descendant = upward ? scopeId : targetScopeId;
        if (!descendant.startsWith(`${ancestor}/`)) return false;
        if (
          (relation.type === 'parent' || relation.type === 'child') &&
          activeEntries.some(
            ([between]) =>
              between !== ancestor &&
              between !== descendant &&
              between.startsWith(`${ancestor}/`) &&
              descendant.startsWith(`${between}/`)
          )
        ) {
          return false;
        }
        const targetRels = target?.__definition__?.relations;
        if (!targetRels) return false;
        return (
          matchesRelationTarget(instance, key, relation, target) &&
          Object.entries(targetRels).some(
            ([otherKey, other]) => other.type === oppType && matchesRelationTarget(target, otherKey, other, instance)
          )
        );
      });
      if (upward) candidates.sort(([a], [b]) => b.length - a.length);
      next.set(key, { definition: relation, targets: candidates.map(([, t]) => t) });
    }
  }

  let changed = false;
  const callbacks = [];
  for (const [instance, next] of nextStates.entries()) {
    const prev = fastRelationsByInstance.get(instance) ?? new Map();
    for (const [key, prevState] of prev.entries()) {
      const nextTargets = next.get(key)?.targets ?? [];
      for (const target of prevState.targets) {
        if (!nextTargets.includes(target)) {
          changed = true;
          callbacks.push(() => prevState.definition.unlinked?.call(instance, target));
        }
      }
    }
    for (const [key, nextState] of next.entries()) {
      const prevTargets = prev.get(key)?.targets ?? [];
      for (const target of nextState.targets) {
        if (!prevTargets.includes(target)) {
          changed = true;
          callbacks.push(() => nextState.definition.linked?.call(instance, target));
        }
      }
    }
    fastRelationsByInstance.set(instance, next);
  }
  for (let i = 0; i < callbacks.length; i += 1) callbacks[i]();
  return changed;
}

/**
 * Flushes batched `attached()` / `detached()` / `relations` / `ready()` lifecycles for one
 * render pass. Returns `'continue'` if a lifecycle mutation triggered another convergence pass,
 * or `'done'` when stable.
 */
export function flushFastPassLifecycles({
  session,
  page,
  route,
  pageScopeId,
  customTabBarScope,
  seenComponentScopes,
  epochStart,
  canConvergeFurther
}) {
  // Handle Component()-as-Page initial created/attached lifecycle (e.g. UniApp Vue 3 pages)
  let pageAttachedNow = false;
  if (page.__mpComponentPageMeta && !attachedComponentPages.has(page)) {
    attachedComponentPages.add(page);
    pageAttachedNow = true;
    const meta = page.__mpComponentPageMeta;
    if (typeof meta.created === 'function') meta.created.call(page);
    if (typeof meta.attached === 'function') meta.attached.call(page);
  }

  // Batch-flush attached() on all newly mounted components in parent-before-child order
  const orderedScopes = [...seenComponentScopes].sort((a, b) => a.length - b.length);
  const newlyAttached = [];
  for (let i = 0; i < orderedScopes.length; i += 1) {
    const sid = orderedScopes[i];
    const inst = session.componentCache.get(sid);
    if (!inst) continue;
    let lc = fastInstanceLifecycle.get(inst);
    if (!lc) {
      lc = { attached: false, ready: Boolean(inst.__ready__) };
      fastInstanceLifecycle.set(inst, lc);
    }
    if (!lc.attached) {
      lc.attached = true;
      newlyAttached.push(inst);
    }
  }
  for (let i = 0; i < newlyAttached.length; i += 1) {
    runComponentLifecycle(newlyAttached[i], 'attached');
  }

  // Reconcile removed components (relations unlinked + detached)
  const removed = [];
  for (const [sid, inst] of session.componentCache.entries()) {
    if (sid.startsWith(`${pageScopeId}/`) && !seenComponentScopes.has(sid)) {
      removed.push([sid, inst]);
    }
  }
  for (let i = 0; i < removed.length; i += 1) {
    const [sid] = removed[i];
    session.componentCache.delete(sid);
    session.componentScopes.delete(sid);
  }

  const relationsChanged = syncFastComponentRelations(
    session.componentCache,
    seenComponentScopes,
    pageScopeId,
    removed
  );

  for (let i = 0; i < removed.length; i += 1) {
    const [, inst] = removed[i];
    const lc = fastInstanceLifecycle.get(inst);
    if (!lc || lc.attached) {
      runComponentLifecycle(inst, 'detached');
    }
    fastInstanceLifecycle.delete(inst);
    fastRelationsByInstance.delete(inst);
  }

  const epochAfterAttach = session.__renderEpoch ?? 0;
  const mutatedDuringAttach =
    pageAttachedNow || relationsChanged || epochAfterAttach !== epochStart || removed.length > 0;
  if (mutatedDuringAttach && canConvergeFurther) {
    return 'continue';
  }

  // Batch-flush ready() once page has completed initial onLoad/onShow
  if (!page.__mpBeforeReady) {
    const pendingReady = [];
    for (let i = 0; i < orderedScopes.length; i += 1) {
      const sid = orderedScopes[i];
      const inst = session.componentCache.get(sid);
      if (!inst) continue;
      const lc = fastInstanceLifecycle.get(inst);
      if (lc && lc.attached && !lc.ready && !inst.__ready__) {
        lc.ready = true;
        inst.__ready__ = true;
        pendingReady.push([sid, inst]);
      }
    }
    if (pendingReady.length > 0) {
      const epochBeforeReady = session.__renderEpoch ?? 0;
      for (let i = 0; i < pendingReady.length; i += 1) {
        const [sid, inst] = pendingReady[i];
        runComponentLifecycle(inst, 'ready');
        if (sid !== customTabBarScope) {
          inst.__definition__?.pageLifetimes?.show?.call(inst);
        }
      }
      if ((session.__renderEpoch ?? 0) !== epochBeforeReady && canConvergeFurther) {
        return 'continue';
      }
    }
  }

  return 'done';
}
