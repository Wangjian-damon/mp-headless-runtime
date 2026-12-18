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
  getCachedTemplateBundle,
  parseWxmlTemplateDocument,
  evalWxmlAst,
  evalWxmlExpression,
  evalAttributePlan,
  evalTemplateDataPlan
} from './fast-wxml-engine.mjs';
import {
  ensureSimIdRegistry,
  attachLazyCompactWxml,
  pruneSimIdRegistryForSession
} from './sim-id-registry.mjs';
import {
  stripLeadingSlash,
  wxsScopeData,
  resolveComponentEntry,
  resolveComponentGenerics,
  createComponentScopeFast,
  resolveComponentPropertiesFast,
  attachComponentModelSync,
  syncComponentPropertiesFast,
  createFastComponentInstance,
  flushFastPassLifecycles
} from './fast-renderer-components.mjs';

const JS_FILE_RE = /\.js$/;
const DATASET_NAME_RE = /-([a-z])/g;
const LOOP_SCOPE_ESCAPE_RE = /[^\w-]/g;
const MODEL_DATA_PATH_RE = /^[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*|\[\d+\])*$/;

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

function isDatasetAttr(key) {
  return key.startsWith('data-') && !key.startsWith('data-sim-');
}

function toDatasetKey(key) {
  return key.slice(5).replace(DATASET_NAME_RE, (_, ch) => ch.toUpperCase());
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
  if (typeof value === 'string') {
    const out = new Array(value.length);
    for (let i = 0; i < value.length; i += 1) out[i] = [i, value[i]];
    return out;
  }
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const n = Math.min(Math.floor(value), 10000);
    const out = new Array(n);
    for (let i = 0; i < n; i += 1) out[i] = [i, i];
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

function materializeTagBindings(templateNode, scope, richText = false) {
  const rawAttribs = templateNode.attribs;
  const plans = templateNode._attrPlans;
  const valueless = templateNode.attributeForms;
  const attribs = { 'data-sim-scope': scope.getScopeId() };
  let dataset;
  let nativeBoolMap;
  let richTextChildren = null;
  let modelBindings = null;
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
      const isModelAttr = key.startsWith('model:') && key.length > 6;
      const effectiveKey = isModelAttr ? key.slice(6) : key;
      const plan = plans?.[key];
      let resolved;
      if (plan) {
        if (source === null) source = wxsScopeData(scope);
        resolved = evalAttributePlan(plan, source, true);
        if (isModelAttr && plan.kind === 'mustache' && MODEL_DATA_PATH_RE.test(plan.rawExpr.trim())) {
          if (!modelBindings) modelBindings = {};
          modelBindings[effectiveKey] = plan.rawExpr.trim();
        }
      } else {
        resolved = rawVal;
      }
      if (effectiveKey === 'checked' || effectiveKey === 'disabled') {
        if (!nativeBoolMap) nativeBoolMap = new Map();
        nativeBoolMap.set(effectiveKey, { value: resolved, valueless: Boolean(valueless?.has(key)) });
      }
      if (richText && effectiveKey === 'nodes') {
        richTextChildren = renderRichTextNodesFast(resolved);
      }
      attribs[effectiveKey] = resolved === undefined || resolved === null ? '' : String(resolved);
      if (isDatasetAttr(effectiveKey)) {
        if (!dataset) dataset = {};
        dataset[toDatasetKey(effectiveKey)] = resolved;
      }
    }
  }

  return { attribs, dataset, nativeBoolMap, richTextChildren, modelBindings };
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
    const { nextProperties, bindingExpressions, modelBindings } = resolveComponentPropertiesFast(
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

    attachComponentModelSync(componentInstance, modelBindings);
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
    ...(mat.modelBindings ? { __mpModelBindings: mat.modelBindings } : {}),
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
    templateNode._wxForPlan !== undefined
      ? evalAttributePlan(templateNode._wxForPlan, wxsScopeData(scope), true)
      : forExpr.includes('{{')
        ? evalWxmlExpression(forExpr, wxsScopeData(scope))
        : forExpr;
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

    const lifecycleStatus = flushFastPassLifecycles({
      session,
      page,
      route,
      pageScopeId,
      customTabBarScope: customTabBarScopeId(route),
      seenComponentScopes: renderPass.seenComponentScopes,
      epochStart,
      canConvergeFurther: passIdx < MAX_CONVERGE_PASSES - 1
    });
    if (lifecycleStatus === 'continue') {
      continue;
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

  const activeScopeIds = new Set(session.componentCache.keys());
  activeScopeIds.add(pageScopeId);
  if (Array.isArray(session.pages)) {
    for (let i = 0; i < session.pages.length; i += 1) {
      const p = session.pages[i];
      if (p?.route) activeScopeIds.add(`page:${stripLeadingSlash(p.route)}`);
    }
  }
  pruneSimIdRegistryForSession(session, nodeById, activeScopeIds);

  const rendered = {
    root: treeRoot,
    __nodeById: nodeById
  };
  attachLazyCompactWxml(rendered, simIdRegistry, roots);
  return rendered;
}
