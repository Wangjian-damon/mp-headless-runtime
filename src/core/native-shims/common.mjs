import fs from 'node:fs';
import path from 'node:path';

/**
 * Shared AST, attribute, event, and image helpers for clean-room native component shims.
 */

export function invokeWxAsync(session, apiName, fn, option) {
  const hasCallbacks =
    option &&
    typeof option === 'object' &&
    (typeof option.success === 'function' ||
      typeof option.fail === 'function' ||
      typeof option.complete === 'function');
  try {
    const extra = (typeof fn === 'function' ? fn(option || {}) : null) || {};
    const res = { errMsg: `${apiName}:ok`, ...extra };
    if (hasCallbacks) {
      queueMicrotask(() => {
        if (!session.isClosed) {
          option.success?.(res);
          option.complete?.(res);
        }
      });
      return undefined;
    }
    return Promise.resolve(res);
  } catch (err) {
    const failRes = { errMsg: `${apiName}:fail ${err?.message || String(err)}` };
    if (hasCallbacks) {
      queueMicrotask(() => {
        if (!session.isClosed) {
          option.fail?.(failRes);
          option.complete?.(failRes);
        }
      });
      return undefined;
    }
    return Promise.reject(failRes);
  }
}

export function parseInlineDimensionPx(styleStr, propName, viewportWidth = 375) {
  if (!styleStr || typeof styleStr !== 'string') return null;
  const re = new RegExp(`(?:^|;)\\s*${propName}\\s*:\\s*([0-9.]+)\\s*(rpx|px)?`, 'i');
  const m = re.exec(styleStr);
  if (!m) return null;
  const val = Number(m[1]);
  if (!Number.isFinite(val) || val <= 0) return null;
  const unit = (m[2] || 'px').toLowerCase();
  return unit === 'rpx' ? Math.round((val * viewportWidth) / 750) : Math.round(val);
}

export function parseAttrNumber(val) {
  if (val === undefined || val === null || val === '') return null;
  const n = Number(String(val).replace(/(?:rpx|px)$/i, '').trim());
  return Number.isFinite(n) ? n : null;
}

export function walkAstNodes(root, visitor) {
  if (!root || typeof root !== 'object') return;
  visitor(root);
  if (Array.isArray(root.children)) {
    for (const child of root.children) walkAstNodes(child, visitor);
  }
}

export function matchSimpleSelector(node, selector) {
  if (!node || node.type !== 'tag' || !selector) return false;
  const trimmed = String(selector).trim();
  if (!trimmed) return false;
  // Support last compound segment for descendant selectors like ".wrap #myCanvas"
  const lastPart = trimmed.split(/\s+/).pop();
  const tokens = lastPart.match(/#[\w-]+|\.[\w-]+|\[[^\]]+\]|[A-Za-z][\w-]*/g) || [];
  if (tokens.length === 0) return false;
  const attribs = node.attribs || {};
  const classes = String(attribs.class || '').split(/\s+/).filter(Boolean);
  for (const tok of tokens) {
    if (tok.startsWith('#')) {
      if (attribs.id !== tok.slice(1)) return false;
    } else if (tok.startsWith('.')) {
      if (!classes.includes(tok.slice(1))) return false;
    } else if (tok.startsWith('[')) {
      const m = /^\[([\w-]+)(?:=["']?([^"'\]]*)["']?)?\]$/.exec(tok);
      if (!m) return false;
      const [, attrName, expected] = m;
      if (!(attrName in attribs)) return false;
      if (expected !== undefined && String(attribs[attrName]) !== expected) return false;
    } else {
      if (String(node.name || '').toLowerCase() !== tok.toLowerCase()) return false;
    }
  }
  return true;
}

export function findMatchingAstNodes(root, selector) {
  const matches = [];
  walkAstNodes(root, (node) => {
    if (matchSimpleSelector(node, selector)) matches.push(node);
  });
  return matches;
}

export function findNodeByTagAndId(root, tagName, idVal) {
  let found = null;
  walkAstNodes(root, (node) => {
    if (found) return;
    if (node.type === 'tag' && String(node.name || '').toLowerCase() === tagName) {
      const attribs = node.attribs || {};
      if (attribs.id === idVal || attribs[`${tagName}-id`] === idVal) {
        found = node;
      }
    }
  });
  return found;
}

export function resolveScopeInstanceForNode(session, node) {
  const scopeId = node?.attribs?.['data-sim-scope'];
  if (scopeId && session.componentCache instanceof Map && session.componentCache.has(scopeId)) {
    return session.componentCache.get(scopeId);
  }
  return session.currentPageInstance || null;
}

export function resolveEventBinding(attribs, eventName) {
  if (!attribs || typeof attribs !== 'object') return null;
  const lower = String(eventName).toLowerCase();
  const candidates = [
    `bind${lower}`,
    `bind:${lower}`,
    `catch${lower}`,
    `catch:${lower}`,
    `mut-bind:${lower}`,
    `capture-bind:${lower}`,
    `capture-catch:${lower}`
  ];
  for (const key of candidates) {
    const val = attribs[key];
    if (typeof val === 'string' && val.trim()) {
      return { attr: key, method: val.trim() };
    }
  }
  return null;
}

export function collectDataset(attribs) {
  const ds = {};
  if (!attribs) return ds;
  for (const [k, v] of Object.entries(attribs)) {
    if (!k.startsWith('data-') || k.startsWith('data-sim-')) continue;
    const camel = k.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
    ds[camel] = v;
  }
  return ds;
}

export function dispatchNativeNodeEvent(session, node, eventName, detail = {}) {
  if (!node || session.isClosed) return false;
  const binding = resolveEventBinding(node.attribs, eventName);
  if (!binding?.method) return false;
  const scopeId = node.attribs?.['data-sim-scope'] ?? null;
  const id = node.attribs?.id ?? '';
  const dataset = collectDataset(node.attribs);
  const payload = {
    type: eventName,
    timeStamp: Date.now(),
    target: { id, dataset, offsetLeft: 0, offsetTop: 0 },
    currentTarget: { id, dataset, offsetLeft: 0, offsetTop: 0 },
    detail: detail ?? {},
    mark: {}
  };
  try {
    session.__bumpRenderEpoch?.();
    session.callScopeMethod(scopeId, binding.method, payload);
    session.__bumpRenderEpoch?.();
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves a dotted expression like `mapCfg.markers` from a scope's `data` object.
 */
export function getByDotPath(obj, expr) {
  if (!obj || typeof obj !== 'object' || !expr) return undefined;
  const cleaned = String(expr).trim();
  if (!/^[A-Za-z_$][\w$.[\]]*$/.test(cleaned)) return undefined;
  const parts = cleaned.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let cur = obj;
  for (const p of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[p];
  }
  return cur;
}

/**
 * Extracts raw WXML attribute bindings (e.g. `markers="{{storePins}}"`) from the current
 * page's raw `.wxml` source so complex object/array props (markers, polyline, circles,
 * polygons, danmu-list) can be resolved directly from live `page.data` / `component.data`
 * even though `@mpcore/simulator` stringifies attributes on the rendered DOM tree.
 */
export function extractTagAttrBindingExprs(session, tagName, idVal) {
  const bindings = {};
  try {
    const page = session.currentPageInstance;
    const route = String(page?.route || '').replace(/^\/+/, '');
    if (!route) return bindings;
    const mpRoot = session.project?.miniprogramRootPath;
    if (!mpRoot) return bindings;
    const wxmlPath = path.resolve(mpRoot, `${route}.wxml`);
    const raw = session.project?.artifactSource?.readText?.(wxmlPath) ||
      (fs.existsSync(wxmlPath) ? fs.readFileSync(wxmlPath, 'utf8') : null);
    if (!raw) return bindings;
    const tagRe = new RegExp(`<${tagName}\\b([^>]*)>`, 'gi');
    let match;
    while ((match = tagRe.exec(raw)) !== null) {
      const attrChunk = match[1];
      if (idVal) {
        const idMatch = /\bid=["']([^"']+)["']/i.exec(attrChunk);
        if (idMatch && idMatch[1] !== idVal && !idMatch[1].includes('{{')) continue;
      }
      for (const am of attrChunk.matchAll(/([a-zA-Z0-9_-]+)=["']\{\{\s*([^}]+?)\s*\}\}["']/g)) {
        bindings[am[1]] = am[2].trim();
      }
      if (Object.keys(bindings).length > 0) break;
    }
  } catch {
    // ignore template lookup failure
  }
  return bindings;
}

export function resolveRichTagProp(session, node, tagName, attrName, fallbackKeys = []) {
  const scopeInst = resolveScopeInstanceForNode(session, node);
  const scopeData = scopeInst?.data || {};
  const idVal = node?.attribs?.id || '';
  const bindings = extractTagAttrBindingExprs(session, tagName, idVal);
  if (bindings[attrName]) {
    const val = getByDotPath(scopeData, bindings[attrName]);
    if (val !== undefined) return val;
  }
  const attrVal = node?.attribs?.[attrName];
  if (typeof attrVal === 'string' && attrVal.trim()) {
    if (attrVal.startsWith('[') || attrVal.startsWith('{')) {
      try {
        return JSON.parse(attrVal);
      } catch {
        // String([object Object]) case — fall through to scopeData heuristic
      }
    }
  }
  for (const key of [attrName, ...fallbackKeys]) {
    if (scopeData && Object.prototype.hasOwnProperty.call(scopeData, key)) {
      return scopeData[key];
    }
  }
  return undefined;
}

export function readImageDimensionsFromBuffer(buf) {
  if (!buf || buf.length < 16) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A, IHDR width/height at offset 16..24
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47 && buf.length >= 24) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF: GIF87a / GIF89a
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46 && buf.length >= 10) {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // JPEG SOF0/SOF2 scan
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) {
        i += 1;
        continue;
      }
      const marker = buf[i + 1];
      if (marker === 0xc0 || marker === 0xc2) {
        return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) };
      }
      const len = buf.readUInt16BE(i + 2);
      if (len < 2) break;
      i += 2 + len;
    }
  }
  return null;
}
