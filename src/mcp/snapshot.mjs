const INTERACTIVE_TAGS = new Set([
  'button',
  'input',
  'textarea',
  'picker',
  'picker-view',
  'switch',
  'slider',
  'checkbox',
  'radio',
  'navigator',
  'form',
  'a'
]);

const NOISE_EVENTS = new Set([
  'touchstart',
  'touchmove',
  'touchend',
  'touchcancel',
  'touchforcechange',
  'transitionend',
  'animationstart',
  'animationiteration',
  'animationend',
  'agreeprivacyauthorization',
  'getuserinfo',
  'contact',
  'getphonenumber',
  'getrealtimephonenumber',
  'chooseavatar',
  'error',
  'opensetting',
  'launchapp',
  'load',
  'keyboardheightchange',
  'linechange',
  'nicknamereview',
  'selectionchange',
  'keyboardcompositionstart',
  'keyboardcompositionupdate',
  'keyboardcompositionend'
]);

const EVENT_ATTR_RE = /^(?:bind|catch|mut-bind|capture-bind|capture-catch):?([a-zA-Z0-9_-]+)$/;
const IGNORED_TAGS = new Set(['wxs', 'import', 'include', 'template', 'style', 'script']);

function getTag(node) {
  return String(node?.tag || node?.name || node?.tagName || '').toLowerCase();
}

function getAttrs(node) {
  return node?.attrs || node?.attribs || node?.attributes || {};
}

function getNodeId(node, attrs) {
  return node?.nodeId || attrs['data-sim-node'] || null;
}

function isSyntheticTaroId(idAttr, attrs) {
  if (!idAttr) return true;
  if (attrs['data-sid'] && idAttr === String(attrs['data-sid']).trim()) return true;
  if (/^_[A-Za-z0-9]+$/.test(idAttr) && 'data-sid' in attrs) return true;
  return false;
}

function extractMeaningfulEvents(attrs = {}) {
  const events = [];
  const seen = new Set();
  for (const [k, v] of Object.entries(attrs)) {
    if (!v) continue;
    const m = EVENT_ATTR_RE.exec(k);
    if (!m) continue;
    const ev = m[1].toLowerCase();
    if (NOISE_EVENTS.has(ev) || seen.has(ev)) continue;
    seen.add(ev);
    events.push(ev);
  }
  return events;
}

function directTextOf(node) {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') return String(node.text ?? node.data ?? '').replace(/\s+/g, ' ').trim();
  const children = Array.isArray(node.children) ? node.children : [];
  if (children.length === 0) {
    return String(node.text ?? node.textContent ?? '').replace(/\s+/g, ' ').trim();
  }
  return '';
}

function collectCompactText(node, maxLen = 120) {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') return String(node.text ?? node.data ?? '').replace(/\s+/g, ' ').trim();
  const children = Array.isArray(node.children) ? node.children : [];
  if (children.length === 0) {
    return String(node.text ?? node.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
  }
  const parts = [];
  for (const ch of children) {
    const t = collectCompactText(ch, maxLen);
    if (t) parts.push(t);
    if (parts.join(' ').length >= maxLen) break;
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function hasSemanticDescendants(node) {
  if (!node || typeof node !== 'object' || !Array.isArray(node.children)) return false;
  for (const ch of node.children) {
    const tag = getTag(ch);
    const attrs = getAttrs(ch);
    const idAttr = typeof attrs.id === 'string' ? attrs.id.trim() : '';
    if (
      INTERACTIVE_TAGS.has(tag) ||
      extractMeaningfulEvents(attrs).length > 0 ||
      Boolean(attrs['data-sim-component']) ||
      (idAttr && !isSyntheticTaroId(idAttr, attrs))
    ) {
      return true;
    }
    if (hasSemanticDescendants(ch)) return true;
  }
  return false;
}

function quoteShort(str, maxLen = 80) {
  const clean = String(str ?? '').replace(/\s+/g, ' ').trim();
  const clipped = clean.length > maxLen ? `${clean.slice(0, maxLen)}…` : clean;
  return JSON.stringify(clipped);
}

function findNodeBySimId(node, targetNodeId) {
  if (!node || typeof node !== 'object' || !targetNodeId) return null;
  const attrs = getAttrs(node);
  if (getNodeId(node, attrs) === targetNodeId) return node;
  if (Array.isArray(node.children)) {
    for (const ch of node.children) {
      const found = findNodeBySimId(ch, targetNodeId);
      if (found) return found;
    }
  }
  return null;
}

function estimateRawWxmlChars(node) {
  if (!node || typeof node !== 'object') return 0;
  let total = 0;
  const stack = [node];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    if (cur.type === 'text') {
      total += String(cur.data ?? cur.text ?? '').length;
      continue;
    }
    const tag = cur.name || cur.tag || '';
    if (tag) {
      total += tag.length * 2 + 5;
      const attrs = cur.attribs || cur.attrs || cur.attributes;
      if (attrs) {
        const keys = Object.keys(attrs);
        for (let i = 0; i < keys.length; i += 1) {
          const k = keys[i];
          total += k.length + String(attrs[k] ?? '').length + 4;
        }
      }
    }
    if (Array.isArray(cur.children)) {
      for (let i = cur.children.length - 1; i >= 0; i -= 1) stack.push(cur.children[i]);
    }
  }
  return total;
}

/**
 * Builds an LLM-optimized, low-token semantic tree snapshot of the current mini-program page
 * (analogous to Playwright MCP's Accessibility/Aria Snapshot) with stable `e1, e2, ...` refs
 * bound directly to `@mpcore/simulator` `data-sim-node` identities.
 */
export function buildSemanticSnapshot(
  treeSource,
  {
    route = null,
    query = null,
    maxNodes = 250,
    maxDepth = 18,
    includeStaticText = true,
    withinNodeId = null
  } = {}
) {
  const refMap = new Map();
  const lines = [];
  let refSeq = 0;
  let emittedNodes = 0;
  let truncated = false;

  const pagePath = route || (treeSource?.path ? `/${String(treeSource.path).replace(/^\/+/, '')}` : '/unknown');
  const pageQuery = query ?? treeSource?.query ?? {};
  const queryStr = pageQuery && Object.keys(pageQuery).length > 0 ? ` query=${JSON.stringify(pageQuery)}` : '';
  const scopeStr = withinNodeId ? ` scope=${JSON.stringify(withinNodeId)}` : '';
  lines.push(`- page ${pagePath}${queryStr}${scopeStr}`);

  function assignRef(info) {
    refSeq += 1;
    const ref = `e${refSeq}`;
    refMap.set(ref, info);
    return ref;
  }

  function visit(node, depth) {
    if (!node || typeof node !== 'object') return;
    if (emittedNodes >= maxNodes) {
      truncated = true;
      return;
    }
    if (depth > maxDepth) {
      truncated = true;
      return;
    }

    // Pure text node
    if (node.type === 'text') {
      if (!includeStaticText) return;
      const txt = directTextOf(node);
      if (!txt) return;
      emittedNodes += 1;
      lines.push(`${'  '.repeat(depth)}- text ${quoteShort(txt)}`);
      return;
    }

    const rawTag = getTag(node);
    const attrs = getAttrs(node);
    const componentAlias = attrs['data-sim-component'] || null;

    if (!rawTag || rawTag === 'root' || (rawTag === 'page' && !componentAlias)) {
      if (Array.isArray(node.children)) {
        for (const ch of node.children) visit(ch, depth);
      }
      return;
    }
    if (IGNORED_TAGS.has(rawTag)) return;

    const nodeId = getNodeId(node, attrs);
    const rawIdAttr = typeof attrs.id === 'string' && attrs.id.trim() ? attrs.id.trim() : null;
    const userIdAttr = rawIdAttr && !isSyntheticTaroId(rawIdAttr, attrs) ? rawIdAttr : null;
    const className = typeof attrs.class === 'string' && attrs.class.trim() ? attrs.class.trim() : null;
    const roleAttr = node.role || attrs.role || attrs['aria-role'] || null;
    const events = extractMeaningfulEvents(attrs);
    const isInteractive = INTERACTIVE_TAGS.has(rawTag) || events.length > 0;
    const isHiddenAttr =
      attrs.hidden === '' ||
      attrs.hidden === true ||
      (typeof attrs.hidden === 'string' &&
        attrs.hidden.trim().toLowerCase() !== 'false' &&
        attrs.hidden.trim() !== '0');
    const styleStr = typeof attrs.style === 'string' ? attrs.style : '';
    const isDisplayNone = /(?:^|;)\s*display\s*:\s*none\b/i.test(styleStr);
    const isHidden = isHiddenAttr || isDisplayNone;
    if (isHidden) return;

    const children = Array.isArray(node.children) ? node.children : [];

    // Collapse purely structural wrapper tags (<view>/<block>/<slot>/<scroll-view>) with no semantic meaning
    const isStructuralWrapper =
      (rawTag === 'view' || rawTag === 'block' || rawTag === 'slot' || rawTag === 'scroll-view') &&
      !isInteractive &&
      !userIdAttr &&
      !componentAlias &&
      !roleAttr;

    if (isStructuralWrapper) {
      if (children.length === 0) {
        const ownText = directTextOf(node);
        if (ownText && includeStaticText) {
          emittedNodes += 1;
          lines.push(`${'  '.repeat(depth)}- text ${quoteShort(ownText)}`);
        }
        return;
      }
      for (const ch of children) visit(ch, depth);
      return;
    }

    // Leaf static <text> without user id/events
    if (rawTag === 'text' && !isInteractive && !userIdAttr && !componentAlias && !hasSemanticDescendants(node)) {
      if (!includeStaticText) return;
      const txt = collectCompactText(node);
      if (!txt) return;
      emittedNodes += 1;
      lines.push(`${'  '.repeat(depth)}- text ${quoteShort(txt)}`);
      return;
    }

    // Semantic / interactive / component / identifiable node
    const hasNestedSemantics = hasSemanticDescendants(node);
    const compactText = !hasNestedSemantics ? collectCompactText(node) : '';
    const refNeeded = Boolean(nodeId && (isInteractive || userIdAttr || componentAlias || rawTag === 'image'));
    const ref = refNeeded
      ? assignRef({
          nodeId,
          tagName: rawTag,
          component: componentAlias,
          id: userIdAttr || rawIdAttr,
          className,
          role: roleAttr,
          placeholder: attrs.placeholder || null,
          value: attrs.value ?? null,
          text: compactText || null,
          events
        })
      : null;

    const labelTag = componentAlias ? `component<${componentAlias}>` : rawTag;
    const tokens = [`- ${labelTag}`];
    if (ref) tokens.push(`[ref=${ref}]`);
    if (userIdAttr) tokens.push(`id=${quoteShort(userIdAttr, 48)}`);
    if (attrs.placeholder) tokens.push(`placeholder=${quoteShort(attrs.placeholder, 48)}`);
    if (
      attrs.value !== undefined &&
      attrs.value !== '' &&
      (rawTag === 'input' || rawTag === 'textarea' || rawTag === 'picker' || rawTag === 'slider')
    ) {
      tokens.push(`value=${quoteShort(attrs.value, 48)}`);
    }
    if (attrs.checked === 'true' || attrs.checked === true) {
      tokens.push('checked');
    }
    if (attrs.disabled === 'true' || attrs.disabled === true) {
      tokens.push('disabled');
    }
    if (rawTag === 'image' && attrs.src) {
      tokens.push(`src=${quoteShort(attrs.src, 48)}`);
    }
    if (compactText) {
      tokens.push(quoteShort(compactText));
    }
    if (events.length > 0) {
      tokens.push(`[${events.join(', ')}]`);
    }

    emittedNodes += 1;
    lines.push(`${'  '.repeat(depth)}${tokens.join(' ')}`);

    if (!compactText && children.length > 0) {
      for (const ch of children) visit(ch, depth + 1);
    }
  }

  const rootNode = treeSource?.root ?? treeSource;
  let startNode = rootNode;
  let scopedFound = true;
  if (withinNodeId) {
    const found = findNodeBySimId(rootNode, withinNodeId);
    if (found) {
      startNode = found;
    } else {
      scopedFound = false;
      lines.push(`  # scope node not found: ${withinNodeId}`);
    }
  }
  if (scopedFound) {
    visit(startNode, 1);
  }

  if (truncated) {
    lines.push(`  # ... truncated at maxNodes=${maxNodes} (use narrower scope or higher maxNodes)`);
  }

  const rawWxmlLen =
    typeof treeSource?.__isWxmlMaterialized === 'function'
      ? treeSource.__isWxmlMaterialized()
        ? String(treeSource.wxml ?? '').length
        : estimateRawWxmlChars(rootNode)
      : typeof treeSource?.wxml === 'string'
      ? treeSource.wxml.length
      : estimateRawWxmlChars(rootNode);
  const text = `${lines.join('\n')}\n`;

  return {
    route: pagePath,
    query: pageQuery,
    tree: text,
    refs: Object.fromEntries(refMap.entries()),
    refMap,
    stats: {
      emittedNodes,
      interactiveRefs: refMap.size,
      rawWxmlChars: rawWxmlLen,
      snapshotChars: text.length,
      compressionRatio: rawWxmlLen > 0 ? Math.round((1 - text.length / rawWxmlLen) * 1000) / 10 : 0,
      truncated,
      ...(withinNodeId ? { scopedTo: withinNodeId, scopedFound } : {})
    }
  };
}

function normalizeSnapshotLineForDiff(line) {
  return String(line || '').replace(/\s+\[ref=e\d+\]/g, '').trimEnd();
}

/**
 * Computes a compact semantic diff between two snapshot trees while preserving fresh
 * `[ref=eN]` handles on all added/changed lines so AI agents can act on incremental diffs
 * without burning tokens re-reading unchanged subtrees.
 */
export function diffSemanticSnapshots(prevTree = '', nextTree = '') {
  const prevLines = String(prevTree || '').split('\n').filter(Boolean);
  const nextLines = String(nextTree || '').split('\n').filter(Boolean);
  const prevKeys = prevLines.map(normalizeSnapshotLineForDiff);
  const nextKeys = nextLines.map(normalizeSnapshotLineForDiff);

  let prefix = 0;
  const minLen = Math.min(prevKeys.length, nextKeys.length);
  while (prefix < minLen && prevKeys[prefix] === nextKeys[prefix]) {
    prefix += 1;
  }

  let suffix = 0;
  while (
    suffix < prevKeys.length - prefix &&
    suffix < nextKeys.length - prefix &&
    prevKeys[prevKeys.length - 1 - suffix] === nextKeys[nextKeys.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const midPrevStart = prefix;
  const midPrevEnd = prevKeys.length - suffix;
  const midNextStart = prefix;
  const midNextEnd = nextKeys.length - suffix;
  const m = midPrevEnd - midPrevStart;
  const n = midNextEnd - midNextStart;

  const added = [];
  const removed = [];
  let unchangedCount = prefix + suffix;

  if (m === 0 && n > 0) {
    for (let j = midNextStart; j < midNextEnd; j += 1) added.push(nextLines[j]);
  } else if (n === 0 && m > 0) {
    for (let i = midPrevStart; i < midPrevEnd; i += 1) removed.push(prevLines[i]);
  } else if (m > 0 && n > 0) {
    if (m * n <= 250_000) {
      // Exact order-sensitive LCS diff on trimmed middle slice
      const cols = n + 1;
      const dp = new Int32Array((m + 1) * cols);
      for (let i = m - 1; i >= 0; i -= 1) {
        const pk = prevKeys[midPrevStart + i];
        const rowOff = i * cols;
        const nextRowOff = (i + 1) * cols;
        for (let j = n - 1; j >= 0; j -= 1) {
          if (pk === nextKeys[midNextStart + j]) {
            dp[rowOff + j] = dp[nextRowOff + j + 1] + 1;
          } else {
            const down = dp[nextRowOff + j];
            const right = dp[rowOff + j + 1];
            dp[rowOff + j] = down >= right ? down : right;
          }
        }
      }
      let i = 0;
      let j = 0;
      while (i < m && j < n) {
        if (prevKeys[midPrevStart + i] === nextKeys[midNextStart + j]) {
          unchangedCount += 1;
          i += 1;
          j += 1;
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
          removed.push(prevLines[midPrevStart + i]);
          i += 1;
        } else {
          added.push(nextLines[midNextStart + j]);
          j += 1;
        }
      }
      while (i < m) {
        removed.push(prevLines[midPrevStart + i]);
        i += 1;
      }
      while (j < n) {
        added.push(nextLines[midNextStart + j]);
        j += 1;
      }
    } else {
      // Linear fallback for huge diffs: emit changed middle slices while preserving order sensitivity
      for (let i = midPrevStart; i < midPrevEnd; i += 1) removed.push(prevLines[i]);
      for (let j = midNextStart; j < midNextEnd; j += 1) added.push(nextLines[j]);
    }
  }

  const diffLines = [
    ...removed.slice(0, 40).map((l) => `- ${l}`),
    ...added.slice(0, 80).map((l) => `+ ${l}`)
  ];
  const changed = added.length > 0 || removed.length > 0;
  const diffText = changed
    ? `${diffLines.join('\n')}\n`
    : `# no semantic tree changes (${unchangedCount} lines unchanged)\n`;

  return {
    changed,
    addedCount: added.length,
    removedCount: removed.length,
    unchangedCount,
    added: added.slice(0, 80),
    removed: removed.slice(0, 40),
    diffText
  };
}
