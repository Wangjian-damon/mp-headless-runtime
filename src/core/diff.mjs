import fs from 'node:fs/promises';
import path from 'node:path';

/**
 * Structured differential analyzer comparing two provider run directories
 * (e.g. headless-logic vs browser-visual, or headless-logic vs official-ide).
 */
export async function computeStructuredDiff(leftDir, rightDir) {
  const leftManifest = JSON.parse(await fs.readFile(path.join(leftDir, 'manifest.json'), 'utf8'));
  const rightManifest = JSON.parse(await fs.readFile(path.join(rightDir, 'manifest.json'), 'utf8'));
  const leftResults = JSON.parse(await fs.readFile(path.join(leftDir, 'results.json'), 'utf8'));
  const rightResults = JSON.parse(await fs.readFile(path.join(rightDir, 'results.json'), 'utf8'));

  const rightByCase = new Map(rightResults.map((r) => [`${r.caseId}#${r.iteration}`, r]));
  const comparisons = [];
  let matchCount = 0;
  let bothFailedCount = 0;
  let blockedCount = 0;
  let logicDiffCount = 0;
  let visualDiffCount = 0;
  let capabilityDiffCount = 0;

  for (const lr of leftResults) {
    const key = `${lr.caseId}#${lr.iteration}`;
    const rr = rightByCase.get(key);
    let category = 'MATCH';
    let riskRouting = 'HEADLESS_OK';
    let note = '';

    if (!rr) {
      category = 'MISSING_RIGHT';
      riskRouting = 'INVESTIGATE';
      note = 'case missing on right provider';
    } else if (rr.status === 'BLOCKED' || lr.status === 'BLOCKED') {
      category = 'ENV_BLOCKED';
      riskRouting = 'REQUIRE_OFFICIAL_AUTH';
      blockedCount += 1;
      note = rr.errorMessage || lr.errorMessage || 'provider blocked';
    } else if (lr.status === 'UNSUPPORTED' || rr.status === 'UNSUPPORTED') {
      category = 'CAPABILITY_DIFF';
      riskRouting = 'ROUTE_TO_BROWSER_VISUAL_OR_OFFICIAL';
      capabilityDiffCount += 1;
      note = `left=${lr.status}, right=${rr.status}`;
    } else if (lr.status !== rr.status) {
      const hasVisualFail = [...(lr.assertions || []), ...(rr.assertions || [])].some(
        (a) => !a.pass && (a.op === 'layoutAssert' || a.op === 'visible' || a.op === 'hidden')
      );
      if (hasVisualFail) {
        category = 'LAYOUT_DIFF';
        riskRouting = 'ROUTE_TO_OFFICIAL_SIMULATOR';
        visualDiffCount += 1;
      } else {
        category = 'LOGIC_DIFF';
        riskRouting = 'ROUTE_TO_OFFICIAL_SIMULATOR';
        logicDiffCount += 1;
      }
      note = `left=${lr.status} (${lr.errorMessage || 'assertion'}), right=${rr.status} (${rr.errorMessage || 'assertion'})`;
    } else if (lr.status === 'ERROR' || lr.status === 'FAIL') {
      category = 'BOTH_FAILED';
      riskRouting = 'INVESTIGATE_APP_OR_TEST';
      bothFailedCount += 1;
      note = `both providers returned ${lr.status}`;
    } else {
      matchCount += 1;
    }

    comparisons.push({
      caseId: lr.caseId,
      ac: lr.ac,
      leftStatus: lr.status,
      rightStatus: rr?.status ?? 'MISSING',
      leftMs: lr.durationMs,
      rightMs: rr?.durationMs ?? null,
      category,
      riskRouting,
      note
    });
  }

  const overallStatus =
    blockedCount > 0
      ? 'BLOCKED'
      : logicDiffCount > 0 || visualDiffCount > 0
      ? 'DIVERGED'
      : capabilityDiffCount > 0
      ? 'PARTIAL_CAPABILITY_DIFF'
      : bothFailedCount > 0 && matchCount === 0
      ? 'BOTH_FAILED'
      : 'MATCH';

  return {
    status: overallStatus,
    left: {
      provider: leftManifest.provider,
      evidenceLevel: leftManifest.evidenceLevel,
      runId: leftManifest.runId,
      artifactSha256: leftManifest.artifactBefore?.sha256 ?? null,
      totalMs: leftManifest.timings.totalMs
    },
    right: {
      provider: rightManifest.provider,
      evidenceLevel: rightManifest.evidenceLevel,
      runId: rightManifest.runId,
      artifactSha256: rightManifest.artifactBefore?.sha256 ?? null,
      totalMs: rightManifest.timings.totalMs
    },
    summary: {
      total: comparisons.length,
      match: matchCount,
      bothFailed: bothFailedCount,
      blocked: blockedCount,
      logicDiff: logicDiffCount,
      visualDiff: visualDiffCount,
      capabilityDiff: capabilityDiffCount,
      speedupRatio:
        blockedCount === 0 && leftManifest.timings.totalMs > 0
          ? Math.round((rightManifest.timings.totalMs / leftManifest.timings.totalMs) * 100) / 100
          : null
    },
    comparisons
  };
}
