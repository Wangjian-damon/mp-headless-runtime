#!/usr/bin/env node
/**
 * Comprehensive 10-Suite Self-Upgrade Benchmark Harness for `mp-headless-runtime`.
 *
 * Covers both:
 *   - BASELINE cases (must-pass regression floor across every major runtime/visual/MCP/gate capability)
 *   - PROBE cases    (adversarial, boundary, security, concurrency & real-world fidelity radar designed
 *                     to surface concrete engineering gaps and drive measurable self-upgrades)
 *
 * Usage:
 *   node scripts/bench-comprehensive.mjs [--quick] [--no-write] [--suite S1,S3] [--json]
 *                                        [--strict-probes] [--compare <baseline.json>]
 *                                        [--max-perf-regression-pct <N>]
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { getRuntimeMetadata } from '../src/core/runtime-meta.mjs';
import { runCleanups } from '../src/core/lifecycle.mjs';
import { runSuiteS1 } from './bench-comprehensive/suite-s1-events-components.mjs';
import { runSuiteS2 } from './bench-comprehensive/suite-s2-multistack-shims.mjs';
import { runSuiteS3 } from './bench-comprehensive/suite-s3-visual-geometry.mjs';
import { runSuiteS4 } from './bench-comprehensive/suite-s4-ux-chrome.mjs';
import { runSuiteS5 } from './bench-comprehensive/suite-s5-mcp-ai-loop.mjs';
import { runSuiteS6 } from './bench-comprehensive/suite-s6-concurrency-robustness.mjs';
import { runSuiteS7 } from './bench-comprehensive/suite-s7-risk-hybrid-handoff.mjs';
import { runSuiteS8 } from './bench-comprehensive/suite-s8-gate-mutation.mjs';
import { runSuiteS9 } from './bench-comprehensive/suite-s9-redaction-privacy.mjs';
import { runSuiteS10 } from './bench-comprehensive/suite-s10-programmatic-reporting.mjs';
import { runSuiteS11 } from './bench-comprehensive/suite-s11-fast-renderer-and-scale.mjs';
import { runSuiteS12 } from './bench-comprehensive/suite-s12-ecosystem-and-parity.mjs';
import { runSuiteS13 } from './bench-comprehensive/suite-s13-vm-and-visual-scale.mjs';
import { runSuiteS14 } from './bench-comprehensive/suite-s14-quiescence-and-gates.mjs';
import { memorySnapshotMb } from './bench-comprehensive/helpers.mjs';

const RAW_ARGS = process.argv.slice(2);
const QUICK = RAW_ARGS.includes('--quick');
const NO_WRITE = RAW_ARGS.includes('--no-write');
const JSON_ONLY = RAW_ARGS.includes('--json');
const STRICT_PROBES = RAW_ARGS.includes('--strict-probes');

let suiteFilter = null;
const suiteFlagIdx = RAW_ARGS.indexOf('--suite');
if (suiteFlagIdx >= 0 && RAW_ARGS[suiteFlagIdx + 1]) {
  suiteFilter = new Set(
    RAW_ARGS[suiteFlagIdx + 1]
      .split(',')
      .map((s) => s.trim().toUpperCase())
      .filter(Boolean)
  );
}

let comparePath = null;
const compareFlagIdx = RAW_ARGS.indexOf('--compare');
if (compareFlagIdx >= 0 && RAW_ARGS[compareFlagIdx + 1]) {
  comparePath = path.resolve(RAW_ARGS[compareFlagIdx + 1]);
}

let maxPerfRegressionPct = 50;
const maxPerfFlagIdx = RAW_ARGS.indexOf('--max-perf-regression-pct');
if (maxPerfFlagIdx >= 0 && RAW_ARGS[maxPerfFlagIdx + 1]) {
  const parsedPct = Number(RAW_ARGS[maxPerfFlagIdx + 1]);
  if (Number.isFinite(parsedPct) && parsedPct > 0) {
    maxPerfRegressionPct = parsedPct;
  }
}

const REPORT_JSON = fileURLToPath(new URL('../report/comprehensive-benchmark.json', import.meta.url));

const ALL_SUITES = [
  { id: 'S1', run: runSuiteS1 },
  { id: 'S2', run: runSuiteS2 },
  { id: 'S3', run: runSuiteS3 },
  { id: 'S4', run: runSuiteS4 },
  { id: 'S5', run: runSuiteS5 },
  { id: 'S6', run: runSuiteS6 },
  { id: 'S7', run: runSuiteS7 },
  { id: 'S8', run: runSuiteS8 },
  { id: 'S9', run: runSuiteS9 },
  { id: 'S10', run: runSuiteS10 },
  { id: 'S11', run: runSuiteS11 },
  { id: 'S12', run: runSuiteS12 },
  { id: 'S13', run: runSuiteS13 },
  { id: 'S14', run: runSuiteS14 }
];

function extractTrackedPerfMetrics(suites) {
  const map = {};
  const byId = new Map();
  for (const s of suites || []) {
    for (const c of s.cases || []) {
      byId.set(c.id, c);
    }
  }
  const s11 = byId.get('S1.1');
  if (Array.isArray(s11?.metrics?.curve)) {
    const deepest = s11.metrics.curve[s11.metrics.curve.length - 1];
    if (deepest) {
      if (typeof deepest.refTapMs === 'number') map['S1.1.deepRefTapMs'] = { val: deepest.refTapMs, minDelta: 20 };
      if (typeof deepest.cssTapMs === 'number') map['S1.1.deepCssTapMs'] = { val: deepest.cssTapMs, minDelta: 20 };
    }
  }
  const s11Scale = byId.get('S11.1');
  if (s11Scale?.metrics) {
    const m = s11Scale.metrics;
    if (typeof m.coldOpenMs === 'number') map['S11.1.coldOpenMs'] = { val: m.coldOpenMs, minDelta: 80 };
    if (typeof m.steadyRenderMs === 'number') map['S11.1.steadyRenderMs'] = { val: m.steadyRenderMs, minDelta: 15 };
    if (typeof m.tapMs === 'number') map['S11.1.tapMs'] = { val: m.tapMs, minDelta: 30 };
    if (typeof m.compactWxmlChars === 'number') {
      map['S11.1.compactWxmlChars'] = { val: m.compactWxmlChars, minDelta: 10_000, maxPct: 25 };
    }
  }
  const s13Perf = byId.get('S13.2');
  if (s13Perf?.metrics) {
    if (typeof s13Perf.metrics.warmAvgMs === 'number') {
      map['S13.2.warmAvgMs'] = { val: s13Perf.metrics.warmAvgMs, minDelta: 25 };
    }
    if (typeof s13Perf.metrics.rssDeltaMb === 'number' && s13Perf.metrics.rssDeltaMb > 0) {
      map['S13.2.rssDeltaMb'] = { val: s13Perf.metrics.rssDeltaMb, minDelta: 25, maxPct: 50 };
    }
  }
  const s13Vis = byId.get('S13.3');
  if (s13Vis?.metrics) {
    if (typeof s13Vis.metrics.loadMs === 'number') {
      map['S13.3.loadMs'] = { val: s13Vis.metrics.loadMs, minDelta: 30 };
    }
    if (typeof s13Vis.metrics.beginRunMs === 'number') {
      map['S13.3.beginRunMs'] = { val: s13Vis.metrics.beginRunMs, minDelta: 250 };
    }
  }
  const s14Quiesce = byId.get('S14.1');
  if (s14Quiesce?.metrics && typeof s14Quiesce.metrics.avgMs === 'number') {
    map['S14.1.avgAdaptiveOpenMs'] = { val: s14Quiesce.metrics.avgMs, minDelta: 120 };
  }
  return map;
}

function compareAgainstBaseline(currentReport, baselineReport, perfThresholdPct) {
  const prevCases = new Map();
  for (const s of baselineReport?.suites || []) {
    for (const c of s.cases || []) {
      prevCases.set(c.id, c);
    }
  }
  const regressedCases = [];
  const improvedCases = [];
  for (const s of currentReport.suites || []) {
    for (const c of s.cases || []) {
      const prev = prevCases.get(c.id);
      if (!prev) continue;
      if (prev.pass && !c.pass) {
        regressedCases.push({ id: c.id, kind: c.kind, severity: c.severity, summary: c.summary });
      } else if (!prev.pass && c.pass) {
        improvedCases.push({ id: c.id, kind: c.kind, severity: c.severity });
      }
    }
  }

  const prevPerf = extractTrackedPerfMetrics(baselineReport?.suites || []);
  const curPerf = extractTrackedPerfMetrics(currentReport.suites || []);
  const perfDeltas = {};
  const perfRegressions = [];
  for (const [metric, cur] of Object.entries(curPerf)) {
    const prev = prevPerf[metric];
    if (!prev || prev.val <= 0) continue;
    const delta = Math.round((cur.val - prev.val) * 100) / 100;
    const deltaPct = Math.round(((cur.val - prev.val) / prev.val) * 1000) / 10;
    const limitPct = cur.maxPct ?? perfThresholdPct;
    const regressed = delta > cur.minDelta && deltaPct > limitPct;
    perfDeltas[metric] = { baseline: prev.val, current: cur.val, delta, deltaPct, regressed };
    if (regressed) {
      perfRegressions.push({ metric, baseline: prev.val, current: cur.val, delta, deltaPct, limitPct });
    }
  }

  return {
    baselineRuntime: baselineReport?.runtime || 'unknown',
    baselineCommit: baselineReport?.commit || 'unknown',
    baselineOverallScorePct: baselineReport?.summary?.overallScorePct ?? null,
    currentOverallScorePct: currentReport.summary.overallScorePct,
    scoreDeltaPct:
      typeof baselineReport?.summary?.overallScorePct === 'number'
        ? Math.round((currentReport.summary.overallScorePct - baselineReport.summary.overallScorePct) * 10) / 10
        : null,
    regressedCases,
    improvedCases,
    perfThresholdPct,
    perfDeltas,
    perfRegressions,
    hasRegression: regressedCases.length > 0 || perfRegressions.length > 0
  };
}

async function main() {
  const startedAt = performance.now();
  const memStart = memorySnapshotMb();
  const meta = await getRuntimeMetadata();

  const selected = suiteFilter ? ALL_SUITES.filter((s) => suiteFilter.has(s.id)) : ALL_SUITES;
  const suites = [];

  for (const s of selected) {
    if (!JSON_ONLY) {
      process.stderr.write(`[bench] Running ${s.id}...\n`);
    }
    const res = await s.run({ quick: QUICK });
    suites.push(res);
    if (!JSON_ONLY) {
      process.stderr.write(
        `[bench] ${res.id} done in ${res.durationMs}ms — baseline ${res.baseline.passed}/${res.baseline.total}, probes ${res.probes.passed}/${res.probes.total} (gaps=${res.probes.gapsFound})\n`
      );
    }
  }

  const allCases = suites.flatMap((s) => s.cases);
  const baselineCases = allCases.filter((c) => c.kind === 'baseline');
  const probeCases = allCases.filter((c) => c.kind === 'probe');
  const baselinePassed = baselineCases.filter((c) => c.pass).length;
  const probePassed = probeCases.filter((c) => c.pass).length;
  const totalPassed = allCases.filter((c) => c.pass).length;
  const allGaps = allCases.filter((c) => !c.pass);
  const gapsBySeverity = {
    P0: allGaps.filter((g) => g.severity === 'P0').length,
    P1: allGaps.filter((g) => g.severity === 'P1').length,
    P2: allGaps.filter((g) => g.severity === 'P2').length
  };

  const memEnd = memorySnapshotMb();
  const report = {
    schemaVersion: 1,
    benchmarkName: 'mp-headless-runtime-comprehensive-self-upgrade-benchmark',
    runtime: `${meta.name}@${meta.version}`,
    commit: meta.shortCommit || meta.commit || 'unknown',
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    mode: QUICK ? 'quick' : 'full',
    totalDurationMs: Math.round((performance.now() - startedAt) * 100) / 100,
    memory: {
      start: memStart,
      end: memEnd,
      rssDeltaMb: Math.round((memEnd.rssMb - memStart.rssMb) * 100) / 100
    },
    summary: {
      suitesRun: suites.length,
      totalCases: allCases.length,
      totalPassed,
      overallScorePct: allCases.length > 0 ? Math.round((totalPassed / allCases.length) * 1000) / 10 : 100,
      baseline: {
        total: baselineCases.length,
        passed: baselinePassed,
        failed: baselineCases.length - baselinePassed,
        passRatePct:
          baselineCases.length > 0 ? Math.round((baselinePassed / baselineCases.length) * 1000) / 10 : 100
      },
      upgradeProbes: {
        total: probeCases.length,
        passed: probePassed,
        gapsDetected: probeCases.length - probePassed,
        hardeningRatePct:
          probeCases.length > 0 ? Math.round((probePassed / probeCases.length) * 1000) / 10 : 100
      },
      gapsBySeverity
    },
    upgradeBacklog: allGaps
      .sort((a, b) => a.severity.localeCompare(b.severity) || a.id.localeCompare(b.id))
      .map((g) => ({
        id: g.id,
        severity: g.severity,
        kind: g.kind,
        category: g.category,
        name: g.name,
        summary: g.summary,
        rootCause: g.finding?.rootCause || g.finding?.error || null
      })),
    suites
  };

  let comparison = null;
  if (comparePath) {
    const baselineRaw = await fs.readFile(comparePath, 'utf8');
    comparison = compareAgainstBaseline(report, JSON.parse(baselineRaw), maxPerfRegressionPct);
    report.comparison = comparison;
  }

  if (!NO_WRITE) {
    await fs.mkdir(path.dirname(REPORT_JSON), { recursive: true });
    await fs.writeFile(REPORT_JSON, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  if (JSON_ONLY) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(
      JSON.stringify(
        {
          runtime: report.runtime,
          commit: report.commit,
          mode: report.mode,
          strictProbes: STRICT_PROBES,
          totalDurationMs: report.totalDurationMs,
          memory: report.memory,
          summary: report.summary,
          upgradeBacklog: report.upgradeBacklog,
          ...(comparison ? { comparison } : {}),
          reportPath: NO_WRITE ? null : REPORT_JSON
        },
        null,
        2
      )
    );
  }

  // Exit non-zero on baseline failures, probe failures under --strict-probes, or comparison regressions
  const failedBaseline = report.summary.baseline.failed > 0;
  const failedStrictProbes = STRICT_PROBES && report.summary.upgradeProbes.gapsDetected > 0;
  const failedCompare = Boolean(comparison?.hasRegression);
  const exitCode = failedBaseline || failedStrictProbes || failedCompare ? 1 : 0;
  // Detect any lingering active handles (e.g. Chromium browsers leaked by S6.4 warm-pool race)
  const activeHandles = typeof process._getActiveHandles === 'function' ? process._getActiveHandles().length : 0;
  if (activeHandles > 2 && !JSON_ONLY) {
    process.stderr.write(`[bench] Note: ${activeHandles} active handles remained after closeAll() (evidence of leaked child browser/handle from concurrency probe); cleaning up registered processes.\n`);
  }
  await runCleanups('bench-comprehensive-exit', { timeoutMs: 3000 }).catch(() => {});
  process.exit(exitCode);
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exitCode = 1;
});
