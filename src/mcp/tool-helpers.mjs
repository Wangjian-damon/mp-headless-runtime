import { collectSensitiveValues, redactForEvidence, redactSensitiveData, redactUrl } from '../core/redaction.mjs';

export function textResult(payload, isError = false) {
  return {
    content: [
      {
        type: 'text',
        text: typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2)
      }
    ],
    ...(isError ? { isError: true } : {})
  };
}

export function extractProviderOptions(args = {}) {
  const opts = {};
  if (typeof args.device === 'string' && args.device.trim()) opts.device = args.device.trim();
  if (args.viewport && typeof args.viewport === 'object') opts.viewport = args.viewport;
  if (args.colorScheme === 'light' || args.colorScheme === 'dark') opts.colorScheme = args.colorScheme;
  if (Array.isArray(args.officialRoutes) && args.officialRoutes.length > 0) opts.officialRoutes = args.officialRoutes;
  if (args.hybridFallback !== undefined) opts.hybridFallback = Boolean(args.hybridFallback);
  if (args.autoEscalate !== undefined) opts.autoEscalate = Boolean(args.autoEscalate);
  if (args.wechatChrome !== undefined) opts.wechatChrome = Boolean(args.wechatChrome);
  return Object.keys(opts).length > 0 ? opts : null;
}

export async function collectMcpSessionSecretValues(entry, routeInfo = null, { requestLogs = null } = {}) {
  const secretSet = new Set();
  collectSensitiveValues(entry?.initialRoute, secretSet);
  collectSensitiveValues(entry?.initialStorage, secretSet);
  collectSensitiveValues(entry?.recordedMocks, secretSet);
  if (routeInfo) {
    collectSensitiveValues(routeInfo.route, secretSet);
    collectSensitiveValues(routeInfo.query, secretSet);
  }
  if (Array.isArray(requestLogs)) {
    collectSensitiveValues(requestLogs, secretSet);
  } else if (typeof entry?.session?.requestLog === 'function') {
    try {
      collectSensitiveValues(await entry.session.requestLog(), secretSet);
    } catch {
      // ignore unavailable request log
    }
  }
  if (typeof entry?.session?.storageSnapshot === 'function') {
    try {
      collectSensitiveValues(await entry.session.storageSnapshot(), secretSet);
    } catch {
      // ignore unavailable storage snapshot
    }
  }
  return secretSet;
}

export function sanitizeMcpRouteInfo(routeInfo, secretSet) {
  if (!routeInfo || typeof routeInfo !== 'object') return routeInfo;
  return {
    ...routeInfo,
    route: typeof routeInfo.route === 'string' ? redactUrl(routeInfo.route) : routeInfo.route,
    query: redactForEvidence(routeInfo.query || {}, { extraSecretValues: secretSet })
  };
}

export function collectComponentIds(coreSession) {
  const out = [];
  if (!coreSession?.componentScopes) return out;
  for (const [scopeId, scope] of coreSession.componentScopes.entries()) {
    if (!scopeId.includes('/')) continue;
    out.push({
      scopeId,
      alias: scope?.alias || null,
      id: scope?.id || scope?.hostId || null
    });
  }
  return out;
}

export function buildCompactUxSummaryForMcp(audit, route = null) {
  const safeAudit = redactSensitiveData(audit, 0, { maxDepth: 8, maxStringLength: 500 });
  const topIssues = (safeAudit.issues || []).slice(0, 20);
  const perfIssues = topIssues.filter((i) => i.category === 'performance');
  const perfAudit = {
    redundantSetDataCount: safeAudit.telemetry?.redundantSetDataCount ?? 0,
    duplicateRequestCount: safeAudit.telemetry?.duplicateRequestCount ?? 0,
    serialWaterfallCount: safeAudit.telemetry?.serialWaterfallCount ?? 0,
    setDataOversizedCalls: safeAudit.telemetry?.setDataOversizedCalls ?? 0,
    setDataMaxBurst100ms: safeAudit.telemetry?.setDataMaxBurst100ms ?? 0,
    issues: perfIssues.slice(0, 10)
  };
  const nextActions = [];
  const errIssues = topIssues.filter((i) => i.severity === 'error');
  if (errIssues.length > 0) {
    nextActions.push(
      `Fix ${errIssues.length} error-level UX issue(s), starting with ${errIssues[0].rule} on ${errIssues[0].selector || route || 'page'}.`
    );
  }
  if (perfIssues.length > 0) {
    nextActions.push(
      `Optimize ${perfIssues.length} performance issue(s) (${[...new Set(perfIssues.map((p) => p.rule))].join(', ')}).`
    );
  }
  if (nextActions.length === 0 && (safeAudit.warningCount || 0) > 0) {
    nextActions.push(`Review ${safeAudit.warningCount} warning-level UX suggestion(s) to improve UX score (${safeAudit.score}/100).`);
  } else if (nextActions.length === 0) {
    nextActions.push('Page passes all Mini Program UX & performance audit checks cleanly.');
  }

  return {
    route: route || null,
    pass: Boolean(safeAudit.pass),
    score: safeAudit.score,
    grade: safeAudit.grade,
    errorCount: safeAudit.errorCount,
    warningCount: safeAudit.warningCount,
    telemetry: safeAudit.telemetry || {},
    perfAudit,
    issues: topIssues,
    nextActions
  };
}

export function renderExportedSdk(contract) {
  const tc = contract.cases[0];
  const lines = [
    "import { createSuite } from 'mp-headless-runtime';",
    '',
    `export const suite = createSuite(${JSON.stringify(contract.name)})`,
    `  .test(${JSON.stringify(tc.id)}, ${JSON.stringify(tc.ac)}, ${JSON.stringify(tc.route)}, (t) => {`,
    ...(tc.title ? [`    t.title(${JSON.stringify(tc.title)}${tc.summary ? `, ${JSON.stringify(tc.summary)}` : ''});`] : []),
    ...(tc.storage ? [`    t.storage(${JSON.stringify(tc.storage)});`] : []),
    ...(tc.mocks?.request || []).map((m) => {
      const pattern = m.urlRegex || String(m.url || '.*').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const { urlRegex: _ur, url: _u, response, ...rest } = m;
      return `    t.mockRequest(${JSON.stringify(pattern)}, ${JSON.stringify(response ?? {})}${Object.keys(rest).length ? `, ${JSON.stringify(rest)}` : ''});`;
    })
  ];
  for (const st of tc.steps) {
    if (st.op === 'tap') {
      const { op: _op, ...loc } = st;
      lines.push(`    t.tap(${JSON.stringify(loc)});`);
    } else if (st.op === 'input') {
      const { op: _op, value, ...loc } = st;
      lines.push(`    t.fill(${JSON.stringify(loc)}, ${JSON.stringify(value)});`);
    } else if (st.op === 'waitText') {
      lines.push(`    t.waitText(${JSON.stringify(st.expected)}, ${st.timeoutMs ?? 2000});`);
    } else if (st.op === 'wait') {
      lines.push(`    t.wait(${st.ms ?? 100});`);
    } else if (st.op === 'back') {
      lines.push(`    t.back(${st.delta ?? 1});`);
    } else if (st.op === 'switchTab') {
      lines.push(`    t.switchTab(${JSON.stringify(st.route)});`);
    } else if (st.op === 'routeAssert') {
      lines.push(
        `    t.expectRoute(${JSON.stringify(st.expectedRoute)}, ${JSON.stringify({
          expectedDepth: st.expectedDepth,
          ...(st.expectedQueryContains ? { expectedQueryContains: st.expectedQueryContains } : {})
        })});`
      );
    } else if (st.op === 'text') {
      lines.push(`    t.expectText(${JSON.stringify(st.expected)});`);
    } else if (st.op === 'requestAssert') {
      lines.push(`    t.expectRequest(${JSON.stringify(st.urlIncludes)}, ${st.minCount ?? 1});`);
    } else {
      lines.push(`    t._case.steps.push(${JSON.stringify(st)});`);
    }
  }
  lines.push('  });', '');
  return lines.join('\n');
}

export function extractMcpVerifyGateOptions(args = {}) {
  return {
    strictMocks: Boolean(args.strictMocks),
    failOnFlaky: Boolean(args.failOnFlaky),
    enforceRiskRouting: Boolean(args.enforceRiskRouting),
    ...(typeof args.minRouteCoverage === 'number' ? { minRouteCoverage: args.minRouteCoverage } : {}),
    ...(typeof args.minUxScore === 'number' ? { minUxScore: args.minUxScore } : {}),
    ...(typeof args.maxUxErrors === 'number' ? { maxUxErrors: args.maxUxErrors } : {}),
    ...(args.failOnPerfWarnings ? { failOnPerfWarnings: true } : {}),
    ...(typeof args.maxFastRendererFallbacks === 'number' ? { maxFastRendererFallbacks: args.maxFastRendererFallbacks } : {}),
    ...(typeof args.maxSingleRenderMs === 'number' ? { maxSingleRenderMs: args.maxSingleRenderMs } : {}),
    ...(args.failOnDeadMocks ? { failOnDeadMocks: true } : {}),
    ...(typeof args.maxUnmatchedEndpoints === 'number' ? { maxUnmatchedEndpoints: args.maxUnmatchedEndpoints } : {}),
    ...(Array.isArray(args.unmatchedAllowlist) && args.unmatchedAllowlist.length ? { unmatchedAllowlist: args.unmatchedAllowlist } : {})
  };
}

export async function readSessionConsoleLogs(session) {
  if (typeof session?.consoleLogs !== 'function') return [];
  try {
    const logs = await session.consoleLogs();
    return Array.isArray(logs) ? logs : [];
  } catch {
    return [];
  }
}

export async function readSessionMeta(session) {
  const [wxApiStubsUsed, builtInStubHits, consoleLogs, renderTelemetry] = await Promise.all([
    typeof session?.usedWxStubs === 'function' ? session.usedWxStubs().catch(() => []) : Promise.resolve([]),
    typeof session?.usedBuiltInStubs === 'function' ? session.usedBuiltInStubs().catch(() => []) : Promise.resolve([]),
    readSessionConsoleLogs(session),
    typeof session?.renderTelemetry === 'function' ? session.renderTelemetry().catch(() => null) : Promise.resolve(null)
  ]);
  return { wxApiStubsUsed, builtInStubHits, consoleLogs, renderTelemetry };
}
