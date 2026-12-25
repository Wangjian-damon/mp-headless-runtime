/**
 * Deep shadow-tree DOM bridge for WeChat `miniprogram-automator`.
 *
 * In WeChat DevTools (SDK 3.x), `page.$(selector)` and `page.$$(selector)` stop at
 * custom-component boundaries (`el.tagName === 'component'` with numeric `el.nodeId`).
 * This helper provides bounded, level-parallel BFS piercing with text-based subtree
 * pruning so `official-ide` achieves selector/placeholder/text/input parity with
 * `browser-visual` and `headless-logic` across deeply nested custom components
 * (e.g. `<form-render>` -> `<form-group>` -> `<form-item-td>` -> `<t-input>` -> `<input>`).
 */

const DEFAULT_MAX_DEPTH = 10;
const DEFAULT_MAX_SCOPES = 400;
const MAX_WITHIN_DEPTH = 8;

function pickByIndex(list, idx = 0) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const resolved = idx < 0 ? list.length + idx : idx;
  return resolved >= 0 && resolved < list.length ? list[resolved] : null;
}

export async function collectPageVisibleText(page) {
  if (!page) return '';
  const roots = await page.$$('view, scroll-view, text, button').catch(() => []);
  if (roots.length === 0) {
    const fallback = (await page.$('page').catch(() => null)) || (await page.$('*').catch(() => null));
    return fallback ? String((await fallback.text().catch(() => '')) || '') : '';
  }

  let sample = roots;
  if (roots.length > 16) {
    // Capture primary root container plus trailing top-level siblings (e.g. overlay modals/sheets)
    const picked = new Set([roots[0], ...roots.slice(-6)]);
    sample = [...picked];
  }
  const texts = await Promise.all(sample.map((el) => el.text().catch(() => '')));
  let joined = texts
    .map((t) => String(t || '').trim())
    .filter(Boolean)
    .join('\n');

  if (!joined) {
    const allTop = await page.$$('*').catch(() => []);
    const customTop = allTop.filter((e) => e && e.nodeId).slice(0, 12);
    if (customTop.length > 0) {
      const cTexts = await Promise.all(customTop.map((el) => el.text().catch(() => '')));
      joined = cTexts
        .map((t) => String(t || '').trim())
        .filter(Boolean)
        .join('\n');
    }
  }
  return joined;
}

async function getChildCustomComponents(scope, visited) {
  if (!scope || typeof scope.$$ !== 'function') return [];
  const all = await scope.$$('*').catch(() => []);
  const out = [];
  for (const el of all) {
    if (!el || !el.nodeId) continue;
    if (visited.has(el.nodeId)) continue;
    visited.add(el.nodeId);
    out.push(el);
  }
  return out;
}

/**
 * Collects `[rootScope, ...nestedCustomComponentScopes]` in a single bounded BFS pass
 * so multi-selector audits (interactive, text, image) never duplicate scope discovery RPCs.
 */
export async function collectCustomComponentScopes(
  rootScope,
  { maxDepth = 6, maxScopes = 120 } = {}
) {
  if (!rootScope) return [];
  const visited = new Set();
  if (rootScope.nodeId) visited.add(rootScope.nodeId);
  const scopes = [rootScope];
  let level = [rootScope];

  for (let depth = 0; depth < maxDepth && level.length > 0 && scopes.length < maxScopes; depth += 1) {
    const childLists = await Promise.all(level.map((sc) => getChildCustomComponents(sc, visited)));
    const nextLevel = [];
    for (const children of childLists) {
      for (const ch of children) {
        if (scopes.length >= maxScopes) break;
        scopes.push(ch);
        nextLevel.push(ch);
      }
      if (scopes.length >= maxScopes) break;
    }
    level = nextLevel;
  }
  return scopes;
}

export async function querySelectorAllDeep(
  rootScope,
  selector,
  { maxDepth = DEFAULT_MAX_DEPTH, maxScopes = DEFAULT_MAX_SCOPES, stopAtCount = Infinity } = {}
) {
  if (!rootScope || !selector) return [];
  const visited = new Set();
  if (rootScope.nodeId) visited.add(rootScope.nodeId);
  const seenElements = new Set();
  const matches = [];
  let level = [rootScope];
  let scannedScopes = 0;

  for (let depth = 0; depth <= maxDepth && level.length > 0; depth += 1) {
    const batch = level.slice(0, Math.max(0, maxScopes - scannedScopes));
    if (batch.length === 0) break;
    scannedScopes += batch.length;

    const perScopeMatches = await Promise.all(
      batch.map((sc) => (typeof sc.$$ === 'function' ? sc.$$(selector).catch(() => []) : Promise.resolve([])))
    );
    for (const list of perScopeMatches) {
      for (const el of list) {
        if (!el) continue;
        const key = el.id || el;
        if (seenElements.has(key)) continue;
        seenElements.add(key);
        matches.push(el);
        if (matches.length >= stopAtCount) return matches;
      }
    }

    if (depth >= maxDepth || scannedScopes >= maxScopes) break;
    const childLists = await Promise.all(batch.map((sc) => getChildCustomComponents(sc, visited)));
    level = childLists.flat();
  }
  return matches;
}

export async function findByPlaceholderDeep(
  page,
  placeholder,
  { index = 0, maxDepth = DEFAULT_MAX_DEPTH, maxScopes = DEFAULT_MAX_SCOPES } = {}
) {
  if (!page || !placeholder) return null;
  const needle = String(placeholder);
  const visited = new Set();
  if (page.nodeId) visited.add(page.nodeId);
  const matches = [];
  let level = [page];
  let scannedScopes = 0;

  for (let depth = 0; depth <= maxDepth && level.length > 0; depth += 1) {
    const batch = level.slice(0, Math.max(0, maxScopes - scannedScopes));
    if (batch.length === 0) break;
    scannedScopes += batch.length;

    const perScopeInputs = await Promise.all(
      batch.map((sc) => sc.$$('input, textarea').catch(() => []))
    );
    const flatInputs = perScopeInputs.flat();
    if (flatInputs.length > 0) {
      const phValues = await Promise.all(
        flatInputs.map((el) =>
          typeof el.attribute === 'function' ? el.attribute('placeholder').catch(() => null) : Promise.resolve(null)
        )
      );
      for (let i = 0; i < flatInputs.length; i += 1) {
        const ph = phValues[i];
        if (typeof ph === 'string' && ph.includes(needle)) {
          matches.push(flatInputs[i]);
          if (index >= 0 && matches.length > index) return matches[index];
        }
      }
    }

    if (depth >= maxDepth || scannedScopes >= maxScopes) break;
    const childLists = await Promise.all(batch.map((sc) => getChildCustomComponents(sc, visited)));
    level = childLists.flat();
  }
  return pickByIndex(matches, index);
}

export async function findByTextDeep(
  page,
  targetText,
  { index = 0, tagSelector = 'view, text, button', maxDepth = DEFAULT_MAX_DEPTH, maxScopes = DEFAULT_MAX_SCOPES } = {}
) {
  if (!page || !targetText) return null;
  const needle = String(targetText).trim();
  if (!needle) return null;

  const visited = new Set();
  if (page.nodeId) visited.add(page.nodeId);
  const exactMatches = [];
  const partialMatches = [];
  let level = [page];
  let scannedScopes = 0;

  for (let depth = 0; depth <= maxDepth && level.length > 0; depth += 1) {
    const batch = level.slice(0, Math.max(0, maxScopes - scannedScopes));
    if (batch.length === 0) break;
    scannedScopes += batch.length;

    const perScopeEls = await Promise.all(batch.map((sc) => sc.$$(tagSelector).catch(() => [])));
    const flatEls = perScopeEls.flat();
    if (flatEls.length > 0) {
      const texts = await Promise.all(flatEls.map((el) => el.text().catch(() => '')));
      for (let i = 0; i < flatEls.length; i += 1) {
        const txt = String(texts[i] || '').trim();
        if (!txt) continue;
        if (txt === needle) {
          exactMatches.push({ el: flatEls[i], len: txt.length, depth });
        } else if (txt.includes(needle)) {
          partialMatches.push({ el: flatEls[i], len: txt.length, depth });
        }
      }
    }

    if (depth >= maxDepth || scannedScopes >= maxScopes) break;
    const childLists = await Promise.all(batch.map((sc) => getChildCustomComponents(sc, visited)));
    const candidateComps = childLists.flat();
    if (candidateComps.length === 0) break;

    // Text-pruned descent: only enter custom components whose rendered text actually contains needle
    const compTexts = await Promise.all(candidateComps.map((c) => c.text().catch(() => '')));
    const nextLevel = [];
    for (let i = 0; i < candidateComps.length; i += 1) {
      if (String(compTexts[i] || '').includes(needle)) {
        nextLevel.push(candidateComps[i]);
      }
    }
    level = nextLevel;
  }

  if (exactMatches.length > 0) {
    if (exactMatches.length > 1) {
      const childCounts = await Promise.all(
        exactMatches.map((m) =>
          typeof m.el.$$ === 'function' ? m.el.$$('*').then((arr) => arr.length).catch(() => 0) : Promise.resolve(0)
        )
      );
      for (let i = 0; i < exactMatches.length; i += 1) {
        exactMatches[i].childCount = childCounts[i];
        exactMatches[i].order = i;
      }
      // Prefer deepest component leaf with fewest descendant wrappers while keeping document order among peers
      exactMatches.sort((a, b) => b.depth - a.depth || a.childCount - b.childCount || a.order - b.order);
    }
    const picked = pickByIndex(exactMatches, index);
    return picked ? picked.el : null;
  }
  if (partialMatches.length > 0) {
    if (partialMatches.length > 1) {
      for (let i = 0; i < partialMatches.length; i += 1) {
        partialMatches[i].order = i;
      }
      // Sort by shortest text & deepest scope BEFORE slicing top candidates for childCount tie-breaking
      partialMatches.sort((a, b) => a.len - b.len || b.depth - a.depth || a.order - b.order);
      const topSlice = partialMatches.slice(0, 16);
      const childCounts = await Promise.all(
        topSlice.map((m) =>
          typeof m.el.$$ === 'function' ? m.el.$$('*').then((arr) => arr.length).catch(() => 0) : Promise.resolve(0)
        )
      );
      for (let i = 0; i < partialMatches.length; i += 1) {
        partialMatches[i].childCount = i < childCounts.length ? childCounts[i] : 999;
      }
      partialMatches.sort(
        (a, b) => a.len - b.len || b.depth - a.depth || a.childCount - b.childCount || a.order - b.order
      );
    }
    const picked = pickByIndex(partialMatches, index);
    return picked ? picked.el : null;
  }
  return null;
}

export async function resolveNativeInputDeep(el) {
  if (!el) return null;
  if (el.tagName === 'input' || el.tagName === 'textarea') return el;
  const nested = await querySelectorAllDeep(el, 'input, textarea', { stopAtCount: 1 });
  return nested[0] || el;
}

export async function findElementDeep(page, step = {}, _withinDepth = 0, _seenWithin = null) {
  if (!page || !step || typeof step !== 'object') return null;
  let searchScope = page;
  if (step.within && typeof step.within === 'object') {
    if (_withinDepth >= MAX_WITHIN_DEPTH) return null;
    const seen = _seenWithin || new Set([step]);
    if (seen.has(step.within)) return null;
    seen.add(step.within);
    const container = await findElementDeep(page, step.within, _withinDepth + 1, seen);
    if (!container) return null;
    searchScope = container;
  }

  const rawIdx = step.nth ?? step.index ?? 0;
  const idx = Number.isInteger(rawIdx) ? rawIdx : 0;
  const stopAtCount = idx < 0 ? Infinity : idx + 1;

  if (step.selector) {
    if (idx === 0 && typeof searchScope.$ === 'function') {
      const direct = await searchScope.$(step.selector).catch(() => null);
      if (direct) return direct;
    } else if (idx > 0 && typeof searchScope.$$ === 'function') {
      const directAll = await searchScope.$$(step.selector).catch(() => []);
      if (directAll[idx]) return directAll[idx];
    }
    const deep = await querySelectorAllDeep(searchScope, step.selector, { stopAtCount });
    return pickByIndex(deep, idx);
  }

  if (step.id) {
    const sel = `#${step.id}`;
    if (idx === 0 && typeof searchScope.$ === 'function') {
      const direct = await searchScope.$(sel).catch(() => null);
      if (direct) return direct;
    }
    const deep = await querySelectorAllDeep(searchScope, sel, { stopAtCount });
    return pickByIndex(deep, idx);
  }

  if (step.className) {
    const sel = `.${step.className}`;
    const deep = await querySelectorAllDeep(searchScope, sel, { stopAtCount });
    return pickByIndex(deep, idx);
  }

  if (step.dataKey) {
    const sel = `[data-key="${step.dataKey}"]`;
    const deep = await querySelectorAllDeep(searchScope, sel, { stopAtCount });
    return pickByIndex(deep, idx);
  }

  if (step.placeholder) {
    return findByPlaceholderDeep(searchScope, step.placeholder, { index: idx });
  }

  if (step.role === 'button' && step.name) {
    return findByTextDeep(searchScope, step.name, { index: idx, tagSelector: 'button' });
  }

  if (step.text) {
    return findByTextDeep(searchScope, step.text, { index: idx, tagSelector: 'view, text, button' });
  }

  return null;
}
