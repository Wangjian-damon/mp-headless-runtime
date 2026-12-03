/**
 * Shared matching, UX summary, variable interpolation, selector normalization,
 * polling, and sealed-run persistence helpers used by both the contract runner
 * (`runner.mjs`) and the programmatic Playwright-style runner (`test-runner.mjs`).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256, stableJson, toCsv } from '../evidence.mjs';
import { buildAiRunSummary } from '../ai-summary.mjs';

export const TEARDOWN_NAV_REJECTION_RE = /navigateTo:fail\s+(?:target page was unloaded|runtime session closed)/i;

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
