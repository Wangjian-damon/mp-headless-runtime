/**
 * Fast Clean-Room Runtime Page & Component Tree Renderer (`src/core/shims/fast-renderer.mjs`).
 *
 * Accelerates `HeadlessSession.renderCurrentPage()` in memory (zero `node_modules` patches):
 *  1. Zero WXML re-parsing (uses cached AST + import/include/WXS bundles from `fast-wxml-engine.mjs`).
 *  2. Zero recursive deep `cloneNode` on template ASTs (materializes only active `wx:if` branches).
 *  3. Zero quadratic `findObjectPaths` DFS over `page.data` on property/loop/template reads.
 *  4. Batched component `attached()` / `ready()` / `relations` convergence (eliminating O(C^2)
 *     170-pass restart storms and O(3^D) `reconcilePrivateTemplate` blowups on recursive trees).
 *  5. Zero redundant `cloneValue` on unchanged component properties.
 *  6. Lazy compact WXML serialization via `sim-id-registry.mjs` (shrinking 1.78MB -> ~130KB)
 *     and O(1) `rendered.__nodeById` index.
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
import {
  getCachedTemplateBundle,
  parseWxmlTemplateDocument,
  evalWxmlAst,
  evalWxmlExpression,
  evalAttributePlan,
  evalTemplateDataPlan
} from './fast-wxml-engine.mjs';
import { ensureSimIdRegistry, attachLazyCompactWxml } from './sim-id-registry.mjs';
import { patchComponentInstanceFidelity } from './event-fidelity-shim.mjs';

const LEADING_SLASH_RE = /^\/+/;
const JS_FILE_RE = /\.js$/;
const CLASS_SPLIT_RE = /\s+/;
const DATASET_NAME_RE = /-([a-z])/g;
const LOOP_SCOPE_ESCAPE_RE = /[^\w-]/g;
const CAMEL_PROP_RE = /-([a-z])/g;

const STRUCTURAL_ATTRS = new Set([
  'wx:if',
  'wx:elif',
  'wx:else',
  'wx:for',
  'wx:for-item',
  'wx:for-index',
  'wx:key'
]);
const EVENT_TAP_ATTRS = new Set(['bindtap', 'bind:tap', 'catchtap', 'catch:tap']);
const RESERVED_COMPONENT_HOST_PROPS = new Set(['id', 'class', 'slot']);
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

function stripLeadingSlash(str) {
  return String(str ?? '').replace(LEADING_SLASH_RE, '');
}

function isDatasetAttr(key) {
  return key.startsWith('data-') && !key.startsWith('data-sim-');
}

function toDatasetKey(key) {
  return key.slice(5).replace(DATASET_NAME_RE, (_, ch) => ch.toUpperCase());
}

function isPrimitive(val) {
  return val === null || (typeof val !== 'object' && typeof val !== 'function');
}

function encodeLoopCoordinate(value) {
  return value.replace(LOOP_SCOPE_ESCAPE_RE, (ch) => `~${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function resolveLoopEntries(value) {
  if (Array.isArray(value)) {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) out[i] = [i, value[i]];
    return out;
  }
  if (value !== null && typeof value === 'object') {
    return Object.entries(value);
  }
  return [];
}

function resolveLoopInstanceSuffix(item, index, key, occurrences) {
  if (!key || !occurrences) return `:for-${encodeLoopCoordinate(String(index))}`;
  const value = key === '*this' ? item : item?.[key];
  const normalized = encodeLoopCoordinate(String(value ?? ''));
  const occurrence = occurrences.get(normalized) ?? 0;
  occurrences.set(normalized, occurrence + 1);
  return `:key-${normalized}${occurrence ? `:duplicate-${occurrence}` : ''}`;
}

function wxsScopeData(scope) {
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

function readComponentConfigCached(artifactSource, jsonPath) {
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

function resolveUsingComponentCached(context, ownerJsonPath, ownerFilePath, alias) {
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

function resolveComponentEntry(context, ownerJsonPath, ownerFilePath, alias, genericBasePath) {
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

function resolveComponentGenerics(context, hostAttribs, ownerJsonPath, ownerFilePath, componentFilePath, ownerGenerics) {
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

function renderRichTextNodesFast(value) {
  if (typeof value === 'string') {
    if (!value) return [];
    const parsed = parseWxmlTemplateDocument(value);
    const pageRoot = parsed.children?.[0] ?? parsed;
    const cloneSimple = (n) => {
      if (n.type === 'text') return { type: 'text', data: n.data ?? '' };
      return {
        type: 'tag',
        name: n.name,
        attribs: { ...(n.attribs ?? {}) },
        children: (n.children ?? []).map(cloneSimple)
      };
    };
    return (pageRoot.children ?? []).map(cloneSimple);
  }
  if (!Array.isArray(value)) return [];
  const convert = (item) => {
    if (!item || typeof item !== 'object') return null;
    if (item.type === 'text') {
      return { type: 'text', data: String(item.text ?? '') };
    }
    const name = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : 'div';
    const attribs = {};
    if (item.attrs && typeof item.attrs === 'object') {
      for (const [k, v] of Object.entries(item.attrs)) {
        if (v !== undefined && v !== null) attribs[k] = String(v);
      }
    }
    const children = Array.isArray(item.children) ? item.children.map(convert).filter(Boolean) : [];
    return { type: 'tag', name, attribs, children };
  };
  return value.map(convert).filter(Boolean);
}

function evaluateTemplateCond(node, scope) {
  if (node._wxIfAst !== undefined) {
    return Boolean(node._wxIfAst ? evalWxmlAst(node._wxIfAst, wxsScopeData(scope)) : false);
  }
  if (node._wxElifAst !== undefined) {
    return Boolean(node._wxElifAst ? evalWxmlAst(node._wxElifAst, wxsScopeData(scope)) : false);
  }
  const cond = node.attribs?.['wx:if'] ?? node.attribs?.['wx:elif'];
  if (cond == null) return true;
  return Boolean(evalWxmlExpression(cond, wxsScopeData(scope)));
}

function selectConditionalChildrenFast(children, scope) {
  const selected = [];
  let inChain = false;
  let matched = false;
  for (let i = 0; i < children.length; i += 1) {
    const node = children[i];
    if (node.type === 'text' && !node.data?.trim() && inChain) continue;
    if (node.type === 'tag') {
      const attrs = node.attribs;
      if (attrs && attrs['wx:if'] != null) {
        inChain = true;
        matched = evaluateTemplateCond(node, scope);
        if (matched) selected.push({ node, index: i });
        continue;
      }
      if (attrs && (attrs['wx:elif'] != null || attrs['wx:else'] != null)) {
        if (inChain && !matched && (attrs['wx:else'] != null || evaluateTemplateCond(node, scope))) {
          selected.push({ node, index: i });
          matched = true;
        }
        continue;
      }
    }
    inChain = false;
    matched = false;
    selected.push({ node, index: i });
  }
  return selected;
}

function resolveEventBindingsMap(attribs) {
  const eventBindings = collectMiniProgramEventBindings(attribs);
  return { eventBindings };
}

function createComponentScopeFast(hostNode, parentScope, componentScopeId, instance, genericComponents, slots) {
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

function resolveComponentPropertiesFast(templateNode, scope, definition) {
  const nextProperties = {};
  const bindingExpressions = {};
  const declaredProps = definition?.properties ?? {};
  const rawAttribs = templateNode.attribs;
  if (!rawAttribs) return { nextProperties, bindingExpressions };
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
    const camel = key.includes('-') ? key.replace(CAMEL_PROP_RE, (_, ch) => ch.toUpperCase()) : key;
    const propKey = key in declaredProps || !(camel in declaredProps) ? key : camel;
    const plan = plans?.[key];
    if (plan?.kind === 'mustache') {
      bindingExpressions[propKey] = plan.rawExpr;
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
  return { nextProperties, bindingExpressions };
}

function syncComponentPropertiesFast(instance, definition, nextProperties, bindingExpressions, changedPageKeys) {
  const declaredProps = definition?.properties;
  if (!declaredProps) return;
  const freshPageChanges = changedPageKeys.length > 0 && instance.__mpConsumedPageChanges !== changedPageKeys;
  if (freshPageChanges) instance.__mpConsumedPageChanges = changedPageKeys;

  const changedRootKeys = [];
  const previousProperties = {};
  const snapshots = (instance.__propertySnapshots ??= {});
  const keys = Object.keys(nextProperties);

  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!Object.hasOwn(declaredProps, key)) continue;
    const rawValue = nextProperties[key];
    const nextValue = normalizeComponentPropertyValue(definition, key, rawValue);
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
      snapshots[key] = isPrimitive(nextValue) ? nextValue : cloneValue(nextValue);
      changedRootKeys.push(key);
    }
  }

  if (changedRootKeys.length > 0) {
    runComponentObservers(definition, instance, changedRootKeys, previousProperties);
  }
}

function createFastComponentInstance(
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

function materializeTagBindings(templateNode, scope, richText = false) {
  const rawAttribs = templateNode.attribs;
  const plans = templateNode._attrPlans;
  const valueless = templateNode.attributeForms;
  const attribs = { 'data-sim-scope': scope.getScopeId() };
  let dataset;
  let nativeBoolMap;
  let richTextChildren = null;
  let source = null;

  if (rawAttribs) {
    const keys = Object.keys(rawAttribs);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      if (STRUCTURAL_ATTRS.has(key)) continue;
      const rawVal = rawAttribs[key];
      if (EVENT_TAP_ATTRS.has(key)) {
        attribs[key] = rawVal;
        attribs['data-sim-tap'] = rawVal;
        continue;
      }
      const plan = plans?.[key];
      let resolved;
      if (plan) {
        if (source === null) source = wxsScopeData(scope);
        resolved = evalAttributePlan(plan, source, true);
      } else {
        resolved = rawVal;
      }
      if (key === 'checked' || key === 'disabled') {
        if (!nativeBoolMap) nativeBoolMap = new Map();
        nativeBoolMap.set(key, { value: resolved, valueless: Boolean(valueless?.has(key)) });
      }
      if (richText && key === 'nodes') {
        richTextChildren = renderRichTextNodesFast(resolved);
      }
      attribs[key] = resolved === undefined || resolved === null ? '' : String(resolved);
      if (isDatasetAttr(key)) {
        if (!dataset) dataset = {};
        dataset[toDatasetKey(key)] = resolved;
      }
    }
  }

  return { attribs, dataset, nativeBoolMap, richTextChildren };
}

function collectComponentSlotsFast(templateNode, scope, ownerJsonPath, ownerFilePath, instancePath, templateRenderState) {
  const slots = new Map();
  const children = templateNode.children;
  if (Array.isArray(children) && children.length > 0) {
    for (let i = 0; i < children.length; i += 1) {
      const ch = children[i];
      const slotName =
        ch.type === 'tag' && typeof ch.attribs?.slot === 'string' && ch.attribs.slot.trim()
          ? ch.attribs.slot.trim()
          : 'default';
      let entries = slots.get(slotName);
      if (!entries) {
        entries = [];
        slots.set(slotName, entries);
      }
      entries.push({
        instancePath: `${instancePath}/slot-${slotName}/node-${i}`,
        node: ch,
        ownerFilePath,
        ownerJsonPath,
        scope,
        templateRenderState
      });
    }
  }
  const attribs = templateNode.attribs;
  if (attribs) {
    for (const key of Object.keys(attribs)) {
      if (!key.startsWith('generic:scoped-slots-')) continue;
      const slotName = key.slice(21);
      const inherited = scope.slots?.get(slotName);
      if (slotName && inherited?.length && !slots.has(slotName)) {
        slots.set(slotName, inherited);
      }
    }
  }
  if (templateNode.name?.startsWith('scoped-slots-') && !slots.has('default')) {
    const slotName = templateNode.name.slice(13);
    const inherited = scope.slots?.get(slotName);
    if (inherited?.length) slots.set('default', inherited);
  }
  return slots;
}

function hasCustomTabBar(appConfig, route) {
  const tabBar = appConfig?.tabBar;
  return (
    tabBar?.custom === true &&
    Array.isArray(tabBar.list) &&
    tabBar.list.some((item) => stripLeadingSlash(item?.pagePath) === route)
  );
}

function customTabBarScopeId(route) {
  return `page:${stripLeadingSlash(route)}/custom-tab-bar`;
}

function customTabBarHostScope() {
  return {
    data: {},
    genericComponents: new Map([['custom-tab-bar', 'custom-tab-bar/index']]),
    getMethod: () => undefined,
    getScopeId: () => 'tabbar-root'
  };
}

function resolveTemplateCallName(node, scope) {
  if (node.name !== 'template' || (node.attribs?.name && node.attribs.name.trim())) return undefined;
  const isAttr = node.attribs?.is?.trim();
  if (!isAttr) return undefined;
  if (!isAttr.includes('{{')) return isAttr;
  const plan = node._attrPlans?.is;
  const name = plan ? evalAttributePlan(plan, wxsScopeData(scope), true) : evalWxmlExpression(isAttr, wxsScopeData(scope));
  return typeof name === 'string' && name ? name : undefined;
}

function renderNodeFast(templateNode, scope, context, ownerJsonPath, ownerFilePath, instancePath, renderPass, templateRenderState) {
  if (scope.wxs !== templateRenderState.wxsModules) {
    scope = { ...scope, wxs: templateRenderState.wxsModules };
  }

  // Text node
  if (templateNode.type !== 'tag' || typeof templateNode.name !== 'string') {
    let text = templateNode.data ?? '';
    if (templateNode._textPlan) {
      const evaluated = evalAttributePlan(templateNode._textPlan, wxsScopeData(scope), false);
      text = evaluated === undefined || evaluated === null ? '' : String(evaluated);
    }
    return { type: 'text', data: text, parent: null };
  }

  const tagName = templateNode.name;

  // <template name="..."> definition produces empty block
  if (tagName === 'template' && templateNode.attribs?.name?.trim()) {
    return { type: 'tag', name: 'block', attribs: {}, children: [], parent: null };
  }

  // <template is="..." data="..."> invocation
  const templateName = resolveTemplateCallName(templateNode, scope);
  if (templateName) {
    const def = templateRenderState.definitions.get(templateName);
    const dataAttr = templateNode.attribs?.data;
    const tplData = dataAttr ? evalTemplateDataPlan(dataAttr, wxsScopeData(scope)) : {};
    const tplWxs = def ? templateRenderState.definitionWxsScopes?.get(def) : undefined;
    const tplScope = { ...scope, data: tplData, wxs: tplWxs };
    const out = {
      type: 'tag',
      name: 'block',
      attribs: {
        'data-sim-node': instancePath,
        'data-sim-scope': scope.getScopeId()
      },
      children: [],
      parent: null
    };
    if (def && !templateRenderState.stack.includes(templateName)) {
      const nextState = {
        definitions: templateRenderState.definitionScopes?.get(def) ?? templateRenderState.definitions,
        definitionScopes: templateRenderState.definitionScopes,
        definitionWxsScopes: templateRenderState.definitionWxsScopes,
        wxsModules: tplWxs,
        stack: [...templateRenderState.stack, templateName]
      };
      out.children = renderChildrenFast(
        def.children ?? [],
        tplScope,
        context,
        ownerJsonPath,
        ownerFilePath,
        `${instancePath}/template-${templateName}`,
        renderPass,
        nextState
      );
    }
    return out;
  }

  // <slot> projection
  if (tagName === 'slot') {
    const slotName = templateNode.attribs?.name?.trim() || 'default';
    const projected = scope.slots?.get(slotName) ?? [];
    const out = {
      type: 'tag',
      name: 'block',
      attribs: {
        'data-sim-node': instancePath,
        'data-sim-scope': scope.getScopeId()
      },
      children: [],
      parent: null
    };
    if (projected.length > 0) {
      // Evaluate conditional chains across projected slot entries
      let inChain = false;
      let matched = false;
      const children = [];
      for (let i = 0; i < projected.length; i += 1) {
        const entry = projected[i];
        const pn = entry.node;
        if (pn.type === 'text' && !pn.data?.trim() && inChain) continue;
        let include = true;
        if (pn.type === 'tag' && pn.attribs) {
          if (pn.attribs['wx:if'] != null) {
            inChain = true;
            matched = evaluateTemplateCond(pn, entry.scope);
            include = matched;
          } else if (pn.attribs['wx:elif'] != null || pn.attribs['wx:else'] != null) {
            if (inChain && !matched && (pn.attribs['wx:else'] != null || evaluateTemplateCond(pn, entry.scope))) {
              matched = true;
              include = true;
            } else {
              include = false;
            }
          } else {
            inChain = false;
            matched = false;
          }
        } else {
          inChain = false;
          matched = false;
        }
        if (include) {
          const nodes = renderNodeVariantsFast(
            entry.node,
            entry.scope,
            context,
            entry.ownerJsonPath,
            entry.ownerFilePath,
            entry.instancePath,
            renderPass,
            entry.templateRenderState
          );
          for (let j = 0; j < nodes.length; j += 1) children.push(nodes[j]);
        }
      }
      out.children = children;
    } else if (templateNode.children?.length) {
      out.children = renderChildrenFast(
        templateNode.children,
        scope,
        context,
        ownerJsonPath,
        ownerFilePath,
        `${instancePath}/slot-fallback-${slotName}`,
        renderPass,
        templateRenderState
      );
    }
    return out;
  }

  // Custom component resolution
  const componentEntry = resolveComponentEntry(
    context,
    ownerJsonPath,
    ownerFilePath,
    tagName,
    scope.genericComponents?.get(tagName)
  );
  if (componentEntry) {
    const componentScopeId = `${instancePath}/${tagName}`;
    const ownerScopeId = scope.getScopeId().includes('/') ? scope.getScopeId() : undefined;
    const { nextProperties, bindingExpressions } = resolveComponentPropertiesFast(
      templateNode,
      scope,
      componentEntry.definition
    );
    const genericComponents = resolveComponentGenerics(
      context,
      templateNode.attribs,
      ownerJsonPath,
      ownerFilePath,
      componentEntry.filePath,
      scope.genericComponents
    );
    const slots = collectComponentSlotsFast(
      templateNode,
      scope,
      ownerJsonPath,
      ownerFilePath,
      componentScopeId,
      templateRenderState
    );

    const hostMat = materializeTagBindings(templateNode, scope, false);
    const hostNode = {
      type: 'tag',
      name: tagName,
      attribs: hostMat.attribs,
      dataset: hostMat.dataset,
      ...(hostMat.nativeBoolMap ? { nativeBooleanValues: hostMat.nativeBoolMap } : {}),
      children: [],
      parent: null
    };

    let componentInstance = context.componentCache.get(componentScopeId);
    if (!componentInstance) {
      componentInstance = createFastComponentInstance(
        componentScopeId,
        context,
        componentEntry,
        nextProperties,
        ownerScopeId,
        hostNode,
        scope,
        genericComponents,
        slots
      );
      renderPass.newComponentScopes.push(componentScopeId);
    } else {
      context.componentScopes.set(
        componentScopeId,
        createComponentScopeFast(hostNode, scope, componentScopeId, componentInstance, genericComponents, slots)
      );
      syncComponentPropertiesFast(
        componentInstance,
        componentInstance.__definition__ ?? componentEntry.definition,
        nextProperties,
        bindingExpressions,
        context.changedPageKeys
      );
    }

    renderPass.seenComponentScopes.add(componentScopeId);
    const componentScope = createComponentScopeFast(
      hostNode,
      scope,
      componentScopeId,
      componentInstance,
      genericComponents,
      slots
    );
    context.componentScopes.set(componentScopeId, componentScope);

    const compBundle = getCachedTemplateBundle(
      context.artifactSource,
      context.moduleLoader,
      componentEntry.absoluteTemplatePath,
      context.project.miniprogramRootPath
    );
    const compJsonPath = path.resolve(
      context.project.miniprogramRootPath,
      `${componentEntry.filePath.replace(JS_FILE_RE, '')}.json`
    );
    const renderedCompRoot = renderNodeFast(
      compBundle.root,
      componentScope,
      context,
      compJsonPath,
      componentEntry.filePath,
      componentScopeId,
      renderPass,
      compBundle.templateRenderState
    );

    if (renderedCompRoot && renderedCompRoot.attribs) {
      renderedCompRoot.attribs = {
        ...hostNode.attribs,
        ...renderedCompRoot.attribs,
        'data-sim-component': tagName,
        'data-sim-node': instancePath,
        'data-sim-scope': componentScopeId
      };
      if (hostNode.dataset || renderedCompRoot.dataset) {
        renderedCompRoot.dataset = {
          ...hostNode.dataset,
          ...renderedCompRoot.dataset
        };
      }
      renderedCompRoot.__mpComponentHost = hostNode;
    }
    renderPass.componentRoots.set(componentScopeId, renderedCompRoot);
    return renderedCompRoot;
  }

  // Standard native WXML tag
  const richText = tagName === 'rich-text';
  const mat = materializeTagBindings(templateNode, scope, richText);
  mat.attribs['data-sim-node'] = instancePath;
  const out = {
    type: 'tag',
    name: tagName,
    attribs: mat.attribs,
    dataset: mat.dataset,
    ...(mat.nativeBoolMap ? { nativeBooleanValues: mat.nativeBoolMap } : {}),
    children: richText ? (mat.richTextChildren ?? []) : [],
    parent: null
  };
  if (!richText && templateNode.children?.length) {
    out.children = renderChildrenFast(
      templateNode.children,
      scope,
      context,
      ownerJsonPath,
      ownerFilePath,
      `${instancePath}/${tagName}`,
      renderPass,
      templateRenderState
    );
  }
  return out;
}

function renderNodeVariantsFast(templateNode, scope, context, ownerJsonPath, ownerFilePath, instancePath, renderPass, templateRenderState) {
  const forExpr = templateNode.type === 'tag' ? templateNode.attribs?.['wx:for'] : undefined;
  if (!forExpr) {
    return [
      renderNodeFast(
        templateNode,
        scope,
        context,
        ownerJsonPath,
        ownerFilePath,
        instancePath,
        renderPass,
        templateRenderState
      )
    ];
  }

  const listVal =
    templateNode._wxForAst !== undefined
      ? templateNode._wxForAst
        ? evalWxmlAst(templateNode._wxForAst, wxsScopeData(scope))
        : undefined
      : evalWxmlExpression(forExpr, wxsScopeData(scope));
  const items = resolveLoopEntries(listVal);
  if (items.length === 0) return [];

  const itemName = templateNode.attribs?.['wx:for-item']?.trim() || 'item';
  const indexName = templateNode.attribs?.['wx:for-index']?.trim() || 'index';
  const keyAttr = templateNode.attribs?.['wx:key']?.trim();
  const keyOccurrences = keyAttr ? new Map() : undefined;
  const out = new Array(items.length);

  for (let i = 0; i < items.length; i += 1) {
    const [index, item] = items[i];
    const loopScope = {
      ...scope,
      data: { ...scope.data, [indexName]: index, [itemName]: item },
      _mergedWxsData: null
    };
    const suffix = resolveLoopInstanceSuffix(item, index, keyAttr, keyOccurrences);
    out[i] = renderNodeFast(
      templateNode,
      loopScope,
      context,
      ownerJsonPath,
      ownerFilePath,
      `${instancePath}${suffix}`,
      renderPass,
      templateRenderState
    );
  }
  return out;
}

function renderChildrenFast(children, scope, context, ownerJsonPath, ownerFilePath, instancePath, renderPass, templateRenderState) {
  const selected = selectConditionalChildrenFast(children, scope);
  const rendered = [];
  for (let i = 0; i < selected.length; i += 1) {
    const { node: child, index } = selected[i];
    if (
      child.type === 'tag' &&
      (child.name === 'import' || child.name === 'wxs' || (child.name === 'template' && child.attribs?.name?.trim()))
    ) {
      continue;
    }
    const variants = renderNodeVariantsFast(
      child,
      scope,
      context,
      ownerJsonPath,
      ownerFilePath,
      `${instancePath}/node-${index}`,
      renderPass,
      templateRenderState
    );
    for (let j = 0; j < variants.length; j += 1) rendered.push(variants[j]);
  }
  return rendered;
}

function linkParentsAndIndex(root, nodeById) {
  const stack = [root];
  root.parent = null;
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    const nid = cur.attribs?.['data-sim-node'];
    if (nid) nodeById.set(nid, cur);
    const ch = cur.children;
    if (Array.isArray(ch)) {
      for (let i = ch.length - 1; i >= 0; i -= 1) {
        const child = ch[i];
        if (child && typeof child === 'object') {
          child.parent = cur;
          stack.push(child);
        }
      }
    }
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

function syncFastComponentRelations(componentCache, activeScopeIds, pageScopeId) {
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
    // Check if any previously linked component still needs unlinked callbacks
    let hadPrev = false;
    for (const [scopeId, inst] of componentCache.entries()) {
      if (scopeId.startsWith(`${pageScopeId}/`) && fastRelationsByInstance.has(inst)) {
        hadPrev = true;
        break;
      }
    }
    if (!hadPrev) return false;
  }

  const nextStates = new Map();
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
 * Executes a fast, batched reconciliation render of `session.currentPageInstance` with
 * cached WXML ASTs, zero deep AST cloning, zero `findObjectPaths` scans, batched component
 * lifecycles (`attached` / `ready` / `detached` / `relations`), O(1) node lookup index,
 * and lazy compact WXML serialization.
 */
export function renderFastRuntimePageTree(session) {
  session.assertActive();
  const page = session.currentPageInstance;
  if (!page) {
    throw new Error('Cannot call renderCurrentPage() without an active page in headless runtime.');
  }

  const route = stripLeadingSlash(page.route);
  const resourcePath = session.project.routes.find((item) => item.route === route)?.resourcePath ?? route;
  const templatePath = path.resolve(session.project.miniprogramRootPath, `${resourcePath}.wxml`);
  const pageJsonPath = path.resolve(session.project.miniprogramRootPath, `${resourcePath}.json`);
  const pageScopeId = `page:${route}`;
  const artifactSource = session.templateRegistration?.artifactSource ?? session.project.artifactSource;
  const simIdRegistry = ensureSimIdRegistry(session);

  const context = {
    changedPageKeys: page.__lastChangedKeys__ ?? [],
    artifactSource,
    componentCache: session.componentCache,
    componentScopes: session.componentScopes,
    moduleLoader: session.moduleLoader,
    project: session.project,
    session
  };

  const MAX_CONVERGE_PASSES = 8;
  let treeRoot = null;
  let roots = [];
  let nodeById = new Map();

  for (let passIdx = 0; passIdx < MAX_CONVERGE_PASSES; passIdx += 1) {
    if (page.__lastChangedKeys__) context.changedPageKeys = page.__lastChangedKeys__;
    const epochStart = session.__renderEpoch ?? 0;

    // Clear stale scopes for this page before fresh pass
    for (const scopeId of session.componentScopes.keys()) {
      if (scopeId === pageScopeId || scopeId.startsWith(`${pageScopeId}/`)) {
        session.componentScopes.delete(scopeId);
      }
    }

    const pageScope = {
      data: page.data,
      dataOwner: page,
      getMethod: (methodName) => {
        const m = page[methodName];
        return typeof m === 'function' ? m.bind(page) : undefined;
      },
      getScopeId: () => pageScopeId,
      id: 'page-root'
    };
    session.componentScopes.set(pageScopeId, pageScope);

    const renderPass = {
      seenComponentScopes: new Set(),
      newComponentScopes: [],
      componentRoots: new Map()
    };

    const pageBundle = getCachedTemplateBundle(
      artifactSource,
      session.moduleLoader,
      templatePath,
      session.project.miniprogramRootPath
    );

    const renderedRoot = renderNodeFast(
      pageBundle.root,
      pageScope,
      context,
      pageJsonPath,
      `${resourcePath}.js`,
      pageScopeId,
      renderPass,
      pageBundle.templateRenderState
    );

    roots = [renderedRoot];
    if (hasCustomTabBar(session.project.appConfig, route)) {
      const ctbNode = {
        type: 'tag',
        name: 'custom-tab-bar',
        attribs: {},
        children: []
      };
      roots.push(
        renderNodeFast(
          ctbNode,
          customTabBarHostScope(),
          context,
          path.resolve(session.project.miniprogramRootPath, 'app.json'),
          'app.js',
          pageScopeId,
          renderPass,
          pageBundle.templateRenderState
        )
      );
    }

    treeRoot = roots.length > 1 ? { type: 'root', children: roots, parent: null } : renderedRoot;
    nodeById = new Map();
    linkParentsAndIndex(treeRoot, nodeById);
    session.__mpComponentRootByScope = renderPass.componentRoots;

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
    const orderedScopes = [...renderPass.seenComponentScopes].sort((a, b) => a.length - b.length);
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

    // Reconcile removed components (detached) + component relations (linked/unlinked)
    const removed = [];
    for (const [sid, inst] of session.componentCache.entries()) {
      if (sid.startsWith(`${pageScopeId}/`) && !renderPass.seenComponentScopes.has(sid)) {
        removed.push([sid, inst]);
      }
    }
    for (let i = 0; i < removed.length; i += 1) {
      const [sid, inst] = removed[i];
      const lc = fastInstanceLifecycle.get(inst);
      if (!lc || lc.attached) {
        runComponentLifecycle(inst, 'detached');
      }
      session.componentCache.delete(sid);
      session.componentScopes.delete(sid);
      fastInstanceLifecycle.delete(inst);
    }

    const relationsChanged = syncFastComponentRelations(
      session.componentCache,
      renderPass.seenComponentScopes,
      pageScopeId
    );

    const epochAfterAttach = session.__renderEpoch ?? 0;
    const mutatedDuringAttach =
      pageAttachedNow || relationsChanged || epochAfterAttach !== epochStart || removed.length > 0;
    if (mutatedDuringAttach && passIdx < MAX_CONVERGE_PASSES - 1) {
      continue;
    }

    // Batch-flush ready() once page has completed initial onLoad/onShow
    if (!page.__mpBeforeReady) {
      const ctbScope = customTabBarScopeId(route);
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
          if (sid !== ctbScope) {
            inst.__definition__?.pageLifetimes?.show?.call(inst);
          }
        }
        if ((session.__renderEpoch ?? 0) !== epochBeforeReady && passIdx < MAX_CONVERGE_PASSES - 1) {
          continue;
        }
      }
    }

    break;
  }

  // Keep selectorQueryScopeSnapshots in sync for `wx.createSelectorQuery().in(component)`
  if (session.selectorQueryScopeSnapshots instanceof WeakMap) {
    const scopePrefix = `page:${route}`;
    for (const [scopeId, instance] of session.componentCache.entries()) {
      if (scopeId.startsWith(scopePrefix)) {
        session.selectorQueryScopeSnapshots.set(instance, {
          page,
          root: treeRoot,
          scopeId
        });
      }
    }
  }

  const rendered = {
    root: treeRoot,
    __nodeById: nodeById
  };
  attachLazyCompactWxml(rendered, simIdRegistry, roots);
  return rendered;
}
