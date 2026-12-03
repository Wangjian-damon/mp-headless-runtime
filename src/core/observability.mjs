/**
 * Report 3.0 Observability & Deep Mini-Program Performance Audits (v0.19.0)
 *
 * Zero external runtime dependencies:
 * - Page Route Coverage (`app.json` pages + subPackages vs executed routes)
 * - Page Interaction Flow Graph (nodes + directed transition edges)
 * - WeChat MiniTest-style performance rules:
 *     - `redundant-setdata` (setData keys never referenced in route WXML bindings)
 *     - `duplicate-network-request` (same endpoint called repeatedly within a single case)
 *     - `serial-request-waterfall` (3+ requests chained serially instead of `Promise.all`)
 * - Joint Steps + Network + setData Millisecond Timeline Waterfall
 * - Opt-in V8 CPU Profiler (`node:inspector/promises` -> `.cpuprofile` + hot-function summary)
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { redactUrl } from './redaction.mjs';

const FRAMEWORK_INTERNAL_SETDATA_KEYS = new Set([
  'root',
  'cn',
  '$eS',
  '$eA',
  'uP',
  'uR',
  'uRIF',
  'uS',
  'uT',
  'uI',
  'eO',
  '__webviewId__',
  '__key__',
  '__wxExparserNodeId__'
]);

const JS_KEYWORDS = new Set([
  'true', 'false', 'null', 'undefined', 'NaN', 'Infinity',
  'typeof', 'instanceof', 'in', 'of', 'new', 'void', 'delete',
  'return', 'if', 'else', 'for', 'while', 'do', 'switch', 'case',
  'break', 'continue', 'try', 'catch', 'finally', 'throw',
  'Math', 'JSON', 'Date', 'Array', 'Object', 'String', 'Number', 'Boolean', 'RegExp',
  'parseInt', 'parseFloat', 'isNaN', 'isFinite', 'encodeURIComponent', 'decodeURIComponent',
  'index', 'item'
]);

export function normalizeRoutePath(route) {
  if (typeof route !== 'string') return null;
  const trimmed = route.trim();
  if (!trimmed) return null;
  const firstToken = trimmed.split(/\s+/)[0];
  const noQuery = firstToken.split('?')[0].split('#')[0].trim();
  if (!noQuery || /[(){}\[\]]/.test(noQuery)) return null;
  const clean = noQuery.replace(/^\/+/, '').replace(/\/+$/, '');
  if (!clean) return null;
  return `/${clean}`;
}

export function isFrameworkInternalSetDataKey(rootKey) {
  if (!rootKey || typeof rootKey !== 'string') return true;
  if (FRAMEWORK_INTERNAL_SETDATA_KEYS.has(rootKey)) return true;
  if (rootKey.startsWith('_') || rootKey.startsWith('$')) return true;
  if (/^r\d+$/.test(rootKey)) return true;
  return false;
}

/**
 * Extracts all declared routes (main package + subPackages/subpackages) from app.json
 * and computes execution coverage across a run's results.
 */
export async function computeRouteCoverage(miniprogramRoot, results = []) {
  const empty = {
    totalDeclaredRoutes: 0,
    coveredCount: 0,
    uncoveredCount: 0,
    coveragePct: 0,
    coveredRoutes: [],
    uncoveredRoutes: [],
    extraVisitedRoutes: [],
    byPackage: []
  };
  if (!miniprogramRoot) return empty;

  let appJson;
  try {
    const raw = await fs.readFile(path.join(path.resolve(miniprogramRoot), 'app.json'), 'utf8');
    appJson = JSON.parse(raw);
  } catch {
    return empty;
  }

  const declaredSet = new Set();
  const packageRoutes = new Map();
  const addPkgRoute = (pkgName, route) => {
    const norm = normalizeRoutePath(route);
    if (!norm) return;
    declaredSet.add(norm);
    if (!packageRoutes.has(pkgName)) packageRoutes.set(pkgName, new Set());
    packageRoutes.get(pkgName).add(norm);
  };

  for (const p of Array.isArray(appJson?.pages) ? appJson.pages : []) {
    addPkgRoute('main', p);
  }
  const subPkgs = [
    ...(Array.isArray(appJson?.subPackages) ? appJson.subPackages : []),
    ...(Array.isArray(appJson?.subpackages) ? appJson.subpackages : [])
  ];
  for (const sp of subPkgs) {
    const pkgRoot = String(sp?.root || '').replace(/^\/+|\/+$/g, '');
    if (!pkgRoot) continue;
    for (const p of Array.isArray(sp?.pages) ? sp.pages : []) {
      const subRel = String(p || '').replace(/^\/+/, '');
      if (!subRel) continue;
      addPkgRoute(pkgRoot, `${pkgRoot}/${subRel}`);
    }
  }

  // Collect visited routes from results
  const visitedSet = new Set();
  const addVisited = (r) => {
    const norm = normalizeRoutePath(r);
    if (norm) visitedSet.add(norm);
  };

  for (const r of Array.isArray(results) ? results : []) {
    addVisited(r?.route);
    if (Array.isArray(r?.routeTransitions)) {
      for (const tr of r.routeTransitions) {
        addVisited(tr?.from);
        addVisited(tr?.to);
      }
    }
    if (Array.isArray(r?.steps)) {
      for (const st of r.steps) {
        if (st?.op === 'switchTab' || st?.op === 'routeAssert') {
          addVisited(st.target);
          if (typeof st.expected === 'string') addVisited(st.expected);
          if (typeof st.actual === 'string') addVisited(st.actual);
          if (st.actual && typeof st.actual === 'object' && typeof st.actual.route === 'string') {
            addVisited(st.actual.route);
          }
        }
      }
    }
    if (Array.isArray(r?.setDataTelemetry)) {
      for (const sd of r.setDataTelemetry) {
        addVisited(sd?.route);
      }
    }
  }

  const coveredRoutes = [...declaredSet].filter((rt) => visitedSet.has(rt)).sort();
  const uncoveredRoutes = [...declaredSet].filter((rt) => !visitedSet.has(rt)).sort();
  const extraVisitedRoutes = [...visitedSet].filter((rt) => !declaredSet.has(rt)).sort();
  const totalDeclaredRoutes = declaredSet.size;
  const coveredCount = coveredRoutes.length;
  const uncoveredCount = uncoveredRoutes.length;
  const coveragePct = totalDeclaredRoutes > 0
    ? Math.round((coveredCount / totalDeclaredRoutes) * 1000) / 10
    : 0;

  const byPackage = [];
  for (const [pkgName, routesSet] of packageRoutes.entries()) {
    const pkgAll = [...routesSet].sort();
    const pkgCovered = pkgAll.filter((rt) => visitedSet.has(rt));
    const pkgUncovered = pkgAll.filter((rt) => !visitedSet.has(rt));
    byPackage.push({
      package: pkgName,
      total: pkgAll.length,
      covered: pkgCovered.length,
      coveragePct: pkgAll.length > 0 ? Math.round((pkgCovered.length / pkgAll.length) * 1000) / 10 : 0,
      uncoveredRoutes: pkgUncovered
    });
  }

  return {
    totalDeclaredRoutes,
    coveredCount,
    uncoveredCount,
    coveragePct,
    coveredRoutes,
    uncoveredRoutes,
    extraVisitedRoutes,
    byPackage
  };
}

/**
 * Builds a directed Page Interaction Flow Graph (nodes = routes, edges = navigation transitions)
 * from executed case results.
 */
export function buildPageFlowGraph(results = []) {
  const nodesMap = new Map();
  const edgesMap = new Map();
  let totalTransitions = 0;

  const touchNode = (rawRoute, { passed = true, durationMs = 0, caseId = null, countVisit = true } = {}) => {
    const id = normalizeRoutePath(rawRoute);
    if (!id) return null;
    let node = nodesMap.get(id);
    if (!node) {
      node = {
        id,
        visits: 0,
        passCount: 0,
        failCount: 0,
        totalDurationMs: 0,
        durationSamples: 0,
        cases: new Set()
      };
      nodesMap.set(id, node);
    }
    if (countVisit) {
      node.visits += 1;
      if (passed) node.passCount += 1;
      else node.failCount += 1;
    }
    if (durationMs > 0) {
      node.totalDurationMs += durationMs;
      node.durationSamples += 1;
    }
    if (caseId) node.cases.add(caseId);
    return id;
  };

  const addEdge = (rawFrom, rawTo, trigger = 'navigate', passed = true) => {
    const from = normalizeRoutePath(rawFrom);
    const to = normalizeRoutePath(rawTo);
    if (!from || !to || from === to) return;
    const cleanTrigger = String(trigger || 'navigate').slice(0, 40);
    const key = `${from}|${to}|${cleanTrigger}`;
    let edge = edgesMap.get(key);
    if (!edge) {
      edge = { from, to, trigger: cleanTrigger, count: 0, failCount: 0 };
      edgesMap.set(key, edge);
    }
    edge.count += 1;
    if (!passed) edge.failCount += 1;
    totalTransitions += 1;
  };

  for (const r of Array.isArray(results) ? results : []) {
    const passed = r.status === 'PASS' || r.status === 'FLAKY' || r.status === 'EXPECTED_FAIL';
    const entryRoute = normalizeRoutePath(r.route);
    if (entryRoute) {
      touchNode(entryRoute, { passed, durationMs: Number(r.durationMs) || 0, caseId: r.caseId, countVisit: true });
    }

    if (Array.isArray(r.routeTransitions) && r.routeTransitions.length > 0) {
      for (const tr of r.routeTransitions) {
        const from = normalizeRoutePath(tr.from);
        const to = normalizeRoutePath(tr.to);
        if (from && !nodesMap.has(from)) {
          touchNode(from, { passed, durationMs: 0, caseId: r.caseId, countVisit: true });
        }
        if (to) {
          touchNode(to, { passed, durationMs: 0, caseId: r.caseId, countVisit: true });
        }
        if (from && to && from !== to) {
          addEdge(from, to, tr.trigger || 'navigate', passed);
        }
      }
    } else if (Array.isArray(r.steps) && r.steps.length > 0) {
      // Fallback inference from steps when routeTransitions wasn't populated
      let cur = entryRoute;
      for (const st of r.steps) {
        let next = null;
        let trigger = st.op;
        if (st.op === 'switchTab' && typeof st.target === 'string') {
          next = normalizeRoutePath(st.target);
          trigger = 'switchTab';
        } else if (st.op === 'routeAssert') {
          const cand =
            (st.actual && typeof st.actual === 'object' ? st.actual.route : null) ||
            (typeof st.expected === 'string' ? st.expected : null) ||
            st.target;
          next = normalizeRoutePath(cand);
          trigger = 'navigate';
        }
        if (next && cur && next !== cur) {
          touchNode(next, { passed, durationMs: 0, caseId: r.caseId, countVisit: true });
          addEdge(cur, next, trigger, passed);
          cur = next;
        }
      }
    }
  }

  const nodes = [...nodesMap.values()]
    .map((n) => ({
      id: n.id,
      visits: n.visits,
      passCount: n.passCount,
      failCount: n.failCount,
      caseCount: n.cases.size,
      avgDurationMs: n.durationSamples > 0 ? Math.round((n.totalDurationMs / n.durationSamples) * 10) / 10 : 0,
      status: n.failCount > 0 ? 'fail' : 'pass'
    }))
    .sort((a, b) => b.visits - a.visits || a.id.localeCompare(b.id));

  const edges = [...edgesMap.values()].sort((a, b) => b.count - a.count || a.from.localeCompare(b.from));

  return {
    nodeCount: nodes.length,
    edgeCount: edges.length,
    totalTransitions,
    nodes,
    edges
  };
}

/**
 * Extracts root data identifiers referenced inside WXML Mustache `{{...}}` bindings
 * for a given route (recursively resolving local `<include>` / `<import>` up to depth 3).
 */
async function readWxmlWithIncludes(miniprogramRoot, absWxmlPath, depth = 0, visited = new Set()) {
  if (depth > 3) return '';
  const resolved = path.resolve(absWxmlPath);
  const absRoot = path.resolve(miniprogramRoot);
  if (!resolved.startsWith(absRoot)) return '';
  if (visited.has(resolved)) return '';
  visited.add(resolved);

  let content;
  try {
    content = await fs.readFile(resolved, 'utf8');
  } catch {
    return '';
  }

  const includeMatches = [...content.matchAll(/<(?:include|import)\s+[^>]*src=["']([^"']+)["']/gi)];
  let combined = content;
  for (const m of includeMatches) {
    const rawSrc = m[1];
    if (!rawSrc) continue;
    const childPath = rawSrc.startsWith('/')
      ? path.join(absRoot, rawSrc.slice(1))
      : path.resolve(path.dirname(resolved), rawSrc);
    const withExt = childPath.endsWith('.wxml') ? childPath : `${childPath}.wxml`;
    combined += `\n${await readWxmlWithIncludes(absRoot, withExt, depth + 1, visited)}`;
  }
  return combined;
}

export function extractWxmlBoundIdentifiers(wxmlSource) {
  if (typeof wxmlSource !== 'string' || !wxmlSource) {
    return { bindings: [], hasDynamicSpread: false };
  }
  // Strip HTML/WXML comments and <wxs> blocks before scanning expressions
  const clean = wxmlSource
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<wxs\b[\s\S]*?<\/wxs>/gi, ' ');

  const ids = new Set();
  let hasDynamicSpread = false;

  // Match {{ ... }} expressions
  const mustacheRe = /\{\{([\s\S]*?)\}\}/g;
  let m;
  while ((m = mustacheRe.exec(clean)) !== null) {
    const expr = m[1];
    if (/\.\.\./.test(expr)) {
      hasDynamicSpread = true;
    }
    // Strip quoted string literals so words inside strings aren't mistaken for keys
    const noStrings = expr
      .replace(/'(?:\\.|[^'\\])*'/g, ' ')
      .replace(/"(?:\\.|[^"\\])*"/g, ' ');
    // Strip property accesses after dot (e.g. `user.name` -> keep `user`, ignore `.name`)
    const noDotProps = noStrings.replace(/\.\s*[A-Za-z_$][A-Za-z0-9_$]*/g, ' ');
    // Strip object literal keys followed by single colon (e.g. `{ foo: bar }` -> keep `bar`)
    const tokenRe = /\b([A-Za-z_$][A-Za-z0-9_$]*)\b/g;
    let tm;
    while ((tm = tokenRe.exec(noDotProps)) !== null) {
      const ident = tm[1];
      if (!JS_KEYWORDS.has(ident)) {
        ids.add(ident);
      }
    }
  }

  // Also capture wx:for-item / wx:for-index / wx:key bare attribute names
  const wxAttrRe = /\bwx:(?:for|if|elif|key)=["']([A-Za-z_$][A-Za-z0-9_$]*)["']/g;
  while ((m = wxAttrRe.exec(clean)) !== null) {
    if (!JS_KEYWORDS.has(m[1])) ids.add(m[1]);
  }

  return {
    bindings: [...ids],
    hasDynamicSpread
  };
}

export async function loadRouteWxmlBindings(miniprogramRoot, routes = []) {
  const result = {};
  if (!miniprogramRoot) return result;
  const absRoot = path.resolve(miniprogramRoot);
  const uniqueRoutes = [...new Set((routes || []).map(normalizeRoutePath).filter(Boolean))];
  for (const rt of uniqueRoutes) {
    const relWxml = `${rt.slice(1)}.wxml`;
    const absWxml = path.join(absRoot, relWxml);
    const source = await readWxmlWithIncludes(absRoot, absWxml);
    if (!source) continue;
    const parsed = extractWxmlBoundIdentifiers(source);
    // Compiled Taro pages use `<template is="taro_tmpl" data="{{root:root}}" />`;
    // skip static redundant-setdata checks on pure Taro/template-tree wrappers.
    const isTaroWrapper = /taro_tmpl|data=["']\{\{\s*root\s*:\s*root\s*\}\}["']/.test(source);
    result[rt] = {
      bindings: parsed.bindings,
      hasDynamicSpread: parsed.hasDynamicSpread || isTaroWrapper
    };
  }
  return result;
}

const VIRTUAL_WXML_BINDINGS_CACHE = new WeakMap();

export function buildRouteWxmlBindingsFromVirtualFiles(virtualFiles, routes = []) {
  const result = {};
  if (!(virtualFiles instanceof Map)) return result;
  let routeCache = VIRTUAL_WXML_BINDINGS_CACHE.get(virtualFiles);
  if (!routeCache) {
    routeCache = new Map();
    VIRTUAL_WXML_BINDINGS_CACHE.set(virtualFiles, routeCache);
  }
  const uniqueRoutes = [...new Set((routes || []).map(normalizeRoutePath).filter(Boolean))];
  const resolveVirtualWxml = (relPosix, depth = 0, visited = new Set()) => {
    if (depth > 3 || visited.has(relPosix)) return '';
    visited.add(relPosix);
    const content = virtualFiles.get(relPosix);
    if (typeof content !== 'string') return '';
    let combined = content;
    const dirPosix = path.posix.dirname(relPosix);
    for (const m of content.matchAll(/<(?:include|import)\s+[^>]*src=["']([^"']+)["']/gi)) {
      const rawSrc = m[1];
      if (!rawSrc) continue;
      let child = rawSrc.startsWith('/') ? rawSrc.slice(1) : path.posix.normalize(path.posix.join(dirPosix, rawSrc));
      if (!child.endsWith('.wxml')) child = `${child}.wxml`;
      combined += `\n${resolveVirtualWxml(child, depth + 1, visited)}`;
    }
    return combined;
  };

  for (const rt of uniqueRoutes) {
    if (routeCache.has(rt)) {
      const cached = routeCache.get(rt);
      if (cached) result[rt] = cached;
      continue;
    }
    const relWxml = `${rt.slice(1)}.wxml`;
    const source = resolveVirtualWxml(relWxml);
    if (!source) {
      routeCache.set(rt, null);
      continue;
    }
    const parsed = extractWxmlBoundIdentifiers(source);
    const isTaroWrapper = /taro_tmpl|data=["']\{\{\s*root\s*:\s*root\s*\}\}["']/.test(source);
    const entry = {
      bindings: parsed.bindings,
      hasDynamicSpread: parsed.hasDynamicSpread || isTaroWrapper
    };
    routeCache.set(rt, entry);
    result[rt] = entry;
  }
  return result;
}

/**
 * WeChat MiniTest signature audit #1: Detects `setData` writes of keys that are never
 * referenced in the route's WXML template bindings (wasting bridge serialization bandwidth).
 */
export function detectRedundantSetData({ setDataLog = [], routeWxmlBindings = null, options = {} } = {}) {
  if (!Array.isArray(setDataLog) || setDataLog.length === 0 || !routeWxmlBindings) return [];
  const minBytes = options.redundantSetDataMinBytes ?? 512;
  const minCalls = options.redundantSetDataMinCalls ?? 3;
  const stats = new Map();

  for (const entry of setDataLog) {
    const rt = normalizeRoutePath(entry?.route);
    if (!rt) continue;
    const meta = routeWxmlBindings[rt];
    if (!meta || meta.hasDynamicSpread || !Array.isArray(meta.bindings) || meta.bindings.length === 0) {
      continue;
    }
    const boundSet = new Set(meta.bindings);
    const keys = Array.isArray(entry.keys) ? entry.keys : [];
    if (keys.length === 0) continue;
    const perKeyBytes = Math.round((Number(entry.bytes) || 0) / keys.length);

    for (const rawKey of keys) {
      const rootKey = String(rawKey || '').split(/[.[]/)[0];
      if (!rootKey || isFrameworkInternalSetDataKey(rootKey)) continue;
      if (boundSet.has(rootKey)) continue;
      const mapKey = `${rt}|${rootKey}`;
      const cur = stats.get(mapKey) || { route: rt, key: rootKey, count: 0, totalBytes: 0 };
      const exactBytes =
        entry.keyBytes && typeof entry.keyBytes[rawKey] === 'number'
          ? entry.keyBytes[rawKey]
          : perKeyBytes;
      cur.count += 1;
      cur.totalBytes += exactBytes;
      stats.set(mapKey, cur);
    }
  }

  const issues = [];
  for (const item of stats.values()) {
    if (item.totalBytes < minBytes && item.count < minCalls) continue;
    const kb = (item.totalBytes / 1024).toFixed(1);
    issues.push({
      rule: 'redundant-setdata',
      category: 'performance',
      severity: 'warning',
      selector: `${item.route}#${item.key}`,
      text: `${item.key} (${item.count}次 / ~${kb}KB)`,
      rect: null,
      message: `页面 ${item.route} 的 setData 写入了未在 WXML 模板绑定的字段「${item.key}」（写入 ${item.count} 次，累计约 ${kb}KB）`,
      suggestion: `将与渲染无关的状态挂在 Page 实例属性（如 this._${item.key}）而非 this.setData，减少逻辑层与视图层通信开销。`,
      metrics: { route: item.route, key: item.key, count: item.count, approxBytes: item.totalBytes }
    });
  }
  return issues;
}

/**
 * WeChat MiniTest signature audit #2 & #3:
 * - `duplicate-network-request`: Same METHOD + URL endpoint called >= N times in one case
 * - `serial-request-waterfall`: 3+ timed requests executed strictly sequentially instead of parallel `Promise.all`
 */
export function detectNetworkAnomalies(requestLogs = [], options = {}) {
  if (!Array.isArray(requestLogs) || requestLogs.length === 0) return [];
  const duplicateThreshold = options.duplicateRequestThreshold ?? 3;
  const minSerialCount = options.serialWaterfallMinCount ?? 3;
  const minSerialTotalMs = options.serialWaterfallMinMs ?? 120;
  const issues = [];

  // 1. Duplicate identical endpoint calls
  const endpointMap = new Map();
  for (const req of requestLogs) {
    if (!req?.url) continue;
    const method = String(req.method || 'GET').toUpperCase();
    const safeUrl = redactUrl(String(req.url));
    let keyUrl = safeUrl;
    try {
      const u = new URL(safeUrl);
      const sortedParams = [...u.searchParams.entries()]
        .filter(([k]) => !/^(?:_|t|ts|timestamp|nonce|rnd)$/i.test(k))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([k, v]) => `${k}=${v}`)
        .join('&');
      keyUrl = `${u.origin}${u.pathname}${sortedParams ? `?${sortedParams}` : ''}`;
    } catch {
      keyUrl = safeUrl;
    }
    const key = `${method} ${keyUrl}`;
    const cur = endpointMap.get(key) || { method, url: keyUrl, count: 0 };
    cur.count += 1;
    endpointMap.set(key, cur);
  }
  for (const ep of endpointMap.values()) {
    if (ep.count >= duplicateThreshold) {
      issues.push({
        rule: 'duplicate-network-request',
        category: 'performance',
        severity: 'warning',
        selector: `${ep.method} ${ep.url}`,
        text: `${ep.count} 次重复请求`,
        rect: null,
        message: `单用例内对同一接口「${ep.method} ${ep.url}」发起 ${ep.count} 次重复请求（阈值 ${duplicateThreshold} 次）`,
        suggestion: '对同页并发或高频触发的接口做请求去重（in-flight dedupe）或短期内存缓存，降低首屏和交互抖动。',
        metrics: { method: ep.method, url: ep.url, count: ep.count, threshold: duplicateThreshold }
      });
    }
  }

  // 2. Serial request waterfall detection
  const timed = requestLogs
    .filter((r) => typeof r?.startedAt === 'number' && typeof r?.endedAt === 'number' && r.endedAt >= r.startedAt)
    .sort((a, b) => a.startedAt - b.startedAt);

  if (timed.length >= minSerialCount) {
    let bestChain = [];
    let chain = [timed[0]];
    for (let i = 1; i < timed.length; i += 1) {
      const prev = chain[chain.length - 1];
      const cur = timed[i];
      const gapMs = cur.startedAt - prev.endedAt;
      // Strictly sequential (no significant overlap) and closely chained (not separated by long user pauses)
      if (gapMs >= -2 && gapMs <= 250) {
        chain.push(cur);
      } else {
        if (chain.length > bestChain.length) bestChain = chain;
        chain = [cur];
      }
    }
    if (chain.length > bestChain.length) bestChain = chain;

    if (bestChain.length >= minSerialCount) {
      const totalSpanMs = Math.round(bestChain[bestChain.length - 1].endedAt - bestChain[0].startedAt);
      const sumReqMs = Math.round(
        bestChain.reduce((acc, r) => acc + Math.max(0, Number(r.durationMs) || (r.endedAt - r.startedAt)), 0)
      );
      if (totalSpanMs >= minSerialTotalMs) {
        const urls = bestChain.slice(0, 4).map((r) => {
          try {
            return new URL(redactUrl(r.url)).pathname;
          } catch {
            return redactUrl(String(r.url || '')).slice(0, 40);
          }
        });
        issues.push({
          rule: 'serial-request-waterfall',
          category: 'performance',
          severity: 'warning',
          selector: urls.join(' → '),
          text: `${bestChain.length} 个串行请求 / ${totalSpanMs}ms`,
          rect: null,
          message: `检测到 ${bestChain.length} 个网络请求连续串行阻塞（总跨度 ${totalSpanMs}ms，请求累加 ${sumReqMs}ms）：${urls.join(' → ')}`,
          suggestion: '将无前后强依赖的接口改用 Promise.all 并发拉取，显著缩短页面首屏加载时间。',
          metrics: { count: bestChain.length, totalSpanMs, sumReqMs, urls }
        });
      }
    }
  }

  return issues;
}

/**
 * Builds a normalized 3-lane millisecond timeline waterfall combining:
 * 1. Test Steps
 * 2. Network Requests (`wx.request`)
 * 3. `setData` Bridge Updates
 */
export function buildTimelineWaterfall({
  caseStartAt = null,
  caseDurationMs = 0,
  steps = [],
  networkLogs = [],
  setDataLog = []
} = {}) {
  const candidateStarts = [];
  if (typeof caseStartAt === 'number' && Number.isFinite(caseStartAt)) candidateStarts.push(caseStartAt);
  for (const r of networkLogs || []) {
    if (typeof r?.startedAt === 'number') candidateStarts.push(r.startedAt);
  }
  for (const s of setDataLog || []) {
    if (typeof s?.at === 'number') candidateStarts.push(s.at);
  }
  for (const st of steps || []) {
    if (typeof st?.startedAt === 'number') candidateStarts.push(st.startedAt);
  }
  const t0 = candidateStarts.length > 0 ? Math.min(...candidateStarts) : 0;

  let cursorMs = 0;
  const stepLane = (steps || []).slice(0, 120).map((st) => {
    const dur = Math.max(0, Math.round((Number(st.durationMs) || 0) * 10) / 10);
    const startOffsetMs =
      typeof st.startedAt === 'number' && t0 > 0
        ? Math.max(0, Math.round((st.startedAt - t0) * 10) / 10)
        : Math.round(cursorMs * 10) / 10;
    cursorMs = Math.max(cursorMs + dur, startOffsetMs + dur);
    return {
      index: st.index ?? 0,
      op: st.op || 'step',
      target: String(st.target || '').slice(0, 48),
      status: st.status || 'PASS',
      startOffsetMs,
      durationMs: dur
    };
  });

  const requestLane = (networkLogs || []).slice(0, 100).map((req) => {
    const safeUrl = redactUrl(String(req.url || ''));
    let shortUrl = safeUrl;
    try {
      const u = new URL(safeUrl);
      shortUrl = `${u.pathname}${u.search}`.slice(0, 64) || safeUrl.slice(0, 64);
    } catch {
      shortUrl = safeUrl.slice(0, 64);
    }
    const startOffsetMs =
      typeof req.startedAt === 'number' && t0 > 0
        ? Math.max(0, Math.round((req.startedAt - t0) * 10) / 10)
        : 0;
    const dur =
      typeof req.durationMs === 'number'
        ? Math.max(0, Math.round(req.durationMs * 10) / 10)
        : typeof req.startedAt === 'number' && typeof req.endedAt === 'number'
        ? Math.max(0, Math.round((req.endedAt - req.startedAt) * 10) / 10)
        : 1;
    return {
      method: String(req.method || 'GET').toUpperCase(),
      url: shortUrl,
      statusCode: req.statusCode ?? null,
      matched: req.matched !== false,
      passthrough: Boolean(req.passthrough),
      startOffsetMs,
      durationMs: dur
    };
  });

  const setDataLane = (setDataLog || []).slice(0, 150).map((sd) => {
    const startOffsetMs =
      typeof sd.at === 'number' && t0 > 0
        ? Math.max(0, Math.round((sd.at - t0) * 10) / 10)
        : 0;
    return {
      route: normalizeRoutePath(sd.route) || sd.route || '',
      keys: Array.isArray(sd.keys) ? sd.keys.slice(0, 5) : [],
      keyCount: Number(sd.keyCount) || (Array.isArray(sd.keys) ? sd.keys.length : 0),
      bytes: Number(sd.bytes) || 0,
      startOffsetMs
    };
  });

  let maxEnd = Math.max(1, Number(caseDurationMs) || 0);
  for (const s of stepLane) maxEnd = Math.max(maxEnd, s.startOffsetMs + s.durationMs);
  for (const r of requestLane) maxEnd = Math.max(maxEnd, r.startOffsetMs + r.durationMs);
  for (const d of setDataLane) maxEnd = Math.max(maxEnd, d.startOffsetMs + 1);

  return {
    totalMs: Math.round(maxEnd * 10) / 10,
    steps: stepLane,
    requests: requestLane,
    setData: setDataLane
  };
}

/**
 * Opt-in V8 CPU Profiler built on Node's standard `node:inspector/promises`.
 * Zero external dependencies and zero overhead when disabled.
 */
export async function startCpuProfiler({ samplingIntervalUs = 1000 } = {}) {
  try {
    const { Session } = await import('node:inspector/promises');
    const session = new Session();
    session.connect();
    await session.post('Profiler.enable');
    await session.post('Profiler.setSamplingInterval', { interval: samplingIntervalUs });
    await session.post('Profiler.start');
    return { session, startedAt: performance.now() };
  } catch (err) {
    return { session: null, error: String(err?.message || err) };
  }
}

export function summarizeCpuProfile(profile, profilePath = null) {
  if (!profile || !Array.isArray(profile.nodes)) {
    return null;
  }
  const nodeById = new Map();
  for (const n of profile.nodes) {
    nodeById.set(n.id, n);
  }
  const samples = Array.isArray(profile.samples) ? profile.samples : [];
  const timeDeltas = Array.isArray(profile.timeDeltas) ? profile.timeDeltas : [];

  let totalUs = 0;
  let idleUs = 0;
  const agg = new Map();

  for (let i = 0; i < samples.length; i += 1) {
    const node = nodeById.get(samples[i]);
    const deltaUs = Number(timeDeltas[i]) || 0;
    totalUs += deltaUs;
    const cf = node?.callFrame || {};
    const fnName = cf.functionName || '(anonymous)';
    if (fnName === '(idle)' || fnName === '(program)' || fnName === '(root)') {
      idleUs += deltaUs;
      continue;
    }
    const rawUrl = String(cf.url || '');
    const shortUrl = rawUrl.startsWith('file://') ? rawUrl.replace(/^file:\/\//, '') : rawUrl;
    const displayUrl = shortUrl ? path.basename(shortUrl) : '(native)';
    const lineNumber = typeof cf.lineNumber === 'number' ? cf.lineNumber + 1 : 0;
    const key = `${fnName}|${displayUrl}|${lineNumber}`;
    const cur = agg.get(key) || {
      functionName: fnName,
      url: displayUrl,
      lineNumber,
      selfTimeUs: 0,
      hitCount: 0
    };
    cur.selfTimeUs += deltaUs;
    cur.hitCount += 1;
    agg.set(key, cur);
  }

  const activeUs = Math.max(0, totalUs - idleUs);
  const denomUs = activeUs > 0 ? activeUs : Math.max(1, totalUs);
  const topFunctions = [...agg.values()]
    .sort((a, b) => b.selfTimeUs - a.selfTimeUs)
    .slice(0, 12)
    .map((f) => ({
      functionName: f.functionName,
      url: f.url,
      lineNumber: f.lineNumber,
      selfTimeMs: Math.round((f.selfTimeUs / 1000) * 100) / 100,
      selfPct: Math.round((f.selfTimeUs / denomUs) * 1000) / 10,
      hitCount: f.hitCount
    }));

  const durationUs =
    typeof profile.endTime === 'number' && typeof profile.startTime === 'number' && profile.endTime > profile.startTime
      ? profile.endTime - profile.startTime
      : totalUs;

  return {
    profilePath,
    totalDurationMs: Math.round((durationUs / 1000) * 10) / 10,
    activeCpuMs: Math.round((activeUs / 1000) * 10) / 10,
    idleCpuMs: Math.round((idleUs / 1000) * 10) / 10,
    totalSamples: samples.length,
    topFunctions
  };
}

export async function stopCpuProfiler(handle, outFilePath, relProfilePath = 'profiles/cpu-profile.cpuprofile') {
  if (!handle?.session) {
    return handle?.error ? { error: handle.error, profilePath: null, topFunctions: [] } : null;
  }
  try {
    const { profile } = await handle.session.post('Profiler.stop');
    await handle.session.post('Profiler.disable').catch(() => {});
    handle.session.disconnect();
    if (outFilePath && profile) {
      await fs.mkdir(path.dirname(outFilePath), { recursive: true });
      await fs.writeFile(outFilePath, JSON.stringify(profile));
    }
    return summarizeCpuProfile(profile, relProfilePath);
  } catch (err) {
    try {
      handle.session.disconnect();
    } catch {
      // ignore
    }
    return { error: String(err?.message || err), profilePath: null, topFunctions: [] };
  }
}

export function recordRouteTransitionIfChanged(routeTransitions, lastRoute, currentRoute, trigger = 'navigate', step = 0) {
  const prev = normalizeRoutePath(lastRoute);
  const next = normalizeRoutePath(currentRoute);
  if (!next) return prev;
  if (prev && next !== prev) {
    routeTransitions.push({
      from: prev,
      to: next,
      trigger: String(trigger || 'navigate').slice(0, 40),
      step,
      at: Date.now()
    });
  }
  return next;
}

export function finalizeCaseObservability(caseResult, { caseStartAt = null, setDataLog = [] } = {}) {
  if (!caseResult || typeof caseResult !== 'object') return;
  const compactSetData = Array.isArray(setDataLog)
    ? setDataLog.slice(0, 150).map((sd) => ({
        at: sd.at,
        route: normalizeRoutePath(sd.route) || sd.route || '',
        keys: Array.isArray(sd.keys) ? sd.keys.slice(0, 8) : [],
        keyCount: Number(sd.keyCount) || (Array.isArray(sd.keys) ? sd.keys.length : 0),
        bytes: Number(sd.bytes) || 0
      }))
    : [];
  caseResult.setDataTelemetry = compactSetData;
  caseResult.timeline = buildTimelineWaterfall({
    caseStartAt,
    caseDurationMs: caseResult.durationMs,
    steps: caseResult.steps || [],
    networkLogs: caseResult.networkLogs || [],
    setDataLog: compactSetData
  });
}

export async function finalizeRunObservability({ digestRoot, results = [], cpuProfilerHandle = null, dir = null } = {}) {
  const [routeCoverage, cpuProfileSummary] = await Promise.all([
    computeRouteCoverage(digestRoot, results),
    cpuProfilerHandle
      ? stopCpuProfiler(
          cpuProfilerHandle,
          dir ? path.join(dir, 'profiles', 'cpu-profile.cpuprofile') : null,
          'profiles/cpu-profile.cpuprofile'
        )
      : Promise.resolve(null)
  ]);
  const flowGraph = buildPageFlowGraph(results);
  return { routeCoverage, flowGraph, cpuProfileSummary };
}

