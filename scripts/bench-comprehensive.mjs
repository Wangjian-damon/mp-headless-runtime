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
 */

import fs from 'node:fs/promises';
import path from 'node:path';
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
import { memorySnapshotMb } from './bench-comprehensive/helpers.mjs';

const RAW_ARGS = process.argv.slice(2);
const QUICK = RAW_ARGS.includes('--quick');
const NO_WRITE = RAW_ARGS.includes('--no-write');
const JSON_ONLY = RAW_ARGS.includes('--json');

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

const REPORT_JSON = path.resolve(new URL('../report/comprehensive-benchmark.json', import.meta.url).pathname);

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
  { id: 'S10', run: runSuiteS10 }
];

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
          totalDurationMs: report.totalDurationMs,
          memory: report.memory,
          summary: report.summary,
          upgradeBacklog: report.upgradeBacklog,
          reportPath: NO_WRITE ? null : REPORT_JSON
        },
        null,
        2
      )
    );
  }

  // Exit non-zero only if a BASELINE regression fails (probes are upgrade radar)
  const exitCode = report.summary.baseline.failed > 0 ? 1 : 0;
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
