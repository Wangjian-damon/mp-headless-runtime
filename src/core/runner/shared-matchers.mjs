/**
 * Shared matching, UX summary, variable interpolation, selector normalization,
 * polling, and sealed-run persistence helpers used by both the contract runner
 * (`runner.mjs`) and the programmatic Playwright-style runner (`test-runner.mjs`).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256, stableJson, toCsv, serializeDiagnosticValue } from '../evidence.mjs';
import { buildAiRunSummary } from '../ai-summary.mjs';
import {
  redactContractForEvidence,
  redactForEvidence,
  redactSensitiveData,
  redactString
} from '../redaction.mjs';
import { resolveAffectedRoutesFromChangedFiles } from '../risk-router.mjs';

export const TEARDOWN_NAV_REJECTION_RE = /navigateTo:fail\s+(?:target page was unloaded|runtime session closed)/i;
export const MOCK_MISS_REJECTION_RE = /No request mock matched in headless runtime(?::\s*(.+))?/i;

export function classifyRejectionKind(message) {
  if (typeof message === 'string' && MOCK_MISS_REJECTION_RE.test(message)) {
    return 'mock-miss';
  }
  return 'runtime';
}

export function extractMockMissUrl(message) {
  if (typeof message !== 'string') return null;
  const m = MOCK_MISS_REJECTION_RE.exec(message);
  return m && m[1] ? m[1].trim() : null;
}

/**
 * Formats any Promise rejection reason (Error, WeChat/HTTP response object, plain object,
 * primitive) into a concise human-readable message — never falling back to "[object Object]".
 */
export function formatRejectionReason(reason, serialized = null) {
  if (typeof serialized === 'object' && serialized !== null && typeof serialized.message === 'string' && serialized.message.trim()) {
    const name = typeof serialized.name === 'string' && serialized.name.trim() ? serialized.name.trim() : 'Error';
    return `${name}: ${serialized.message}`;
  }
  if (reason instanceof Error) {
    return `${reason.name || 'Error'}: ${reason.message || ''}`.trim();
  }
  if (reason && typeof reason === 'object') {
    const dataObj = reason.data && typeof reason.data === 'object' ? reason.data : null;
    const primary =
      (typeof dataObj?.msg === 'string' && dataObj.msg.trim()) ||
      (typeof dataObj?.message === 'string' && dataObj.message.trim()) ||
      (typeof dataObj?.errmsg === 'string' && dataObj.errmsg.trim()) ||
      (typeof reason.message === 'string' && reason.message.trim()) ||
      (typeof reason.msg === 'string' && reason.msg.trim()) ||
      (typeof reason.errMsg === 'string' && reason.errMsg.trim()) ||
      null;
    const code = dataObj?.code ?? reason.code ?? reason.errCode;
    const statusCode = reason.statusCode;
    const url = (typeof dataObj?.url === 'string' && dataObj.url.trim()) || (typeof reason.url === 'string' && reason.url.trim()) || null;
    if (primary) {
      const codePrefix = code !== undefined && code !== null && code !== '' ? `[${code}] ` : '';
      const meta = [];
      if (statusCode !== undefined && statusCode !== null) meta.push(`statusCode=${statusCode}`);
      if (url) meta.push(`url=${url}`);
      return `${codePrefix}${primary}${meta.length > 0 ? ` (${meta.join(', ')})` : ''}`;
    }
    try {
      const jsonStr = JSON.stringify(serialized !== null && serialized !== undefined ? serialized : reason);
      if (jsonStr && jsonStr !== '{}') {
        return jsonStr.length > 400 ? `${jsonStr.slice(0, 400)}…` : jsonStr;
      }
    } catch {
      // fall through
    }
  }
  const fallback = String(reason?.message ?? reason);
  if (fallback === '[object Object]') {
    try {
      const jsonStr = JSON.stringify(serialized ?? reason);
      if (jsonStr) return jsonStr.length > 400 ? `${jsonStr.slice(0, 400)}…` : jsonStr;
    } catch {
      // ignore
    }
  }
  return fallback;
}

/**
 * Folds repeated mock-miss rejections inside a case result by normalized endpoint/message.
 * Returns `true` if this is the first occurrence of that endpoint in the bucket.
 */
export function recordMockMissRejection(bucket, { message, url = null, at = null } = {}) {
  if (!Array.isArray(bucket)) return false;
  const keyUrl = url || extractMockMissUrl(message) || message;
  const existing = bucket.find((item) => (item.url || item.message) === keyUrl);
  if (existing) {
    existing.count = (existing.count || 1) + 1;
    if (at) existing.lastAt = at;
    return false;
  }
  bucket.push({
    kind: 'mock-miss',
    url: url || extractMockMissUrl(message) || null,
    message,
    count: 1,
    ...(at ? { firstAt: at, lastAt: at } : {})
  });
  return true;
}

/**
 * Groups rejection entries by `(kind, message)` for concise MCP tool responses,
 * sorting real runtime rejections before mock-miss noise and capping to `maxGroups`.
 */
export function summarizeRejectionsForMcp(list = [], { maxGroups = 10 } = {}) {
  if (!Array.isArray(list) || list.length === 0) return [];
  const groups = new Map();
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const kind = item.kind || classifyRejectionKind(item.message);
    const msg = String(item.message || '');
    const key = `${kind}|${msg}`;
    const existing = groups.get(key);
    if (existing) {
      existing.count += item.count || 1;
      if (item.at) existing.at = item.at;
    } else {
      groups.set(key, {
        kind,
        message: msg,
        count: item.count || 1,
        ...(item.at ? { at: item.at } : {}),
        ...(item.detail !== undefined ? { detail: item.detail } : {})
      });
    }
  }
  const sorted = [...groups.values()].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'runtime' ? -1 : 1;
    return b.count - a.count;
  });
  return sorted.slice(0, maxGroups);
}

export function summarizeRunMockMissRejections(results = []) {
  const endpointCounts = new Map();
  let totalCount = 0;
  let affectedCases = 0;
  for (const r of Array.isArray(results) ? results : []) {
    const list = Array.isArray(r?.mockMissRejections) ? r.mockMissRejections : [];
    if (list.length > 0) affectedCases += 1;
    for (const item of list) {
      const key = item.url || item.message || 'unknown';
      const count = item.count || 1;
      totalCount += count;
      endpointCounts.set(key, (endpointCounts.get(key) || 0) + count);
    }
  }
  const endpoints = [...endpointCounts.entries()]
    .map(([url, count]) => ({ url, count }))
    .sort((a, b) => b.count - a.count);
  return {
    totalCount,
    affectedCases,
    uniqueEndpoints: endpoints.length,
    endpoints: endpoints.slice(0, 50)
  };
}

/**
 * Shared unhandledRejection handler for both contract (`runner.mjs`) and programmatic
 * (`test-runner.mjs`) runners: eliminates `[object Object]`, separates teardown cancel
 * warnings, folds `mock-miss` rejections per endpoint, and preserves real business rejections.
 */
export function handleRunnerUnhandledRejection({
  reason,
  ctx = null,
  globalEvents = [],
  onTeardownWarning = null,
  globalCaseId = null,
  globalIteration = null
}) {
  const serialized = serializeDiagnosticValue(reason);
  const rawMessage = formatRejectionReason(reason, serialized);
  const kind = classifyRejectionKind(rawMessage);
  const rawStack =
    typeof serialized === 'object' && serialized !== null && serialized.stack
      ? serialized.stack
      : typeof reason?.stack === 'string'
      ? reason.stack.split('\n').slice(0, 10).join('\n')
      : null;
  const safeMsg = redactString(rawMessage);
  const safeStack = rawStack ? redactString(rawStack) : null;
  const safeSerialized = redactSensitiveData(serialized, 0, { maxDepth: 8, maxStringLength: 1000 });
  const isTeardownNavCancel =
    TEARDOWN_NAV_REJECTION_RE.test(rawMessage) &&
    (Boolean(ctx?.inTeardown) || /HeadlessSession\.close/.test(rawStack || ''));

  if (ctx) {
    const { caseResult: cr, tc, iteration, recordEvent: rec, inTeardown } = ctx;
    if ((inTeardown && (!onTeardownWarning || TEARDOWN_NAV_REJECTION_RE.test(rawMessage) || ctx.treatAllTeardownAsWarning)) || isTeardownNavCancel) {
      if (typeof onTeardownWarning === 'function') {
        onTeardownWarning(ctx, { message: safeMsg, stack: safeStack });
      }
      return;
    }
    if (kind === 'mock-miss') {
      if (!Array.isArray(cr.mockMissRejections)) cr.mockMissRejections = [];
      const safeUrl = extractMockMissUrl(safeMsg);
      const isFirst = recordMockMissRejection(cr.mockMissRejections, { message: safeMsg, url: safeUrl });
      if (isFirst) {
        rec({ caseId: tc.id, iteration, kind: 'mockMissRejection', url: safeUrl, message: safeMsg });
      }
      return;
    }
    cr.unhandledRejections.push({ kind: 'runtime', message: safeMsg, stack: safeStack, detail: safeSerialized });
    rec({ caseId: tc.id, iteration, kind: 'unhandledRejection', message: safeMsg, stack: safeStack });
    return;
  }

  if (isTeardownNavCancel) {
    globalEvents.push({
      id: randomUUID(),
      at: new Date().toISOString(),
      caseId: globalCaseId,
      iteration: globalIteration,
      kind: 'cleanupWarning',
      source: 'teardownRejection',
      message: safeMsg,
      stack: safeStack
    });
    return;
  }
  if (kind === 'mock-miss') {
    const safeUrl = extractMockMissUrl(safeMsg);
    if (!globalEvents.some((e) => e.kind === 'mockMissRejection' && e.url === safeUrl)) {
      globalEvents.push({
        id: randomUUID(),
        at: new Date().toISOString(),
        caseId: globalCaseId,
        iteration: globalIteration,
        kind: 'mockMissRejection',
        url: safeUrl,
        message: safeMsg
      });
    }
    return;
  }
  globalEvents.push({
    id: randomUUID(),
    at: new Date().toISOString(),
    caseId: globalCaseId,
    iteration: globalIteration,
    kind: 'unhandledRejection',
    message: safeMsg,
    stack: safeStack
  });
}

export async function resolveEffectiveRouteFilter({ artifactRoot, routeFilter = null, changedFiles = null } = {}) {
  let effectiveRouteFilter = Array.isArray(routeFilter)
    ? routeFilter.filter(Boolean)
    : typeof routeFilter === 'string' && routeFilter.trim()
    ? [routeFilter.trim()]
    : [];
  let changedResolution = null;
  if (Array.isArray(changedFiles) && changedFiles.length > 0) {
    changedResolution = await resolveAffectedRoutesFromChangedFiles(path.resolve(artifactRoot), changedFiles);
    if (!changedResolution.globalChange) {
      if (changedResolution.routes.length === 0) {
        throw new Error(`--changed matched 0 declared routes in artifact (changed=${changedFiles.join(',')})`);
      }
      effectiveRouteFilter = [...new Set([...effectiveRouteFilter, ...changedResolution.routes])];
    }
  }
  return { effectiveRouteFilter, changedResolution };
}

export function aggregateRenderTelemetry(results = []) {
  let totalRenderCount = 0;
  let totalFastRenderCount = 0;
  let totalFallbackCount = 0;
  let totalRenderMs = 0;
  let maxSingleRenderMs = 0;
  let casesWithTelemetry = 0;
  const fallbackCases = [];
  let slowestCase = null;
  let totalScriptCacheHits = 0;
  let totalScriptCompiles = 0;

  for (const r of results || []) {
    const t = r?.renderTelemetry;
    if (!t || typeof t !== 'object') continue;
    casesWithTelemetry += 1;
    totalRenderCount += Number(t.renderCount || 0);
    totalFastRenderCount += Number(t.fastRenderCount || 0);
    const fb = Number(t.fallbackCount || 0);
    totalFallbackCount += fb;
    totalRenderMs += Number(t.totalRenderMs || 0);
    const peak = Number(t.maxSingleRenderMs || 0);
    if (peak > maxSingleRenderMs) {
      maxSingleRenderMs = peak;
      slowestCase = {
        caseId: r.caseId || r.id || null,
        route: r.route || null,
        maxSingleRenderMs: Math.round(peak * 100) / 100
      };
    }
    if (fb > 0) {
      fallbackCases.push({
        caseId: r.caseId || r.id || null,
        route: r.route || null,
        fallbackCount: fb,
        lastFallbackError: t.lastFallbackError || null
      });
    }
    if (t.vmModuleStats) {
      totalScriptCacheHits += Number(t.vmModuleStats.scriptCacheHits || 0);
      totalScriptCompiles += Number(t.vmModuleStats.scriptCompiles || 0);
    }
  }

  return {
    casesWithTelemetry,
    totalRenderCount,
    totalFastRenderCount,
    totalFallbackCount,
    totalRenderMs: Math.round(totalRenderMs * 100) / 100,
    maxSingleRenderMs: Math.round(maxSingleRenderMs * 100) / 100,
    fallbackCases,
    slowestCase,
    vmScriptCacheHits: totalScriptCacheHits,
    vmScriptCompiles: totalScriptCompiles
  };
}

export function aggregateDeadMockRules(results = []) {
  const dead = [];
  const sharedByKey = new Map();
  for (const r of results || []) {
    if (r?.status === 'SKIPPED' || (r?.status === 'EXPECTED_FAIL' && !r?.expectedFail?.expired)) {
      continue;
    }
    const list = Array.isArray(r?.deadMockRules) ? r.deadMockRules : [];
    for (const d of list) {
      dead.push({
        caseId: r.caseId || r.id || null,
        route: r.route || null,
        scope: d.scope || 'case',
        pattern: d.pattern || d.urlRegex || d.url || '',
        urlRegex: d.urlRegex ?? null,
        url: d.url ?? null,
        method: d.method || 'ANY'
      });
    }
    const sharedList = Array.isArray(r?._sharedMockUsage) ? r._sharedMockUsage : [];
    for (const s of sharedList) {
      const pat = s.pattern || s.urlRegex || s.url || '';
      const method = s.method || 'ANY';
      const key = `${method} ${pat}`;
      const existing = sharedByKey.get(key);
      if (!existing) {
        sharedByKey.set(key, {
          scope: 'shared',
          pattern: pat,
          urlRegex: s.urlRegex ?? null,
          url: s.url ?? null,
          method,
          totalHits: Number(s.hits || 0)
        });
      } else {
        existing.totalHits += Number(s.hits || 0);
      }
    }
  }
  for (const entry of sharedByKey.values()) {
    if (entry.totalHits === 0) {
      dead.push({
        caseId: 'SHARED',
        route: null,
        scope: 'shared',
        pattern: entry.pattern,
        urlRegex: entry.urlRegex,
        url: entry.url,
        method: entry.method
      });
    }
  }
  return dead;
}

export function prepareRedactedEvidence({
  contract,
  results,
  events,
  assertionRows,
  runSecretValues,
  redaction = null,
  manifest
}) {
  const redactionCfg = {
    ...(contract?.redaction && typeof contract.redaction === 'object' ? contract.redaction : {}),
    ...(redaction && typeof redaction === 'object' ? redaction : {})
  };
  const allowlist = Array.isArray(redactionCfg.allowlist) ? redactionCfg.allowlist : null;
  const typedPlaceholders = Boolean(redactionCfg.typedPlaceholders);
  const stats = { count: 0, paths: [] };
  const safeContract = redactContractForEvidence(contract, {
    extraSecretValues: runSecretValues,
    allowlist,
    typedPlaceholders,
    stats
  });
  manifest.contractSha256 = sha256(stableJson(safeContract));
  manifest.redactionCount = stats.count;
  manifest.redactedPaths = stats.paths.slice(0, 100);
  if (stats.paths.length > 100) {
    manifest.redactedPathsTruncated = stats.paths.length - 100;
  }
  const redactOpts = { extraSecretValues: runSecretValues, allowlist, typedPlaceholders };
  manifest.renderTelemetry = redactForEvidence(aggregateRenderTelemetry(results), redactOpts);
  manifest.deadMockRules = redactForEvidence(aggregateDeadMockRules(results), redactOpts);
  const cleanedResults = (results || []).map((r) => {
    if (!r || typeof r !== 'object' || !('_sharedMockUsage' in r)) return r;
    const { _sharedMockUsage: _drop, ...rest } = r;
    return rest;
  });
  return {
    safeContract,
    safeResults: redactForEvidence(cleanedResults, redactOpts),
    safeEvents: redactForEvidence(events, redactOpts),
    safeAssertionRows: redactForEvidence(assertionRows, redactOpts)
  };
}

export function summarizeRunUx(results) {
  const audited = results.filter((r) => r.uxAudit && typeof r.uxAudit.score === 'number');
  if (audited.length === 0) return null;
  const avgScore = Math.round((audited.reduce((a, r) => a + r.uxAudit.score, 0) / audited.length) * 10) / 10;
  return {
    auditedCases: audited.length,
    avgScore,
    grade: avgScore >= 90 ? 'A' : avgScore >= 75 ? 'B' : avgScore >= 60 ? 'C' : 'D',
    totalErrors: audited.reduce((a, r) => a + (r.uxAudit.errorCount || 0), 0),
    totalWarnings: audited.reduce((a, r) => a + (r.uxAudit.warningCount || 0), 0),
    totalSetDataCalls: audited.reduce((a, r) => a + (r.uxAudit.telemetry?.setDataCalls || 0), 0),
    maxSetDataBytes: audited.reduce((a, r) => Math.max(a, r.uxAudit.telemetry?.setDataMaxBytes || 0), 0),
    maxTapLatencyMs: audited.reduce((a, r) => Math.max(a, r.uxAudit.telemetry?.maxTapLatencyMs || 0), 0),
    deadTapCount: audited.reduce((a, r) => a + (r.uxAudit.telemetry?.deadTapCount || 0), 0)
  };
}

export function deepPartialMatch(actual, expected) {
  if (expected === null || expected === undefined) return actual === expected;
  if (typeof expected !== 'object') return actual === expected;
  if (Array.isArray(expected)) {
    if (!Array.isArray(actual) || actual.length < expected.length) return false;
    return expected.every((item, idx) => deepPartialMatch(actual[idx], item));
  }
  if (!actual || typeof actual !== 'object') return false;
  return Object.entries(expected).every(([k, v]) => deepPartialMatch(actual[k], v));
}

export function matchRequestEntry(entry, step, requestCodec = null) {
  if (!entry.url.includes(step.urlIncludes)) return false;
  if (step.method && String(entry.method || '').toUpperCase() !== String(step.method).toUpperCase()) return false;
  if (step.queryParams && typeof step.queryParams === 'object') {
    let parsed;
    try {
      parsed = new URL(entry.url);
    } catch {
      return false;
    }
    for (const [k, v] of Object.entries(step.queryParams)) {
      if (parsed.searchParams.get(k) !== String(v)) return false;
    }
  }
  if (step.bodyContains !== undefined) {
    let bodyObj = entry.data;
    if (typeof requestCodec?.decodeRequest === 'function') {
      try {
        bodyObj = requestCodec.decodeRequest(entry);
      } catch {
        // fallback to raw request data if codec throws
      }
    }
    if (typeof bodyObj === 'string') {
      try {
        bodyObj = JSON.parse(bodyObj);
      } catch {
        // leave as string
      }
    }
    if (!deepPartialMatch(bodyObj, step.bodyContains)) return false;
  }
  if (step.headerContains && typeof step.headerContains === 'object') {
    const lowerHeaders = Object.fromEntries(
      Object.entries(entry.header || {}).map(([k, v]) => [k.toLowerCase(), String(v)])
    );
    for (const [k, v] of Object.entries(step.headerContains)) {
      const actualH = lowerHeaders[k.toLowerCase()];
      if (actualH === undefined || !actualH.includes(String(v))) return false;
    }
  }
  return true;
}

export function getByDotPath(obj, dotPath) {
  if (!dotPath || typeof dotPath !== 'string') return obj;
  const parts = dotPath.replace(/\[(\d+)\]/g, '.$1').split('.').filter(Boolean);
  let cur = obj;
  for (const key of parts) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[key];
  }
  return cur;
}

export function interpolateVars(value, vars) {
  if (!vars || Object.keys(vars).length === 0) return value;
  if (typeof value === 'string') {
    if (!value.includes('{{vars.')) return value;
    return value.replace(/\{\{\s*vars\.([A-Za-z0-9_.-]+)\s*\}\}/g, (full, key) => {
      const found = getByDotPath(vars, key);
      return found === undefined || found === null ? full : String(found);
    });
  }
  if (Array.isArray(value)) {
    return value.map((item) => interpolateVars(item, vars));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolateVars(v, vars);
    }
    return out;
  }
  return value;
}

export function normalizeExpectedFail(spec) {
  if (!spec) return null;
  if (spec === true) return { reason: 'Marked expectedFail', issue: null, expiresAt: null };
  if (typeof spec === 'string') return { reason: spec, issue: null, expiresAt: null };
  if (typeof spec === 'object') {
    return {
      reason: String(spec.reason || 'Known issue'),
      issue: spec.issue ? String(spec.issue) : null,
      expiresAt: spec.expiresAt ? String(spec.expiresAt) : null
    };
  }
  return null;
}

export function isExpectedFailExpired(spec) {
  if (!spec?.expiresAt) return false;
  const ts = Date.parse(spec.expiresAt);
  if (!Number.isFinite(ts)) return false;
  const endTs = /^\d{4}-\d{2}-\d{2}$/.test(spec.expiresAt.trim()) ? ts + 24 * 60 * 60 * 1000 - 1 : ts;
  return Date.now() > endTs;
}

export function matchRouteQuery(actualQuery, expectedQueryContains) {
  if (expectedQueryContains === undefined || expectedQueryContains === null) return true;
  const queryObj = actualQuery && typeof actualQuery === 'object' ? actualQuery : {};
  if (typeof expectedQueryContains === 'string') {
    const serialized = new URLSearchParams(
      Object.entries(queryObj).map(([k, v]) => [k, String(v ?? '')])
    ).toString();
    return serialized.includes(expectedQueryContains) || Object.entries(queryObj).some(([k, v]) => `${k}=${v}`.includes(expectedQueryContains));
  }
  if (typeof expectedQueryContains === 'object' && !Array.isArray(expectedQueryContains)) {
    return Object.entries(expectedQueryContains).every(([k, expectedVal]) => {
      if (!(k in queryObj)) return false;
      const actualVal = String(queryObj[k] ?? '');
      if (expectedVal === null || expectedVal === undefined) return true;
      return actualVal === String(expectedVal) || actualVal.includes(String(expectedVal));
    });
  }
  return false;
}

export function sanitizeIdPart(raw, fallback) {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || fallback;
}

export function normalizeSelectorInput(selectorOrOpts) {
  if (typeof selectorOrOpts === 'string') {
    const trimmed = selectorOrOpts.trim();
    if (/^\.[A-Za-z0-9_-]+$/.test(trimmed)) {
      return { className: trimmed.slice(1) };
    }
    if (/^#[A-Za-z0-9_-]+$/.test(trimmed)) {
      return { id: trimmed.slice(1) };
    }
    return { selector: trimmed };
  }
  if (selectorOrOpts && typeof selectorOrOpts === 'object') {
    return { ...selectorOrOpts };
  }
  throw new Error('locator requires a CSS selector string or locator object');
}

export function describeLocator(spec) {
  if (!spec || typeof spec !== 'object') return '';
  const base =
    spec.selector ||
    (spec.id ? `#${spec.id}` : null) ||
    (spec.className ? `.${spec.className}` : null) ||
    (spec.role ? `role=${spec.role}${spec.name ? `[${spec.name}]` : ''}` : null) ||
    (spec.text ? `text="${spec.text}"` : null) ||
    (spec.placeholder ? `placeholder="${spec.placeholder}"` : null) ||
    (spec.dataKey ? `data-key="${spec.dataKey}"` : null) ||
    JSON.stringify(spec);
  return spec.within ? `${describeLocator(spec.within)} >> ${base}` : base;
}

export async function pollUntil(checkFn, timeoutMs = 2000, pollMs = 40) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  let last = await checkFn();
  if (last.pass) return last;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, pollMs));
    last = await checkFn();
    if (last.pass) return last;
  }
  return last;
}

export async function writeSealedEvidenceBundle({
  dir,
  contract,
  manifest,
  safeResults,
  safeEvents,
  safeAssertionRows,
  evidenceIndex,
  runtimeMeta
}) {
  const assertionsCsv = toCsv(
    ['run_id', 'ac_id', 'case_id', 'assertion_id', 'expected', 'actual', 'status', 'provider', 'runtime_identity', 'evidence_id', 'evidence_path'],
    safeAssertionRows
  );

  const sealedFiles = {
    'contract.json': stableJson(contract),
    'manifest.json': stableJson(manifest),
    'results.json': stableJson(safeResults),
    'events.jsonl': `${safeEvents.map((e) => JSON.stringify(e)).join('\n')}\n`,
    'assertions.csv': assertionsCsv,
    'evidence-index.json': stableJson(evidenceIndex)
  };

  for (const [name, data] of Object.entries(sealedFiles)) {
    await fs.writeFile(path.join(dir, name), data, { flag: 'wx' });
  }
  const seal = {
    ...Object.fromEntries(Object.entries(sealedFiles).map(([k, v]) => [k, sha256(v)])),
    _meta: {
      runtimeVersion: runtimeMeta.version,
      runtimeCommit: runtimeMeta.commit,
      runtimeShortCommit: runtimeMeta.shortCommit,
      simulatorVersion: runtimeMeta.dependencies?.['@mpcore/simulator'] ?? null,
      testVersion: runtimeMeta.dependencies?.['@mpcore/test'] ?? null,
      sealedAt: new Date().toISOString()
    }
  };
  await fs.writeFile(path.join(dir, 'seal.json'), stableJson(seal), { flag: 'wx' });

  // Emit compact AI-native triage summary (`ai-summary.json`) alongside sealed evidence
  const aiSummary = buildAiRunSummary({ manifest, results: safeResults });
  await fs.writeFile(path.join(dir, 'ai-summary.json'), stableJson(aiSummary), { flag: 'wx' });
  return seal;
}
