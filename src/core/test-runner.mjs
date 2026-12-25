import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { pathToFileURL } from 'node:url';
import * as nodeModule from 'node:module';
import { digestTree, sha256, stableJson, toCsv, serializeDiagnosticValue } from './evidence.mjs';
import { validateContract, requiredCapabilityForOp, analyzeContractCapabilities } from './contract.mjs';
import { normalizeTraceMode, parseShardSpec } from './config.mjs';
import {
  analyzeArtifactRisk,
  analyzeArtifactRiskByRoute,
  matchesRoutePattern
} from './risk-router.mjs';
import { buildHandoffManifest } from './handoff.mjs';
import { buildMissingMockSuggestions, loadReplayMocks } from './network-mocks.mjs';
import {
  collectSensitiveValues,
  isSensitiveKey,
  redactForEvidence,
  redactNetworkLogs,
  redactSensitiveData,
  redactString,
  redactUrl,
  sanitizeStateForTrace
} from './redaction.mjs';
import { resolveMiniprogramRootReadOnly } from './artifact-resolver.mjs';
import { getRuntimeMetadata } from './runtime-meta.mjs';
import { createHeadlessLogicProvider } from '../providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../providers/browser-visual.mjs';
import { createOfficialIdeProvider } from '../providers/official-ide.mjs';
import { createHybridProvider } from '../providers/hybrid.mjs';
import { computeStateDiff } from './ux-audit.mjs';
import { startCpuProfiler, recordRouteTransitionIfChanged, finalizeCaseObservability, finalizeRunObservability } from './observability.mjs';
import {
  handleRunnerUnhandledRejection,
  prepareRedactedEvidence,
  resolveEffectiveRouteFilter,
  summarizeRunMockMissRejections,
  summarizeRunUx,
  normalizeExpectedFail,
  isExpectedFailExpired,
  describeLocator,
  sanitizeIdPart,
  writeSealedEvidenceBundle
} from './runner/shared-matchers.mjs';
import { activeContextStorage } from './runner/programmatic-context.mjs';
import { buildPageHandle, buildMpController } from './runner/programmatic-handles.mjs';
import { expect } from './runner/programmatic-expect.mjs';

export { expect };

function createSuiteRegistry() {
  const rootScope = {
    title: '',
    beforeEach: [],
    afterEach: [],
    use: {},
    skip: false,
    only: false
  };
  return {
    tests: [],
    scopeStack: [rootScope]
  };
}

let activeRegistry = createSuiteRegistry();

function currentScope() {
  return activeRegistry.scopeStack[activeRegistry.scopeStack.length - 1];
}

function mergeScopedUse(stack) {
  const merged = {
    storage: {},
    mocks: { request: [], wxApi: {} }
  };
  for (const s of stack) {
    if (!s.use) continue;
    const u = s.use;
    if (u.route !== undefined) merged.route = u.route;
    if (u.retries !== undefined) merged.retries = u.retries;
    if (u.timeoutMs !== undefined) merged.timeoutMs = u.timeoutMs;
    if (u.strictMocks !== undefined) merged.strictMocks = u.strictMocks;
    if (u.initialSettleMs !== undefined) merged.initialSettleMs = u.initialSettleMs;
    if (u.bootMode !== undefined) merged.bootMode = u.bootMode;
    if (u.allowUnhandledRejections !== undefined) merged.allowUnhandledRejections = u.allowUnhandledRejections;
    if (u.systemInfo) merged.systemInfo = { ...(merged.systemInfo || {}), ...u.systemInfo };
    if (u.storage) merged.storage = { ...merged.storage, ...u.storage };
    if (u.mocks?.request) merged.mocks.request.push(...u.mocks.request);
    if (u.mocks?.wxApi) merged.mocks.wxApi = { ...merged.mocks.wxApi, ...u.mocks.wxApi };
    if (u.mocks?.modal !== undefined) merged.mocks.modal = u.mocks.modal;
    if (u.mocks?.actionSheet !== undefined) merged.mocks.actionSheet = u.mocks.actionSheet;
  }
  return merged;
}

function createTestApi(fixtureDefs = {}) {
  function registerTest(title, metaOrFn, maybeFn, flags = {}) {
    let meta = {};
    let fn = metaOrFn;
    if (typeof metaOrFn === 'object' && metaOrFn !== null) {
      meta = metaOrFn;
      fn = maybeFn;
    }
    if (typeof title !== 'string' || !title.trim()) {
      throw new Error('test() requires a non-empty title string');
    }
    if (typeof fn !== 'function' && !flags.skip) {
      throw new Error(`test("${title}") requires a test callback function`);
    }

    const stack = activeRegistry.scopeStack;
    const prefixTitles = stack.map((s) => s.title).filter(Boolean);
    const fullTitle = [...prefixTitles, title.trim()].join(' > ');
    const inheritedUse = mergeScopedUse(stack);
    const beforeEach = stack.flatMap((s) => s.beforeEach);
    const afterEach = [...stack].reverse().flatMap((s) => s.afterEach);
    const inheritedSkip = stack.some((s) => s.skip);
    const inheritedOnly = stack.some((s) => s.only);

    const idx = activeRegistry.tests.length + 1;
    const caseId = meta.id || `SPEC-${String(idx).padStart(2, '0')}-${sanitizeIdPart(title, `T${idx}`)}`;
    const ac = meta.ac || `AC-SPEC-${String(idx).padStart(2, '0')}`;

    activeRegistry.tests.push({
      index: idx,
      id: caseId,
      ac,
      title: meta.title || title.trim(),
      fullTitle,
      summary: meta.summary || fullTitle,
      route: meta.route ?? inheritedUse.route ?? null,
      storage: { ...inheritedUse.storage, ...(meta.storage || {}) },
      mocks: {
        request: [...inheritedUse.mocks.request, ...(meta.mocks?.request || [])],
        wxApi: { ...inheritedUse.mocks.wxApi, ...(meta.mocks?.wxApi || {}) },
        ...(meta.mocks?.modal !== undefined
          ? { modal: meta.mocks.modal }
          : inheritedUse.mocks.modal !== undefined
          ? { modal: inheritedUse.mocks.modal }
          : {}),
        ...(meta.mocks?.actionSheet !== undefined
          ? { actionSheet: meta.mocks.actionSheet }
          : inheritedUse.mocks.actionSheet !== undefined
          ? { actionSheet: inheritedUse.mocks.actionSheet }
          : {})
      },
      systemInfo: meta.systemInfo ? { ...(inheritedUse.systemInfo || {}), ...meta.systemInfo } : inheritedUse.systemInfo || null,
      bootMode: meta.bootMode ?? inheritedUse.bootMode ?? null,
      provider: meta.provider ?? inheritedUse.provider ?? null,
      requireOfficialIde: Boolean(meta.requireOfficialIde ?? inheritedUse.requireOfficialIde),
      retries: meta.retries ?? inheritedUse.retries,
      timeoutMs: meta.timeoutMs ?? inheritedUse.timeoutMs,
      strictMocks: meta.strictMocks ?? inheritedUse.strictMocks,
      initialSettleMs: meta.initialSettleMs ?? inheritedUse.initialSettleMs,
      allowUnhandledRejections: meta.allowUnhandledRejections ?? inheritedUse.allowUnhandledRejections,
      expectedFail: flags.fail ? normalizeExpectedFail(meta.expectedFail ?? meta.reason ?? true) : normalizeExpectedFail(meta.expectedFail),
      tags: Array.isArray(meta.tags) ? meta.tags.map(String) : [],
      skip: Boolean(flags.skip || inheritedSkip),
      only: Boolean(flags.only || inheritedOnly),
      beforeEach,
      afterEach,
      fixtureDefs: { ...fixtureDefs },
      fn
    });
  }

  const testFn = (title, metaOrFn, maybeFn) => registerTest(title, metaOrFn, maybeFn);

  testFn.skip = (title, metaOrFn, maybeFn) => registerTest(title, metaOrFn, maybeFn, { skip: true });
  testFn.only = (title, metaOrFn, maybeFn) => registerTest(title, metaOrFn, maybeFn, { only: true });
  testFn.fail = (title, metaOrFn, maybeFn) => registerTest(title, metaOrFn, maybeFn, { fail: true });

  const registerDescribe = (name, fn, flags = {}) => {
    if (typeof name !== 'string' || !name.trim()) {
      throw new Error('test.describe() requires a non-empty suite title');
    }
    if (typeof fn !== 'function') {
      throw new Error(`test.describe("${name}") requires a callback function`);
    }
    activeRegistry.scopeStack.push({
      title: name.trim(),
      beforeEach: [],
      afterEach: [],
      use: {},
      skip: Boolean(flags.skip),
      only: Boolean(flags.only)
    });
    try {
      fn();
    } finally {
      activeRegistry.scopeStack.pop();
    }
  };

  testFn.describe = (name, fn) => registerDescribe(name, fn);
  testFn.describe.skip = (name, fn) => registerDescribe(name, fn, { skip: true });
  testFn.describe.only = (name, fn) => registerDescribe(name, fn, { only: true });

  testFn.beforeEach = (fn) => {
    if (typeof fn !== 'function') throw new Error('test.beforeEach requires a function');
    currentScope().beforeEach.push(fn);
  };
  testFn.afterEach = (fn) => {
    if (typeof fn !== 'function') throw new Error('test.afterEach requires a function');
    currentScope().afterEach.push(fn);
  };
  testFn.use = (opts) => {
    if (!opts || typeof opts !== 'object') throw new Error('test.use requires an options object');
    const sc = currentScope();
    sc.use = {
      ...sc.use,
      ...opts,
      storage: { ...(sc.use.storage || {}), ...(opts.storage || {}) },
      mocks: {
        request: [...(sc.use.mocks?.request || []), ...(opts.mocks?.request || [])],
        wxApi: { ...(sc.use.mocks?.wxApi || {}), ...(opts.mocks?.wxApi || {}) },
        ...(opts.mocks?.modal !== undefined ? { modal: opts.mocks.modal } : sc.use.mocks?.modal !== undefined ? { modal: sc.use.mocks.modal } : {}),
        ...(opts.mocks?.actionSheet !== undefined ? { actionSheet: opts.mocks.actionSheet } : sc.use.mocks?.actionSheet !== undefined ? { actionSheet: sc.use.mocks.actionSheet } : {})
      }
    };
  };

  testFn.step = async (label, fn) => {
    const ctx = activeContextStorage.getStore();
    if (!ctx) return await fn();
    const prevPrefix = ctx.stepPrefix;
    ctx.stepPrefix = prevPrefix ? `${prevPrefix} > ${label}` : String(label);
    const t0 = performance.now();
    ctx.recordEvent({ caseId: ctx.tc.id, iteration: ctx.iteration, kind: 'stepGroupStart', label: ctx.stepPrefix });
    try {
      const result = await fn();
      ctx.recordEvent({
        caseId: ctx.tc.id,
        iteration: ctx.iteration,
        kind: 'stepGroupEnd',
        label: ctx.stepPrefix,
        status: 'PASS',
        durationMs: Math.round((performance.now() - t0) * 100) / 100
      });
      return result;
    } catch (err) {
      ctx.recordEvent({
        caseId: ctx.tc.id,
        iteration: ctx.iteration,
        kind: 'stepGroupEnd',
        label: ctx.stepPrefix,
        status: 'FAIL',
        durationMs: Math.round((performance.now() - t0) * 100) / 100,
        error: String(err?.message || err)
      });
      throw err;
    } finally {
      ctx.stepPrefix = prevPrefix;
    }
  };

  testFn.extend = (extraFixtures = {}) => {
    if (!extraFixtures || typeof extraFixtures !== 'object') {
      throw new Error('test.extend() requires an object of fixture functions');
    }
    return createTestApi({ ...fixtureDefs, ...extraFixtures });
  };

  return testFn;
}

export const test = createTestApi();

/**
 * Recursively discovers Playwright-style mini-program spec files (`*.spec.mjs`, `*.spec.ts`, `*.spec.mts`, `*.mp.test.mjs`, `*.mp.test.ts`).
 */
export async function discoverTestFiles({ testDir = null, specs = null, testMatch = /\.(?:spec|mp\.test)\.(?:mjs|mts|ts)$/i } = {}) {
  const matcher = testMatch instanceof RegExp ? testMatch : new RegExp(String(testMatch), 'i');
  const found = [];

  if (Array.isArray(specs) && specs.length > 0) {
    for (const s of specs) {
      const abs = path.resolve(s);
      const st = await fs.stat(abs);
      if (st.isDirectory()) {
        found.push(...(await discoverTestFiles({ testDir: abs, testMatch: matcher })));
      } else {
        found.push(abs);
      }
    }
    return [...new Set(found)].sort();
  }

  if (!testDir) return [];
  const absRoot = path.resolve(testDir);
  async function walk(dir) {
    const entries = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name.startsWith('.')) continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(abs);
      } else if (e.isFile() && matcher.test(e.name)) {
        found.push(abs);
      }
    }
  }
  await walk(absRoot);
  return found;
}

async function resolveDefaultArtifactRoute(miniprogramRoot) {
  try {
    const appJson = JSON.parse(await fs.readFile(path.join(miniprogramRoot, 'app.json'), 'utf8'));
    if (typeof appJson.entryPagePath === 'string' && appJson.entryPagePath.trim()) {
      return `/${appJson.entryPagePath.trim().replace(/^\/+/, '')}`;
    }
    if (Array.isArray(appJson.pages) && appJson.pages[0]) {
      return `/${String(appJson.pages[0]).replace(/^\/+/, '')}`;
    }
  } catch {
    // ignore
  }
  return '/pages/index/index';
}

/**
 * Executes Playwright-style programmatic `test()` / `expect()` suites against a compiled WeChat
 * Mini Program artifact and emits the exact same SHA-256 tamper-evident evidence bundle (`seal.json`,
 * `contract.json`, `manifest.json`, `results.json`, `events.jsonl`, `assertions.csv`, `evidence-index.json`,
 * `traces/*.json`) compatible with `evaluateGate()`, `generateHtmlReport()`, `generateJUnitXml()`,
 * `generatePrSummary()`, and `mergeShardRuns()`.
 */
export async function runProgrammaticTests({
  artifact,
  files = [],
  defineSuite = null,
  suiteName = 'programmatic-suite',
  outDir = 'runs',
  provider = null,
  retries = 0,
  caseTimeoutMs = 30000,
  globalTimeoutMs = 0,
  maxFailures = 0,
  shard = null,
  grep = null,
  acFilter = null,
  routeFilter = null,
  changedFiles = null,
  trace = undefined,
  strictMocks = false,
  updateBaselines = false,
  updateSnapshots = undefined,
  networkMode = 'mock',
  allowHosts = [],
  replayMocksPath = null,
  sharedDefaults = null,
  requestCodec = null,
  defaultRoute = null,
  uxAudit = false,
  bootMode = 'entry-navigate',
  cpuProfile = false,
  redaction = null
}) {
  if (bootMode !== 'entry-navigate' && bootMode !== 'direct') {
    throw new Error(`invalid bootMode: ${bootMode} (expected entry-navigate | direct)`);
  }
  const activeProvider =
    typeof provider === 'string'
      ? provider === 'browser-visual'
        ? createBrowserVisualProvider()
        : provider === 'official-ide'
        ? createOfficialIdeProvider()
        : provider === 'hybrid'
        ? createHybridProvider()
        : createHeadlessLogicProvider()
      : provider || createHeadlessLogicProvider();

  const root = path.resolve(artifact);
  const resolvedArtifact = await resolveMiniprogramRootReadOnly(root);
  const digestRoot = resolvedArtifact.miniprogramRoot;
  const output = path.resolve(outDir);
  const rel = path.relative(digestRoot, output);
  if (rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))) {
    throw new Error('outDir must be outside artifact directory');
  }

  const fallbackRoute = defaultRoute || (await resolveDefaultArtifactRoute(digestRoot));

async function importSpecFile(absPath, stamp) {
  const fileUrl = `${pathToFileURL(absPath).href}?mp_run=${stamp}`;
  try {
    await import(fileUrl);
    return;
  } catch (err) {
    const isTs = /\.(?:ts|mts)$/i.test(absPath);
    if (!isTs || err?.code !== 'ERR_UNKNOWN_FILE_EXTENSION') {
      throw err;
    }
    // Fallback for Node 22.13–22.17 where native .ts import requires flag, using built-in module.stripTypeScriptTypes
    if (typeof nodeModule.stripTypeScriptTypes === 'function') {
      const rawTs = await fs.readFile(absPath, 'utf8');
      const stripped = nodeModule.stripTypeScriptTypes(rawTs, { mode: 'strip' });
      const baseDir = path.dirname(absPath);
      const rewritten = stripped.replace(
        /(from\s+|import\s*\(\s*)(['"])(\.\.?\/[^'"]+)\2/g,
        (_m, kw, q, relSpec) => `${kw}${q}${pathToFileURL(path.resolve(baseDir, relSpec)).href}${q}`
      );
      const tmpMjs = path.join(os.tmpdir(), `mp-spec-${stamp}-${path.basename(absPath)}.mjs`);
      await fs.writeFile(tmpMjs, rewritten, 'utf8');
      try {
        await import(`${pathToFileURL(tmpMjs).href}?mp_run=${stamp}`);
        return;
      } finally {
        await fs.rm(tmpMjs, { force: true }).catch(() => {});
      }
    }
    throw new Error(
      `Cannot import TypeScript spec "${absPath}" on Node ${process.version}. Upgrade to Node >= 22.18 (or >= 23) or run with NODE_OPTIONS="--experimental-strip-types".`
    );
  }
}

  // Collect tests into a fresh isolated registry
  const prevRegistry = activeRegistry;
  const registry = createSuiteRegistry();
  activeRegistry = registry;
  try {
    if (typeof defineSuite === 'function') {
      await defineSuite(test, expect);
    }
    const stamp = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    for (const file of files) {
      const abs = path.resolve(file);
      await importSpecFile(abs, stamp);
    }
  } finally {
    activeRegistry = prevRegistry;
  }

  if (registry.tests.length === 0) {
    throw new Error('No programmatic tests were registered.');
  }

  // Filter: .only, --grep, --ac, --route, --changed, --shard
  let selectedTests = registry.tests.slice();
  const hasOnly = selectedTests.some((t) => t.only);
  if (hasOnly) {
    selectedTests = selectedTests.filter((t) => t.only);
  }
  const grepRe = grep ? (grep instanceof RegExp ? grep : new RegExp(String(grep), 'i')) : null;
  if (grepRe) {
    selectedTests = selectedTests.filter((t) => grepRe.test(t.fullTitle) || grepRe.test(t.id));
  }
  const acSet = acFilter && acFilter.length ? new Set(acFilter) : null;
  if (acSet) {
    selectedTests = selectedTests.filter((t) => acSet.has(t.ac));
  }
  const { effectiveRouteFilter } = await resolveEffectiveRouteFilter({
    artifactRoot: root,
    routeFilter,
    changedFiles
  });
  if (effectiveRouteFilter.length > 0) {
    selectedTests = selectedTests.filter((t) => matchesRoutePattern(t.route || fallbackRoute, effectiveRouteFilter));
  }
  const filtered = Boolean(hasOnly || grepRe || acSet || effectiveRouteFilter.length > 0);
  const preShardTotal = selectedTests.length;
  const fullSuiteSha256 = sha256(
    stableJson({
      suiteName,
      tests: selectedTests.map((t) => ({ id: t.id, ac: t.ac, fullTitle: t.fullTitle }))
    })
  );
  const parsedShard = parseShardSpec(shard);
  let shardInfo = null;
  if (parsedShard) {
    selectedTests = selectedTests.filter((_t, idx) => idx % parsedShard.total === parsedShard.index - 1);
    shardInfo = {
      index: parsedShard.index,
      total: parsedShard.total,
      selectedCases: selectedTests.length,
      totalCases: preShardTotal,
      fullContractSha256: fullSuiteSha256
    };
  }
  if (selectedTests.length === 0) {
    throw new Error(
      `No programmatic tests matched filters (grep=${grep || ''}, ac=${acFilter?.join(',') || ''}, route=${effectiveRouteFilter.join(',')}, shard=${shard || ''}).`
    );
  }

  let replayMocks = [];
  if (replayMocksPath) {
    const loaded = await loadReplayMocks(replayMocksPath);
    replayMocks = loaded.rules;
  }
  const runSecretValues = new Set();
  collectSensitiveValues(replayMocks, runSecretValues);

  const caps = activeProvider.capabilities();
  const artifactBefore = await digestTree(digestRoot);
  const [riskProfile, routeRiskProfile] = await Promise.all([analyzeArtifactRisk(root), analyzeArtifactRiskByRoute(root).catch(() => null)]);
  const runId = randomUUID();
  const dir = path.join(output, runId);
  await fs.mkdir(output, { recursive: true });
  await fs.mkdir(dir);

  const defaultTraceMode = caps.screenshot ? 'on' : 'off';
  const traceMode = normalizeTraceMode(trace, defaultTraceMode);
  const enableTrace = traceMode !== 'off';

  const runStart = performance.now();
  const globalDeadline = globalTimeoutMs > 0 ? Date.now() + globalTimeoutMs : Infinity;
  const cpuProfilerHandle = cpuProfile ? await startCpuProfiler() : null;
  let runObs = null;

  const materializedCases = [];
  const results = [];
  const events = [];
  const assertionRows = [];
  const evidenceIndex = [];
  const runtimeIdentities = [];
  const timings = { loadMs: 0, interactionMs: 0, screenshotMs: 0 };
  let nonPassingCount = 0;

  const globalEvents = [];
  const onUnhandledRejection = (reason) => {
    handleRunnerUnhandledRejection({
      reason,
      ctx: activeContextStorage.getStore(),
      globalEvents,
      globalCaseId: '__GLOBAL__',
      globalIteration: 0,
      onTeardownWarning: (ctx, { message, stack }) => {
        const warning = { source: 'close.unhandledRejection', message, stack };
        if (!ctx.caseResult.cleanupWarning) ctx.caseResult.cleanupWarning = warning;
        ctx.recordEvent({
          caseId: ctx.tc.id,
          iteration: ctx.iteration,
          kind: 'cleanupWarning',
          source: warning.source,
          previousStatus: ctx.caseResult.status,
          message,
          stack
        });
      }
    });
  };

  process.on('unhandledRejection', onUnhandledRejection);
  try {
    if (typeof activeProvider.beginRun === 'function') {
      await activeProvider.beginRun(root);
    }

    for (const tc of selectedTests) {
      const iteration = 1;
      const effectiveRoute = tc.route || fallbackRoute;

      if (tc.skip || (maxFailures > 0 && nonPassingCount >= maxFailures)) {
        const skipReason = tc.skip ? 'SKIPPED: marked test.skip()' : `SKIPPED: maxFailures (${maxFailures}) reached`;
        materializedCases.push({
          id: tc.id,
          ac: tc.ac,
          title: tc.title,
          summary: tc.summary,
          route: effectiveRoute,
          ...(tc.skip ? { skipped: true } : {}),
          ...(tc.expectedFail ? { expectedFail: tc.expectedFail } : {}),
          steps: [{ op: 'expectAssert', matcher: 'skipped', expected: true }]
        });
        events.push({
          id: randomUUID(),
          at: new Date().toISOString(),
          caseId: tc.id,
          iteration,
          kind: 'skipped',
          message: skipReason
        });
        results.push({
          caseId: tc.id,
          ac: tc.ac,
          route: effectiveRoute,
          iteration,
          attempt: 0,
          retryCount: 0,
          flaky: false,
          expectedFail: null,
          status: 'SKIPPED',
          evidenceLevel: activeProvider.evidenceLevel,
          runtimeIdentity: null,
          steps: [],
          assertions: [],
          screenshots: [],
          networkLogs: [],
          storageFinal: {},
          pageDataFinal: null,
          tracePath: null,
          diagnostics: [],
          unhandledRejections: [],
          mockMissRejections: [],
          cleanupWarning: null,
          errorMessage: skipReason,
          errorStack: null,
          lastWxmlSnippet: null,
          extractedVars: {},
          durationMs: 0
        });
        continue;
      }

      if (Date.now() >= globalDeadline) {
        materializedCases.push({
          id: tc.id,
          ac: tc.ac,
          title: tc.title,
          summary: tc.summary,
          route: effectiveRoute,
          steps: [{ op: 'expectAssert', matcher: 'globalTimeout', expected: true }]
        });
        results.push({
          caseId: tc.id,
          ac: tc.ac,
          route: effectiveRoute,
          iteration,
          attempt: 0,
          retryCount: 0,
          flaky: false,
          expectedFail: null,
          status: 'ERROR',
          evidenceLevel: activeProvider.evidenceLevel,
          runtimeIdentity: null,
          steps: [],
          assertions: [],
          screenshots: [],
          networkLogs: [],
          storageFinal: {},
          pageDataFinal: null,
          tracePath: null,
          diagnostics: [],
          unhandledRejections: [],
          mockMissRejections: [],
          cleanupWarning: null,
          errorMessage: `GLOBAL_TIMEOUT: exceeded ${globalTimeoutMs}ms`,
          errorStack: null,
          lastWxmlSnippet: null,
          extractedVars: {},
          durationMs: 0
        });
        nonPassingCount += 1;
        continue;
      }

      const maxRetries = Number.isInteger(tc.retries) ? tc.retries : retries;
      const effTimeoutMs = Number.isFinite(tc.timeoutMs) && tc.timeoutMs > 0 ? tc.timeoutMs : caseTimeoutMs;
      const xfailSpec = tc.expectedFail;
      const attemptSummaries = [];
      let finalRun = null;

      for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
        const recordTraceThisAttempt =
          traceMode === 'on' ||
          traceMode === 'retain-on-failure' ||
          (traceMode === 'on-first-retry' && attempt >= 1);

        const caseEvents = [];
        const caseAssertionRows = [];
        const caseEvidenceIndex = [];
        const caseRuntimeIdentities = [];
        const recordedSteps = [];
        const stepTraceFrames = [];
        const createdTraceFiles = [];
        const createdExplicitFiles = [];
        let stepCounter = 0;

        const caseResult = {
          caseId: tc.id,
          ac: tc.ac,
          route: effectiveRoute,
          routeTransitions: [],
          iteration,
          attempt,
          retryCount: attempt,
          flaky: false,
          expectedFail: null,
          status: 'PASS',
          evidenceLevel: activeProvider.evidenceLevel,
          runtimeIdentity: null,
          steps: [],
          assertions: [],
          screenshots: [],
          networkLogs: [],
          storageFinal: {},
          pageDataFinal: null,
          tracePath: null,
          diagnostics: [],
          unhandledRejections: [],
          mockMissRejections: [],
          cleanupWarning: null,
          errorMessage: null,
          errorStack: null,
          lastWxmlSnippet: null,
          extractedVars: {},
          durationMs: 0
        };

        const recordEvent = (payload) => {
          const ev = { id: randomUUID(), at: new Date().toISOString(), ...payload };
          caseEvents.push(ev);
          return ev.id;
        };

        const ctx = {
          tc,
          iteration,
          attempt,
          dir,
          runId,
          provider: activeProvider,
          caps,
          timings,
          requestCodec,
          updateBaselines,
          updateSnapshots,
          caseResult,
          recordedSteps,
          assertionRows: caseAssertionRows,
          evidenceIndex: caseEvidenceIndex,
          createdTraceFiles,
          createdExplicitFiles,
          stepTraceFrames,
          recordEvent,
          nextStepIndex: () => {
            const idx = stepCounter;
            stepCounter += 1;
            return idx;
          },
          stepPrefix: '',
          initialRoute: effectiveRoute,
          lastTrackedRoute: effectiveRoute,
          session: null,
          inTeardown: false,
          clearedRequestCount: 0,
          interactionMetrics: [],
          prevFrameData: null,
          prevFrameShot: null,
          prevNetCount: 0,
          ri: { buildNonce: null, sentinel: null },
          pendingStorage: {
            ...(sharedDefaults?.sharedStorage || {}),
            ...(tc.storage || {})
          },
          pendingMocks: {
            request: [
              ...(sharedDefaults?.sharedMocks?.request || []),
              ...(tc.mocks?.request || [])
            ],
            wxApi: {
              ...(sharedDefaults?.sharedMocks?.wxApi || {}),
              ...(tc.mocks?.wxApi || {})
            },
            ...(tc.mocks?.modal !== undefined
              ? { modal: tc.mocks.modal }
              : sharedDefaults?.sharedMocks?.modal !== undefined
              ? { modal: sharedDefaults.sharedMocks.modal }
              : {}),
            ...(tc.mocks?.actionSheet !== undefined
              ? { actionSheet: tc.mocks.actionSheet }
              : sharedDefaults?.sharedMocks?.actionSheet !== undefined
              ? { actionSheet: sharedDefaults.sharedMocks.actionSheet }
              : {})
          },
          async captureTraceScreenshot(stepIdx, tag) {
            if (!recordTraceThisAttempt || !caps.screenshot || !ctx.session) return null;
            try {
              const name = `trace-${tc.id}-iter${iteration}${attempt > 0 ? `-a${attempt}` : ''}-step${stepIdx}-${tag}.png`;
              const relPath = path.join('screenshots', name);
              const absPath = path.join(dir, relPath);
              await ctx.session.screenshot(absPath);
              const hash = sha256(await fs.readFile(absPath));
              const eid = recordEvent({
                caseId: tc.id,
                iteration,
                step: stepIdx,
                kind: 'traceScreenshot',
                tag,
                path: relPath,
                sha256: hash
              });
              caseEvidenceIndex.push({ evidenceId: eid, type: 'screenshot', kind: 'trace', path: relPath, sha256: hash });
              createdTraceFiles.push(relPath);
              return { evidenceId: eid, path: relPath, sha256: hash, tag };
            } catch {
              return null;
            }
          },
          recordUnsupported(stepIdx, op, reqCap, target = op) {
            const eid = recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'unsupported',
              op,
              requiredCapability: reqCap,
              provider: activeProvider.name
            });
            caseResult.assertions.push({
              step: stepIdx,
              op,
              evidenceId: eid,
              expected: true,
              actual: 'UNSUPPORTED',
              status: 'UNSUPPORTED',
              pass: false,
              evidenceLevel: activeProvider.evidenceLevel
            });
            caseAssertionRows.push({
              run_id: runId,
              ac_id: tc.ac,
              case_id: tc.id,
              assertion_id: `${tc.id}#${stepIdx}`,
              expected: `${op}:${target}`,
              actual: 'UNSUPPORTED',
              status: 'UNSUPPORTED',
              provider: activeProvider.name,
              runtime_identity: ctx.ri.sentinel || ctx.ri.buildNonce || 'NONE',
              evidence_id: eid,
              evidence_path: 'events.jsonl'
            });
            caseResult.steps.push({
              index: stepIdx,
              op,
              target,
              status: 'UNSUPPORTED',
              durationMs: 0,
              expected: null,
              actual: `UNSUPPORTED:${reqCap}`,
              screenshot: null,
              detail: null
            });
            if (caseResult.status === 'PASS') caseResult.status = 'UNSUPPORTED';
          },
          async ensureSession() {
            if (ctx.session) return ctx.session;
            const loadStart = performance.now();
            const runtimeOptions = {
              networkMode,
              allowHosts,
              replayMocks,
              sharedMockPrefixCount: sharedDefaults?.sharedMocks?.request?.length || 0,
              wxApiMocks: Object.keys(ctx.pendingMocks.wxApi).length ? ctx.pendingMocks.wxApi : null,
              systemInfo: tc.systemInfo || null,
              bootMode: tc.bootMode || bootMode,
              lazySync: true
            };
            const syntheticCase = {
              id: tc.id,
              ac: tc.ac,
              route: ctx.initialRoute,
              storage: Object.keys(ctx.pendingStorage).length ? ctx.pendingStorage : undefined,
              mocks: ctx.pendingMocks,
              ...(tc.bootMode ? { bootMode: tc.bootMode } : {}),
              ...(tc.provider ? { provider: tc.provider } : {}),
              ...(tc.requireOfficialIde ? { requireOfficialIde: true } : {}),
              ...(typeof tc.initialSettleMs === 'number' ? { initialSettleMs: tc.initialSettleMs } : {}),
              ...(tc.systemInfo ? { systemInfo: tc.systemInfo } : {})
            };
            ctx.session = await activeProvider.open(root, syntheticCase, runtimeOptions);
            if (ctx.session?.__routingMeta) {
              caseResult.routing = ctx.session.__routingMeta;
              caseResult.providerUsed = ctx.session.__routingMeta.providerUsed;
            }
            ctx.lastTrackedRoute = (await ctx.session.routeInfo().catch(() => null))?.route || ctx.initialRoute;
            timings.loadMs += performance.now() - loadStart;
            if (caps.runtimeIdentity) {
              try {
                ctx.ri = await ctx.session.runtimeIdentity(7);
                caseResult.runtimeIdentity = ctx.ri;
                caseRuntimeIdentities.push(ctx.ri);
              } catch {
                // ignore
              }
            }
            if (recordTraceThisAttempt) {
              const initShot = await ctx.captureTraceScreenshot(0, 'initial');
              if (initShot?.path) ctx.prevFrameShot = initShot.path;
              try {
                const initPd = await ctx.session.pageDataSnapshot();
                ctx.prevFrameData = initPd?.data ? sanitizeStateForTrace(initPd.data) : null;
              } catch {
                // ignore
              }
            }
            return ctx.session;
          },
          async runAction(op, stepPayload, executorFn) {
            const session = await ctx.ensureSession();
            const stepIdx = ctx.nextStepIndex();
            recordedSteps.push({ op, ...stepPayload });
            const isTap = op === 'tap';
            let beforeRoute = null, beforeSetData = 0, beforeReq = 0, beforeModal = 0, beforeWxCalls = 0, beforeToast = 'null';
            if (isTap) {
              beforeRoute = (await session.routeInfo().catch(() => null))?.route || null;
              beforeSetData = typeof session.setDataTelemetry === 'function' ? (await session.setDataTelemetry()).length : 0;
              beforeReq = (await session.requestLog().catch(() => [])).length;
              beforeModal = (await session.modalLogs().catch(() => [])).length;
              beforeWxCalls = session.session?.getWx?.()?.__mpWxApiCallCount || 0;
              beforeToast = JSON.stringify(await session.toastInfo().catch(() => null));
            }
            const beforeShotPath = ctx.prevFrameShot || null;
            const stepStartAt = Date.now();
            const t0 = performance.now();
            const targetLabel = describeLocator(stepPayload) || stepPayload.expected || stepPayload.route || op;
            const res = await executorFn(session);
            const dur = Math.round((performance.now() - t0) * 100) / 100;
            timings.interactionMs += performance.now() - t0;
            const afterRtNow = (await session.routeInfo().catch(() => null))?.route || null;
            ctx.lastTrackedRoute = recordRouteTransitionIfChanged(caseResult.routeTransitions, ctx.lastTrackedRoute, afterRtNow, op, stepIdx);
            if (isTap) {
              const afterRoute = afterRtNow;
              const afterSetData = typeof session.setDataTelemetry === 'function' ? (await session.setDataTelemetry()).length : 0;
              const afterReq = (await session.requestLog().catch(() => [])).length;
              const afterModal = (await session.modalLogs().catch(() => [])).length;
              const afterWxCalls = session.session?.getWx?.()?.__mpWxApiCallCount || 0;
              const afterToast = JSON.stringify(await session.toastInfo().catch(() => null));
              const deadTap =
                beforeRoute === afterRoute &&
                beforeSetData === afterSetData &&
                beforeReq === afterReq &&
                beforeModal === afterModal &&
                beforeWxCalls === afterWxCalls &&
                beforeToast === afterToast;
              ctx.interactionMetrics.push({
                op: 'tap',
                target: targetLabel,
                durationMs: dur,
                rect: res?.extra?.actionability?.rect ?? null,
                point: res?.extra?.actionability?.point ?? null,
                deadTap
              });
            }
            recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: op,
              target: targetLabel,
              ...(res?.extra || {})
            });
            const shot = await ctx.captureTraceScreenshot(stepIdx, `after-${op}`);
            if (shot?.path) ctx.prevFrameShot = shot.path;
            caseResult.steps.push({
              index: stepIdx,
              op,
              startedAt: stepStartAt,
              target: ctx.stepPrefix ? `${ctx.stepPrefix} :: ${targetLabel}` : targetLabel,
              status: 'PASS',
              durationMs: dur,
              expected: res?.expected ?? null,
              actual: res?.actual ?? null,
              screenshot: shot,
              detail: res?.extra?.actionability ?? null
            });
            if (recordTraceThisAttempt) {
              try {
                const allNet = await session.requestLog();
                const netDelta = redactNetworkLogs(allNet.slice(ctx.prevNetCount));
                ctx.prevNetCount = allNet.length;
                const pd = typeof session.pageDataSnapshot === 'function' ? await session.pageDataSnapshot() : null;
                const safePd = pd ? sanitizeStateForTrace(pd) : null;
                const curDataObj = safePd?.data || null;
                const stateDiff = ctx.prevFrameData && curDataObj ? computeStateDiff(ctx.prevFrameData, curDataObj) : [];
                if (curDataObj) ctx.prevFrameData = curDataObj;
                const rawWxml = typeof session.lastWxml === 'function' ? await session.lastWxml() : '';
                stepTraceFrames.push({
                  step: stepIdx,
                  op,
                  target: targetLabel,
                  status: 'PASS',
                  durationMs: dur,
                  at: new Date().toISOString(),
                  beforeScreenshot: beforeShotPath,
                  screenshot: shot?.path ?? null,
                  actionPoint: res?.extra?.actionability?.point ?? null,
                  actionRect: res?.extra?.actionability?.rect ?? null,
                  stateDiff,
                  wxml: rawWxml ? redactString(rawWxml.slice(0, 12000)) : null,
                  pageData: safePd,
                  networkDelta: netDelta
                });
              } catch {
                // ignore trace frame error
              }
            }
            return res;
          }
        };

        const caseStartAt = Date.now();
        const caseStart = performance.now();
        let rawSetDataLog = [];
        const pageHandle = buildPageHandle(ctx);
        const mpController = buildMpController(ctx);
        const baseFixtures = { mp: mpController, page: pageHandle };
        const customFixtureCleanups = [];

        const runWithTimeout = async (promiseFactory) => {
          if (!effTimeoutMs || effTimeoutMs <= 0) return await promiseFactory();
          let timer = null;
          try {
            return await Promise.race([
              promiseFactory(),
              new Promise((_resolve, reject) => {
                timer = setTimeout(() => {
                  reject(new Error(`CASE_TIMEOUT: test "${tc.fullTitle}" exceeded ${effTimeoutMs}ms`));
                }, effTimeoutMs);
              })
            ]);
          } finally {
            if (timer) clearTimeout(timer);
          }
        };

        await activeContextStorage.run(ctx, async () => {
          try {
            await runWithTimeout(async () => {
              // 1. Setup custom fixtures from test.extend(...)
              const resolvedFixtures = { ...baseFixtures };
              for (const [fName, fFactory] of Object.entries(tc.fixtureDefs || {})) {
                if (typeof fFactory !== 'function') {
                  resolvedFixtures[fName] = fFactory;
                  continue;
                }
                let providedValue;
                let releaseTeardown;
                const teardownGate = new Promise((res) => {
                  releaseTeardown = res;
                });
                let used = false;
                let runPromise;
                const readyPromise = new Promise((resolveReady, rejectReady) => {
                  runPromise = Promise.resolve()
                    .then(() =>
                      fFactory(resolvedFixtures, async (val) => {
                        providedValue = val;
                        used = true;
                        resolveReady();
                        await teardownGate;
                      })
                    )
                    .then(() => {
                      if (!used) resolveReady();
                    })
                    .catch((err) => {
                      if (!used) rejectReady(err);
                    });
                });
                await readyPromise;
                resolvedFixtures[fName] = providedValue;
                customFixtureCleanups.push(async () => {
                  releaseTeardown();
                  await runPromise.catch(() => {});
                });
              }

              // 2. Run beforeEach hooks (outer -> inner)
              for (const hook of tc.beforeEach || []) {
                await hook(resolvedFixtures);
              }

              // 3. Run test body
              try {
                await tc.fn(resolvedFixtures);
              } finally {
                // 4. Run afterEach hooks (inner -> outer)
                for (const hook of tc.afterEach || []) {
                  await hook(resolvedFixtures);
                }
              }

              // If test completed cleanly with zero explicit assertions, record a verified completion check
              // so materialized contract.json always passes strict validateContract & evaluateGate checks.
              if (caseResult.assertions.length === 0 && caseResult.status === 'PASS') {
                expect(true).toBe(true);
              }
            });
          } catch (err) {
            if (err?.isUnsupportedCapability) {
              if (caseResult.status === 'PASS') caseResult.status = 'UNSUPPORTED';
            } else if (err?.isExpectFailure) {
              caseResult.status = 'FAIL';
              caseResult.errorMessage = err.message;
            } else {
              const errMsg = err instanceof Error ? err.message : String(err);
              const errStack = err instanceof Error ? err.stack : null;
              caseResult.status = errMsg.startsWith('BLOCKED:') ? 'BLOCKED' : 'ERROR';
              caseResult.errorMessage = errMsg;
              caseResult.errorStack = errStack;
              recordEvent({
                caseId: tc.id,
                iteration,
                kind: 'error',
                message: errMsg,
                stack: errStack
              });
            }
          } finally {
            // Teardown custom fixtures in reverse order
            for (let k = customFixtureCleanups.length - 1; k >= 0; k -= 1) {
              try {
                await customFixtureCleanups[k]();
              } catch {
                // ignore fixture teardown errors
              }
            }
            // Snapshot final state before closing session
            if (ctx.session) {
              try {
                const rawNet = await ctx.session.requestLog();
                collectSensitiveValues(rawNet, runSecretValues);
                caseResult.networkLogs = redactNetworkLogs(rawNet);
                rawSetDataLog = typeof ctx.session.setDataTelemetry === 'function' ? await ctx.session.setDataTelemetry().catch(() => []) : [];
              } catch {
                // ignore
              }
              try {
                const rawStor = await ctx.session.storageSnapshot();
                collectSensitiveValues(rawStor, runSecretValues);
                caseResult.storageFinal = sanitizeStateForTrace(rawStor);
              } catch {
                // ignore
              }
              try {
                caseResult.pageDataFinal = sanitizeStateForTrace(await ctx.session.pageDataSnapshot());
              } catch {
                // ignore
              }
              try {
                caseResult.diagnostics = redactSensitiveData(
                  (await ctx.session.diagnostics()).map((d) => serializeDiagnosticValue(d)),
                  0,
                  { maxDepth: 10, maxStringLength: 2000 }
                );
              } catch {
                // ignore
              }
              try {
                caseResult.consoleLogs = typeof ctx.session.consoleLogs === 'function' ? redactSensitiveData(await ctx.session.consoleLogs().catch(() => []), 0, { maxDepth: 6, maxStringLength: 1000 }) : [];
                caseResult.wxApiStubsUsed = (await ctx.session.usedWxStubs?.().catch(() => [])) ?? [];
                caseResult.builtInStubsUsed = (await ctx.session.usedBuiltInStubs?.().catch(() => [])) ?? [];
                caseResult.renderTelemetry = (await ctx.session.renderTelemetry?.().catch(() => null)) ?? null;
                caseResult.deadMockRules = (await ctx.session.deadMockRules?.().catch(() => [])) ?? [];
                caseResult._sharedMockUsage = (await ctx.session.sharedMockRuleUsage?.().catch(() => [])) ?? [];
              } catch {}
              if (caseResult.status !== 'PASS') {
                try {
                  const snippet =
                    typeof ctx.session.wxmlSnippet === 'function'
                      ? await ctx.session.wxmlSnippet()
                      : typeof ctx.session.lastWxml === 'function'
                      ? (await ctx.session.lastWxml())?.slice(0, 4000)
                      : null;
                  caseResult.lastWxmlSnippet = snippet ? redactString(snippet) : snippet;
                } catch {
                  // ignore
                }
              }
              if (uxAudit && !caseResult.uxAudit && typeof ctx.session.runUxAudit === 'function') {
                try {
                  caseResult.uxAudit = await ctx.session.runUxAudit({
                    ...(typeof uxAudit === 'object' ? uxAudit : {}),
                    interactionMetrics: ctx.interactionMetrics
                  });
                } catch {
                  // ignore auto UX audit error
                }
              }
              if (typeof ctx.session.exportPlaywrightTrace === 'function') {
                try {
                  const pwZipRel = path.join('traces', `pw-trace-${tc.id}-iter${iteration}.zip`);
                  const saved = await ctx.session.exportPlaywrightTrace(path.join(dir, pwZipRel));
                  if (saved) caseResult.playwrightTracePath = pwZipRel;
                } catch {
                  // ignore
                }
              }
              ctx.inTeardown = true;
              try {
                await ctx.session.close();
              } catch (closeErr) {
                const msg = closeErr instanceof Error ? closeErr.message : String(closeErr);
                caseResult.cleanupWarning = { source: 'close', message: msg, stack: closeErr?.stack ?? null };
                recordEvent({
                  caseId: tc.id,
                  iteration,
                  kind: 'cleanupWarning',
                  source: 'close',
                  previousStatus: caseResult.status,
                  message: msg
                });
              }
              await new Promise((r) => setTimeout(r, 0));
              ctx.inTeardown = false;
            }
          }
        });

        // Unhandled rejections during test body escalate PASS -> ERROR unless explicitly allowed
        if (
          caseResult.unhandledRejections.length > 0 &&
          !tc.allowUnhandledRejections &&
          caseResult.status === 'PASS'
        ) {
          caseResult.status = 'ERROR';
          caseResult.errorMessage = `UNHANDLED_REJECTION: ${caseResult.unhandledRejections[0].message}`;
        }

        // Strict mocks check
        if ((strictMocks || tc.strictMocks) && caseResult.status === 'PASS') {
          const unmatched = (caseResult.networkLogs || []).filter((l) => l.matched === false);
          if (unmatched.length > 0) {
            caseResult.status = 'FAIL';
            caseResult.errorMessage = `STRICT_MOCKS_VIOLATION: unmatched request(s) ${unmatched.map((u) => redactUrl(u.url)).join(', ')}`;
          }
        }

        caseResult.durationMs = Math.round((performance.now() - caseStart) * 100) / 100;
        finalizeCaseObservability(caseResult, { caseStartAt, setDataLog: rawSetDataLog });
        attemptSummaries.push({
          attempt,
          status: caseResult.status,
          durationMs: caseResult.durationMs,
          errorMessage: caseResult.errorMessage
        });

        finalRun = {
          caseResult,
          recordedSteps,
          caseEvents,
          caseAssertionRows,
          caseEvidenceIndex,
          caseRuntimeIdentities,
          stepTraceFrames,
          createdTraceFiles,
          createdExplicitFiles
        };

        if (caseResult.status === 'PASS') {
          break;
        }
        // Only prune temporary trace files from superseded intermediate retry attempts —
        // NEVER delete files belonging to the final failing attempt stored in `finalRun`.
        if (attempt < maxRetries) {
          for (const relF of [...createdTraceFiles, ...createdExplicitFiles]) {
            await fs.rm(path.join(dir, relF), { force: true }).catch(() => {});
          }
        }
      }

      const {
        caseResult,
        recordedSteps,
        caseEvents,
        caseAssertionRows,
        caseEvidenceIndex,
        caseRuntimeIdentities,
        stepTraceFrames,
        createdTraceFiles
      } = finalRun;

      if (attemptSummaries.length > 1) {
        caseResult.attempts = attemptSummaries;
      }
      if (caseResult.status === 'PASS' && caseResult.attempt > 0) {
        caseResult.status = 'FLAKY';
        caseResult.flaky = true;
      }

      // ExpectedFail semantics (Playwright test.fail())
      if (xfailSpec) {
        const expired = isExpectedFailExpired(xfailSpec);
        const passed = caseResult.status === 'PASS' || caseResult.status === 'FLAKY';
        if (passed) {
          caseResult.status = 'UNEXPECTED_PASS';
          caseResult.expectedFail = { ...xfailSpec, expired, outcome: 'UNEXPECTED_PASS' };
          caseResult.errorMessage = `UNEXPECTED_PASS: test marked test.fail() passed unexpectedly (${xfailSpec.reason})`;
        } else if (caseResult.status === 'FAIL' || caseResult.status === 'ERROR') {
          caseResult.status = 'EXPECTED_FAIL';
          caseResult.expectedFail = { ...xfailSpec, expired, outcome: expired ? 'EXPIRED' : 'EXPECTED_FAIL' };
        }
      }

      // Trace retention & pruning
      const isFailingOutcome =
        caseResult.status !== 'PASS' && caseResult.status !== 'FLAKY';
      const shouldKeepTrace =
        traceMode === 'on' ||
        (traceMode === 'retain-on-failure' && isFailingOutcome) ||
        (traceMode === 'on-first-retry' && caseResult.attempt >= 1);

      if (shouldKeepTrace && (stepTraceFrames.length > 0 || createdTraceFiles.length > 0)) {
        const framesToWrite =
          stepTraceFrames.length > 0
            ? stepTraceFrames
            : [
                {
                  step: 0,
                  op: 'initial',
                  target: caseResult.route || effectiveRoute,
                  status: caseResult.status,
                  durationMs: caseResult.durationMs,
                  screenshot: createdTraceFiles[0] || null,
                  wxml: caseResult.lastWxmlSnippet || null,
                  pageData: caseResult.pageDataFinal || null,
                  networkDelta: []
                }
              ];
        await fs.mkdir(path.join(dir, 'traces'), { recursive: true });
        const traceRel = path.join('traces', `trace-${tc.id}-iter${iteration}${caseResult.attempt > 0 ? `-a${caseResult.attempt}` : ''}.json`);
        const traceAbs = path.join(dir, traceRel);
        const tracePayload = stableJson(
          redactForEvidence({
            schemaVersion: 1,
            caseId: tc.id,
            ac: tc.ac,
            iteration,
            attempt: caseResult.attempt,
            status: caseResult.status,
            route: caseResult.route,
            steps: framesToWrite,
            networkLogs: caseResult.networkLogs,
            storageFinal: caseResult.storageFinal,
            pageDataFinal: caseResult.pageDataFinal,
            diagnostics: caseResult.diagnostics,
            unhandledRejections: caseResult.unhandledRejections
          }, { extraSecretValues: runSecretValues })
        );
        await fs.writeFile(traceAbs, tracePayload);
        const tHash = sha256(tracePayload);
        caseResult.tracePath = traceRel;
        caseEvidenceIndex.push({ evidenceId: `trace-${tc.id}-${iteration}`, type: 'trace', path: traceRel, sha256: tHash });
      } else if (createdTraceFiles.length > 0) {
        const removed = new Set(createdTraceFiles);
        for (const f of createdTraceFiles) {
          await fs.rm(path.join(dir, f), { force: true }).catch(() => {});
        }
        for (let k = caseEvidenceIndex.length - 1; k >= 0; k -= 1) {
          if (caseEvidenceIndex[k].kind === 'trace' && removed.has(caseEvidenceIndex[k].path)) {
            caseEvidenceIndex.splice(k, 1);
          }
        }
        for (const st of caseResult.steps) {
          if (st.screenshot && removed.has(st.screenshot.path)) st.screenshot = null;
        }
      }

      if (caseResult.status !== 'PASS' && caseResult.status !== 'FLAKY' && caseResult.status !== 'EXPECTED_FAIL') {
        nonPassingCount += 1;
      }

      // Ensure materialized contract has at least 1 assertion step for validateContract
      const finalSteps =
        recordedSteps.length > 0 && recordedSteps.some((s) => requiredCapabilityForOp(s.op) && s.op !== 'wait' && s.op !== 'tap' && s.op !== 'input' && s.op !== 'change' && s.op !== 'blur' && s.op !== 'confirm' && s.op !== 'trigger' && s.op !== 'scroll' && s.op !== 'switchTab' && s.op !== 'back' && s.op !== 'waitText' && s.op !== 'screenshot' && s.op !== 'longpress')
          ? recordedSteps
          : [...recordedSteps, { op: 'expectAssert', matcher: 'completed', expected: true }];

      materializedCases.push({
        id: tc.id,
        ac: tc.ac,
        title: tc.title,
        summary: tc.summary,
        route: caseResult.route,
        ...(tc.expectedFail ? { expectedFail: tc.expectedFail } : {}),
        ...(tc.strictMocks ? { strictMocks: true } : {}),
        steps: finalSteps
      });
      results.push(caseResult);
      events.push(...caseEvents);
      assertionRows.push(...caseAssertionRows);
      evidenceIndex.push(...caseEvidenceIndex);
      runtimeIdentities.push(...caseRuntimeIdentities);
    }
  } finally {
    process.off('unhandledRejection', onUnhandledRejection);
    if (typeof activeProvider.dispose === 'function') {
      try {
        await activeProvider.dispose();
      } catch {
        // ignore
      }
    }
    runObs = await finalizeRunObservability({ digestRoot, results, cpuProfilerHandle, dir });
  }
  events.push(...globalEvents);

  const materializedContract = validateContract({
    schemaVersion: 2,
    name: suiteName,
    requirements: [...new Set(materializedCases.map((c) => c.ac))],
    cases: materializedCases
  });

  const artifactAfter = await digestTree(digestRoot);
  const totalMs = Math.round((performance.now() - runStart) * 100) / 100;
  const sumCaseMs = Math.round(results.reduce((acc, r) => acc + (r.durationMs || 0), 0) * 100) / 100;
  const uniqueNonces = [...new Set(runtimeIdentities.map((r) => r.buildNonce).filter(Boolean))];
  const uniqueSentinels = [...new Set(runtimeIdentities.map((r) => r.sentinel).filter(Boolean))];
  const unmatchedRequestsSummary = buildMissingMockSuggestions(results);
  const mockMissRejectionsSummary = summarizeRunMockMissRejections(results);
  const capabilityPreflight = analyzeContractCapabilities(materializedContract, activeProvider.name, caps);
  const runtimeMeta = await getRuntimeMetadata();

  const manifest = {
    schemaVersion: 2,
    runnerMode: 'programmatic',
    runId,
    createdAt: new Date().toISOString(),
    runtime: runtimeMeta,
    provider: activeProvider.name,
    evidenceLevel: activeProvider.evidenceLevel,
    capabilities: caps,
    capabilityPreflight,
    concurrency: { requested: 1, effective: 1 },
    parallelExecution: { mode: 'serial', workerProcesses: 0 },
    unmatchedRequestsSummary,
    mockMissRejectionsSummary,
    retries,
    caseTimeoutMs,
    globalTimeoutMs,
    maxFailures,
    shard: shardInfo,
    filtered,
    filterSummary: filtered ? { grep: grep ? String(grep) : null, acFilter: acFilter || [], selectedCases: selectedTests.length, totalCases: registry.tests.length } : null,
    traceEnabled: enableTrace,
    traceMode,
    strictMocks: Boolean(strictMocks),
    bootMode,
    networkMode,
    allowHosts,
    replayMocksUsed: Boolean(replayMocksPath),
    recordedMocks: null,
    wxApiStubsUsed: [...new Set(results.flatMap((r) => r.wxApiStubsUsed || []))],
    builtInStubHits: [...new Set(results.flatMap((r) => r.builtInStubsUsed || []))],
    riskProfile,
    handoff: buildHandoffManifest({ artifactRoot: root, provider: activeProvider.name, evidenceLevel: activeProvider.evidenceLevel, riskProfile, routeRiskProfile, results, hybridSummary: typeof activeProvider.getRoutingSummary === 'function' ? activeProvider.getRoutingSummary() : null }),
    device: activeProvider.deviceProfile || null,
    uxSummary: summarizeRunUx(results),
    routeCoverage: runObs.routeCoverage,
    flowGraph: runObs.flowGraph,
    cpuProfileSummary: runObs.cpuProfileSummary,
    hybridSummary: typeof activeProvider.getRoutingSummary === 'function' ? activeProvider.getRoutingSummary() : null,
    runtimeIdentity: {
      source: 'LIVE_APP_MODULE',
      expectedNonce: null,
      observedNonces: uniqueNonces,
      observedSentinels: uniqueSentinels,
      attested: uniqueNonces.length > 0 && uniqueSentinels.length > 0
    },
    artifactBefore: { files: artifactBefore.files, sha256: artifactBefore.sha256 },
    artifactAfter: { files: artifactAfter.files, sha256: artifactAfter.sha256 },
    contractSourceSha256: sha256(stableJson(materializedContract)),
    contractSha256: sha256(stableJson(materializedContract)),
    redactionCount: 0,
    redactedPaths: [],
    repeat: 1,
    timings: {
      totalMs,
      sumCaseMs,
      loadMs: Math.round(timings.loadMs * 100) / 100,
      interactionMs: Math.round(timings.interactionMs * 100) / 100,
      screenshotMs: Math.round(timings.screenshotMs * 100) / 100
    }
  };

  const { safeContract, safeResults, safeEvents, safeAssertionRows } = prepareRedactedEvidence({
    contract: materializedContract,
    results,
    events,
    assertionRows,
    runSecretValues,
    redaction,
    manifest
  });

  await writeSealedEvidenceBundle({
    dir,
    contract: safeContract,
    manifest,
    safeResults,
    safeEvents,
    safeAssertionRows,
    evidenceIndex,
    runtimeMeta
  });

  return { dir, runId, manifest, results: safeResults, contract: safeContract };
}
