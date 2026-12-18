import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';

export async function writeTree(rootDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(rootDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    if (Buffer.isBuffer(content)) {
      await fs.writeFile(abs, content);
    } else {
      await fs.writeFile(abs, content, 'utf8');
    }
  }
}

export async function withTempDir(prefix, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

export function parseToolJson(res) {
  const txt = res?.content?.find((c) => c.type === 'text')?.text || '{}';
  return JSON.parse(txt);
}

export function summarizeLatency(samples) {
  const clean = (samples || []).filter((n) => Number.isFinite(n)).sort((a, b) => a - b);
  if (clean.length === 0) {
    return { n: 0, minMs: 0, p50Ms: 0, p95Ms: 0, avgMs: 0, maxMs: 0 };
  }
  const round2 = (v) => Math.round(v * 100) / 100;
  const mid = Math.floor(clean.length / 2);
  const p50 = clean.length % 2 === 0 ? (clean[mid - 1] + clean[mid]) / 2 : clean[mid];
  const p95Idx = Math.min(clean.length - 1, Math.max(0, Math.ceil(clean.length * 0.95) - 1));
  const avg = clean.reduce((s, n) => s + n, 0) / clean.length;
  return {
    n: clean.length,
    minMs: round2(clean[0]),
    p50Ms: round2(p50),
    p95Ms: round2(clean[p95Idx]),
    avgMs: round2(avg),
    maxMs: round2(clean[clean.length - 1])
  };
}

export function memorySnapshotMb() {
  const m = process.memoryUsage();
  const toMb = (b) => Math.round((b / (1024 * 1024)) * 100) / 100;
  return {
    rssMb: toMb(m.rss),
    heapUsedMb: toMb(m.heapUsed),
    heapTotalMb: toMb(m.heapTotal),
    externalMb: toMb(m.external)
  };
}

/**
 * Runs a single benchmark case with hard timeout isolation and standardized result envelope.
 *
 * kind:
 *   - 'baseline': established capability that MUST pass (regression floor)
 *   - 'probe':    adversarial / boundary / real-world upgrade probe designed to detect
 *                 fidelity, correctness, performance, or security gaps for project self-upgrade
 *
 * Case function may return `{ pass: boolean, summary: string, metrics?: object, finding?: object }`
 * or throw an Error (recorded as `pass: false` with error details).
 */
export async function runBenchCase({
  id,
  name,
  kind = 'baseline',
  severity = 'P1',
  category = 'functional',
  timeoutMs = 30000,
  fn
}) {
  const t0 = performance.now();
  const memBefore = memorySnapshotMb();
  let timer = null;

  try {
    const outcome = await Promise.race([
      Promise.resolve().then(() => fn()),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`BENCH_CASE_TIMEOUT (${timeoutMs}ms)`));
        }, timeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      })
    ]);
    const durationMs = Math.round((performance.now() - t0) * 100) / 100;
    const memAfter = memorySnapshotMb();
    const pass = Boolean(outcome?.pass);
    return {
      id,
      name,
      kind,
      severity,
      category,
      status: pass ? 'PASS' : kind === 'probe' ? 'GAP_DETECTED' : 'FAIL',
      pass,
      durationMs,
      rssDeltaMb: Math.round((memAfter.rssMb - memBefore.rssMb) * 100) / 100,
      summary: outcome?.summary || (pass ? 'ok' : 'failed'),
      metrics: outcome?.metrics || {},
      ...(outcome?.finding && !pass ? { finding: outcome.finding } : {})
    };
  } catch (err) {
    const durationMs = Math.round((performance.now() - t0) * 100) / 100;
    const memAfter = memorySnapshotMb();
    return {
      id,
      name,
      kind,
      severity,
      category,
      status: kind === 'probe' ? 'GAP_DETECTED' : 'ERROR',
      pass: false,
      durationMs,
      rssDeltaMb: Math.round((memAfter.rssMb - memBefore.rssMb) * 100) / 100,
      summary: `Exception: ${String(err?.message || err).slice(0, 260)}`,
      metrics: {},
      finding: {
        error: String(err?.message || err).slice(0, 400),
        code: err?.code || null
      }
    };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export function summarizeSuite(suiteId, title, cases, durationMs) {
  const baselineCases = cases.filter((c) => c.kind === 'baseline');
  const probeCases = cases.filter((c) => c.kind === 'probe');
  const baselinePassed = baselineCases.filter((c) => c.pass).length;
  const probePassed = probeCases.filter((c) => c.pass).length;
  const totalPassed = cases.filter((c) => c.pass).length;
  const gaps = cases.filter((c) => !c.pass);

  return {
    id: suiteId,
    title,
    durationMs: Math.round(durationMs * 100) / 100,
    total: cases.length,
    passed: totalPassed,
    failed: cases.length - totalPassed,
    passRatePct: cases.length > 0 ? Math.round((totalPassed / cases.length) * 1000) / 10 : 100,
    baseline: {
      total: baselineCases.length,
      passed: baselinePassed,
      passRatePct: baselineCases.length > 0 ? Math.round((baselinePassed / baselineCases.length) * 1000) / 10 : 100
    },
    probes: {
      total: probeCases.length,
      passed: probePassed,
      gapsFound: probeCases.length - probePassed
    },
    gapSummary: gaps.map((g) => ({
      id: g.id,
      severity: g.severity,
      kind: g.kind,
      name: g.name,
      summary: g.summary
    })),
    cases
  };
}
