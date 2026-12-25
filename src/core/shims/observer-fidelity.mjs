/**
 * WeChat MiniProgram Component Observer Fidelity (`src/core/shims/observer-fidelity.mjs`).
 *
 * Bridges two WeChat observer semantics omitted by upstream `@mpcore/simulator`'s
 * `matchObserverPattern`:
 *   1. Sub-path observers (`'field.value'`, `'items[0].name'`) must fire when an
 *      ancestor object/array property or data key (`'field'`, `'items'`) is replaced.
 *   2. Prefix wildcard observers (`'field.**'`, `'field.**, other'`) must match the
 *      prefix itself and any descendant path, resolving the prefix object (never
 *      `field['**'] === undefined`) as the callback argument.
 */

const MAX_OBSERVER_DEPTH = 16;
const WILDCARD_SUFFIX = '.**';
const activeDepthByInstance = new WeakMap();
const splitCacheByDefinition = new WeakMap();

function normalizeObserverPattern(pattern) {
  return String(pattern || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
}

function parseDataPath(expr) {
  const segments = [];
  const raw = String(expr || '').trim();
  if (!raw) return segments;
  const re = /([^.[\]]+)|\[(?:'([^']*)'|"([^"]*)"|(\d+))\]/g;
  let m;
  while ((m = re.exec(raw)) !== null) {
    if (m[1] !== undefined) segments.push(m[1]);
    else if (m[2] !== undefined) segments.push(m[2]);
    else if (m[3] !== undefined) segments.push(m[3]);
    else if (m[4] !== undefined) segments.push(Number(m[4]));
  }
  return segments;
}

function isAncestorOrSame(ancestorPath, descendantPath) {
  if (!ancestorPath || !descendantPath) return false;
  if (ancestorPath === descendantPath) return true;
  if (
    descendantPath.startsWith(`${ancestorPath}.`) ||
    descendantPath.startsWith(`${ancestorPath}[`)
  ) {
    return true;
  }
  const aSegs = parseDataPath(ancestorPath);
  const dSegs = parseDataPath(descendantPath);
  if (aSegs.length === 0 || aSegs.length > dSegs.length) return false;
  for (let i = 0; i < aSegs.length; i += 1) {
    if (String(aSegs[i]) !== String(dSegs[i])) return false;
  }
  return true;
}

function patternHasWildcardSuffix(pattern) {
  return normalizeObserverPattern(pattern).some((item) => item.endsWith(WILDCARD_SUFFIX));
}

/**
 * Returns true if `definition.observers` declares any `prefix.**` wildcard pattern.
 */
export function hasWildcardObservers(definition) {
  const observers = definition?.observers;
  if (!observers || typeof observers !== 'object' || Array.isArray(observers)) return false;
  for (const pattern of Object.keys(observers)) {
    if (patternHasWildcardSuffix(pattern)) return true;
  }
  return false;
}

function matchesUpstreamItem(item, changedKey) {
  if (item === '**') return true;
  if (changedKey === item) return true;
  return changedKey.startsWith(`${item}.`) || changedKey.startsWith(`${item}[`);
}

function matchesUpstreamPattern(pattern, changedKeys) {
  if (pattern === '**') return changedKeys.length > 0;
  const items = normalizeObserverPattern(pattern);
  return changedKeys.some((ck) => items.some((item) => matchesUpstreamItem(item, ck)));
}

function matchesWeChatItem(item, changedKey) {
  if (item === '**') return true;
  if (item.endsWith(WILDCARD_SUFFIX)) {
    const prefix = item.slice(0, -WILDCARD_SUFFIX.length);
    return isAncestorOrSame(prefix, changedKey) || isAncestorOrSame(changedKey, prefix);
  }
  return isAncestorOrSame(item, changedKey) || isAncestorOrSame(changedKey, item);
}

function matchesWeChatPattern(pattern, changedKeys) {
  if (pattern === '**') return changedKeys.length > 0;
  const items = normalizeObserverPattern(pattern);
  return changedKeys.some((ck) => items.some((item) => matchesWeChatItem(item, ck)));
}

export function resolveObservedValueWeChat(instance, item) {
  if (item === '**') {
    return {
      ...(instance?.properties || {}),
      ...(instance?.data || {})
    };
  }
  const cleanItem = item.endsWith(WILDCARD_SUFFIX)
    ? item.slice(0, -WILDCARD_SUFFIX.length)
    : item;
  const segments = parseDataPath(cleanItem);
  if (segments.length === 0) return undefined;
  const [root, ...rest] = segments;
  const props = instance?.properties;
  const data = instance?.data;
  let cur =
    props && Object.hasOwn(props, root)
      ? props[root]
      : data && Object.hasOwn(data, root)
      ? data[root]
      : undefined;
  for (const seg of rest) {
    if (cur == null) return undefined;
    cur = cur[seg];
  }
  return cur;
}

/**
 * Splits a component definition's `observers` into:
 * - `upstreamDefinition`: shallow copy whose `observers` omits any pattern containing
 *   a `prefix.**` wildcard item (preventing upstream `@mpcore/simulator` from matching
 *   compound patterns like `'field.**, other'` and passing `field['**'] === undefined`).
 * - `wildcardObservers`: the omitted `prefix.**`-containing observer entries.
 * - `fullObservers`: the original observer map.
 */
export function splitWildcardObservers(definition) {
  if (!definition || typeof definition !== 'object') {
    return { upstreamDefinition: definition, wildcardObservers: null, fullObservers: null };
  }
  const observers = definition.observers;
  if (!observers || typeof observers !== 'object' || Array.isArray(observers)) {
    return { upstreamDefinition: definition, wildcardObservers: null, fullObservers: null };
  }
  const cached = splitCacheByDefinition.get(definition);
  if (cached && cached.fullObservers === observers) return cached;

  let wildcardObservers = null;
  let filteredObservers = null;
  for (const [pattern, handler] of Object.entries(observers)) {
    if (patternHasWildcardSuffix(pattern)) {
      if (!wildcardObservers) wildcardObservers = {};
      wildcardObservers[pattern] = handler;
    } else {
      if (!filteredObservers) filteredObservers = {};
      filteredObservers[pattern] = handler;
    }
  }
  const result = {
    upstreamDefinition: wildcardObservers
      ? { ...definition, observers: filteredObservers || {} }
      : definition,
    wildcardObservers,
    fullObservers: observers
  };
  splitCacheByDefinition.set(definition, result);
  return result;
}

/**
 * Captures the complete normalized observer map on `instance.__mpFullObservers`
 * (including Behavior-defined, nested-Behavior, and `definitionFilter`-added
 * observers flattened by upstream `normalizeComponentDefinition`) and strips
 * `prefix.**` wildcard patterns from `instance.__definition__.observers` so
 * upstream `setData` / `runComponentObservers` never invoke wildcard patterns
 * with `undefined` or double-fire them.
 */
export function prepareComponentInstanceObservers(instance, originalDefinition = null) {
  const resolvedDef = instance?.__definition__;
  const { upstreamDefinition, wildcardObservers, fullObservers } = splitWildcardObservers(resolvedDef);
  if (instance && fullObservers) {
    Object.defineProperty(instance, '__mpFullObservers', {
      value: fullObservers,
      configurable: true,
      enumerable: false,
      writable: true
    });
    if (
      wildcardObservers &&
      resolvedDef &&
      typeof resolvedDef === 'object' &&
      resolvedDef !== originalDefinition
    ) {
      resolvedDef.observers = upstreamDefinition.observers;
    }
  }
  return fullObservers;
}

/**
 * Expands `changedKeys` with non-wildcard sub-path observer items whose ancestor
 * is in `changedKeys`, so upstream `runComponentObservers` triggers them cleanly
 * with full reentrancy and single-fire guarantees.
 */
export function expandWeChatObserverChangedKeys(observers, changedKeys) {
  if (
    !observers ||
    typeof observers !== 'object' ||
    Array.isArray(observers) ||
    !Array.isArray(changedKeys) ||
    changedKeys.length === 0
  ) {
    return changedKeys;
  }

  let expanded = null;
  let expandedSet = null;

  for (const pattern of Object.keys(observers)) {
    if (patternHasWildcardSuffix(pattern)) continue;
    const items = normalizeObserverPattern(pattern);
    for (const item of items) {
      if (item === '**') continue;
      if (changedKeys.some((ck) => item !== ck && isAncestorOrSame(ck, item))) {
        if (!expanded) {
          expanded = [...changedKeys];
          expandedSet = new Set(changedKeys);
        }
        if (!expandedSet.has(item)) {
          expandedSet.add(item);
          expanded.push(item);
        }
      }
    }
  }

  return expanded || changedKeys;
}

/**
 * Invokes observer entries that either contain `prefix.**` (always excluded from
 * upstream) or were not matched by upstream for `upstreamChangedKeys`, yet match
 * under WeChat subpath / `prefix.**` semantics.
 */
export function invokeMissedWeChatObservers(
  observers,
  instance,
  rawChangedKeys,
  upstreamChangedKeys = rawChangedKeys
) {
  if (
    !observers ||
    typeof observers !== 'object' ||
    Array.isArray(observers) ||
    !Array.isArray(rawChangedKeys) ||
    rawChangedKeys.length === 0
  ) {
    return;
  }

  const depth = activeDepthByInstance.get(instance) || 0;
  if (depth >= MAX_OBSERVER_DEPTH) return;

  const toInvoke = [];
  for (const [pattern, handler] of Object.entries(observers)) {
    if (typeof handler !== 'function') continue;
    const hasWild = patternHasWildcardSuffix(pattern);
    if (!hasWild && matchesUpstreamPattern(pattern, upstreamChangedKeys)) continue;
    if (!matchesWeChatPattern(pattern, rawChangedKeys)) continue;
    toInvoke.push([pattern, handler]);
  }
  if (toInvoke.length === 0) return;

  activeDepthByInstance.set(instance, depth + 1);
  try {
    for (const [pattern, handler] of toInvoke) {
      const args = normalizeObserverPattern(pattern).map((item) =>
        resolveObservedValueWeChat(instance, item)
      );
      handler.call(instance, ...args);
    }
  } finally {
    if (depth === 0) activeDepthByInstance.delete(instance);
    else activeDepthByInstance.set(instance, depth);
  }
}
