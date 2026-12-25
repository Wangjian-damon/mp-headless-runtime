#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { MiniProgramScreen } from './core/simulator-adapter.mjs';
import { runContract } from './core/runner.mjs';
import { evaluateGate } from './core/gate.mjs';
import { generateHtmlReport } from './core/html-report.mjs';
import {
  computeStructuredDiff,
  formatParityScorecardMarkdown,
  renderParityDashboardHtml
} from './core/diff.mjs';
import { generateJUnitXml, generatePrSummary, evaluatePolicyGate } from './core/ci-export.mjs';
import { analyzeArtifactRisk, scanArtifactWxApiGaps } from './core/risk-router.mjs';
import { startInteractiveRecorder } from './core/recorder.mjs';
import { runPlatformAcceptance } from './core/platform-acceptance.mjs';
import { stableJson, toCsv, serializeDiagnostics } from './core/evidence.mjs';
import { prepareArtifactForSimulator } from './core/artifact-resolver.mjs';
import { launchWithFidelity } from './core/fidelity-shims.mjs';
import { getRuntimeMetadata } from './core/runtime-meta.mjs';
import { loadTestConfig, resolveProjectRunConfig } from './core/config.mjs';
import { mergeShardRuns } from './core/shard.mjs';
import { runProgrammaticTests, discoverTestFiles } from './core/test-runner.mjs';
import { startMcpStdioServer } from './mcp/server.mjs';
import { createHeadlessLogicProvider } from './providers/headless-logic.mjs';
import { createBrowserVisualProvider } from './providers/browser-visual.mjs';
import { createOfficialIdeProvider, probeWeChatDevTools } from './providers/official-ide.mjs';
import { createHybridProvider } from './providers/hybrid.mjs';
import { WECHAT_DEVICE_PRESETS, listDevicePresets } from './core/devices.mjs';
import { runDeviceMatrix } from './core/device-matrix.mjs';
import { initMiniProgramProject } from './core/init.mjs';
import { redactSensitiveData, redactString, redactUrl } from './core/redaction.mjs';
import { installSignalHandlers } from './core/lifecycle.mjs';
import { buildAiRunSummary } from './core/ai-summary.mjs';
import {
  normalizeUpdateSnapshotsMode,
  collectVisualSnapshotsFromRun,
  generateSnapshotsReviewHtml,
  approveVisualSnapshots
} from './core/snapshots.mjs';
import { formatStickyPrComment, upsertGitHubPrComment } from './core/pr-comment.mjs';
import { exportHandoffPackage, mergeHandoffRun } from './core/handoff-workflow.mjs';
import { generateSignoffPack } from './core/signoff.mjs';

// P1-4: Keep process.stdout strictly reserved for machine-parseable CLI JSON/Markdown output.
// Any console.log/info/debug/warn emitted by loaded mini-program code goes cleanly to stderr.
const rawStdoutWrite = process.stdout.write.bind(process.stdout);
const writeCliOutput = (text) => {
  rawStdoutWrite(text.endsWith('\n') ? text : `${text}\n`);
};
console.log = (...args) => console.error(...args);
console.info = (...args) => console.error(...args);
console.debug = (...args) => console.error(...args);
console.warn = (...args) => console.error(...args);

function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  let subcmd = null;
  let startIdx = 0;
  if ((cmd === 'snapshots' || cmd === 'handoff') && rest[0] && !rest[0].startsWith('-')) {
    subcmd = rest[0];
    startIdx = 1;
  }
  const opts = {};
  for (let i = startIdx; i < rest.length; i++) {
    const token = rest[i];
    if (token === '-u') {
      const next = rest[i + 1];
      if (next && !next.startsWith('-') && ['none', 'missing', 'changed', 'all'].includes(next.toLowerCase())) {
        opts['update-snapshots'] = next.toLowerCase();
        i += 1;
      } else {
        opts['update-snapshots'] = 'changed';
      }
      continue;
    }
    if (!token.startsWith('--')) throw new Error(`unexpected argument: ${token}`);
    const eqIdx = token.indexOf('=');
    if (eqIdx > 2) {
      const key = token.slice(2, eqIdx);
      opts[key] = token.slice(eqIdx + 1);
      continue;
    }
    const key = token.slice(2);
    const next = rest[i + 1];
    if (next === undefined || next.startsWith('--') || next === '-u') {
      opts[key] = true;
    } else {
      opts[key] = next;
      i += 1;
    }
  }
  return { cmd, subcmd, opts };
}

function parseViewportOption(raw) {
  if (raw === undefined || raw === null || raw === '' || raw === false) return undefined;
  if (typeof raw === 'object' && !Array.isArray(raw)) {
    const w = Number(raw.width);
    const h = Number(raw.height);
    if (Number.isFinite(w) && w > 0 && Number.isFinite(h) && h > 0) {
      return { width: Math.round(w), height: Math.round(h) };
    }
    throw new Error(`invalid viewport object: ${JSON.stringify(raw)}`);
  }
  const m = /^\s*(\d+)\s*[xX,]\s*(\d+)\s*$/.exec(String(raw));
  if (!m) {
    throw new Error(`invalid --viewport value "${raw}" (expected WIDTHxHEIGHT, e.g. 390x844)`);
  }
  const width = Number(m[1]);
  const height = Number(m[2]);
  if (width <= 0 || height <= 0) {
    throw new Error(`invalid --viewport dimensions "${raw}" (width and height must be positive)`);
  }
  return { width, height };
}

function getProvider(name = 'headless-logic', opts = {}, cfg = {}) {
  if (name === 'headless-logic') return createHeadlessLogicProvider();
  const viewport = parseViewportOption(opts.viewport ?? cfg.viewport);
  const dpr = parseOptionalNumber(opts.dpr ?? opts['device-scale-factor'] ?? cfg.deviceScaleFactor);
  if (dpr !== undefined && dpr <= 0) {
    throw new Error(`invalid --dpr value "${opts.dpr ?? opts['device-scale-factor']}" (must be positive)`);
  }
  const wechatChrome = Boolean(opts['wechat-chrome'] ?? cfg.wechatChrome);
  const statusBarHeight = parseOptionalNumber(opts['status-bar-height'] ?? cfg.statusBarHeight);
  const safeAreaBottom = parseOptionalNumber(opts['safe-bottom'] ?? opts['safe-area-bottom'] ?? cfg.safeAreaBottom);
  const navBarHeight = parseOptionalNumber(opts['nav-bar-height'] ?? cfg.navBarHeight);
  const visualOverrides = {
    ...(opts.device || cfg.device ? { device: opts.device || cfg.device } : {}),
    ...(viewport ? { viewport } : {}),
    ...(dpr !== undefined ? { deviceScaleFactor: dpr } : {}),
    ...(statusBarHeight !== undefined && statusBarHeight >= 0 ? { statusBarHeight } : {}),
    ...(safeAreaBottom !== undefined && safeAreaBottom >= 0 ? { safeAreaBottom } : {}),
    ...(navBarHeight !== undefined && navBarHeight >= 32 ? { navBarHeight } : {}),
    ...(wechatChrome ? { wechatChrome: true } : {})
  };
  if (name === 'browser-visual') {
    return createBrowserVisualProvider({
      ...visualOverrides,
      ...(opts['playwright-trace'] || cfg.playwrightTrace ? { playwrightTrace: true } : {})
    });
  }
  const officialTimeout = parseOptionalNumber(opts.timeout ?? cfg.timeout);
  const officialOptions = officialTimeout && officialTimeout > 0 ? { timeout: officialTimeout } : {};
  if (name === 'official-ide') return createOfficialIdeProvider(officialOptions);
  if (name === 'hybrid') {
    const officialRoutes = parseList(opts['official-routes']) || (Array.isArray(cfg.officialRoutes) ? cfg.officialRoutes : []);
    return createHybridProvider({
      policy: (opts['hybrid-policy'] || cfg.hybridPolicy) === 'strict' ? 'strict' : 'smart',
      onOfficialUnavailable: (opts['hybrid-fallback'] ?? cfg.hybridFallback) ? 'fallback' : 'block',
      primaryProvider: opts['hybrid-primary'] || cfg.hybridPrimary || 'browser-visual',
      officialRoutes,
      officialOptions,
      autoEscalate: opts['no-auto-escalate'] ? false : cfg.autoEscalate !== false,
      routeComplexParsersToOfficial: Boolean(opts['route-complex-parsers'] ?? cfg.routeComplexParsersToOfficial),
      ...visualOverrides
    });
  }
  throw new Error(`unknown provider: ${name} (expected headless-logic | browser-visual | official-ide | hybrid)`);
}

function parseList(str) {
  if (!str || typeof str !== 'string') return null;
  const items = str.split(',').map((s) => s.trim()).filter(Boolean);
  return items.length ? items : null;
}

function parseOptionalNumber(val) {
  if (val === undefined || val === null || val === '' || val === false) return undefined;
  const num = Number(val);
  return Number.isFinite(num) ? num : undefined;
}

function extractQualityGateOpts(opts = {}, cfg = {}) {
  const minRouteCoverage = parseOptionalNumber(opts['min-route-coverage'] ?? cfg.minRouteCoverage);
  const minUxScore = parseOptionalNumber(opts['min-ux-score'] ?? cfg.minUxScore);
  const maxUxErrors = parseOptionalNumber(opts['max-ux-errors'] ?? cfg.maxUxErrors);
  const failOnPerfWarnings = Boolean(opts['fail-on-perf-warnings'] ?? cfg.failOnPerfWarnings);
  const maxFastRendererFallbacks = parseOptionalNumber(
    opts['max-fast-fallbacks'] ?? cfg.maxFastRendererFallbacks
  );
  const maxSingleRenderMs = parseOptionalNumber(opts['max-render-ms'] ?? cfg.maxSingleRenderMs);
  const failOnDeadMocks = Boolean(opts['fail-on-dead-mocks'] ?? cfg.failOnDeadMocks);
  const maxUnmatchedEndpoints = parseOptionalNumber(
    opts['max-unmatched-endpoints'] ?? cfg.maxUnmatchedEndpoints
  );
  const unmatchedAllowlist =
    parseList(opts['unmatched-allowlist']) ??
    (Array.isArray(cfg.unmatchedAllowlist) ? cfg.unmatchedAllowlist : null);
  return {
    ...(minRouteCoverage !== undefined ? { minRouteCoverage } : {}),
    ...(minUxScore !== undefined ? { minUxScore } : {}),
    ...(maxUxErrors !== undefined ? { maxUxErrors } : {}),
    ...(failOnPerfWarnings ? { failOnPerfWarnings: true } : {}),
    ...(maxFastRendererFallbacks !== undefined ? { maxFastRendererFallbacks } : {}),
    ...(maxSingleRenderMs !== undefined ? { maxSingleRenderMs } : {}),
    ...(failOnDeadMocks ? { failOnDeadMocks: true } : {}),
    ...(maxUnmatchedEndpoints !== undefined ? { maxUnmatchedEndpoints } : {}),
    ...(unmatchedAllowlist && unmatchedAllowlist.length ? { unmatchedAllowlist } : {})
  };
}

async function renderMarkdownReport(runDir) {
  const manifest = JSON.parse(await fs.readFile(path.join(runDir, 'manifest.json'), 'utf8'));
  const results = JSON.parse(await fs.readFile(path.join(runDir, 'results.json'), 'utf8'));
  const gate = await evaluateGate(runDir);
  const lines = [
    `# Run Report: ${manifest.runId}`,
    '',
    `- Provider: \`${manifest.provider}\` (${manifest.evidenceLevel})`,
    ...(manifest.runtime ? [`- Runtime: \`${manifest.runtime.name}@${manifest.runtime.version}\`${manifest.runtime.shortCommit ? ` (\`${manifest.runtime.shortCommit}\`)` : ''} / \`@mpcore/simulator@${manifest.runtime.dependencies?.['@mpcore/simulator'] || '-'}\``] : []),
    `- Layer Verdict: **${gate.layerVerdict}** (Release Verdict: \`${gate.releaseVerdict}\`)`,
    ...(manifest.filtered ? [`- Incremental Filter: ${JSON.stringify(manifest.filterSummary)}`] : []),
    `- Artifact SHA256: \`${manifest.artifactBefore.sha256}\` (${manifest.artifactBefore.files} files)`,
    `- Contract SHA256: \`${manifest.contractSha256}\``,
    `- Runtime Identity: nonces=${JSON.stringify(manifest.runtimeIdentity.observedNonces)}, sentinels=${JSON.stringify(manifest.runtimeIdentity.observedSentinels)}`,
    `- Timings: total=${manifest.timings.totalMs}ms (load=${manifest.timings.loadMs}ms, interaction=${manifest.timings.interactionMs}ms, screenshot=${manifest.timings.screenshotMs}ms)`,
    '',
    '## Cases',
    '| Case | AC | Iter | Status | Assertions | Duration (ms) |',
    '|---|---|---|---|---|---|'
  ];
  for (const r of results) {
    const passed = r.assertions.filter((a) => a.pass).length;
    lines.push(`| ${r.caseId} | ${r.ac} | ${r.iteration} | ${r.status} | ${passed}/${r.assertions.length} | ${r.durationMs} |`);
  }
  if (gate.reasons.length > 0) {
    lines.push('', '## Gate Failure Reasons', ...gate.reasons.map((x) => `- \`${x}\``));
  }
  return `${lines.join('\n')}\n`;
}

async function inspectArtifact(artifactPath, routeOpt, screenshotPath) {
  const prepared = await prepareArtifactForSimulator(artifactPath);
  const root = prepared.inputRoot;
  const miniprogramRoot = prepared.miniprogramRoot;
  const appJson = JSON.parse(await fs.readFile(path.join(miniprogramRoot, 'app.json'), 'utf8'));
  const pages = Array.isArray(appJson.pages) ? appJson.pages : [];
  const subpackages = (appJson.subpackages || appJson.subPackages || []).map((sp) => ({
    root: sp.root,
    pages: sp.pages || []
  }));
  const targetRoute = routeOpt || (pages[0] ? `/${pages[0].replace(/^\//, '')}` : '/pages/index/index');

  const t0 = performance.now();
  const catchAllMock = {
    url: /.*/,
    response: { data: { code: 0, data: {}, items: [], list: [], records: [] }, statusCode: 200 }
  };
  const inspectUnhandled = [];
  const onInspectUnhandled = (reason) => {
    inspectUnhandled.push(String(reason?.message || reason));
  };
  process.on('unhandledRejection', onInspectUnhandled);

  let handle = null;
  try {
    handle = await launchWithFidelity({
      projectPath: prepared.launchProjectPath,
      initialRoute: targetRoute,
      configureSession(session) {
        session.mockRequest(catchAllMock);
      }
    });
    const cur = handle.session.getCurrentPages();
    const curRoute = cur.length ? `/${cur[cur.length - 1].route.replace(/^\//, '')}` : null;
    if (curRoute !== targetRoute.split('?')[0]) {
      await handle.reLaunch(targetRoute);
    }
    await new Promise((r) => setTimeout(r, 150));
    const page = await handle.currentPage();
    const snap = await page.snapshot();
    const screen = new MiniProgramScreen(page, snap);
    const wxml = await page.wxml();

    const buttons = screen.queryAllByRole('button').map((n) => ({
      text: n.textContent.trim(),
      className: n.attributes?.class || ''
    }));
    const inputs = (wxml.match(/<input\b[^>]*>/g) || []).length;
    const nativeTags = ['map', 'video', 'camera', 'live-player', 'live-pusher', 'web-view', 'canvas', 'cover-view']
      .filter((tag) => new RegExp(`<${tag}\\b`, 'i').test(wxml));
    const requests = handle.session.getRequestLogs().map((r) => ({
      method: r.method,
      url: redactUrl(r.url),
      matched: r.matched
    }));
    const diagnostics = redactSensitiveData(serializeDiagnostics(handle.session.getDiagnostics()), 0, {
      maxDepth: 8,
      maxStringLength: 1000
    });
    const safeUnhandled = inspectUnhandled.map((m) => redactString(String(m || '')));
    const loadMs = Math.round((performance.now() - t0) * 100) / 100;

    let screenshotInfo = null;
    if (screenshotPath) {
      const vp = createBrowserVisualProvider();
      const s = await vp.open(root, {
        route: targetRoute,
        mocks: { request: [{ urlRegex: '.*', response: { code: 0, data: {}, items: [], list: [], records: [] } }] }
      });
      try {
        screenshotInfo = await s.screenshot(path.resolve(screenshotPath));
      } finally {
        await s.close();
      }
    }

    const riskProfile = await analyzeArtifactRisk(root);
    const liveWx = typeof handle.session.getWx === 'function' ? handle.session.getWx() : {};
    const supportedWxNames = Object.keys(liveWx).filter((k) => typeof liveWx[k] === 'function');
    const wxApiGaps = await scanArtifactWxApiGaps(root, supportedWxNames);

    // Deduplicated startup diagnostics & missing-mock summary (eliminates 600+ noisy raw lines on unmocked enterprise cold boot)
    const reqEndpointMap = new Map();
    for (const r of requests) {
      const cleanPath = String(r.url || '').split('?')[0];
      const key = `${String(r.method || 'GET').toUpperCase()} ${cleanPath}`;
      const cur = reqEndpointMap.get(key) || { method: String(r.method || 'GET').toUpperCase(), endpoint: cleanPath, count: 0 };
      cur.count += 1;
      reqEndpointMap.set(key, cur);
    }
    const topEndpoints = [...reqEndpointMap.values()].sort((a, b) => b.count - a.count);
    const suggestedStartupMocks = topEndpoints.slice(0, 15).map((ep) => ({
      urlRegex: ep.endpoint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
      method: ep.method,
      response: { code: 0, data: {}, items: [] }
    }));

    const rejCounts = new Map();
    for (const msg of safeUnhandled) {
      const norm = String(msg || '').split('\n')[0].slice(0, 160);
      rejCounts.set(norm, (rejCounts.get(norm) || 0) + 1);
    }
    const topUnhandledCauses = [...rejCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([message, count]) => ({ message, count }));

    const diagCounts = new Map();
    for (const d of diagnostics) {
      const norm = String(typeof d === 'string' ? d : d?.message || JSON.stringify(d)).split('\n')[0].slice(0, 160);
      diagCounts.set(norm, (diagCounts.get(norm) || 0) + 1);
    }
    const topDiagnosticCauses = [...diagCounts.entries()]
      .sort((a, b) => b[1] - a[1])
      .slice(0, 5)
      .map(([message, count]) => ({ message, count }));

    return {
      artifactRoot: root,
      miniprogramRoot,
      synthesizedProjectConfig: prepared.synthesizedConfig,
      totalPages: pages.length,
      pages,
      subpackages,
      inspectedRoute: targetRoute,
      loadMs,
      wxmlBytes: wxml.length,
      discoveredButtons: buttons.slice(0, 30),
      discoveredInputCount: inputs,
      detectedNativeComponents: nativeTags,
      riskProfile,
      wxApiGaps,
      startupSummary: {
        uniqueRequestEndpoints: topEndpoints.length,
        totalInitialRequests: requests.length,
        topEndpoints: topEndpoints.slice(0, 15),
        suggestedStartupMocks,
        unhandledRejectionsCount: safeUnhandled.length,
        topUnhandledCauses,
        diagnosticsCount: diagnostics.length,
        topDiagnosticCauses,
        largeTreeHint:
          wxml.length > 500000
            ? `Large rendered WXML detected (${Math.round(wxml.length / 1024)}KB). Use page.waitForSelector('#parser', { timeout: 20000 }) to wait for component mounting (note: waitForSelector observes DOM/WXML attachment only and does not trigger app-side init() loops).`
            : null
      },
      initialRequests: requests.slice(0, 30),
      unhandledRejectionsCount: safeUnhandled.length,
      unhandledRejections: safeUnhandled.slice(0, 20),
      diagnosticsCount: diagnostics.length,
      diagnostics: diagnostics.slice(0, 10),
      screenshot: screenshotInfo
    };
  } finally {
    process.off('unhandledRejection', onInspectUnhandled);
    if (handle) await handle.close().catch(() => {});
    await prepared.cleanup();
  }
}

function buildStarterContract(inspectResult) {
  const uniqueUrls = [...new Set((inspectResult.initialRequests || []).map((r) => r.url))];
  const requestMocks = uniqueUrls.length
    ? uniqueUrls.map((u) => {
        const clean = u.split('?')[0].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        return { urlRegex: clean, response: { code: 0, data: {}, items: [] } };
      })
    : [{ urlRegex: '.*', response: { code: 0, data: {}, items: [] } }];

  const steps = [{ op: 'routeAssert', expectedRoute: inspectResult.inspectedRoute, expectedDepth: 1 }];
  const firstBtn = (inspectResult.discoveredButtons || []).find((b) => b.text);
  if (firstBtn) {
    steps.push({ op: 'text', expected: firstBtn.text });
  }
  if (uniqueUrls.length > 0) {
    try {
      const u = new URL(uniqueUrls[0]);
      steps.push({ op: 'requestAssert', urlIncludes: u.pathname, minCount: 1 });
    } catch {
      // ignore
    }
  }
  return {
    schemaVersion: 2,
    name: `scaffold-${path.basename(inspectResult.artifactRoot)}`,
    requirements: ['AC-SMOKE-01'],
    cases: [
      {
        id: 'TC-SMOKE-01',
        ac: 'AC-SMOKE-01',
        route: inspectResult.inspectedRoute,
        mocks: { request: requestMocks },
        steps
      }
    ]
  };
}

function buildStarterJsSpec(inspectResult) {
  const contract = buildStarterContract(inspectResult);
  const tc = contract.cases[0];
  const mockLines = (tc.mocks?.request || [])
    .map((m) => `    .mockRequest(${JSON.stringify(m.urlRegex)}, ${JSON.stringify(m.response)})`)
    .join('\n');
  const btn = (inspectResult.discoveredButtons || []).find((b) => b.text);
  return `import { createSuite } from './src/sdk.mjs';

export const suite = createSuite(${JSON.stringify(contract.name)}).test(
  'TC-SMOKE-01',
  'AC-SMOKE-01',
  ${JSON.stringify(tc.route)},
  (t) =>
    t
${mockLines}
      .expectRoute(${JSON.stringify(tc.route)}, 1)
${btn ? `      .expectText(${JSON.stringify(btn.text)})\n` : ''}      .expectNoOverflow()
      .screenshot()
);
`;
}

async function main() {
  try {
    const { cmd, subcmd, opts } = parseArgs(process.argv.slice(2));
    if (cmd !== 'mcp') {
      installSignalHandlers();
    }

    if (cmd === 'mcp') {
      await startMcpStdioServer();
      return;
    }

    if (cmd === 'devices') {
      writeCliOutput(stableJson({ presets: listDevicePresets(), details: WECHAT_DEVICE_PRESETS }));
      process.exitCode = 0;
      return;
    }

    if (cmd === 'doctor') {
      const ideProbe = await probeWeChatDevTools();
      const runtimeMeta = await getRuntimeMetadata();
      const ideCaps = createOfficialIdeProvider().capabilities();
      const info = {
        node: process.version,
        platform: process.platform,
        arch: process.arch,
        runtimeVersion: runtimeMeta.version,
        runtimeCommit: runtimeMeta.commit,
        runtimeShortCommit: runtimeMeta.shortCommit,
        dependencies: runtimeMeta.dependencies,
        providers: {
          'headless-logic': createHeadlessLogicProvider().capabilities(),
          'browser-visual': createBrowserVisualProvider().capabilities(),
          hybrid: {
            ...createHybridProvider().capabilities(),
            nativeFidelity: Boolean(ideProbe.available),
            officialRouteStatus: ideProbe.available ? 'AVAILABLE' : 'OFFICIAL_IDE_BLOCKED'
          },
          'official-ide': {
            ...ideCaps,
            // P0-2: Only claim live nativeFidelity when WeChat DevTools probe actually succeeded
            nativeFidelity: Boolean(ideProbe.available),
            status: ideProbe.available ? 'AVAILABLE' : 'OFFICIAL_IDE_BLOCKED',
            probe: ideProbe
          }
        }
      };
      writeCliOutput(stableJson(info));
      process.exitCode = 0;
      return;
    }

    if (cmd === 'accept-platform') {
      const outDir = opts.out || `acceptance-${process.platform}-${process.arch}`;
      const res = await runPlatformAcceptance({
        rootDir: opts.root || process.cwd(),
        outDir
      });
      writeCliOutput(stableJson({
        outDir: res.outDir,
        htmlReport: res.htmlPath,
        summaryJson: res.summaryPath,
        verdict: res.summary.verdict,
        overallOk: res.summary.overallOk,
        stats: res.summary.stats
      }));
      process.exitCode = res.summary.overallOk ? 0 : 1;
      return;
    }

    if (cmd === 'record') {
      if (!opts.artifact) throw new Error('missing required option --artifact');
      const result = await startInteractiveRecorder({
        artifact: opts.artifact,
        route: opts.route || null,
        outContractPath: opts.out || 'recorded-contract.json',
        outSpecPath: opts.spec || null,
        title: opts.title || null,
        networkMode: opts.network || 'mock',
        allowHosts: parseList(opts['allow-hosts']) || [],
        replayMocksPath: opts['replay-mocks'] || null,
        headless: Boolean(opts.headless)
      });
      writeCliOutput(stableJson({
        contractPath: result.contractPath,
        specPath: result.specPath,
        stepsCount: result.stepsCount,
        mocksCount: result.mocksCount
      }));
      process.exitCode = 0;
      return;
    }

    if (cmd === 'init') {
      const result = await initMiniProgramProject({
        cwd: opts.cwd ? path.resolve(opts.cwd) : process.cwd(),
        artifact: opts.artifact || null,
        outDir: opts.out || null,
        testDir: opts['test-dir'] || 'mp-tests',
        ts: opts.ts ? true : opts.js ? false : null,
        force: Boolean(opts.force),
        importFrom: opts['import-from'] || 'mp-headless-runtime/test',
        configImportFrom: opts['config-import-from'] || 'mp-headless-runtime',
        skipPreview: Boolean(opts['skip-preview']),
        device: opts.device || 'iphone-15-pro'
      });
      writeCliOutput(stableJson(result));
      process.exitCode = result.ok ? 0 : 1;
      return;
    }

    if (cmd === 'inspect') {
      if (!opts.artifact) throw new Error('missing required option --artifact');
      const result = await inspectArtifact(opts.artifact, opts.route || null, opts.screenshot || null);
      if (opts['generate-contract']) {
        const outPath = path.resolve(opts['generate-contract']);
        await fs.mkdir(path.dirname(outPath), { recursive: true });
        await fs.writeFile(outPath, stableJson(buildStarterContract(result)));
        result.generatedContract = outPath;
      }
      if (opts['generate-spec']) {
        const outPath = path.resolve(opts['generate-spec']);
        await fs.mkdir(path.dirname(outPath), { recursive: true });
        await fs.writeFile(outPath, buildStarterJsSpec(result));
        result.generatedSpec = outPath;
      }
      writeCliOutput(stableJson(result));
      process.exitCode = 0;
      return;
    }

    if (cmd === 'run') {
      const loadedCfg = await loadTestConfig({ configPath: opts.config || null });
      const cfg = resolveProjectRunConfig(loadedCfg, opts.project || null);

      const artifactPath = opts.artifact || cfg.artifact;
      const contractPath = opts.contract || cfg.contract;
      if (!artifactPath) throw new Error('missing required option --artifact (or set artifact in mp-test.config)');
      if (!contractPath) throw new Error('missing required option --contract (or set contract in mp-test.config)');

      const outDir = opts.out || cfg.outDir || 'runs';
      const providerName = opts.provider || cfg.provider || 'headless-logic';
      const repeat = Number(opts.repeat ?? cfg.repeat ?? 1);
      const concurrency = Number(opts.concurrency ?? cfg.concurrency ?? 1);
      const parallelMode = opts['parallel-mode'] || cfg.parallelMode || 'auto';
      const retries = Number(opts.retries ?? cfg.retries ?? 0);
      const caseTimeoutMs = Number(opts.timeout ?? opts['case-timeout'] ?? cfg.caseTimeoutMs ?? 0);
      const globalTimeoutMs = Number(opts['global-timeout'] ?? cfg.globalTimeoutMs ?? 0);
      const maxFailures = Number(opts['max-failures'] ?? cfg.maxFailures ?? 0);
      const shard = opts.shard || cfg.shard || null;
      const expectedNonce = opts['expected-nonce'] || cfg.expectedNonce || null;
      const acFilter = parseList(opts.ac) || (Array.isArray(cfg.ac) ? cfg.ac : parseList(cfg.ac));
      const caseFilter = parseList(opts.case) || (Array.isArray(cfg.case) ? cfg.case : parseList(cfg.case));
      const routeFilter = parseList(opts.route) || (Array.isArray(cfg.routeFilter) ? cfg.routeFilter : parseList(cfg.routeFilter));
      const changedFiles = parseList(opts.changed) || (Array.isArray(cfg.changedFiles) ? cfg.changedFiles : parseList(cfg.changedFiles));
      const trace = opts['no-trace']
        ? 'off'
        : opts.trace !== undefined
        ? opts.trace === true
          ? 'on'
          : String(opts.trace)
        : cfg.trace;
      const strictMocks = Boolean(opts['strict-mocks'] ?? cfg.strictMocks);
      const updateBaselines = Boolean(opts['update-baselines'] ?? cfg.updateBaselines);
      const updateSnapshots = normalizeUpdateSnapshotsMode({
        updateSnapshots: opts['update-snapshots'] ?? cfg.updateSnapshots,
        updateBaselines
      });
      const enforceRiskRouting = Boolean(opts['enforce-risk-routing'] ?? cfg.enforceRiskRouting);
      const failOnFlaky = Boolean(opts['fail-on-flaky'] ?? cfg.failOnFlaky);
      const failFastUnsupported = Boolean(opts['fail-fast-unsupported'] ?? cfg.failFastUnsupported);
      const networkMode = opts.network || cfg.networkMode || 'mock';
      if (networkMode !== 'mock' && networkMode !== 'passthrough') {
        throw new Error(`unknown --network mode: ${networkMode} (expected mock | passthrough)`);
      }
      const allowHosts = parseList(opts['allow-hosts']) || cfg.allowHosts || [];
      const replayMocksPath = opts['replay-mocks'] || cfg.replayMocksPath || null;
      const recordMocksPath = opts['record-mocks'] || cfg.recordMocksPath || null;
      const uxAudit = Boolean(opts['ux-audit'] ?? cfg.uxAudit);
      const cpuProfile = Boolean(opts['cpu-profile'] ?? cfg.cpuProfile);
      const playwrightTrace = Boolean(opts['playwright-trace'] ?? cfg.playwrightTrace);
      const compareRunDir = opts['compare-run'] || cfg.compareRunDir || null;
      const bootMode = opts['boot-mode'] || cfg.bootMode || 'entry-navigate';
      const devicesList = parseList(opts.devices) || (Array.isArray(cfg.devices) ? cfg.devices : null);
      const contract = JSON.parse(await fs.readFile(contractPath, 'utf8'));

      const noReport = Boolean(opts['no-report'] || opts['ai-only']);
      if (devicesList && devicesList.length > 0) {
        const matrixRes = await runDeviceMatrix({
          artifact: artifactPath,
          contract,
          devices: devicesList,
          outDir,
          repeat,
          concurrency,
          parallelMode,
          retries,
          caseTimeoutMs,
          globalTimeoutMs,
          maxFailures,
          trace: trace || 'on',
          acFilter,
          caseFilter,
          strictMocks,
          updateBaselines,
          updateSnapshots,
          networkMode,
          allowHosts,
          replayMocksPath,
          uxAudit,
          playwrightTrace,
          noReport,
          bootMode
        });
        writeCliOutput(stableJson({ dir: matrixRes.dir, htmlReport: matrixRes.htmlReport, ...matrixRes.summary }));
        process.exitCode = matrixRes.summary.ok ? 0 : 1;
        return;
      }

      const provider = getProvider(providerName, opts, cfg);

      const { dir, manifest: runManifest, results: runResults } = await runContract({
        artifact: artifactPath,
        contract,
        outDir,
        provider,
        repeat,
        concurrency,
        parallelMode,
        retries,
        caseTimeoutMs,
        globalTimeoutMs,
        maxFailures,
        shard,
        expectedRuntimeNonce: expectedNonce,
        trace,
        acFilter,
        caseFilter,
        routeFilter,
        changedFiles,
        strictMocks,
        failFastUnsupported,
        updateBaselines,
        updateSnapshots,
        networkMode,
        allowHosts,
        replayMocksPath,
        recordMocksPath,
        uxAudit,
        cpuProfile,
        bootMode,
        redaction: cfg.redaction || null,
        requestCodec: cfg.requestCodec || null,
        configPath: cfg.configPath || null,
        projectName: cfg.projectName || null,
        sharedDefaults: loadedCfg
          ? {
              sharedStorage: cfg.sharedStorage,
              sharedMocks: cfg.sharedMocks,
              beforeSteps: cfg.beforeSteps
            }
          : null
      });
      const gateOpts = {
        requireRuntimeIdentity: Boolean(opts['require-identity'] ?? cfg.requireRuntimeIdentity),
        expectedNonce,
        strictMocks,
        enforceRiskRouting,
        failOnFlaky,
        ...extractQualityGateOpts(opts, cfg)
      };
      const gate = await evaluateGate(dir, gateOpts);
      const aiSummaryPath = path.join(dir, 'ai-summary.json');
      await fs.writeFile(path.join(dir, 'gate.json'), stableJson(gate), { flag: 'wx' });
      await fs.writeFile(aiSummaryPath, stableJson(buildAiRunSummary({ manifest: runManifest, results: runResults, gate })));

      let htmlPath = null;
      let junitPath = null;
      let prSummaryPath = null;
      let junitXml = null;
      let prSummary = null;
      if (!noReport) {
        const md = await renderMarkdownReport(dir);
        const html = await generateHtmlReport(dir, { compareRunDir });
        junitXml = await generateJUnitXml(dir);
        prSummary = await generatePrSummary(dir, gateOpts);
        htmlPath = path.join(dir, 'report.html');
        junitPath = path.join(dir, 'junit.xml');
        prSummaryPath = path.join(dir, 'pr-summary.md');
        await fs.writeFile(path.join(dir, 'report.md'), md, { flag: 'wx' });
        await fs.writeFile(htmlPath, html, { flag: 'wx' });
        await fs.writeFile(junitPath, junitXml, { flag: 'wx' });
        await fs.writeFile(prSummaryPath, prSummary, { flag: 'wx' });
      }
      if (opts.junit) {
        if (!junitXml) junitXml = await generateJUnitXml(dir);
        const explicitJunit = path.resolve(opts.junit);
        await fs.mkdir(path.dirname(explicitJunit), { recursive: true });
        await fs.writeFile(explicitJunit, junitXml);
        if (!junitPath) junitPath = explicitJunit;
      }
      if (opts['pr-summary']) {
        if (!prSummary) prSummary = await generatePrSummary(dir, gateOpts);
        const explicitPr = path.resolve(opts['pr-summary']);
        await fs.mkdir(path.dirname(explicitPr), { recursive: true });
        await fs.writeFile(explicitPr, prSummary);
        if (!prSummaryPath) prSummaryPath = explicitPr;
      }

      writeCliOutput(stableJson({ dir, aiSummaryPath, htmlReport: htmlPath, junitXml: junitPath, prSummary: prSummaryPath, ...gate }));
      if (gate.layerVerdict === 'BLOCKED') process.exitCode = 2;
      else process.exitCode = gate.ok ? 0 : 1;
      return;
    }

    if (cmd === 'test') {
      const loadedCfg = await loadTestConfig({ configPath: opts.config || null });
      const cfg = resolveProjectRunConfig(loadedCfg, opts.project || null);
      const artifact = opts.artifact || cfg.artifact;
      if (!artifact) throw new Error('missing required option --artifact (or specify in mp-test.config.mjs)');

      const specList = parseList(opts.spec);
      const testDir = opts['test-dir'] || cfg.testDir || null;
      const files = await discoverTestFiles({
        specs: specList,
        testDir,
        ...(cfg.testMatch ? { testMatch: cfg.testMatch } : {})
      });
      if (files.length === 0) {
        throw new Error('no spec files found (pass --spec FILE1,FILE2 or --test-dir DIR, or set testDir in mp-test.config.mjs)');
      }

      const outDir = opts.out || cfg.outDir || 'runs';
      const providerName = opts.provider || cfg.provider || 'headless-logic';
      const retries = Number(opts.retries ?? cfg.retries ?? 0);
      const caseTimeoutMs = Number(opts.timeout ?? cfg.caseTimeoutMs ?? cfg.timeout ?? 30000);
      const globalTimeoutMs = Number(opts['global-timeout'] ?? cfg.globalTimeoutMs ?? 0);
      const maxFailures = Number(opts['max-failures'] ?? cfg.maxFailures ?? 0);
      const shard = opts.shard || cfg.shard || null;
      const grep = opts.grep || cfg.grep || null;
      const acFilter = parseList(opts.ac) || cfg.acFilter || null;
      const routeFilter = parseList(opts.route) || (Array.isArray(cfg.routeFilter) ? cfg.routeFilter : parseList(cfg.routeFilter));
      const changedFiles = parseList(opts.changed) || (Array.isArray(cfg.changedFiles) ? cfg.changedFiles : parseList(cfg.changedFiles));
      const trace = opts.trace !== undefined ? opts.trace : cfg.trace;
      const strictMocks = Boolean(opts['strict-mocks'] ?? cfg.strictMocks);
      const failOnFlaky = Boolean(opts['fail-on-flaky'] ?? cfg.failOnFlaky);
      const enforceRiskRouting = Boolean(opts['enforce-risk-routing'] ?? cfg.enforceRiskRouting);
      const updateBaselines = Boolean(opts['update-baselines'] ?? cfg.updateBaselines);
      const updateSnapshots = normalizeUpdateSnapshotsMode({
        updateSnapshots: opts['update-snapshots'] ?? cfg.updateSnapshots,
        updateBaselines
      });
      const networkMode = opts['network-mode'] || cfg.networkMode || 'mock';
      const allowHosts = parseList(opts['allow-hosts']) || cfg.allowHosts || [];
      const replayMocksPath = opts['replay-mocks'] || cfg.replayMocksPath || null;
      const uxAudit = Boolean(opts['ux-audit'] ?? cfg.uxAudit);
      const cpuProfile = Boolean(opts['cpu-profile'] ?? cfg.cpuProfile);
      const playwrightTrace = Boolean(opts['playwright-trace'] ?? cfg.playwrightTrace);
      const compareRunDir = opts['compare-run'] || cfg.compareRunDir || null;
      const bootMode = opts['boot-mode'] || cfg.bootMode || 'entry-navigate';
      const devicesList = parseList(opts.devices) || (Array.isArray(cfg.devices) ? cfg.devices : null);
      const suiteName = opts.name || cfg.projectName || path.basename(files[0], path.extname(files[0]));

      const noReport = Boolean(opts['no-report'] || opts['ai-only']);
      if (devicesList && devicesList.length > 0) {
        const matrixRes = await runDeviceMatrix({
          artifact,
          files,
          suiteName,
          devices: devicesList,
          outDir,
          retries,
          caseTimeoutMs,
          globalTimeoutMs,
          maxFailures,
          grep,
          acFilter,
          trace: trace || 'on',
          strictMocks,
          updateBaselines,
          updateSnapshots,
          networkMode,
          allowHosts,
          replayMocksPath,
          uxAudit,
          playwrightTrace,
          noReport,
          bootMode
        });
        writeCliOutput(stableJson({ dir: matrixRes.dir, discoveredFiles: files, htmlReport: matrixRes.htmlReport, ...matrixRes.summary }));
        process.exitCode = matrixRes.summary.ok ? 0 : 1;
        return;
      }

      const provider = getProvider(providerName, opts, cfg);
      const { dir, manifest: testManifest, results: testResults } = await runProgrammaticTests({
        artifact,
        files,
        suiteName,
        outDir,
        provider,
        retries,
        caseTimeoutMs,
        globalTimeoutMs,
        maxFailures,
        shard,
        grep,
        acFilter,
        routeFilter,
        changedFiles,
        trace,
        strictMocks,
        updateBaselines,
        updateSnapshots,
        networkMode,
        allowHosts,
        replayMocksPath,
        uxAudit,
        cpuProfile,
        bootMode,
        redaction: cfg.redaction || null,
        requestCodec: cfg.requestCodec || null,
        sharedDefaults: loadedCfg
          ? {
              sharedStorage: cfg.sharedStorage,
              sharedMocks: cfg.sharedMocks
            }
          : null
      });
      const gateOpts = {
        strictMocks,
        enforceRiskRouting,
        failOnFlaky,
        ...extractQualityGateOpts(opts, cfg)
      };
      const gate = await evaluateGate(dir, gateOpts);
      const aiSummaryPath = path.join(dir, 'ai-summary.json');
      await fs.writeFile(path.join(dir, 'gate.json'), stableJson(gate), { flag: 'wx' });
      await fs.writeFile(aiSummaryPath, stableJson(buildAiRunSummary({ manifest: testManifest, results: testResults, gate })));

      let htmlPath = null;
      let junitPath = null;
      let prSummaryPath = null;
      let junitXml = null;
      let prSummary = null;
      if (!noReport) {
        const md = await renderMarkdownReport(dir);
        const html = await generateHtmlReport(dir, { compareRunDir });
        junitXml = await generateJUnitXml(dir);
        prSummary = await generatePrSummary(dir, gateOpts);
        htmlPath = path.join(dir, 'report.html');
        junitPath = path.join(dir, 'junit.xml');
        prSummaryPath = path.join(dir, 'pr-summary.md');
        await fs.writeFile(path.join(dir, 'report.md'), md, { flag: 'wx' });
        await fs.writeFile(htmlPath, html, { flag: 'wx' });
        await fs.writeFile(junitPath, junitXml, { flag: 'wx' });
        await fs.writeFile(prSummaryPath, prSummary, { flag: 'wx' });
      }
      if (opts.junit) {
        if (!junitXml) junitXml = await generateJUnitXml(dir);
        const explicitJunit = path.resolve(opts.junit);
        await fs.mkdir(path.dirname(explicitJunit), { recursive: true });
        await fs.writeFile(explicitJunit, junitXml);
        if (!junitPath) junitPath = explicitJunit;
      }
      if (opts['pr-summary']) {
        if (!prSummary) prSummary = await generatePrSummary(dir, gateOpts);
        const explicitPr = path.resolve(opts['pr-summary']);
        await fs.mkdir(path.dirname(explicitPr), { recursive: true });
        await fs.writeFile(explicitPr, prSummary);
        if (!prSummaryPath) prSummaryPath = explicitPr;
      }

      writeCliOutput(stableJson({ dir, discoveredFiles: files, aiSummaryPath, htmlReport: htmlPath, junitXml: junitPath, prSummary: prSummaryPath, ...gate }));
      if (gate.layerVerdict === 'BLOCKED') process.exitCode = 2;
      else process.exitCode = gate.ok ? 0 : 1;
      return;
    }

    if (cmd === 'merge-reports') {
      const shardDirs = parseList(opts.runs);
      if (!shardDirs || shardDirs.length === 0) {
        throw new Error('missing required option --runs DIR1,DIR2,...');
      }
      const outDir = opts.out || 'runs';
      const gateOpts = {
        requireRuntimeIdentity: Boolean(opts['require-identity']),
        expectedNonce: opts['expected-nonce'] || null,
        strictMocks: Boolean(opts['strict-mocks']),
        enforceRiskRouting: Boolean(opts['enforce-risk-routing']),
        failOnFlaky: Boolean(opts['fail-on-flaky']),
        ...extractQualityGateOpts(opts)
      };
      const { dir, gate } = await mergeShardRuns({ shardDirs, outDir, gateOptions: gateOpts });
      const md = await renderMarkdownReport(dir);
      const html = await generateHtmlReport(dir);
      const junitXml = await generateJUnitXml(dir);
      const prSummary = await generatePrSummary(dir, gateOpts);
      const htmlPath = path.join(dir, 'report.html');
      const junitPath = path.join(dir, 'junit.xml');
      const prSummaryPath = path.join(dir, 'pr-summary.md');
      await fs.writeFile(path.join(dir, 'report.md'), md, { flag: 'wx' });
      await fs.writeFile(htmlPath, html, { flag: 'wx' });
      await fs.writeFile(junitPath, junitXml, { flag: 'wx' });
      await fs.writeFile(prSummaryPath, prSummary, { flag: 'wx' });
      await fs.writeFile(path.join(dir, 'gate.json'), stableJson(gate), { flag: 'wx' });
      if (opts.junit) {
        await fs.mkdir(path.dirname(path.resolve(opts.junit)), { recursive: true });
        await fs.writeFile(path.resolve(opts.junit), junitXml);
      }
      if (opts['pr-summary']) {
        await fs.mkdir(path.dirname(path.resolve(opts['pr-summary'])), { recursive: true });
        await fs.writeFile(path.resolve(opts['pr-summary']), prSummary);
      }
      writeCliOutput(stableJson({ dir, htmlReport: htmlPath, junitXml: junitPath, prSummary: prSummaryPath, ...gate }));
      if (gate.layerVerdict === 'BLOCKED') process.exitCode = 2;
      else process.exitCode = gate.ok ? 0 : 1;
      return;
    }

    if (cmd === 'policy') {
      if (!opts.run) throw new Error('missing required option --run');
      const mode = opts.mode || 'pr';
      const verdict = await evaluatePolicyGate({
        runDir: opts.run,
        diffReportPath: opts.diff || null,
        mode,
        gateOptions: {
          requireRuntimeIdentity: Boolean(opts['require-identity']),
          expectedNonce: opts['expected-nonce'] || null,
          strictMocks: Boolean(opts['strict-mocks']),
          ...extractQualityGateOpts(opts)
        }
      });
      writeCliOutput(stableJson(verdict));
      process.exitCode = verdict.policyVerdict === 'BLOCKED' ? 2 : verdict.ok ? 0 : 1;
      return;
    }

    if (cmd === 'gate') {
      if (!opts.run) throw new Error('missing required option --run');
      const gate = await evaluateGate(opts.run, {
        requireRuntimeIdentity: Boolean(opts['require-identity']),
        expectedNonce: opts['expected-nonce'] || null,
        strictMocks: Boolean(opts['strict-mocks']),
        enforceRiskRouting: Boolean(opts['enforce-risk-routing']),
        strictDirName: Boolean(opts['strict-dir-name']),
        failOnFlaky: Boolean(opts['fail-on-flaky']),
        ...extractQualityGateOpts(opts)
      });
      if (opts.write) {
        const outFile = path.join(opts.run, `gate-recheck-${randomUUID()}.json`);
        await fs.writeFile(outFile, stableJson(gate), { flag: 'wx' });
        writeCliOutput(stableJson({ checkedRun: opts.run, gateFile: outFile, ...gate }));
      } else {
        writeCliOutput(stableJson({ checkedRun: opts.run, readOnly: true, ...gate }));
      }
      if (gate.layerVerdict === 'BLOCKED') process.exitCode = 2;
      else process.exitCode = gate.ok ? 0 : 1;
      return;
    }

    if (cmd === 'report') {
      if (!opts.run) throw new Error('missing required option --run');
      if (opts.format === 'html') {
        const html = await generateHtmlReport(opts.run);
        if (opts.out) {
          await fs.writeFile(opts.out, html);
          writeCliOutput(stableJson({ htmlReport: path.resolve(opts.out) }));
        } else {
          writeCliOutput(html);
        }
      } else {
        const md = await renderMarkdownReport(opts.run);
        writeCliOutput(md);
      }
      process.exitCode = 0;
      return;
    }

    if (cmd === 'bench') {
      for (const k of ['artifact', 'contract']) {
        if (!opts[k]) throw new Error(`missing required option --${k}`);
      }
      const outDir = opts.out || 'runs';
      const providerName = opts.provider || 'headless-logic';
      const warmSamples = Number(opts.warm ?? 10);
      const contract = JSON.parse(await fs.readFile(opts.contract, 'utf8'));
      const provider = getProvider(providerName, opts);
      const rows = [];

      for (let i = 1; i <= warmSamples; i++) {
        const t0 = performance.now();
        const { dir, runId, manifest } = await runContract({
          artifact: opts.artifact,
          contract,
          outDir,
          provider,
          repeat: 1,
          trace: false
        });
        const gate = await evaluateGate(dir);
        const totalMs = Math.round((performance.now() - t0) * 100) / 100;
        rows.push({
          run_id: runId,
          provider: providerName,
          artifact_sha256: manifest.artifactBefore.sha256,
          contract_sha256: manifest.contractSha256,
          mode: 'warm',
          sample: i,
          total_ms: totalMs,
          build_ms: 0,
          load_ms: manifest.timings.loadMs,
          interaction_ms: manifest.timings.interactionMs,
          screenshot_ms: manifest.timings.screenshotMs,
          status: gate.ok ? 'PASS' : 'FAIL',
          evidence_id: runId
        });
      }

      const times = rows.map((r) => r.total_ms).sort((a, b) => a - b);
      const median = times[Math.floor(times.length / 2)];
      const summary = {
        provider: providerName,
        samples: rows.length,
        minMs: times[0],
        medianMs: median,
        maxMs: times[times.length - 1],
        passCount: rows.filter((r) => r.status === 'PASS').length
      };
      if (opts.csv) {
        const csv = toCsv(
          ['run_id', 'provider', 'artifact_sha256', 'contract_sha256', 'mode', 'sample', 'total_ms', 'build_ms', 'load_ms', 'interaction_ms', 'screenshot_ms', 'status', 'evidence_id'],
          rows
        );
        await fs.mkdir(path.dirname(opts.csv), { recursive: true });
        await fs.writeFile(opts.csv, csv);
      }
      writeCliOutput(stableJson({ summary, rows }));
      process.exitCode = summary.passCount === rows.length ? 0 : 1;
      return;
    }

    if (cmd === 'diff') {
      let leftRunDir = opts['left-run'] ? path.resolve(opts['left-run']) : null;
      let rightRunDir = opts['right-run'] ? path.resolve(opts['right-run']) : null;
      if (!leftRunDir || !rightRunDir) {
        for (const k of ['artifact', 'contract']) {
          if (!opts[k]) throw new Error(`missing required option --${k} (or provide --left-run and --right-run)`);
        }
        const outDir = opts.out || 'runs';
        const leftName = opts.left || 'headless-logic';
        const rightName = opts.right || 'official-ide';
        const contract = JSON.parse(await fs.readFile(opts.contract, 'utf8'));

        const leftRun = await runContract({ artifact: opts.artifact, contract, outDir, provider: getProvider(leftName) });
        const rightRun = await runContract({ artifact: opts.artifact, contract, outDir, provider: getProvider(rightName) });
        leftRunDir = leftRun.dir;
        rightRunDir = rightRun.dir;
      }
      const diffReport = await computeStructuredDiff(leftRunDir, rightRunDir);
      if (opts['out-file']) {
        await fs.mkdir(path.dirname(opts['out-file']), { recursive: true });
        await fs.writeFile(opts['out-file'], stableJson(diffReport));
      }
      if (opts.markdown) {
        await fs.mkdir(path.dirname(opts.markdown), { recursive: true });
        await fs.writeFile(opts.markdown, formatParityScorecardMarkdown(diffReport), 'utf8');
      }
      if (opts.html) {
        await fs.mkdir(path.dirname(opts.html), { recursive: true });
        await fs.writeFile(opts.html, renderParityDashboardHtml(diffReport), 'utf8');
      }
      writeCliOutput(stableJson(diffReport));
      process.exitCode = diffReport.status === 'BLOCKED' ? 2 : diffReport.status === 'MATCH' || diffReport.status === 'PARTIAL_CAPABILITY_DIFF' ? 0 : 1;
      return;
    }

    if (cmd === 'snapshots') {
      if (!opts.run) throw new Error('missing required option --run');
      const action = subcmd || 'review';
      if (action === 'approve') {
        const ids = parseList(opts.id || opts.ids);
        const all = Boolean(opts.all);
        if (!all && (!ids || ids.length === 0)) {
          throw new Error('snapshots approve requires --all or --id ID1,ID2');
        }
        const res = await approveVisualSnapshots(opts.run, {
          ids,
          all,
          includeMissing: !opts['no-missing'],
          dryRun: Boolean(opts['dry-run'])
        });
        writeCliOutput(stableJson(res));
        process.exitCode = 0;
        return;
      }
      if (action === 'review' || action === 'list') {
        const summary = await collectVisualSnapshotsFromRun(opts.run);
        const outPath = path.resolve(opts.out || path.join(summary.runDir, 'snapshots-review.html'));
        if (action === 'review') {
          const html = await generateSnapshotsReviewHtml(opts.run, { title: opts.title || null });
          await fs.mkdir(path.dirname(outPath), { recursive: true });
          await fs.writeFile(outPath, html);
        }
        writeCliOutput(stableJson({ ...summary, ...(action === 'review' ? { reviewHtml: outPath } : {}) }));
        process.exitCode = 0;
        return;
      }
      throw new Error(`unknown snapshots action: ${action} (expected review | list | approve)`);
    }

    if (cmd === 'pr-comment') {
      if (!opts.run) throw new Error('missing required option --run');
      const gateOpts = {
        requireRuntimeIdentity: Boolean(opts['require-identity']),
        expectedNonce: opts['expected-nonce'] || null,
        strictMocks: Boolean(opts['strict-mocks']),
        enforceRiskRouting: Boolean(opts['enforce-risk-routing']),
        failOnFlaky: Boolean(opts['fail-on-flaky']),
        ...extractQualityGateOpts(opts)
      };
      const formatted = await formatStickyPrComment(opts.run, {
        title: opts.title || null,
        markerKey: opts['marker-key'] || 'default',
        gateOptions: gateOpts,
        reportUrl: opts['report-url'] || null
      });
      let outFile = null;
      if (opts.out) {
        outFile = path.resolve(opts.out);
        await fs.mkdir(path.dirname(outFile), { recursive: true });
        await fs.writeFile(outFile, formatted.markdown);
      }
      let posted = null;
      if (opts.post) {
        posted = await upsertGitHubPrComment({
          body: formatted.markdown,
          marker: formatted.marker,
          repo: opts.repo || process.env.GITHUB_REPOSITORY,
          prNumber: opts.pr || process.env.PR_NUMBER,
          token: opts.token || process.env.GITHUB_TOKEN || process.env.GH_TOKEN,
          ...(opts['api-url'] ? { apiBaseUrl: opts['api-url'] } : {})
        });
      }
      if (opts.markdown) {
        writeCliOutput(formatted.markdown);
      } else {
        writeCliOutput(
          stableJson({
            ok: formatted.ok,
            verdict: formatted.verdict,
            marker: formatted.marker,
            stats: formatted.stats,
            ...(outFile ? { outFile } : {}),
            ...(posted ? { posted } : {})
          })
        );
      }
      process.exitCode = 0;
      return;
    }

    if (cmd === 'handoff') {
      const action = subcmd || 'export';
      if (action === 'merge') {
        if (!opts.headless || !opts.official) {
          throw new Error('handoff merge requires --headless RUN_DIR and --official RUN_DIR');
        }
        const gateOpts = {
          requireRuntimeIdentity: Boolean(opts['require-identity']),
          expectedNonce: opts['expected-nonce'] || null,
          strictMocks: Boolean(opts['strict-mocks']),
          enforceRiskRouting: Boolean(opts['enforce-risk-routing']),
          failOnFlaky: Boolean(opts['fail-on-flaky']),
          ...extractQualityGateOpts(opts)
        };
        const merged = await mergeHandoffRun({
          headlessRunDir: opts.headless,
          officialRunDir: opts.official,
          outDir: opts.out || 'runs',
          gateOptions: gateOpts
        });
        writeCliOutput(
          stableJson({
            ok: Boolean(merged.gate.ok && merged.releasePolicy.ok),
            dir: merged.dir,
            runId: merged.runId,
            evidenceLevel: merged.manifest.evidenceLevel,
            hybridSummary: merged.manifest.hybridSummary,
            handoff: merged.manifest.handoff,
            gate: merged.gate,
            releasePolicy: merged.releasePolicy,
            htmlReport: merged.htmlReport,
            aiSummaryPath: merged.aiSummaryPath
          })
        );
        process.exitCode = merged.gate.ok && merged.releasePolicy.ok ? 0 : 1;
        return;
      }
      if (action === 'export') {
        if (!opts.run) throw new Error('handoff requires --run DIR');
        const exported = await exportHandoffPackage(opts.run, { outDir: opts.out || null });
        writeCliOutput(stableJson({ ok: true, ...exported }));
        process.exitCode = 0;
        return;
      }
      throw new Error(`unknown handoff action: ${action} (expected export | merge)`);
    }

    if (cmd === 'signoff') {
      if (typeof opts.run !== 'string' || !opts.run.trim()) throw new Error('signoff requires --run DIR');
      if (opts['official-run'] !== undefined && (typeof opts['official-run'] !== 'string' || !opts['official-run'].trim())) {
        throw new Error('signoff --official-run requires DIR');
      }
      if (opts['matrix-dir'] !== undefined && (typeof opts['matrix-dir'] !== 'string' || !opts['matrix-dir'].trim())) {
        throw new Error('signoff --matrix-dir requires DIR');
      }
      const pack = await generateSignoffPack({
        runDir: opts.run,
        officialRunDir: opts['official-run'] || null,
        matrixDir: opts['matrix-dir'] || null,
        outDir: typeof opts.out === 'string' && opts.out.trim() ? opts.out : null,
        title: typeof opts.title === 'string' && opts.title.trim() ? opts.title : null
      });
      writeCliOutput(stableJson(pack));
      process.exitCode = pack.ok ? 0 : 1;
      return;
    }

    throw new Error('usage: init [--artifact PATH] [--test-dir DIR] [--ts|--js] [--force] [--out DIR] | doctor | mcp | devices | inspect --artifact PATH [--route ROUTE] [--screenshot PNG] | test [--config PATH] [--project NAME] --artifact PATH [--spec FILE1,FILE2 | --test-dir DIR] [--provider NAME] [--devices LIST] [--update-snapshots all|changed|missing|none | -u] [--ux-audit] [--cpu-profile] [--playwright-trace] [--no-report] [--grep REGEX] [--route GLOB1,GLOB2] [--changed FILE1,FILE2] [--retries N] [--shard K/N] [--out DIR] | run [--config PATH] [--project NAME] --artifact PATH --contract JSON [--provider NAME] [--update-snapshots all|changed|missing|none | -u] [--concurrency N] [--retries N] [--timeout MS] [--max-failures N] [--ux-audit] [--cpu-profile] [--no-report] [--trace on|off|retain-on-failure|on-first-retry] [--shard K/N] [--ac A,B] [--case ID] [--route GLOB1,GLOB2] [--changed FILE1,FILE2] [--out DIR] | signoff --run DIR [--official-run DIR] [--matrix-dir DIR] [--title TEXT] [--out DIR] | handoff [export] --run DIR [--out DIR] | handoff merge --headless DIR --official DIR [--out DIR] | snapshots [review|list|approve] --run DIR [--out FILE] [--id ID1,ID2 | --all] [--dry-run] | pr-comment --run DIR [--out FILE] [--marker-key KEY] [--post --pr N --repo OWNER/REPO] | merge-reports --runs DIR1,DIR2 [--out DIR] | gate --run DIR [--fail-on-flaky] | report --run DIR [--format html] | bench | diff');
  } catch (err) {
    console.error(`BLOCKED: ${err.message}`);
    process.exitCode = 2;
  }
}

main();
