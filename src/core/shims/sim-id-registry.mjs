/**
 * Compact Simulator Node/Scope ID Registry & Lazy WXML Serializer (`src/core/shims/sim-id-registry.mjs`).
 *
 * Eliminates the ~93% `data-sim-node` / `data-sim-scope` byte overhead in serialized WXML
 * and Chromium DOM projection (shrinking 1.78MB deep-parser WXML to ~130KB) while keeping
 * canonical full-path `nodeId` / `scopeId` identities intact in memory and bidirectionally
 * resolvable across headless-logic, browser-visual, SelectorQuery, and MCP tools.
 */

const SHORT_NODE_RE = /^n\d+$/;
const SHORT_SCOPE_RE = /^s\d+$/;

function escapeText(text) {
  const s = String(text ?? '');
  if (!/[&<>]/.test(s)) return s;
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

function escapeAttr(value) {
  const s = String(value ?? '');
  if (!/[&<>"]/.test(s)) return s;
  return s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

export function createSimIdRegistry() {
  const nodeFullToShort = new Map();
  const nodeShortToFull = new Map();
  const scopeFullToShort = new Map();
  const scopeShortToFull = new Map();
  let nextNodeSeq = 1;
  let nextScopeSeq = 1;

  return {
    toShortNodeId(id) {
      if (typeof id !== 'string' || !id) return id ?? '';
      if (SHORT_NODE_RE.test(id) && nodeShortToFull.has(id)) return id;
      let shortId = nodeFullToShort.get(id);
      if (!shortId) {
        shortId = `n${nextNodeSeq++}`;
        nodeFullToShort.set(id, shortId);
        nodeShortToFull.set(shortId, id);
      }
      return shortId;
    },
    toFullNodeId(id) {
      if (typeof id !== 'string' || !id) return id ?? '';
      return nodeShortToFull.get(id) ?? id;
    },
    toShortScopeId(id) {
      if (typeof id !== 'string' || !id) return id ?? '';
      if (SHORT_SCOPE_RE.test(id) && scopeShortToFull.has(id)) return id;
      let shortId = scopeFullToShort.get(id);
      if (!shortId) {
        shortId = `s${nextScopeSeq++}`;
        scopeFullToShort.set(id, shortId);
        scopeShortToFull.set(shortId, id);
      }
      return shortId;
    },
    toFullScopeId(id) {
      if (typeof id !== 'string' || !id) return id ?? '';
      return scopeShortToFull.get(id) ?? id;
    },
    hasShortNodeId(id) {
      return typeof id === 'string' && nodeShortToFull.has(id);
    },
    hasShortScopeId(id) {
      return typeof id === 'string' && scopeShortToFull.has(id);
    },
    size() {
      return {
        nodes: nodeFullToShort.size,
        scopes: scopeFullToShort.size
      };
    },
    prune(activeNodeIds, activeScopeIds) {
      let prunedNodes = 0;
      let prunedScopes = 0;
      if (activeNodeIds && typeof activeNodeIds.has === 'function') {
        for (const [fullId, shortId] of [...nodeFullToShort.entries()]) {
          if (!activeNodeIds.has(fullId)) {
            nodeFullToShort.delete(fullId);
            nodeShortToFull.delete(shortId);
            prunedNodes += 1;
          }
        }
      }
      if (activeScopeIds && typeof activeScopeIds.has === 'function') {
        for (const [fullId, shortId] of [...scopeFullToShort.entries()]) {
          if (!activeScopeIds.has(fullId)) {
            scopeFullToShort.delete(fullId);
            scopeShortToFull.delete(shortId);
            prunedScopes += 1;
          }
        }
      }
      return { prunedNodes, prunedScopes };
    },
    clear() {
      nodeFullToShort.clear();
      nodeShortToFull.clear();
      scopeFullToShort.clear();
      scopeShortToFull.clear();
      nextNodeSeq = 1;
      nextScopeSeq = 1;
    }
  };
}

export function pruneSimIdRegistryForSession(
  session,
  activeNodeIds,
  activeScopeIds,
  { force = false, maxRetainedNodes = 2048, maxRetainedScopes = 512 } = {}
) {
  const reg = session?.__mpSimIdRegistry;
  if (!reg || typeof reg.prune !== 'function') return { prunedNodes: 0, prunedScopes: 0 };
  const cur = reg.size();
  const activeN = activeNodeIds?.size ?? 0;
  const activeS = activeScopeIds?.size ?? 0;
  const shouldPruneNodes = force || (cur.nodes > maxRetainedNodes && cur.nodes > activeN * 2);
  const shouldPruneScopes = force || (cur.scopes > maxRetainedScopes && cur.scopes > activeS * 2);
  if (!shouldPruneNodes && !shouldPruneScopes) {
    return { prunedNodes: 0, prunedScopes: 0 };
  }
  return reg.prune(
    shouldPruneNodes ? activeNodeIds : null,
    shouldPruneScopes ? activeScopeIds : null
  );
}

export function ensureSimIdRegistry(session) {
  if (!session || typeof session !== 'object') return null;
  if (!session.__mpSimIdRegistry) {
    const reg = createSimIdRegistry();
    session.__mpSimIdRegistry = reg;
    session.__toShortSimNodeId = (id) => reg.toShortNodeId(id);
    session.__toFullSimNodeId = (id) => reg.toFullNodeId(id);
    session.__toShortSimScopeId = (id) => reg.toShortScopeId(id);
    session.__toFullSimScopeId = (id) => reg.toFullScopeId(id);
  }
  return session.__mpSimIdRegistry;
}

function hasDirectNonEmptyText(node) {
  const ch = node?.children;
  if (!Array.isArray(ch) || ch.length === 0) return false;
  for (let i = 0; i < ch.length; i += 1) {
    const child = ch[i];
    if (child && child.type === 'text' && typeof child.data === 'string' && child.data.trim().length > 0) {
      return true;
    }
  }
  return false;
}

function isPureStructuralBlock(node, attribs) {
  if (node.name !== 'block') return false;
  if (hasDirectNonEmptyText(node)) return false;
  if (!attribs) return true;
  const keys = Object.keys(attribs);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    if (k !== 'data-sim-node' && k !== 'data-sim-scope') return false;
  }
  return true;
}

export function serializeDomTreeCompact(nodeOrRoots, registry = null) {
  const parts = [];

  const emit = (node, parentScopeId) => {
    if (!node || typeof node !== 'object') return;
    if (node.type === 'text') {
      if (node.data) parts.push(escapeText(node.data));
      return;
    }
    if (node.type === 'root' || !node.name) {
      const ch = node.children;
      if (Array.isArray(ch)) {
        for (let i = 0; i < ch.length; i += 1) emit(ch[i], parentScopeId);
      }
      return;
    }
    const tagName = node.name;
    const attribs = node.attribs;
    const nodeScopeId = attribs?.['data-sim-scope'] || parentScopeId;
    const isStructuralBlock = isPureStructuralBlock(node, attribs);
    const needsScopeAttr =
      !registry ||
      (!isStructuralBlock &&
        (nodeScopeId !== parentScopeId ||
          Boolean(attribs?.['data-sim-component']) ||
          Boolean(attribs?.class)));

    parts.push('<', tagName);
    if (attribs) {
      const keys = Object.keys(attribs);
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        let value = attribs[key];
        if (registry) {
          if (key === 'data-sim-node') {
            if (isStructuralBlock) continue;
            if (typeof value === 'string' && value) {
              value = registry.toShortNodeId(value);
            }
          } else if (key === 'data-sim-scope') {
            if (!needsScopeAttr) continue;
            if (typeof value === 'string' && value) {
              value = registry.toShortScopeId(value);
            }
          }
        }
        parts.push(' ', key, '="', escapeAttr(value), '"');
      }
    }
    parts.push('>');
    const ch = node.children;
    if (Array.isArray(ch)) {
      for (let i = 0; i < ch.length; i += 1) emit(ch[i], nodeScopeId);
    }
    parts.push('</', tagName, '>');
  };

  if (Array.isArray(nodeOrRoots)) {
    for (let i = 0; i < nodeOrRoots.length; i += 1) emit(nodeOrRoots[i], null);
  } else {
    emit(nodeOrRoots, null);
  }
  return parts.join('');
}

/**
 * Attaches a lazy `wxml` getter/setter onto a rendered page result so internal renders
 * (RuntimeRenderQueue, selectComponent, waitForStable, dispatchNativeNodeEvent, MCP snapshots)
 * never pay for WXML string allocation until a caller explicitly accesses `rendered.wxml`.
 */
export function attachLazyCompactWxml(rendered, registry = null, roots = null) {
  if (!rendered || typeof rendered !== 'object') return rendered;
  let cachedWxml = null;
  let materializeCount = 0;
  const source = roots ?? rendered.root;

  Object.defineProperty(rendered, 'wxml', {
    enumerable: true,
    configurable: true,
    get() {
      if (cachedWxml === null) {
        materializeCount += 1;
        cachedWxml = serializeDomTreeCompact(source, registry);
      }
      return cachedWxml;
    },
    set(val) {
      cachedWxml = typeof val === 'string' ? val : String(val ?? '');
    }
  });
  Object.defineProperty(rendered, '__invalidateWxml', {
    enumerable: false,
    configurable: true,
    value() {
      cachedWxml = null;
    }
  });
  Object.defineProperty(rendered, '__isWxmlMaterialized', {
    enumerable: false,
    configurable: true,
    value() {
      return cachedWxml !== null;
    }
  });
  Object.defineProperty(rendered, '__wxmlMaterializeCount', {
    enumerable: false,
    configurable: true,
    get() {
      return materializeCount;
    }
  });
  return rendered;
}
