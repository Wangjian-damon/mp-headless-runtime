/**
 * WeChat Mini Program Cross-Component Event & `triggerEvent` Fidelity Shim (`src/core/shims/event-fidelity-shim.mjs`).
 *
 * Bridges remaining `@mpcore/simulator@1.3.7` event semantics gaps cleanly in memory (zero `node_modules` patches):
 *  1. Strips empty/whitespace-only event bindings (`catchtap=""`, `catch:tap=""`, dynamic `catchtap="{{...}}"` -> `""`)
 *     so they never silently abort tap bubbling across nested components (`parser` -> `trees` -> `custom-select`).
 *  2. Full WeChat event binding support: `capture-bind`, `capture-catch`, `mut-bind`, `bind`, `catch`,
 *     hyphenated legacy bindings (`bindcustom-tap`), case-insensitive fallback (`bindcustomtap` <-> `customTap`),
 *     and WeChat's missing-method `catchtap="true"` / `catchtap="noop"` stop-propagation idiom.
 *  3. Collects `mark:*` / `mark-*` attributes along the ancestor chain onto `event.mark` (inner overrides outer).
 *  4. Enhances component `triggerEvent` to bubble cleanly across arbitrary recursive component boundaries using
 *     the live rendered tree + `componentScopes`, ensuring `timeStamp`, non-undefined `detail`, and render epoch sync.
 *  5. Aligns `componentInstance.selectOwnerComponent()` with real WeChat (returns owning `Page` for page-owned components).
 */

const INSTANCE_FIDELITY_PATCHED = Symbol.for('mp-headless-runtime.componentEventFidelity.v143');
const SESSION_EVENT_FIDELITY_PATCHED = Symbol.for('mp-headless-runtime.sessionEventFidelity.v143');

const EVENT_PREFIXES = [
  { prefix: 'capture-bind:', phase: 'capture', stopAfter: false, mut: false, colon: true, priority: 0 },
  { prefix: 'capture-catch:', phase: 'capture', stopAfter: true, mut: false, colon: true, priority: 0 },
  { prefix: 'capture-bind', phase: 'capture', stopAfter: false, mut: false, colon: false, priority: 1 },
  { prefix: 'capture-catch', phase: 'capture', stopAfter: true, mut: false, colon: false, priority: 1 },
  { prefix: 'mut-bind:', phase: 'bubble', stopAfter: false, mut: true, colon: true, priority: 0 },
  { prefix: 'mut-bind', phase: 'bubble', stopAfter: false, mut: true, colon: false, priority: 1 },
  { prefix: 'bind:', phase: 'bubble', stopAfter: false, mut: false, colon: true, priority: 0 },
  { prefix: 'catch:', phase: 'bubble', stopAfter: true, mut: false, colon: true, priority: 0 },
  { prefix: 'bind', phase: 'bubble', stopAfter: false, mut: false, colon: false, priority: 1 },
  { prefix: 'catch', phase: 'bubble', stopAfter: true, mut: false, colon: false, priority: 1 }
];

const EVENT_NAME_COLON_RE = /^[A-Za-z0-9_.:-]+$/;
const EVENT_NAME_LEGACY_RE = /^[A-Za-z0-9_-]+$/;
const DATASET_NAME_RE = /-([a-z])/g;
const LEADING_MARK_PREFIX_RE = /^mark[:\-]?/;
const MARK_NAME_RE = /[:\-]([a-z])/g;

function stripLeadingSlash(route) {
  return String(route || '').replace(/^\/+/, '');
}

function pageScopeIdOf(page) {
  return page ? `page:${stripLeadingSlash(page.route)}` : null;
}

export function parseWechatEventAttr(attributeName, rawMethod) {
  if (typeof attributeName !== 'string' || !attributeName) return null;
  const def = EVENT_PREFIXES.find((item) => attributeName.startsWith(item.prefix));
  if (!def) return null;
  const eventName = attributeName.slice(def.prefix.length);
  if (!eventName) return null;
  if (def.colon ? !EVENT_NAME_COLON_RE.test(eventName) : !EVENT_NAME_LEGACY_RE.test(eventName)) {
    return null;
  }
  const method = typeof rawMethod === 'string' ? rawMethod.trim() : '';
  return {
    eventName,
    method,
    phase: def.phase,
    stopAfter: def.stopAfter,
    mut: def.mut,
    colon: def.colon,
    priority: def.priority
  };
}

/**
 * Resolves capture, regular bubble, and mut-bind bubble bindings for `eventName` on an element's attributes.
 * Exact event-name case match always takes priority over case-insensitive fallback (e.g. Taro's lowercased
 * `bindcustomtap="eh"` receiving `triggerEvent('customTap')`). Empty methods are treated as no-op bindings.
 */
export function resolveWechatEventPhases(attributes, eventName) {
  if (!attributes || typeof attributes !== 'object' || !eventName) return null;
  const targetLower = String(eventName).toLowerCase();
  let capture = null;
  let captureRank = -1;
  let bubble = null;
  let bubbleRank = -1;
  let mutBubble = null;
  let mutRank = -1;

  for (const [attrName, rawVal] of Object.entries(attributes)) {
    const parsed = parseWechatEventAttr(attrName, rawVal);
    if (!parsed || !parsed.method || parsed.method.includes('{{')) continue;
    const isExact = parsed.eventName === eventName;
    if (!isExact && parsed.eventName.toLowerCase() !== targetLower) continue;
    const rank = (isExact ? 10 : 0) + parsed.priority;

    if (parsed.phase === 'capture') {
      if (rank >= captureRank) {
        captureRank = rank;
        capture = parsed;
      }
    } else if (parsed.mut) {
      if (rank >= mutRank) {
        mutRank = rank;
        mutBubble = parsed;
      }
    } else {
      if (rank >= bubbleRank) {
        bubbleRank = rank;
        bubble = parsed;
      }
    }
  }

  if (!capture && !bubble && !mutBubble) return null;
  return { capture, bubble, mutBubble };
}

function collectNodeDataset(node) {
  if (!node || typeof node !== 'object') return {};
  if (node.dataset && typeof node.dataset === 'object') {
    return { ...node.dataset };
  }
  const dataset = {};
  for (const [key, value] of Object.entries(node.attribs ?? {})) {
    if (!key.startsWith('data-') || key.startsWith('data-sim-')) continue;
    const camel = key.slice(5).replace(DATASET_NAME_RE, (_, ch) => ch.toUpperCase());
    dataset[camel] = value;
  }
  return dataset;
}

function collectMarkFromAttribs(attribs, out) {
  if (!attribs || typeof attribs !== 'object') return false;
  let found = false;
  for (const [key, value] of Object.entries(attribs)) {
    if (!(key.startsWith('mark:') || key.startsWith('mark-'))) continue;
    const markKey = key
      .replace(LEADING_MARK_PREFIX_RE, '')
      .replace(MARK_NAME_RE, (_, ch) => ch.toUpperCase());
    if (markKey) {
      out[markKey] = value;
      found = true;
    }
  }
  return found;
}

function collectAncestorMarks(session, chainFromTargetToRoot) {
  const mark = {};
  let hasAny = false;
  for (let i = chainFromTargetToRoot.length - 1; i >= 0; i -= 1) {
    const cur = chainFromTargetToRoot[i];
    if (!cur?.attribs) continue;
    if (cur.attribs['data-sim-component'] && session?.componentScopes instanceof Map) {
      const scopeObj = session.componentScopes.get(cur.attribs['data-sim-scope']);
      if (scopeObj?.hostNode?.attribs && collectMarkFromAttribs(scopeObj.hostNode.attribs, mark)) {
        hasAny = true;
      }
    }
    if (collectMarkFromAttribs(cur.attribs, mark)) {
      hasAny = true;
    }
  }
  return hasAny ? mark : undefined;
}

function resolveScopeMethodOptional(session, currentPage, scopeId, methodName) {
  if (!methodName) return null;
  const pageScopeId = pageScopeIdOf(currentPage);
  if (!scopeId || scopeId === pageScopeId) {
    const method = currentPage?.[methodName];
    if (typeof method !== 'function') return null;
    return (event) => method.call(currentPage, event);
  }
  const instance = session.componentCache?.get(scopeId);
  if (!instance) return null;
  const method = instance[methodName];
  if (typeof method !== 'function') return null;
  return (event) => {
    const prevInteraction = instance.__lastInteractionEvent__;
    instance.__lastInteractionEvent__ = {
      currentTarget: event?.currentTarget,
      mark: event?.mark,
      target: event?.target
    };
    try {
      return method.call(instance, event);
    } finally {
      instance.__lastInteractionEvent__ = prevInteraction;
    }
  };
}

function findNodeBySimKey(renderedOrRoot, key, session = null) {
  if (!renderedOrRoot || !key) return null;
  const resolvedKey = typeof session?.__toFullSimNodeId === 'function' ? session.__toFullSimNodeId(key) : key;
  if (renderedOrRoot.__nodeById instanceof Map) {
    const fastHit = renderedOrRoot.__nodeById.get(resolvedKey) ?? renderedOrRoot.__nodeById.get(key);
    if (fastHit) return fastHit;
  }
  const root = renderedOrRoot.root ?? renderedOrRoot;
  if (!root || typeof root !== 'object') return null;
  const stack = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    const nid = cur.attribs?.['data-sim-node'];
    if (nid === resolvedKey || nid === key) return cur;
    if (Array.isArray(cur.children)) {
      for (let i = cur.children.length - 1; i >= 0; i -= 1) {
        stack.push(cur.children[i]);
      }
    }
  }
  return null;
}

function sanitizeEmptyEventAttrsOnAttribs(attribs) {
  if (!attribs || typeof attribs !== 'object') return false;
  let mutated = false;
  for (const [key, val] of Object.entries(attribs)) {
    const parsed = parseWechatEventAttr(key, val);
    if (parsed && !parsed.method) {
      delete attribs[key];
      mutated = true;
    }
  }
  return mutated;
}

function sanitizeScopeEventMap(map) {
  if (!(map instanceof Map)) return;
  for (const [evName, binding] of [...map.entries()]) {
    if (!binding || typeof binding.method !== 'string' || !binding.method.trim()) {
      map.delete(evName);
    }
  }
}

function resolveInstanceScopeId(session, instance) {
  const mapped = session.__mpScopeByInstance?.get(instance);
  if (mapped && session.componentCache?.get(mapped) === instance) {
    return mapped;
  }
  if (session.componentCache instanceof Map) {
    for (const [scopeId, inst] of session.componentCache.entries()) {
      if (inst === instance) {
        session.__mpScopeByInstance?.set(instance, scopeId);
        return scopeId;
      }
    }
  }
  return null;
}

function dispatchComponentTriggerEvent(session, instance, origTriggerEvent, eventName, detail, triggerOptions) {
  const normalizedName = typeof eventName === 'string' ? eventName.trim() : '';
  const normalizedDetail = detail === undefined ? {} : detail;
  if (!normalizedName) {
    return origTriggerEvent.call(instance, eventName, normalizedDetail, triggerOptions);
  }

  const currentPage = session.currentPageInstance;
  const scopeId = resolveInstanceScopeId(session, instance);
  const originScope = scopeId ? session.componentScopes?.get(scopeId) : null;
  const originRoot = scopeId ? session.__mpComponentRootByScope?.get(scopeId) : null;

  if (!currentPage || !originScope) {
    return origTriggerEvent.call(instance, normalizedName, normalizedDetail, triggerOptions);
  }

  const pageScopeId = pageScopeIdOf(currentPage);
  const bubbles = Boolean(triggerOptions?.bubbles);
  const capturePhase = Boolean(triggerOptions?.capturePhase);
  const composed = Boolean(triggerOptions?.composed);
  const originHost = originScope.hostNode || originRoot;
  const originListenerScopeId = originScope.listenerScopeId || pageScopeId;
  const target = {
    dataset: originScope.dataset ? { ...originScope.dataset } : collectNodeDataset(originHost),
    id: originHost.attribs?.id ?? originScope.hostId ?? ''
  };
  const mark = instance.__lastInteractionEvent__?.mark;
  const listeners = [];

  // 1. Origin component host bindings (owned by originScope.listenerScopeId)
  const originPhases = resolveWechatEventPhases(originHost.attribs, normalizedName);
  if (originPhases) {
    listeners.push({
      scopeId: originListenerScopeId,
      phases: originPhases,
      currentTarget: target,
      origin: true
    });
  }

  // 2. Walk ancestors in the live rendered tree when bubbles or capturePhase is enabled
  if (bubbles || capturePhase) {
    const originScopePrefix = originListenerScopeId
      ? (originListenerScopeId.endsWith('/') ? originListenerScopeId : `${originListenerScopeId}/`)
      : null;
    const isInsideOriginScope = (candidateScope) =>
      candidateScope === originListenerScopeId ||
      Boolean(originScopePrefix && typeof candidateScope === 'string' && candidateScope.startsWith(originScopePrefix));

    let cur = originRoot?.parent || originScope.hostNode?.parent || null;
    while (cur) {
      const attrs = cur.attribs;
      if (attrs?.['data-sim-component']) {
        const compScopeId = attrs['data-sim-scope'];
        const compScope = compScopeId ? session.componentScopes?.get(compScopeId) : null;
        if (compScope) {
          const listenerScope = compScope.listenerScopeId || pageScopeId;
          if (!composed && listenerScope !== originListenerScopeId) {
            if (isInsideOriginScope(listenerScope)) {
              cur = cur.parent;
              continue;
            }
            break;
          }
          const hostNode = compScope.hostNode || cur;
          const phases = resolveWechatEventPhases(hostNode.attribs, normalizedName);
          if (phases) {
            listeners.push({
              scopeId: listenerScope,
              phases,
              currentTarget: {
                dataset: collectNodeDataset(hostNode),
                id: hostNode.attribs?.id ?? compScope.hostId ?? ''
              },
              origin: false
            });
          }
        }
      } else if (attrs) {
        const nodeScopeId = attrs['data-sim-scope'] || pageScopeId;
        if (!composed && nodeScopeId !== originListenerScopeId) {
          if (isInsideOriginScope(nodeScopeId)) {
            cur = cur.parent;
            continue;
          }
          break;
        }
        const phases = resolveWechatEventPhases(attrs, normalizedName);
        if (phases) {
          listeners.push({
            scopeId: nodeScopeId,
            phases,
            currentTarget: {
              dataset: collectNodeDataset(cur),
              id: attrs.id ?? ''
            },
            origin: false
          });
        }
      }
      cur = cur.parent;
    }
  }

  const queue = [];
  let stopped = false;

  if (capturePhase) {
    for (let idx = listeners.length - 1; idx >= 0; idx -= 1) {
      const listener = listeners[idx];
      const cap = listener.phases.capture;
      if (cap) {
        queue.push({ scopeId: listener.scopeId, method: cap.method, currentTarget: listener.currentTarget });
        if (cap.stopAfter) {
          stopped = true;
          break;
        }
      }
    }
  }

  if (!stopped) {
    let mutFired = false;
    for (const listener of listeners) {
      if (!bubbles && !listener.origin) continue;
      if (listener.phases.mutBubble && !mutFired) {
        queue.push({
          scopeId: listener.scopeId,
          method: listener.phases.mutBubble.method,
          currentTarget: listener.currentTarget
        });
        mutFired = true;
      }
      const bub = listener.phases.bubble;
      if (bub) {
        queue.push({ scopeId: listener.scopeId, method: bub.method, currentTarget: listener.currentTarget });
        if (bub.stopAfter) break;
      }
    }
  }

  const timeStamp = Date.now();
  for (const item of queue) {
    const call = resolveScopeMethodOptional(session, currentPage, item.scopeId, item.method);
    if (call) {
      call({
        bubbles,
        capturePhase,
        composed,
        currentTarget: item.currentTarget,
        detail: normalizedDetail,
        mark,
        target,
        timeStamp,
        type: normalizedName
      });
    }
  }
}

export function patchComponentInstanceFidelity(session, instance) {
  if (!instance || typeof instance !== 'object' || instance[INSTANCE_FIDELITY_PATCHED]) return;

  if (typeof instance.triggerEvent === 'function') {
    const origTriggerEvent = instance.triggerEvent;
    instance.triggerEvent = function fidelityTriggerEvent(eventName, detail, triggerOptions) {
      return dispatchComponentTriggerEvent(session, this, origTriggerEvent, eventName, detail, triggerOptions);
    };
  }

  if (typeof instance.selectOwnerComponent === 'function') {
    const origSelectOwnerComponent = instance.selectOwnerComponent;
    instance.selectOwnerComponent = function fidelitySelectOwnerComponent() {
      const owner = origSelectOwnerComponent.call(this);
      if (owner) return owner;
      const scopeId = resolveInstanceScopeId(session, this);
      const scopeObj = scopeId ? session.componentScopes?.get(scopeId) : null;
      const currentPage = session.currentPageInstance;
      const pageScopeId = pageScopeIdOf(currentPage);
      if (
        currentPage &&
        (!scopeObj?.ownerScopeId || scopeObj.ownerScopeId === pageScopeId) &&
        (!scopeObj?.listenerScopeId || scopeObj.listenerScopeId === pageScopeId)
      ) {
        return currentPage;
      }
      return null;
    };
  }

  Object.defineProperty(instance, INSTANCE_FIDELITY_PATCHED, { value: true });
}

/**
 * Called after each `session.renderCurrentPage()` to:
 *  - Index live `scopeId -> renderedComponentRoot` and `instance -> scopeId` maps
 *  - Remove empty event attributes (`catchtap=""` / `bindtap=""`) from rendered DOM & component hosts
 *  - Patch newly instantiated components in `session.componentCache` with cross-component `triggerEvent`
 *    and `selectOwnerComponent()` fidelity.
 */
export function syncSessionEventFidelity(session, rendered) {
  if (!session) return;
  if (!session.__mpScopeByInstance) {
    session.__mpScopeByInstance = new WeakMap();
  }
  const compRootMap = new Map();
  session.__mpComponentRootByScope = compRootMap;
  session.__mpLastRenderedRoot = rendered?.root ?? null;

  if (rendered?.root) {
    const stack = [rendered.root];
    while (stack.length > 0) {
      const cur = stack.pop();
      if (!cur || typeof cur !== 'object') continue;
      if (cur.type === 'tag' && cur.attribs) {
        sanitizeEmptyEventAttrsOnAttribs(cur.attribs);
        if (cur.attribs['data-sim-component'] && cur.attribs['data-sim-scope']) {
          compRootMap.set(cur.attribs['data-sim-scope'], cur);
        }
      }
      if (Array.isArray(cur.children)) {
        for (let i = cur.children.length - 1; i >= 0; i -= 1) {
          stack.push(cur.children[i]);
        }
      }
    }
  }

  if (session.componentScopes instanceof Map) {
    for (const scope of session.componentScopes.values()) {
      if (!scope) continue;
      if (scope.hostNode?.attribs) {
        sanitizeEmptyEventAttrsOnAttribs(scope.hostNode.attribs);
      }
      sanitizeScopeEventMap(scope.eventBindings);
      sanitizeScopeEventMap(scope.captureEventBindings);
    }
  }

  if (session.componentCache instanceof Map) {
    for (const [scopeId, instance] of session.componentCache.entries()) {
      if (!instance) continue;
      session.__mpScopeByInstance.set(instance, scopeId);
      patchComponentInstanceFidelity(session, instance);
    }
  }
}

function isDisabledButtonNode(node) {
  if (!node || node.name !== 'button') return false;
  const attrs = node.attribs;
  if (!attrs || !Object.hasOwn(attrs, 'disabled')) return false;
  const val = attrs.disabled;
  return val !== 'false' && val !== '0' && val !== false;
}

const BUBBLING_NATIVE_EVENTS = new Set([
  'tap',
  'longpress',
  'longtap',
  'touchstart',
  'touchmove',
  'touchend',
  'touchcancel'
]);

function inspectEventAncestorChain(session, currentPage, chainFromTargetToRoot, eventName) {
  const pageScopeId = pageScopeIdOf(currentPage);
  let needsEnhanced = false;
  const entries = [];

  for (const cur of chainFromTargetToRoot) {
    const attrs = cur?.attribs;
    if (!attrs) continue;
    if (attrs['data-sim-component'] && session.componentScopes instanceof Map) {
      const compScope = session.componentScopes.get(attrs['data-sim-scope']);
      if (compScope) {
        const hostNode = compScope.hostNode || cur;
        const listenerScopeId = compScope.listenerScopeId || pageScopeId;
        const phases = resolveWechatEventPhases(hostNode.attribs, eventName);
        if (phases) {
          entries.push({ scopeId: listenerScopeId, node: hostNode, chainNode: cur, phases });
          if (session.__mpFastRendererActive) needsEnhanced = true;
          if (phases.capture || phases.mutBubble) needsEnhanced = true;
          if (phases.bubble) {
            if (phases.bubble.eventName !== eventName) needsEnhanced = true;
            if (!resolveScopeMethodOptional(session, currentPage, listenerScopeId, phases.bubble.method)) {
              needsEnhanced = true;
            }
          }
        }
      }
    } else {
      const nodeScopeId = attrs['data-sim-scope'] || pageScopeId;
      const phases = resolveWechatEventPhases(attrs, eventName);
      if (phases) {
        entries.push({ scopeId: nodeScopeId, node: cur, chainNode: cur, phases });
        if (phases.capture || phases.mutBubble) needsEnhanced = true;
        if (phases.bubble) {
          if (phases.bubble.eventName !== eventName) needsEnhanced = true;
          if (!resolveScopeMethodOptional(session, currentPage, nodeScopeId, phases.bubble.method)) {
            needsEnhanced = true;
          }
        }
      }
    }
  }

  return { needsEnhanced, entries };
}

function buildNativeEventPayload(targetNode, originNode, eventName, event, mark) {
  const targetDataset = collectNodeDataset(originNode);
  const currentDataset = targetNode === originNode ? targetDataset : collectNodeDataset(targetNode);
  const isOrigin = targetNode === originNode;
  return {
    ...(event?.touches !== undefined ? { touches: event.touches.map((t) => ({ ...t })) } : {}),
    ...(event?.changedTouches !== undefined ? { changedTouches: event.changedTouches.map((t) => ({ ...t })) } : {}),
    bubbles: true,
    capturePhase: false,
    composed: true,
    currentTarget: {
      dataset: isOrigin ? event?.currentTarget?.dataset ?? event?.dataset ?? currentDataset : currentDataset,
      id: isOrigin ? event?.currentTarget?.id ?? event?.id ?? targetNode.attribs?.id ?? '' : targetNode.attribs?.id ?? ''
    },
    detail: event?.detail !== undefined ? event.detail : {},
    mark,
    target: {
      dataset: event?.target?.dataset ?? event?.dataset ?? targetDataset,
      id: event?.target?.id ?? event?.id ?? originNode.attribs?.id ?? ''
    },
    timeStamp: Date.now(),
    type: eventName
  };
}

function hasFormFieldBehavior(definition, visited = new Set()) {
  if (!definition || typeof definition !== 'object' || visited.has(definition)) return false;
  visited.add(definition);
  const behaviors = definition.behaviors;
  if (!Array.isArray(behaviors)) return false;
  return behaviors.some(
    (b) =>
      b === 'wx://form-field' ||
      b === 'uni://form-field' ||
      (b && typeof b === 'object' && hasFormFieldBehavior(b, visited))
  );
}

function formContainsCustomFormField(formNode, session) {
  if (!formNode || !(session?.componentCache instanceof Map)) return false;
  const stack = [...(formNode.children || [])];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    const scopeId = cur.attribs?.['data-sim-component'] ? cur.attribs?.['data-sim-scope'] : null;
    if (scopeId) {
      const inst = session.componentCache.get(scopeId);
      if (inst && hasFormFieldBehavior(inst.__definition__)) return true;
    }
    if (Array.isArray(cur.children)) {
      for (let i = 0; i < cur.children.length; i += 1) stack.push(cur.children[i]);
    }
  }
  return false;
}

function collectSimpleFormFieldValues(formNode, session = null) {
  const values = {};
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'tag') {
      const attrs = node.attribs || {};
      if (attrs['data-sim-component'] && attrs['data-sim-scope'] && session?.componentCache instanceof Map) {
        const inst = session.componentCache.get(attrs['data-sim-scope']);
        if (inst && hasFormFieldBehavior(inst.__definition__)) {
          const compName = String(attrs.name ?? inst.properties?.name ?? inst.data?.name ?? '').trim();
          if (compName) {
            const compVal =
              inst.data && Object.hasOwn(inst.data, 'value')
                ? inst.data.value
                : inst.properties?.value ?? '';
            values[compName] = compVal;
          }
          return;
        }
      }
      const fieldName = typeof attrs.name === 'string' ? attrs.name.trim() : '';
      if (fieldName) {
        const tag = String(node.name || '').toLowerCase();
        if (tag === 'input' || tag === 'textarea') {
          values[fieldName] = attrs.value ?? '';
        } else if (tag === 'switch') {
          values[fieldName] = attrs.checked === '' || attrs.checked === 'true' || attrs.checked === true;
        } else if (tag === 'slider') {
          values[fieldName] = Number(attrs.value ?? 0);
        } else if (tag === 'picker') {
          values[fieldName] = attrs.value ?? '';
        } else if (tag === 'radio-group') {
          let chosen = '';
          const scanRadio = (n) => {
            if (!n || typeof n !== 'object') return;
            if (n.type === 'tag' && n.name === 'radio') {
              const ra = n.attribs || {};
              if (ra.checked === '' || ra.checked === 'true' || ra.checked === true) {
                chosen = ra.value ?? '';
              }
            }
            for (const c of n.children || []) scanRadio(c);
          };
          scanRadio(node);
          values[fieldName] = chosen;
        } else if (tag === 'checkbox-group') {
          const chosen = [];
          const scanCb = (n) => {
            if (!n || typeof n !== 'object') return;
            if (n.type === 'tag' && n.name === 'checkbox') {
              const ca = n.attribs || {};
              if (ca.checked === '' || ca.checked === 'true' || ca.checked === true) {
                chosen.push(ca.value ?? '');
              }
            }
            for (const c of n.children || []) scanCb(c);
          };
          scanCb(node);
          values[fieldName] = chosen;
        }
      }
    }
    for (const child of node.children || []) visit(child);
  };
  visit(formNode);
  return values;
}

function resetCustomFormFields(formNode, session) {
  if (!formNode || !(session?.componentCache instanceof Map)) return;
  const visit = (node) => {
    if (!node || typeof node !== 'object') return;
    const attrs = node.attribs || {};
    if (attrs['data-sim-component'] && attrs['data-sim-scope']) {
      const inst = session.componentCache.get(attrs['data-sim-scope']);
      if (inst && hasFormFieldBehavior(inst.__definition__) && typeof inst.setData === 'function') {
        const curVal = inst.data?.value ?? inst.properties?.value;
        const resetVal =
          typeof curVal === 'boolean' ? false : typeof curVal === 'number' ? 0 : Array.isArray(curVal) ? [] : '';
        inst.setData({ value: resetVal });
        return;
      }
    }
    for (const child of node.children || []) visit(child);
  };
  visit(formNode);
}

function applyNativeModelBinding(session, currentPage, currentNode, eventName, event) {
  const bindings = currentNode?.__mpModelBindings;
  if (!bindings || (eventName !== 'input' && eventName !== 'change')) return false;
  if (!event?.detail || !Object.hasOwn(event.detail, 'value')) return false;
  const tag = String(currentNode.name || '').toLowerCase();
  const propName =
    tag === 'switch'
      ? bindings.checked
        ? 'checked'
        : bindings.value
        ? 'value'
        : null
      : bindings.value
      ? 'value'
      : bindings.checked
      ? 'checked'
      : null;
  if (!propName) return false;
  const expr = bindings[propName];
  if (!expr) return false;
  const pageScopeId = pageScopeIdOf(currentPage);
  const nodeScopeId = currentNode.attribs?.['data-sim-scope'] || pageScopeId;
  const owner = nodeScopeId === pageScopeId ? currentPage : session.componentCache?.get(nodeScopeId);
  if (owner && typeof owner.setData === 'function') {
    owner.setData({ [expr]: event.detail.value });
    return true;
  }
  return false;
}

function triggerFormActionIfPresent(session, currentPage, chainFromTargetToRoot, bubbleStoppedAtIdx, collectedMark) {
  const buttonIdx = chainFromTargetToRoot.findIndex((n) => n?.name === 'button');
  if (buttonIdx === -1) return false;
  const buttonNode = chainFromTargetToRoot[buttonIdx];
  const formType = String(buttonNode.attribs?.['form-type'] || '').trim().toLowerCase();
  if ((formType !== 'submit' && formType !== 'reset') || isDisabledButtonNode(buttonNode)) return false;
  const formIdx = chainFromTargetToRoot.findIndex((n, idx) => idx > buttonIdx && n?.name === 'form');
  if (formIdx === -1) return false;
  if (bubbleStoppedAtIdx !== -1 && bubbleStoppedAtIdx < formIdx) return false;
  const formNode = chainFromTargetToRoot[formIdx];
  if (formType === 'reset') {
    resetCustomFormFields(formNode, session);
  }
  const pageScopeId = pageScopeIdOf(currentPage);
  const formScopeId = formNode.attribs?.['data-sim-scope'] || pageScopeId;
  const phases = resolveWechatEventPhases(formNode.attribs, formType);
  const method = phases?.bubble?.method || phases?.mutBubble?.method;
  const call = resolveScopeMethodOptional(session, currentPage, formScopeId, method);
  if (!call) return formType === 'reset';
  const detail = formType === 'submit' ? { value: collectSimpleFormFieldValues(formNode, session) } : {};
  const payload = buildNativeEventPayload(formNode, formNode, formType, { detail }, collectedMark);
  call(payload);
  return true;
}

function triggerNavigatorIfPresent(session, chainFromTargetToRoot, bubbleStoppedAtIdx = -1) {
  const navIdx = chainFromTargetToRoot.findIndex((n) => n?.name === 'navigator');
  if (navIdx === -1) return false;
  if (bubbleStoppedAtIdx !== -1 && bubbleStoppedAtIdx < navIdx) return false;
  const nav = chainFromTargetToRoot[navIdx];
  const wx = typeof session.getWx === 'function' ? session.getWx() : session.moduleLoader?.wx;
  if (!wx) return false;
  const openType = nav.attribs?.['open-type'] ?? 'navigate';
  const url = nav.attribs?.url ?? '';
  if (openType === 'navigate') wx.navigateTo?.({ url });
  else if (openType === 'redirect') wx.redirectTo?.({ url });
  else if (openType === 'switchTab') wx.switchTab?.({ url });
  else if (openType === 'reLaunch') wx.reLaunch?.({ url });
  else if (openType === 'navigateBack') wx.navigateBack?.({ delta: Number(nav.attribs?.delta ?? 1) });
  else return false;
  return true;
}

/**
 * Wraps `session.dispatchNativeNodeEvent` once to add WeChat-faithful `mark:*` collection,
 * `capture-bind`/`capture-catch`, `mut-bind` mutual exclusion, case-tolerant event bindings,
 * `<form>` submit/reset delegation, and non-fatal `catch*="true"` stop-propagation handling
 * across bubbling native events while preserving `@mpcore/simulator`'s fast path.
 */
export function installSessionEventDispatchFidelity(session) {
  if (!session || typeof session.dispatchNativeNodeEvent !== 'function' || session[SESSION_EVENT_FIDELITY_PATCHED]) {
    return;
  }
  const origDispatch = session.dispatchNativeNodeEvent.bind(session);

  session.dispatchNativeNodeEvent = function fidelityDispatchNativeNodeEvent(node, eventName, event = {}, onHandlerResult) {
    if (event?.__mpCheckedEnhanced) {
      return origDispatch(node, eventName, event, onHandlerResult);
    }
    const currentPage = session.currentPageInstance;
    if (!currentPage) {
      return origDispatch(node, eventName, event, onHandlerResult);
    }

    const rendered = session.renderCurrentPage();
    const key = node?.attribs?.['data-sim-node'] ?? '';
    const currentNode = key ? findNodeBySimKey(rendered, key, session) : node;
    if (!currentNode) {
      return origDispatch(node, eventName, event, onHandlerResult);
    }

    const chain = [];
    let cursor = currentNode;
    while (cursor) {
      chain.push(cursor);
      cursor = cursor.parent;
    }

    const ancestorMark = collectAncestorMarks(session, chain);
    const collectedMark =
      event?.mark && typeof event.mark === 'object'
        ? ancestorMark
          ? { ...ancestorMark, ...event.mark }
          : event.mark
        : ancestorMark;
    if (collectedMark !== undefined && event && typeof event === 'object') {
      event.mark = collectedMark;
    }
    const enrichedEvent =
      collectedMark !== undefined && (!event || typeof event !== 'object')
        ? { mark: collectedMark }
        : event;

    const runOrigDispatchScoped = () => {
      const savedInteractions = [];
      if (session.componentCache instanceof Map) {
        const seenInsts = new Set();
        for (const anc of chain) {
          const sid = anc?.attribs?.['data-sim-scope'];
          if (!sid) continue;
          const inst = session.componentCache.get(sid);
          if (inst && !seenInsts.has(inst)) {
            seenInsts.add(inst);
            savedInteractions.push([inst, inst.__lastInteractionEvent__]);
          }
        }
      }
      try {
        return origDispatch(node, eventName, enrichedEvent, onHandlerResult);
      } finally {
        for (let i = 0; i < savedInteractions.length; i += 1) {
          const [inst, prev] = savedInteractions[i];
          if (prev === undefined) {
            delete inst.__lastInteractionEvent__;
          } else {
            inst.__lastInteractionEvent__ = prev;
          }
        }
      }
    };

    const modelSynced = applyNativeModelBinding(session, currentPage, currentNode, eventName, enrichedEvent);

    if (!BUBBLING_NATIVE_EVENTS.has(eventName)) {
      const origHandled = runOrigDispatchScoped();
      return origHandled || modelSynced;
    }

    const { needsEnhanced: baseEnhanced, entries } = inspectEventAncestorChain(session, currentPage, chain, eventName);
    let needsEnhanced = baseEnhanced;
    if (!needsEnhanced && eventName === 'tap') {
      const btnIdx = chain.findIndex((n) => n?.name === 'button');
      if (btnIdx !== -1) {
        const ft = String(chain[btnIdx].attribs?.['form-type'] || '').trim().toLowerCase();
        if (ft === 'submit' || ft === 'reset') {
          const formNode = chain.slice(btnIdx + 1).find((n) => n?.name === 'form');
          if (formNode && formContainsCustomFormField(formNode, session)) {
            needsEnhanced = true;
          }
        }
      }
    }
    if (!needsEnhanced) {
      if (event && typeof event === 'object') event.__mpCheckedEnhanced = true;
      return runOrigDispatchScoped();
    }

    // Disabled <button> ancestor swallows taps cleanly
    if (eventName === 'tap') {
      for (const anc of chain) {
        if (anc.name === 'button') {
          if (isDisabledButtonNode(anc)) return true;
          break;
        }
      }
    }

    const handlers = [];
    let stopped = false;
    let bubbleStoppedAtIdx = -1;

    // Capture phase: outermost -> target
    for (let idx = entries.length - 1; idx >= 0; idx -= 1) {
      const entry = entries[idx];
      if (entry.phases.capture) {
        const call = resolveScopeMethodOptional(session, currentPage, entry.scopeId, entry.phases.capture.method);
        if (call) {
          handlers.push({
            call,
            payload: buildNativeEventPayload(entry.node, currentNode, eventName, enrichedEvent, collectedMark)
          });
        }
        if (entry.phases.capture.stopAfter) {
          stopped = true;
          break;
        }
      }
    }

    // Bubble phase: target -> outermost
    if (!stopped) {
      let mutFired = false;
      for (const entry of entries) {
        if (entry.phases.mutBubble && !mutFired) {
          const call = resolveScopeMethodOptional(session, currentPage, entry.scopeId, entry.phases.mutBubble.method);
          if (call) {
            handlers.push({
              call,
              payload: buildNativeEventPayload(entry.node, currentNode, eventName, enrichedEvent, collectedMark)
            });
          }
          mutFired = true;
        }
        if (entry.phases.bubble) {
          const call = resolveScopeMethodOptional(session, currentPage, entry.scopeId, entry.phases.bubble.method);
          if (call) {
            handlers.push({
              call,
              payload: buildNativeEventPayload(entry.node, currentNode, eventName, enrichedEvent, collectedMark)
            });
          }
          if (entry.phases.bubble.stopAfter) {
            bubbleStoppedAtIdx = chain.indexOf(entry.chainNode);
            break;
          }
        }
      }
    }

    let handled = handlers.length > 0;
    for (const h of handlers) {
      const res = h.call(h.payload);
      onHandlerResult?.(res);
    }
    if (eventName === 'tap' && !stopped) {
      if (triggerFormActionIfPresent(session, currentPage, chain, bubbleStoppedAtIdx, collectedMark)) {
        handled = true;
      }
      if (triggerNavigatorIfPresent(session, chain, bubbleStoppedAtIdx)) {
        handled = true;
      }
    }
    if (event && typeof event === 'object') {
      event.__mpEnhancedHandled = true;
    }
    return Boolean(node?.attribs?.['data-sim-node']) ? true : handled;
  };

  Object.defineProperty(session, SESSION_EVENT_FIDELITY_PATCHED, { value: true });
}
