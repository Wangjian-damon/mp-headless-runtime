/**
 * Compact, token-efficient, zero-plaintext JSON summary (`ai-summary.json`)
 * designed specifically for AI coding agents (Cursor, Claude Code, Codex,
 * Windsurf, Antigravity) to diagnose failures & UX regressions without loading
 * multi-megabyte `report.html` or raw `results.json`.
 */

import { redactForEvidence, redactNetworkLogs, redactString } from './redaction.mjs';

function trimSnippet(val, maxLen = 200) {
  if (val === null || val === undefined) return null;
  const str = typeof val === 'string' ? val : JSON.stringify(val);
  if (!str) return '';
  return str.length > maxLen ? `${str.slice(0, maxLen)}…` : str;
}

export function buildAiRunSummary({ manifest = {}, results = [], gate = null, extraSecretValues = null } = {}) {
  const rows = Array.isArray(results) ? results : [];
  const passed = rows.filter((r) => r.status === 'PASS').length;
  const flaky = rows.filter((r) => r.status === 'FLAKY').length;
  const expectedFail = rows.filter((r) => r.status === 'EXPECTED_FAIL').length;
  const unsupported = rows.filter((r) => r.status === 'UNSUPPORTED' || r.status === 'BLOCKED').length;
  const skipped = rows.filter((r) => r.status === 'SKIPPED').length;
  const failedRows = rows.filter(
    (r) => r.status !== 'PASS' && r.status !== 'FLAKY' && r.status !== 'EXPECTED_FAIL' && r.status !== 'SKIPPED'
  );

  const failures = failedRows.slice(0, 20).map((r) => {
    const failedStep = (r.steps || []).find(
      (st) => st.status === 'FAIL' || st.status === 'ERROR' || st.status === 'UNSUPPORTED'
    );
    const failedAssert = (r.assertions || []).find((a) => a.pass === false);
    const safeNet = redactNetworkLogs(r.networkLogs || []);
    const unmatchedUrls = [...new Set(safeNet.filter((n) => n.matched === false).map((n) => `${n.method || 'GET'} ${n.url}`))].slice(0, 5);
    const lastShot =
      [...(r.steps || [])].reverse().find((st) => st.screenshot?.path)?.screenshot?.path ||
      r.screenshots?.[r.screenshots.length - 1]?.path ||
      null;

    return {
      caseId: r.caseId,
      ac: r.ac || null,
      route: r.route || null,
      status: r.status,
      failedStep: failedStep
        ? {
            step: failedStep.step,
            op: failedStep.op,
            target: failedStep.target || null,
            expected: trimSnippet(failedStep.expected, 160),
            actual: trimSnippet(failedStep.actual, 160)
          }
        : failedAssert
        ? {
            step: failedAssert.step,
            op: failedAssert.op,
            target: null,
            expected: trimSnippet(failedAssert.expected, 160),
            actual: trimSnippet(failedAssert.actual, 160)
          }
        : null,
      errorMessage: r.errorMessage ? redactString(String(r.errorMessage).slice(0, 320)) : null,
      unhandledRejections: (r.unhandledRejections || [])
        .slice(0, 2)
        .map((u) => (typeof u === 'string' ? u : u?.message || trimSnippet(u, 180))),
      unmatchedRequests: unmatchedUrls,
      lastScreenshot: lastShot,
      tracePath: r.tracePath || null,
      wxmlSnippet: r.lastWxmlSnippet ? redactString(String(r.lastWxmlSnippet).slice(0, 800)) : null
    };
  });

  // Aggregate and deduplicate top UX issues across all audited cases (errors first)
  const uxSeen = new Set();
  const uxList = [];
  for (const r of rows) {
    const issues = r.uxAudit?.issues || [];
    for (const iss of issues) {
      const key = `${r.route || ''}|${iss.rule}|${iss.selector || ''}`;
      if (uxSeen.has(key)) continue;
      uxSeen.add(key);
      uxList.push({
        caseId: r.caseId,
        route: r.route || null,
        severity: iss.severity || 'warning',
        rule: iss.rule,
        category: iss.category || null,
        selector: iss.selector || null,
        text: trimSnippet(iss.text, 40),
        message: iss.message,
        suggestion: iss.suggestion || null
      });
    }
  }
  uxList.sort((a, b) => (a.severity === 'error' ? 0 : 1) - (b.severity === 'error' ? 0 : 1));
  const topUxIssues = uxList.slice(0, 15);

  const suggestedStartupMocks = (manifest.unmatchedRequestsSummary?.suggestedMocks || []).slice(0, 10);
  const nextActions = [];
  if (failures.length > 0) {
    if (suggestedStartupMocks.length > 0) {
      nextActions.push(`Add mock rules for ${suggestedStartupMocks.length} unmatched request endpoint(s) listed in suggestedStartupMocks.`);
    }
    const unsupportedFails = failures.filter((f) => f.status === 'UNSUPPORTED');
    if (unsupportedFails.length > 0) {
      nextActions.push(`Switch to --provider browser-visual (or hybrid) for ${unsupportedFails.length} visual/layout case(s).`);
    }
    const assertionFails = failures.filter((f) => f.status === 'FAIL' || f.status === 'ERROR');
    if (assertionFails.length > 0) {
      nextActions.push(`Inspect ${assertionFails.length} failing case(s) in failures[] (start with ${assertionFails[0].caseId} on ${assertionFails[0].route || 'entry'}).`);
    }
  }
  const uxErrorsCount = topUxIssues.filter((u) => u.severity === 'error').length;
  if (uxErrorsCount > 0) {
    nextActions.push(`Fix ${uxErrorsCount} error-level UX issue(s) in topUxIssues[] (e.g. ${topUxIssues[0].rule} on ${topUxIssues[0].selector || topUxIssues[0].route}).`);
  }
  const perfWarnings = topUxIssues.filter((u) =>
    u.rule === 'redundant-setdata' || u.rule === 'duplicate-network-request' || u.rule === 'serial-request-waterfall'
  );
  if (perfWarnings.length > 0) {
    nextActions.push(`Optimize ${perfWarnings.length} Mini-Program performance warning(s) (${[...new Set(perfWarnings.map((p) => p.rule))].join(', ')}).`);
  }

  // Build actionable uncovered-route test suggestions for AI coding agents
  const routePkgMap = new Map();
  for (const pkg of manifest.routeCoverage?.byPackage || []) {
    for (const r of pkg.uncoveredRoutes || []) {
      routePkgMap.set(r, pkg.package);
    }
  }
  const suggestedCoverageTests = (manifest.routeCoverage?.uncoveredRoutes || [])
    .slice(0, 10)
    .map((route) => {
      const slug = route.replace(/^\/+/, '').replace(/[^A-Za-z0-9]+/g, '-').toUpperCase().slice(0, 36);
      return {
        route,
        package: routePkgMap.get(route) || 'main',
        suggestedCaseId: `TC-COV-${slug}`,
        hint: `Inspect with mp_launch({ route: "${route}" }) or add a test case asserting primary UI & interactions on ${route}.`
      };
    });

  const gateReasons = Array.isArray(gate?.reasons) ? gate.reasons.slice(0, 15) : [];
  if (gateReasons.some((r) => r.startsWith('ROUTE_COVERAGE_BELOW_THRESHOLD'))) {
    nextActions.push(
      `Route coverage gate failed (${manifest.routeCoverage?.coveragePct ?? 0}%). Add tests for uncovered routes in suggestedCoverageTests[] (start with ${suggestedCoverageTests[0]?.route || 'uncovered pages'}).`
    );
  } else if (manifest.routeCoverage?.totalDeclaredRoutes > 0 && manifest.routeCoverage.uncoveredCount > 0 && manifest.routeCoverage.coveragePct < 50) {
    nextActions.push(`Route coverage is ${manifest.routeCoverage.coveragePct}% (${manifest.routeCoverage.coveredCount}/${manifest.routeCoverage.totalDeclaredRoutes}); consider adding tests for uncovered routes in suggestedCoverageTests[].`);
  }
  if (gateReasons.some((r) => r.startsWith('UX_AUDIT_REQUIRED_FOR_THRESHOLD'))) {
    nextActions.push('Re-run with --provider browser-visual --ux-audit so UX quality gate thresholds can be evaluated.');
  }
  if (gateReasons.some((r) => r.startsWith('UX_SCORE_BELOW_THRESHOLD') || r.startsWith('UX_ERRORS_EXCEEDED'))) {
    nextActions.push('Fix the top UX regressions in topUxIssues[] to satisfy configured minUxScore / maxUxErrors gate thresholds.');
  }
  if (gateReasons.some((r) => r.startsWith('PERF_WARNINGS_DETECTED'))) {
    nextActions.push('Resolve performance warnings (redundant-setdata / duplicate-network-request / serial-request-waterfall / setdata-payload-large) to pass failOnPerfWarnings gate.');
  }
  const handoffRequiredCount = manifest.handoff?.summary?.requiredCount ?? 0;
  if (handoffRequiredCount > 0) {
    const sampleHandoffs = (manifest.handoff.handoffRequired || [])
      .filter((h) => h.severity === 'required')
      .slice(0, 3)
      .map((h) => `${h.route || 'global'}(${h.category})`)
      .join(', ');
    nextActions.push(`Hand off ${handoffRequiredCount} out-of-scope requirement(s) to official-ide / real device: ${sampleHandoffs}.`);
  }
  if (nextActions.length === 0) {
    nextActions.push('All executed cases passed with no error-level UX regressions.');
  }

  const verdict = gate?.layerVerdict || (failedRows.length === 0 ? 'PASS' : 'FAIL');

  const compactRouteCoverage = manifest.routeCoverage?.totalDeclaredRoutes > 0
    ? {
        totalDeclaredRoutes: manifest.routeCoverage.totalDeclaredRoutes,
        coveredCount: manifest.routeCoverage.coveredCount,
        uncoveredCount: manifest.routeCoverage.uncoveredCount,
        coveragePct: manifest.routeCoverage.coveragePct,
        uncoveredRoutes: (manifest.routeCoverage.uncoveredRoutes || []).slice(0, 20)
      }
    : null;

  const compactFlowGraph = manifest.flowGraph?.nodeCount > 0
    ? {
        nodeCount: manifest.flowGraph.nodeCount,
        edgeCount: manifest.flowGraph.edgeCount,
        totalTransitions: manifest.flowGraph.totalTransitions,
        edges: (manifest.flowGraph.edges || []).slice(0, 20)
      }
    : null;

  const compactCpuProfile = manifest.cpuProfileSummary
    ? {
        profilePath: manifest.cpuProfileSummary.profilePath || null,
        totalDurationMs: manifest.cpuProfileSummary.totalDurationMs ?? null,
        activeCpuMs: manifest.cpuProfileSummary.activeCpuMs ?? null,
        topFunctions: (manifest.cpuProfileSummary.topFunctions || []).slice(0, 5)
      }
    : null;

  const rawSummary = {
    schemaVersion: 1,
    runId: manifest.runId || null,
    verdict,
    ok: gate ? Boolean(gate.ok) : failedRows.length === 0,
    provider: manifest.provider || null,
    bootMode: manifest.bootMode || null,
    device: manifest.device?.id || manifest.device?.label || null,
    counts: {
      total: rows.length,
      passed,
      failed: failedRows.length,
      flaky,
      expectedFail,
      unsupported,
      skipped
    },
    uxSummary: manifest.uxSummary || null,
    handoff: manifest.handoff || null,
    routeCoverage: compactRouteCoverage,
    flowGraph: compactFlowGraph,
    cpuProfileSummary: compactCpuProfile,
    qualityThresholds: gate?.summary?.qualityThresholds || null,
    gateReasons,
    failures,
    topUxIssues,
    suggestedStartupMocks,
    suggestedCoverageTests,
    nextActions
  };

  return redactForEvidence(rawSummary, { extraSecretValues });
}
