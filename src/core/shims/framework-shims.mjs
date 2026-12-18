import {
  HeadlessTestingNodeHandle,
  resolveMiniProgramEventBinding,
  querySelectorAll
} from '../simulator-adapter.mjs';

const TRIGGER_PATCHED = Symbol.for('mp-headless-runtime.nodeHandleTriggerPatched.v11');
const QUERY_PATCHED = Symbol.for('mp-headless-runtime.nodeHandleQueryPatched.v143');

const STRUCTURAL_EVENT_KEYS = new Set([
  'detail',
  'target',
  'currentTarget',
  'mark',
  'touches',
  'changedTouches',
  'changeTouches',
  'timeStamp',
  'type',
  'bubbles',
  'capturePhase',
  'composed',
  'dataset',
  'id'
]);

/**
 * Normalizes event payloads passed to `nodeHandle.trigger(eventName, event)`:
 *  - Ensures `event.detail` is NEVER `undefined` (real WeChat always passes an object `{}`),
 *    preventing Taro 3.5.7 `FormElement.dispatchEvent` from throwing
 *    `Cannot read properties of undefined (reading 'value')`.
 *  - Accepts WeChat `miniprogram-automator` shorthand `trigger('change', { value })`
 *    alongside `{ detail: { value } }`.
 */
export function normalizeTriggerEventArg(event) {
  if (event == null || typeof event !== 'object') {
    return { detail: {} };
  }
  if (event.detail !== undefined) {
    return event;
  }
  const detailPayload = {};
  let hasPayloadKeys = false;
  for (const [k, v] of Object.entries(event)) {
    if (!STRUCTURAL_EVENT_KEYS.has(k)) {
      detailPayload[k] = v;
      hasPayloadKeys = true;
    }
  }
  return {
    ...event,
    detail: hasPayloadKeys ? detailPayload : {}
  };
}

function resolvePageScopeId(scopeId) {
  if (!scopeId || typeof scopeId !== 'string') return null;
  const pagePathIndex = scopeId.indexOf('/page/');
  return pagePathIndex >= 0 ? scopeId.slice(0, pagePathIndex) : scopeId;
}

/**
 * Patches `HeadlessTestingNodeHandle.prototype.query` once (idempotently) so CSS selector
 * queries (`[data-sim-node="..."]`, `#parser_container`, `picker`, `.cls`, etc.) pierce
 * nested custom component scopes using ancestor-scope prefix matching instead of strict
 * scope equality, while keeping `component` queries direct-child scoped for `@mpcore/test`
 * BFS helpers and preserving component-level isolation when querying from a component handle.
 */
export function ensureNodeHandleQueryFidelity() {
  const proto = HeadlessTestingNodeHandle?.prototype;
  if (!proto || proto[QUERY_PATCHED]) return;
  const origQuery = proto.query;
  if (typeof origQuery !== 'function') return;

  proto.query = function patchedQuery(selector) {
    const scope = this.node?.attribs?.['data-sim-scope'];
    if (!scope || !this.interactions) {
      return origQuery.call(this, selector);
    }
    if (typeof selector === 'string' && selector.trim() === 'component') {
      return origQuery.call(this, selector);
    }
    const nodes = this.interactions.projectionOnly
      ? querySelectorAll(this.node, selector)
      : origQuery.call({ node: this.node, interactions: null }, selector);
    const prefix = scope.endsWith('/') ? scope : `${scope}/`;
    return nodes.filter((node) => {
      const nodeScope = node.attribs?.['data-sim-scope'];
      if (!nodeScope || nodeScope === scope || nodeScope.startsWith(prefix)) {
        return true;
      }
      if (node.attribs?.['data-sim-component']) {
        const owner = this.interactions.ownerScopeId?.(nodeScope) ?? resolvePageScopeId(nodeScope);
        return owner === scope || (typeof owner === 'string' && owner.startsWith(prefix));
      }
      return false;
    });
  };
  Object.defineProperty(proto, QUERY_PATCHED, { value: true });
}

/**
 * Patches `HeadlessTestingNodeHandle.prototype.trigger` and `.query` once (idempotently) so both
 * runtime contract steps and direct `handle.trigger(...)` / `page.$$(...)` calls deliver
 * WeChat-compatible `event.detail` payloads and pierce nested custom component scopes.
 */
const BUBBLING_NON_TAP_EVENTS = new Set([
  'longpress',
  'longtap',
  'touchstart',
  'touchmove',
  'touchend',
  'touchcancel'
]);

export function ensureNodeHandleTriggerFidelity() {
  ensureNodeHandleQueryFidelity();
  const proto = HeadlessTestingNodeHandle?.prototype;
  if (!proto || proto[TRIGGER_PATCHED]) return;
  const origTrigger = proto.trigger;
  if (typeof origTrigger !== 'function') return;

  proto.trigger = async function patchedTrigger(eventName, event = {}) {
    const normalized = normalizeTriggerEventArg(event);
    const trimmed = typeof eventName === 'string' ? eventName.trim() : '';
    if (trimmed && BUBBLING_NON_TAP_EVENTS.has(trimmed) && typeof this.interactions?.dispatchNativeEvent === 'function') {
      const handlerResults = [];
      this.interactions.dispatchNativeEvent(this.node, trimmed, normalized, (res) => {
        handlerResults.push(res);
      });
      if (normalized.__mpEnhancedHandled) {
        return handlerResults.length > 0 ? (await Promise.all(handlerResults))[0] : undefined;
      }
    }
    return await origTrigger.call(this, eventName, normalized);
  };
  Object.defineProperty(proto, TRIGGER_PATCHED, { value: true });
}

/**
 * Finds the target node handle owning a `change` event binding.
 * If the matched node (e.g. a label `<view>全部时间</view>` inside `<picker>`) has no
 * `change` binding of its own, walks up ancestors to locate the enclosing `<picker>` /
 * form control declaring `bindchange` / `catchchange`.
 */
export function resolveChangeTargetHandle(nodeHandle) {
  if (!nodeHandle?.node) return nodeHandle;
  let cur = nodeHandle.node;
  while (cur) {
    if (cur.type === 'tag' && resolveMiniProgramEventBinding(cur.attribs, 'change')?.method) {
      if (cur === nodeHandle.node) return nodeHandle;
      return new HeadlessTestingNodeHandle(cur, nodeHandle.interactions);
    }
    cur = cur.parent;
  }
  return nodeHandle;
}

const MAX_TARO_SCAN_NODES = 20000;
const MAX_TARO_SCAN_DEPTH = 48;

function escapeAttrValue(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

function collectTaroNodeIdentityMaps(session) {
  const sidToUid = new Map();
  const sidToNn = new Map();
  const knownSids = new Set();
  const aliasToUids = new Map();
  const visited = new WeakSet();
  let scanned = 0;

  function visit(val, depth) {
    if (!val || typeof val !== 'object' || depth > MAX_TARO_SCAN_DEPTH || scanned >= MAX_TARO_SCAN_NODES) return;
    if (visited.has(val)) return;
    visited.add(val);
    scanned += 1;

    if (Array.isArray(val)) {
      for (let i = 0; i < val.length; i += 1) {
        visit(val[i], depth + 1);
      }
      return;
    }

    const sid = typeof val.sid === 'string' && val.sid.trim() ? val.sid.trim() : null;
    const uid = typeof val.uid === 'string' && val.uid.trim() ? val.uid.trim() : null;
    const rawId = typeof val.id === 'string' && val.id.trim() ? val.id.trim() : null;
    const nn = typeof val.nn === 'string' && val.nn.trim() ? val.nn.trim() : null;
    const isTaroNode =
      val.nn !== undefined ||
      uid !== null ||
      Array.isArray(val.cn) ||
      (sid !== null && sid.startsWith('_'));

    if (isTaroNode && sid) {
      knownSids.add(sid);
      if (nn) sidToNn.set(sid, nn);
      const preferred = uid && uid !== sid ? uid : rawId && rawId !== sid ? rawId : null;
      if (preferred) {
        sidToUid.set(sid, preferred);
      }
    }
    if (isTaroNode && nn && (uid || rawId)) {
      const preferred = uid && uid !== sid ? uid : rawId;
      if (preferred && (!sid || preferred !== sid)) {
        let set = aliasToUids.get(nn);
        if (!set) {
          set = new Set();
          aliasToUids.set(nn, set);
        }
        set.add(preferred);
      }
    }

    if (Array.isArray(val.cn)) visit(val.cn, depth + 1);
    for (const key of Object.keys(val)) {
      if (key === 'cn' || key === 'sid' || key === 'uid' || key === 'nn' || key === 'id' || key === 'st' || key === 'cl') continue;
      const child = val[key];
      if (child && typeof child === 'object') {
        visit(child, depth + 1);
      }
    }
  }

  const page = session.currentPageInstance;
  if (page?.data) visit(page.data, 0);
  if (session.componentCache instanceof Map) {
    const pagePrefix = page ? `page:${String(page.route || '').replace(/^\/+/, '')}` : null;
    for (const [scopeId, instance] of session.componentCache.entries()) {
      if (pagePrefix && !scopeId.startsWith(pagePrefix)) continue;
      if (instance?.data) visit(instance.data, 0);
      if (instance?.properties && instance.properties !== instance.data) visit(instance.properties, 0);
    }
  }

  return { sidToUid, sidToNn, knownSids, aliasToUids };
}

function patchRenderedWxmlIds(wxml, repairedScopes) {
  if (typeof wxml !== 'string' || !repairedScopes || repairedScopes.size === 0) return wxml;
  return wxml.replace(/<([A-Za-z][A-Za-z0-9:_-]*)(\s[^>]*?)>/g, (full, tagName, attrsStr) => {
    if (!attrsStr.includes('data-sim-component=')) return full;
    const scopeMatch = /(?:^|\s)data-sim-scope="([^"]+)"/.exec(attrsStr);
    if (!scopeMatch) return full;
    const scopeId = scopeMatch[1];
    if (!repairedScopes.has(scopeId)) return full;
    const escapedId = escapeAttrValue(repairedScopes.get(scopeId));
    if (/(?:^|\s)id="[^"]*"/.test(attrsStr)) {
      return `<${tagName}${attrsStr.replace(/(^|\s)id="[^"]*"/, `$1id="${escapedId}"`)}>`;
    }
    return `<${tagName} id="${escapedId}"${attrsStr}>`;
  });
}

/**
 * Runtime mount/render-time mapper that projects Taro hydrated `uid` / `sid` identities
 * directly onto `@mpcore/simulator`'s `componentScope.id`, `componentScope.hostId`,
 * `hostNode.attribs.id`, and rendered DOM tree (`rendered.root` / `rendered.wxml`).
 *
 * Works regardless of Taro 3.5.7 / 3.6 / 4.x `base.wxml` template syntax (duplicate `id`,
 * missing `data-sid`, compressed `i.p0` prop alias, WXS helper expressions, or dynamic
 * post-mount `setData` updates). Never overwrites an explicit non-sid `id`.
 */
export function syncTaroComponentHostIds(session, rendered = null) {
  if (!session?.componentScopes || session.componentScopes.size === 0) return null;
  let hasComponentScope = false;
  for (const scopeId of session.componentScopes.keys()) {
    if (scopeId.includes('/')) {
      hasComponentScope = true;
      break;
    }
  }
  if (!hasComponentScope) return null;
  const { sidToUid, sidToNn, knownSids, aliasToUids } = collectTaroNodeIdentityMaps(session);
  if (sidToUid.size === 0 && knownSids.size === 0 && aliasToUids.size === 0) return null;

  const isDirectLoopKeyForAlias = (scopeId, match, alias) => {
    const tail = scopeId.slice(match.index + match[0].length);
    const segments = tail.split('/').filter(Boolean);
    if (segments.length === 0 || segments[segments.length - 1] !== alias) return false;
    return segments.slice(0, -1).every((seg) => /^template-/.test(seg) || /^node-\d+$/.test(seg));
  };

  const unmappedScopesByAlias = new Map();
  for (const [scopeId, scope] of session.componentScopes.entries()) {
    if (!scopeId.includes('/') || !scope?.alias) continue;
    const curId = typeof scope.id === 'string' ? scope.id.trim() : '';
    if (!curId || curId.startsWith('{{') || sidToUid.has(curId) || curId === scope.__taroMappedId) {
      unmappedScopesByAlias.set(scope.alias, (unmappedScopesByAlias.get(scope.alias) ?? 0) + 1);
    }
  }

  const repairedScopes = new Map();

  for (const [scopeId, scope] of session.componentScopes.entries()) {
    if (!scopeId.includes('/') || !scope) continue;
    const curId = typeof scope.id === 'string' ? scope.id.trim() : '';

    let sid = null;
    const attrSid = typeof scope.hostNode?.attribs?.['data-sid'] === 'string' ? scope.hostNode.attribs['data-sid'].trim() : '';
    const dataSid = typeof scope.dataset?.sid === 'string' ? scope.dataset.sid.trim() : '';
    if (attrSid && (knownSids.has(attrSid) || sidToUid.has(attrSid))) {
      sid = attrSid;
    } else if (dataSid && (knownSids.has(dataSid) || sidToUid.has(dataSid))) {
      sid = dataSid;
    } else if (curId && sidToUid.has(curId)) {
      sid = curId;
    } else if (scope.alias) {
      const keyMatches = [...scopeId.matchAll(/:key-([^/]+)/g)];
      for (let k = keyMatches.length - 1; k >= 0; k -= 1) {
        const m = keyMatches[k];
        const candidate = m[1];
        if (!knownSids.has(candidate) && !sidToUid.has(candidate)) continue;
        if (!isDirectLoopKeyForAlias(scopeId, m, scope.alias)) continue;
        const nn = sidToNn.get(candidate);
        if (nn && !/^\d+$/.test(nn) && nn !== scope.alias) continue;
        sid = candidate;
        break;
      }
    }

    let resolvedId = null;
    if (sid && sidToUid.has(sid)) {
      resolvedId = sidToUid.get(sid);
    } else if (!curId && sid && knownSids.has(sid)) {
      resolvedId = sid;
    } else if ((!curId || curId === scope.__taroMappedId) && scope.alias) {
      const uids = aliasToUids.get(scope.alias);
      if (uids && uids.size === 1 && unmappedScopesByAlias.get(scope.alias) === 1) {
        resolvedId = [...uids][0];
      }
    }

    const canUpdate = !curId || curId === sid || curId.startsWith('{{') || (scope.__taroMappedId && curId === scope.__taroMappedId);
    if (resolvedId && canUpdate && curId !== resolvedId) {
      scope.id = resolvedId;
      scope.hostId = resolvedId;
      scope.__taroMappedId = resolvedId;
      if (scope.hostNode?.attribs) {
        scope.hostNode.attribs.id = resolvedId;
      }
      repairedScopes.set(scopeId, resolvedId);
    }
  }

  if (repairedScopes.size > 0 && rendered?.root) {
    const syncDomNode = (node) => {
      if (!node || typeof node !== 'object') return;
      if (node.type === 'tag' && node.attribs) {
        const sc = node.attribs['data-sim-scope'];
        if (sc && node.attribs['data-sim-component'] && repairedScopes.has(sc)) {
          const newId = repairedScopes.get(sc);
          const existing = typeof node.attribs.id === 'string' ? node.attribs.id.trim() : '';
          if (!existing || existing.startsWith('{{') || knownSids.has(existing)) {
            node.attribs.id = newId;
          }
        }
      }
      if (Array.isArray(node.children)) {
        for (const ch of node.children) syncDomNode(ch);
      }
    };
    syncDomNode(rendered.root);

    if (typeof rendered.__invalidateWxml === 'function') {
      rendered.__invalidateWxml();
    } else if (typeof rendered.wxml === 'string') {
      rendered.wxml = patchRenderedWxmlIds(rendered.wxml, repairedScopes);
    }
  }

  return repairedScopes;
}

function escapeDomText(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeDomAttr(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function serializeRenderedDomNode(node) {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') return escapeDomText(node.data ?? '');
  if (node.type === 'root') return (node.children ?? []).map(serializeRenderedDomNode).join('');
  const tagName = node.name ?? '';
  if (!tagName) return (node.children ?? []).map(serializeRenderedDomNode).join('');
  const attrs = Object.entries(node.attribs ?? {})
    .map(([key, value]) => ` ${key}="${escapeDomAttr(value)}"`)
    .join('');
  return `<${tagName}${attrs}>${(node.children ?? []).map(serializeRenderedDomNode).join('')}</${tagName}>`;
}

/**
 * Post-processes `@mpcore/simulator`'s rendered DOM tree for UniApp Vue 3 / Vue 2 fidelity:
 *  1) Resolves dynamic tap event bindings (`bindtap="{{k}}"`, `catchtap="{{e}}"`, `bindtap="{{item.e}}"`)
 *     using the scope-evaluated `data-mp-tap-handler` attribute so `tap()` / `dispatchNativeNodeEvent()`
 *     dispatches to the exact compiled handler method, then removes the helper attribute.
 *  2) Normalizes any runtime-dynamic array `class` attributes that serialized with commas (`"a,b,"`)
 *     into clean space-separated CSS class lists and keeps `componentScopes.classList` in sync.
 */
export function normalizeUniAppRenderedTree(session, rendered) {
  if (!rendered?.root) return false;
  let mutated = false;
  const tapAttrNames = [
    'bindtap',
    'bind:tap',
    'catchtap',
    'catch:tap',
    'mut-bind:tap',
    'mut-bindtap',
    'capture-bind:tap',
    'capture-catch:tap',
    'capture-bindtap',
    'capture-catchtap'
  ];

  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'tag' && node.attribs) {
      const dynEventHelperKeys = Object.keys(node.attribs).filter(
        (k) => k.startsWith('data-mp-ev-') || k === 'data-mp-tap-handler'
      );
      if (dynEventHelperKeys.length > 0) {
        const sc = node.attribs['data-sim-scope'];
        const hostScopeObj =
          sc && node.attribs['data-sim-component'] && session?.componentScopes instanceof Map
            ? session.componentScopes.get(sc)
            : null;
        for (const helperKey of dynEventHelperKeys) {
          const resolved = String(node.attribs[helperKey] ?? '').trim();
          delete node.attribs[helperKey];
          if (node.dataset) {
            const camelDatasetKey = helperKey
              .slice(5)
              .replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
            if (Object.prototype.hasOwnProperty.call(node.dataset, camelDatasetKey)) {
              delete node.dataset[camelDatasetKey];
            }
          }
          if (hostScopeObj?.hostNode?.attribs && helperKey in hostScopeObj.hostNode.attribs) {
            delete hostScopeObj.hostNode.attribs[helperKey];
          }
          if (helperKey === 'data-mp-tap-handler') {
            for (const attr of tapAttrNames) {
              if (typeof node.attribs[attr] === 'string' && node.attribs[attr].includes('{{')) {
                if (resolved) {
                  node.attribs[attr] = resolved;
                  if (hostScopeObj?.hostNode?.attribs && attr in hostScopeObj.hostNode.attribs) {
                    hostScopeObj.hostNode.attribs[attr] = resolved;
                  }
                } else {
                  delete node.attribs[attr];
                  if (hostScopeObj?.hostNode?.attribs && attr in hostScopeObj.hostNode.attribs) {
                    delete hostScopeObj.hostNode.attribs[attr];
                  }
                }
              }
            }
          } else {
            const targetAttr = helperKey.slice('data-mp-ev-'.length).replace(/__/g, ':');
            if (resolved) {
              node.attribs[targetAttr] = resolved;
              if (hostScopeObj?.hostNode?.attribs && targetAttr in hostScopeObj.hostNode.attribs) {
                hostScopeObj.hostNode.attribs[targetAttr] = resolved;
              }
            } else {
              // Empty dynamic event binding (e.g. `catchtap="{{locked ? 'noop' : ''}}"`) is a no-op
              // in WeChat and must be deleted without clobbering sibling event attrs on the same tag.
              delete node.attribs[targetAttr];
              if (hostScopeObj?.hostNode?.attribs && targetAttr in hostScopeObj.hostNode.attribs) {
                delete hostScopeObj.hostNode.attribs[targetAttr];
              }
            }
          }
        }
        // Reconcile `data-sim-tap` from any remaining resolved tap binding on this tag
        let resolvedTap = '';
        for (const attr of tapAttrNames) {
          const v = typeof node.attribs[attr] === 'string' ? node.attribs[attr].trim() : '';
          if (v && !v.includes('{{')) {
            resolvedTap = v;
            break;
          }
        }
        const curTap = String(node.attribs['data-sim-tap'] ?? '');
        if (resolvedTap && (!curTap || curTap.includes('{{'))) {
          node.attribs['data-sim-tap'] = resolvedTap;
        } else if (!resolvedTap && (curTap.includes('{{') || curTap === '')) {
          delete node.attribs['data-sim-tap'];
        }
        mutated = true;
      }

      if (typeof node.attribs.class === 'string' && node.attribs.class.includes(',')) {
        const normalized = node.attribs.class
          .split(/[,\s]+/)
          .map((tok) => tok.trim())
          .filter((tok) => tok && tok !== 'false' && tok !== 'null' && tok !== 'undefined')
          .join(' ');
        if (normalized !== node.attribs.class) {
          node.attribs.class = normalized;
          const sc = node.attribs['data-sim-scope'];
          if (sc && node.attribs['data-sim-component'] && session?.componentScopes instanceof Map) {
            const scopeObj = session.componentScopes.get(sc);
            if (scopeObj) {
              scopeObj.classList = normalized ? normalized.split(/\s+/) : [];
            }
          }
          mutated = true;
        }
      }
    }
    if (Array.isArray(node.children)) {
      for (const ch of node.children) walk(ch);
    }
  };

  walk(rendered.root);
  if (mutated) {
    if (typeof rendered.__invalidateWxml === 'function') {
      rendered.__invalidateWxml();
    } else if (typeof rendered.wxml === 'string') {
      rendered.wxml = serializeRenderedDomNode(rendered.root);
    }
  }
  return mutated;
}

/**
 * Installs WeChat AppService VM-level globals expected by UniApp Vue 3 / Vue 2 compiled runtimes
 * BEFORE app.js / common/vendor.js execute:
 *  - `global = globalThis` (UniApp runs `wx.createApp = global.createApp = ...` & `global.webpackJsonp`)
 *  - `Component()`-as-`Page` fallback methods (`triggerEvent`, `groupSetData`) so UniApp Vue 3's
 *    `created()` triggerEvent wrapper & `attached()` `initRelation` never crash on PageInstance.
 */
export function installUniAppVmGlobalsShim(session, { onComponentLifecycle = null } = {}) {
  if (!session?.moduleLoader || typeof session.moduleLoader.evaluate !== 'function') return;
  if (!Array.isArray(session.__mpSetDataLog)) {
    session.__mpSetDataLog = [];
  }
  try {
    session.moduleLoader.evaluate(
      `function(onSetData, onComponentHook) {
        globalThis.__mpRecordSetData = onSetData;
        globalThis.__mpOnComponentHook = onComponentHook;
        if (globalThis.__mpRuntimeVmGlobalsPatched) return;
        globalThis.__mpRuntimeVmGlobalsPatched = true;
        if (typeof global === 'undefined') {
          globalThis.global = globalThis;
        }
        const ensureCommonInstanceMethods = function(inst) {
          if (!inst || typeof inst !== 'object') return;
          try {
            if (typeof globalThis.__mpOnComponentHook === 'function') {
              globalThis.__mpOnComponentHook(inst);
            }
          } catch {
            // never block lifecycle hooks on host shim error
          }
          if (typeof inst.setData === 'function' && !inst.__mpSetDataWrapped) {
            const origSetData = inst.setData;
            inst.__mpSetDataWrapped = true;
            inst.setData = function(patch, cb) {
              try {
                if (typeof globalThis.__mpRecordSetData === 'function' && patch && typeof patch === 'object') {
                  globalThis.__mpRecordSetData(inst.route || inst.is || '', patch);
                }
              } catch {
                // never block setData on telemetry error
              }
              return origSetData.call(this, patch, cb);
            };
          }
          if (typeof inst.triggerEvent !== 'function') {
            inst.triggerEvent = function() {};
          }
          if (typeof inst.groupSetData !== 'function') {
            inst.groupSetData = function(cb) {
              if (typeof cb === 'function') cb();
            };
          }
          if (typeof inst.applyAnimatedStyle !== 'function') {
            inst.applyAnimatedStyle = function(_selector, updater, _options, callback) {
              try {
                if (typeof updater === 'function') updater();
              } catch {
                // ignore worklet updater error in headless fallback
              }
              if (typeof callback === 'function') callback();
            };
          }
          if (typeof inst.clearAnimatedStyle !== 'function') {
            inst.clearAnimatedStyle = function(_selector, _attrs, callback) {
              if (typeof callback === 'function') callback();
            };
          }
          if (typeof inst.createIntersectionObserver !== 'function') {
            inst.createIntersectionObserver = function() {
              const obs = {
                relativeTo() { return obs; },
                relativeToViewport() { return obs; },
                observe(_sel, cb) {
                  if (typeof cb === 'function') {
                    queueMicrotask(() => {
                      cb({
                        intersectionRatio: 1,
                        intersectionRect: { left: 0, top: 0, right: 375, bottom: 44, width: 375, height: 44 },
                        boundingClientRect: { left: 0, top: 0, right: 375, bottom: 44, width: 375, height: 44 },
                        relativeRect: { left: 0, top: 0, right: 375, bottom: 812 },
                        time: Date.now()
                      });
                    });
                  }
                },
                disconnect() {}
              };
              return obs;
            };
          }
        };
        const wrapHook = function(fn) {
          return function() {
            ensureCommonInstanceMethods(this);
            return typeof fn === 'function' ? fn.apply(this, arguments) : undefined;
          };
        };
        if (typeof globalThis.Component === 'function') {
          const origComponent = globalThis.Component;
          globalThis.Component = function(def) {
            if (def && typeof def === 'object') {
              if (def.lifetimes && typeof def.lifetimes === 'object') {
                if (typeof def.lifetimes.created === 'function') {
                  def.lifetimes.created = wrapHook(def.lifetimes.created);
                } else if (typeof def.created === 'function') {
                  def.created = wrapHook(def.created);
                } else {
                  def.lifetimes.created = wrapHook(null);
                }
                if (typeof def.lifetimes.attached === 'function') {
                  def.lifetimes.attached = wrapHook(def.lifetimes.attached);
                }
              } else {
                def.created = wrapHook(def.created);
                if (typeof def.attached === 'function') {
                  def.attached = wrapHook(def.attached);
                }
              }
              const pageCreated = (def.lifetimes && typeof def.lifetimes.created === 'function') ? def.lifetimes.created : def.created;
              const pageAttached = (def.lifetimes && typeof def.lifetimes.attached === 'function') ? def.lifetimes.attached : def.attached;
              def.__mpComponentPageMeta = { created: pageCreated, attached: pageAttached };
            }
            return origComponent(def);
          };
        }
        if (typeof globalThis.Page === 'function') {
          const origPage = globalThis.Page;
          globalThis.Page = function(def) {
            if (def && typeof def === 'object') {
              def.onLoad = wrapHook(def.onLoad);
            }
            return origPage(def);
          };
        }
      }`,
      [
        (route, patch) => {
          if (session.__mpSetDataLog.length >= 2000) return;
          let bytes = 0;
          const keys = Object.keys(patch).slice(0, 20);
          const keyBytes = {};
          try {
            bytes = Buffer.byteLength(JSON.stringify(patch), 'utf8');
            for (const k of keys) {
              try {
                keyBytes[k] = Buffer.byteLength(JSON.stringify(patch[k]), 'utf8');
              } catch {
                keyBytes[k] = 0;
              }
            }
          } catch {
            bytes = 0;
          }
          session.__mpSetDataLog.push({
            at: Date.now(),
            route: String(route || session.currentPageInstance?.route || ''),
            keys,
            keyCount: Object.keys(patch).length,
            bytes,
            keyBytes
          });
        },
        (inst) => {
          onComponentLifecycle?.(inst);
        }
      ]
    );
  } catch {
    // ignore if moduleLoader evaluator is unavailable
  }
}
