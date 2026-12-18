import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHeadlessLogicProvider } from '../providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../providers/browser-visual.mjs';
import { createHybridProvider } from '../providers/hybrid.mjs';
import { runContract } from '../core/runner.mjs';
import { discoverTestFiles, runProgrammaticTests } from '../core/test-runner.mjs';
import { evaluateGate } from '../core/gate.mjs';
import { generateHtmlReport } from '../core/html-report.mjs';
import { generateJUnitXml, generatePrSummary } from '../core/ci-export.mjs';
import { analyzeArtifactRisk, analyzeArtifactRiskByRoute, scanArtifactWxApiGaps } from '../core/risk-router.mjs';
import { buildHandoffManifest, buildRouteHandoffForMcp } from '../core/handoff.mjs';
import { prepareArtifactForSimulator, resolveMiniprogramRootReadOnly } from '../core/artifact-resolver.mjs';
import { parseJsonLenient } from '../core/json-lenient.mjs';
import { launchWithFidelity } from '../core/fidelity-shims.mjs';
import { getRuntimeMetadata } from '../core/runtime-meta.mjs';
import { stableJson, serializeDiagnosticValue } from '../core/evidence.mjs';
import { redactForEvidence, redactNetworkLogs, redactSensitiveData, redactString, sanitizeStateForTrace } from '../core/redaction.mjs';
import { buildMissingMockSuggestions } from '../core/network-mocks.mjs';
import {
  classifyRejectionKind,
  formatRejectionReason,
  summarizeRejectionsForMcp
} from '../core/runner/shared-matchers.mjs';
import { validateContract } from '../core/contract.mjs';
import { buildAiRunSummary } from '../core/ai-summary.mjs';
import { buildSemanticSnapshot, diffSemanticSnapshots } from './snapshot.mjs';
import { MCP_TOOL_DEFINITIONS } from './tool-schemas.mjs';
import { createMcpSessionManager } from './session-manager.mjs';
import { parseSafeBuildCommand, resolveBuildCwd, runSafeBuildCommand } from './build-runner.mjs';
import {
  textResult,
  extractProviderOptions,
  collectMcpSessionSecretValues,
  sanitizeMcpRouteInfo,
  collectComponentIds,
  buildCompactUxSummaryForMcp,
  renderExportedSdk
} from './tool-helpers.mjs';

export { MCP_TOOL_DEFINITIONS };

const TOOL_ALLOWED_ARGS_MAP = new Map(
  MCP_TOOL_DEFINITIONS.map((def) => [def.name, new Set(Object.keys(def.inputSchema?.properties || {}))])
);

function assertKnownToolArgs(toolName, args) {
  const allowed = TOOL_ALLOWED_ARGS_MAP.get(toolName);
  if (!allowed) return;
  const unknown = Object.keys(args).filter((k) => args[k] !== undefined && !allowed.has(k));
  if (unknown.length > 0) {
    const err = new Error(
      `Unknown argument(s) for ${toolName}: ${JSON.stringify(unknown)}. Allowed arguments: ${[...allowed].join(', ')}.`
    );
    err.code = 'UNKNOWN_TOOL_ARGUMENT';
    throw err;
  }
}

function getProviderInstance(name = 'headless-logic', opts = null) {
  const o = opts || {};
  const visualOpts = {
    ...(o.device ? { device: o.device } : {}),
    ...(o.viewport ? { viewport: o.viewport } : {}),
    ...(o.colorScheme ? { colorScheme: o.colorScheme } : {}),
    ...(o.wechatChrome !== undefined ? { wechatChrome: Boolean(o.wechatChrome) } : {})
  };
  if (name === 'browser-visual') return createBrowserVisualProvider(visualOpts);
  if (name === 'hybrid') {
    return createHybridProvider({
      ...visualOpts,
      ...(Array.isArray(o.officialRoutes) && o.officialRoutes.length > 0 ? { officialRoutes: o.officialRoutes } : {}),
      onOfficialUnavailable: o.hybridFallback ? 'fallback' : 'block',
      ...(o.autoEscalate !== undefined ? { autoEscalate: Boolean(o.autoEscalate) } : {})
    });
  }
  if (name === 'headless-logic') return createHeadlessLogicProvider();
  throw new Error(`unsupported provider "${name}" (expected headless-logic | browser-visual | hybrid)`);
}

async function readSessionConsoleLogs(session) {
  if (typeof session?.consoleLogs !== 'function') return [];
  try {
    const logs = await session.consoleLogs();
    return Array.isArray(logs) ? logs : [];
  } catch {
    return [];
  }
}

export function createMcpToolset(options = {}) {
  const activeSessionStorage = new AsyncLocalStorage();
  const sessionManager = createMcpSessionManager({
    getProviderInstance,
    analyzeArtifactRisk,
    analyzeArtifactRiskByRoute,
    activeSessionStorage,
    ...options
  });
  const { sessions, acquireWarmProvider, releaseAllWarmProviders, requireSession, withSessionLock } = sessionManager;

  async function captureInlinePngBase64(session, prefix) {
    const shotPath = path.join(os.tmpdir(), `${prefix}-${Date.now()}-${randomUUID().slice(0, 6)}.png`);
    try {
      await session.screenshot(shotPath);
      const buf = await fs.readFile(shotPath);
      return buf.toString('base64');
    } finally {
      await fs.rm(shotPath, { force: true }).catch(() => {});
    }
  }

  const onUnhandledRejection = (reason) => {
    const entry = activeSessionStorage.getStore();
    if (!entry) return;
    const rawSerialized = serializeDiagnosticValue(reason);
    const rawMsg = formatRejectionReason(reason, rawSerialized);
    const kind = classifyRejectionKind(rawMsg);
    const serialized = redactSensitiveData(rawSerialized, 0, { maxDepth: 8, maxStringLength: 1000 });
    const message = redactString(rawMsg);
    if (entry.inTeardown) {
      entry.cleanupWarnings.push({ at: new Date().toISOString(), kind, message, detail: serialized });
      return;
    }
    entry.unhandledRejections.push({ at: new Date().toISOString(), kind, message, detail: serialized });
  };
  process.on('unhandledRejection', onUnhandledRejection);

  async function captureSessionSnapshot(entry, opts = {}) {
    let withinNodeId = null;
    if (opts.withinRef) {
      const refInfo = entry.lastRefMap?.get(opts.withinRef);
      if (!refInfo || !refInfo.nodeId) {
        throw new Error(
          `stale or unknown withinRef "${opts.withinRef}". Call mp_snapshot to refresh current refs.`
        );
      }
      withinNodeId = refInfo.nodeId;
    }
    const rawRouteInfo = await entry.session.routeInfo();
    const secretSet = await collectMcpSessionSecretValues(entry, rawRouteInfo);
    const routeInfo = sanitizeMcpRouteInfo(rawRouteInfo, secretSet);
    const rendered = entry.session.session.renderCurrentPage();
    const sem = buildSemanticSnapshot(rendered, {
      route: routeInfo.route,
      query: routeInfo.query,
      maxNodes: opts.maxNodes ?? 250,
      includeStaticText: opts.includeStaticText ?? true,
      withinNodeId
    });
    sem.tree = redactForEvidence(sem.tree, { extraSecretValues: secretSet });
    entry.lastRefMap = sem.refMap;
    if (!withinNodeId) {
      entry.lastSnapshotTree = sem.tree;
    }
    return { routeInfo, rendered, sem, secretSet };
  }

  function buildPortableStepFromAct(entry, args) {
    const action = args.action;
    if (action === 'switchTab') return { op: 'switchTab', route: args.route };
    if (action === 'back') return { op: 'back', delta: args.delta ?? 1 };
    if (action === 'waitText') return { op: 'waitText', expected: args.expected, ...(args.timeoutMs ? { timeoutMs: args.timeoutMs } : {}) };
    if (action === 'wait') return { op: 'wait', ms: args.ms ?? 100 };
    if (action === 'navigateTo' || action === 'reLaunch') return null;

    // Resolve stable portable locator (preferring id / placeholder / role+name / text / className over ephemeral ref)
    const loc = {};
    if (args.ref) {
      const info = entry.lastRefMap?.get(args.ref);
      if (info) {
        if (info.id && !/^_[A-Za-z0-9]+$/.test(info.id)) {
          loc.id = info.id;
        } else if (info.placeholder) {
          loc.placeholder = info.placeholder;
        } else if (info.tagName === 'button' && info.text) {
          loc.role = 'button';
          loc.name = info.text;
        } else if (info.text) {
          loc.text = info.text;
        } else if (info.className) {
          loc.className = info.className.split(/\s+/).filter(Boolean)[0];
        } else if (info.component) {
          loc.selector = `[data-sim-component="${info.component}"]`;
        }
      }
    } else {
      for (const k of ['selector', 'id', 'text', 'className', 'placeholder', 'dataKey', 'role', 'name', 'nth', 'within']) {
        if (args[k] !== undefined) loc[k] = args[k];
      }
    }

    if (action === 'scroll') {
      return {
        op: 'scroll',
        ...loc,
        ...(args.scrollTop !== undefined ? { scrollTop: args.scrollTop } : {}),
        ...(args.reachBottom ? { reachBottom: true } : {}),
        ...(args.pullDownRefresh ? { pullDownRefresh: true } : {}),
        ...(args.scrollToLower ? { scrollToLower: true } : {})
      };
    }
    if (action === 'tap') return { op: 'tap', ...loc };
    if (action === 'longpress') return { op: 'longpress', ...loc, ...(args.detail !== undefined ? { detail: args.detail } : {}) };
    if (action === 'input') return { op: 'input', ...loc, value: String(args.value) };
    if (action === 'blur') return { op: 'blur', ...loc, ...(args.value !== undefined ? { value: String(args.value) } : {}) };
    if (action === 'change') return { op: 'change', ...loc, value: args.value, ...(args.detail !== undefined ? { detail: args.detail } : {}) };
    if (action === 'confirm') return { op: 'confirm', ...loc, value: args.value !== undefined ? String(args.value) : '' };
    if (action === 'trigger') return { op: 'trigger', ...loc, event: args.event, ...(args.detail !== undefined ? { detail: args.detail } : {}) };
    return null;
  }

  function resolveLocatorFromArgs(entry, args) {
    if (args.ref) {
      const refInfo = entry.lastRefMap?.get(args.ref);
      if (!refInfo || !refInfo.nodeId) {
        throw new Error(
          `stale or unknown ref "${args.ref}". Call mp_snapshot to refresh current refs (available: ${[...(entry.lastRefMap?.keys() || [])].slice(0, 12).join(', ') || 'none'}).`
        );
      }
      return {
        nodeId: refInfo.nodeId,
        selector: `[data-sim-node="${refInfo.nodeId}"]`,
        timeoutMs: args.timeoutMs ?? 2000,
        force: Boolean(args.force)
      };
    }
    const loc = {};
    for (const k of ['nodeId', 'selector', 'id', 'text', 'className', 'placeholder', 'dataKey', 'role', 'name', 'nth', 'within', 'timeoutMs', 'force']) {
      if (args[k] !== undefined) loc[k] = args[k];
    }
    return loc;
  }

  async function handleLaunch(args) {
    const tLaunch0 = performance.now();
    const roundMs = (ms) => Math.round(Math.max(0, Number(ms) || 0) * 10) / 10;
    if (!args?.artifact) throw new Error('mp_launch requires "artifact"');
    if (args.buildCommand !== undefined && args.buildCommand !== null) {
      parseSafeBuildCommand(args.buildCommand);
    }
    const providerName = args.provider || 'headless-logic';
    const providerOptions = extractProviderOptions(args);
    const artifactRoot = path.resolve(args.artifact);
    if (typeof args.buildCwd === 'string' && args.buildCwd.trim()) {
      resolveBuildCwd(args.buildCwd.trim(), artifactRoot);
    }
    let initialRoute = args.route;
    if (!initialRoute) {
      const resolved = await resolveMiniprogramRootReadOnly(artifactRoot);
      const appJson = parseJsonLenient(await fs.readFile(path.join(resolved.miniprogramRoot, 'app.json'), 'utf8'));
      const entryPage = appJson.entryPagePath || appJson.pages?.[0] || 'pages/index/index';
      initialRoute = `/${String(entryPage).replace(/^\/+/, '')}`;
    }

    const evictedSessionIds = await sessionManager.ensureSessionCapacity();

    const skipRiskScan = Boolean(args.skipRiskScan);
    const skipInitialSnapshot = Boolean(args.skipInitialSnapshot);
    const [{ provider, riskProfile, routeRiskProfile, warmPoolHit, artifactChanged, artifactFingerprint, warmKey, timings: acquireTimings }, runtimeMeta] =
      await Promise.all([
        acquireWarmProvider(providerName, artifactRoot, { skipRiskScan, providerOptions }),
        getRuntimeMetadata()
      ]);
    const sessionId = `mp_${randomUUID().slice(0, 8)}`;
    const initialMocks = Array.isArray(args.mocks) ? args.mocks : [];
    const initialStorage = args.storage && typeof args.storage === 'object' ? { ...args.storage } : null;
    const networkMode = args.networkMode || 'mock';
    const allowHosts = Array.isArray(args.allowHosts) ? args.allowHosts : [];
    const bootMode = args.bootMode || (args.route ? 'direct' : 'entry-navigate');
    const systemInfo = args.systemInfo && typeof args.systemInfo === 'object' ? { ...args.systemInfo } : null;
    const entry = {
      sessionId,
      artifactRoot,
      providerName,
      providerOptions,
      warmKey,
      provider,
      initialRoute,
      initialStorage,
      networkMode,
      allowHosts,
      bootMode,
      initialSettleMs: typeof args.initialSettleMs === 'number' ? args.initialSettleMs : undefined,
      systemInfo,
      buildCommand:
        args.buildCommand !== undefined && args.buildCommand !== null ? String(args.buildCommand).trim() : null,
      buildCwd: typeof args.buildCwd === 'string' && args.buildCwd.trim() ? args.buildCwd.trim() : null,
      buildTimeoutMs: typeof args.buildTimeoutMs === 'number' ? args.buildTimeoutMs : undefined,
      riskProfile,
      routeRiskProfile,
      recordedMocks: [...initialMocks],
      recordedWxApiMocks: args.wxApiMocks && typeof args.wxApiMocks === 'object' ? { ...args.wxApiMocks } : null,
      recordedSteps: [],
      session: null,
      lastRefMap: new Map(),
      lastSnapshotTree: '',
      unhandledRejections: [],
      cleanupWarnings: [],
      inTeardown: false
    };

    const testCase = {
      id: sessionId,
      ac: 'MCP',
      route: initialRoute,
      bootMode,
      ...(entry.initialSettleMs !== undefined ? { initialSettleMs: entry.initialSettleMs } : {}),
      storage: initialStorage || undefined,
      mocks: {
        request: initialMocks,
        ...(entry.recordedWxApiMocks ? { wxApi: entry.recordedWxApiMocks } : {})
      },
      ...(systemInfo ? { systemInfo } : {})
    };

    const tOpen0 = performance.now();
    await activeSessionStorage.run(entry, async () => {
      entry.session = await provider.open(artifactRoot, testCase, {
        networkMode,
        allowHosts,
        lazySync: true
      });
    });
    const providerOpenMs = roundMs(performance.now() - tOpen0);

    sessionManager.registerSession(sessionId, entry);
    let routeInfo;
    let sem = null;
    let secretSet = null;
    const tSnap0 = performance.now();
    if (skipInitialSnapshot) {
      const rawRoute = await entry.session.routeInfo();
      secretSet = await collectMcpSessionSecretValues(entry, rawRoute);
      routeInfo = sanitizeMcpRouteInfo(rawRoute, secretSet);
    } else {
      ({ routeInfo, sem, secretSet } = await captureSessionSnapshot(entry));
    }
    const snapshotMs = roundMs(performance.now() - tSnap0);
    const [netLogs, wxApiStubsUsed, builtInStubHits, allConsoleLogs] = await Promise.all([
      entry.session.requestLog(),
      typeof entry.session.usedWxStubs === 'function' ? entry.session.usedWxStubs().catch(() => []) : Promise.resolve([]),
      typeof entry.session.usedBuiltInStubs === 'function'
        ? entry.session.usedBuiltInStubs().catch(() => [])
        : Promise.resolve([]),
      readSessionConsoleLogs(entry.session)
    ]);
    const consoleErrorCount = allConsoleLogs.filter((l) => l.level === 'error').length;
    const routingMeta = entry.session.__routingMeta || null;
    const handoff = buildRouteHandoffForMcp({
      artifactRoot,
      route: routeInfo.route,
      providerName,
      evidenceLevel: routingMeta?.evidenceLevel || provider.evidenceLevel,
      riskProfile,
      routeRiskProfile,
      wxApiStubsUsed,
      builtInStubHits,
      routingMeta
    });

    const totalMs = roundMs(performance.now() - tLaunch0);
    const timings = {
      riskScanMs: roundMs(acquireTimings?.riskScanMs ?? 0),
      providerBeginMs: roundMs(acquireTimings?.providerBeginMs ?? 0),
      providerOpenMs,
      snapshotMs,
      totalMs
    };

    return textResult({
      sessionId,
      provider: providerName,
      evidenceLevel: routingMeta?.evidenceLevel || provider.evidenceLevel,
      device: provider.deviceProfile?.id || providerOptions?.device || null,
      warmPoolHit,
      artifactChanged,
      artifactFingerprint,
      timings,
      ...(routingMeta ? { routing: routingMeta } : {}),
      ...(entry.buildCommand ? { buildCommand: entry.buildCommand } : {}),
      ...(evictedSessionIds.length ? { evictedSessionIds } : {}),
      runtime: `${runtimeMeta.name}@${runtimeMeta.version}`,
      route: routeInfo.route,
      query: routeInfo.query,
      stackDepth: routeInfo.stackDepth,
      ...(riskProfile
        ? {
            riskProfile: {
              riskLevel: riskProfile.riskLevel,
              requiresOfficialVerify: riskProfile.requiresOfficialVerify,
              nativeComponents: (riskProfile.nativeComponentsFound || []).map((c) => c.tag),
              nativeApis: (riskProfile.nativeApisFound || []).map((a) => `wx.${a.api}`),
              wxsFiles: riskProfile.wxsFilesCount ?? 0
            }
          }
        : { riskProfile: null }),
      handoff,
      ...(sem
        ? { snapshot: sem.tree, snapshotStats: sem.stats }
        : { snapshot: null, snapshotSkipped: true }),
      networkRequestCount: netLogs.length,
      consoleLogs: redactForEvidence(allConsoleLogs.slice(-30), { extraSecretValues: secretSet }),
      consoleErrorCount,
      unhandledRejections: summarizeRejectionsForMcp(entry.unhandledRejections, { maxGroups: 10 }),
      unhandledRejectionsTotal: entry.unhandledRejections.length
    });
  }

  async function handleReload(args, lockedEntry = null) {
    const entry = lockedEntry || requireSession(args.sessionId);
    const t0 = performance.now();
    const prevSnapshotTree = entry.lastSnapshotTree || '';
    const prevRouteInfo = await entry.session.routeInfo().catch(() => ({ route: entry.initialRoute }));
    const preserveMocks = args.preserveMocks !== false;
    const preserveStorage = args.preserveStorage !== false;
    const snapshotMode = args.snapshotMode || 'diff';

    const roundMs = (ms) => Math.round(Math.max(0, Number(ms) || 0) * 10) / 10;
    const rawBuildCmd = args.buildCommand !== undefined ? args.buildCommand : args.runBuild ? entry.buildCommand : undefined;
    let buildResult = null;
    let buildMs = 0;
    if (args.runBuild !== false && rawBuildCmd !== undefined && rawBuildCmd !== null) {
      const tBuild0 = performance.now();
      buildResult = await runSafeBuildCommand({
        command: rawBuildCmd,
        cwd: args.buildCwd ?? entry.buildCwd,
        projectRoot: entry.artifactRoot,
        timeoutMs: args.buildTimeoutMs ?? entry.buildTimeoutMs
      });
      buildMs = roundMs(performance.now() - tBuild0);
      if (!buildResult.ok) {
        return textResult(
          {
            ok: false,
            error: buildResult.error || 'BUILD_FAILED',
            code: buildResult.error || 'BUILD_FAILED',
            sessionId: entry.sessionId,
            route: prevRouteInfo?.route || entry.initialRoute,
            sessionPreserved: true,
            build: buildResult
          },
          true
        );
      }
    }

    let liveStorage = null;
    if (preserveStorage) {
      liveStorage = await entry.session.storageSnapshot().catch(() => entry.initialStorage || null);
    }

    const prevRouteWithQuery = (() => {
      const rt = prevRouteInfo?.route;
      if (!rt || typeof rt !== 'string') return null;
      if (rt.includes('?') || !prevRouteInfo?.query || typeof prevRouteInfo.query !== 'object') return rt;
      const qs = new URLSearchParams();
      let hasParams = false;
      for (const [k, v] of Object.entries(prevRouteInfo.query)) {
        if (v !== undefined && v !== null) {
          qs.append(k, String(v));
          hasParams = true;
        }
      }
      return hasParams ? `${rt}?${qs.toString()}` : rt;
    })();
    const targetRoute = args.route || prevRouteWithQuery || entry.initialRoute;
    if (!preserveMocks) {
      entry.recordedMocks = [];
      entry.recordedWxApiMocks = null;
    }

    entry.inTeardown = true;
    try {
      await entry.session?.close();
    } catch {
      // ignore close errors before reload
    } finally {
      entry.inTeardown = false;
    }

    const {
      provider,
      riskProfile,
      routeRiskProfile,
      warmPoolHit,
      artifactChanged,
      artifactFingerprint,
      warmKey,
      timings: acquireTimings
    } = await acquireWarmProvider(entry.providerName, entry.artifactRoot, {
      skipRiskScan: false,
      providerOptions: entry.providerOptions,
      forceRefresh: Boolean(args.forceRefresh || buildResult)
    });

    entry.provider = provider;
    entry.warmKey = warmKey;
    entry.riskProfile = riskProfile;
    entry.routeRiskProfile = routeRiskProfile;
    entry.unhandledRejections = [];
    entry.cleanupWarnings = [];
    entry.lastRefMap = new Map();

    const testCase = {
      id: entry.sessionId,
      ac: 'MCP',
      route: targetRoute,
      bootMode: args.route ? 'direct' : entry.bootMode || 'direct',
      ...(entry.initialSettleMs !== undefined ? { initialSettleMs: entry.initialSettleMs } : {}),
      storage: liveStorage || undefined,
      mocks: {
        request: preserveMocks ? entry.recordedMocks : [],
        ...(preserveMocks && entry.recordedWxApiMocks ? { wxApi: entry.recordedWxApiMocks } : {})
      },
      ...(entry.systemInfo ? { systemInfo: entry.systemInfo } : {})
    };

    const tOpen0 = performance.now();
    await activeSessionStorage.run(entry, async () => {
      entry.session = await provider.open(entry.artifactRoot, testCase, {
        networkMode: entry.networkMode || 'mock',
        allowHosts: entry.allowHosts || [],
        lazySync: true
      });
    });
    const providerOpenMs = roundMs(performance.now() - tOpen0);
    entry.lastActiveAt = Date.now();

    let routeInfo;
    let sem = null;
    let snapshotDiff = null;
    let secretSet = null;
    const tSnap0 = performance.now();
    if (snapshotMode === 'none') {
      const rawRoute = await entry.session.routeInfo();
      secretSet = await collectMcpSessionSecretValues(entry, rawRoute);
      routeInfo = sanitizeMcpRouteInfo(rawRoute, secretSet);
    } else {
      ({ routeInfo, sem, secretSet } = await captureSessionSnapshot(entry));
      if (snapshotMode === 'diff') {
        snapshotDiff = diffSemanticSnapshots(prevSnapshotTree, sem.tree);
      }
    }
    const snapshotMs = roundMs(performance.now() - tSnap0);

    const [allLogs, diagnostics, wxApiStubsUsed, builtInStubHits, allConsoleLogs] = await Promise.all([
      entry.session.requestLog(),
      entry.session.diagnostics().catch(() => []),
      typeof entry.session.usedWxStubs === 'function' ? entry.session.usedWxStubs().catch(() => []) : Promise.resolve([]),
      typeof entry.session.usedBuiltInStubs === 'function'
        ? entry.session.usedBuiltInStubs().catch(() => [])
        : Promise.resolve([]),
      readSessionConsoleLogs(entry.session)
    ]);
    const consoleErrorCount = allConsoleLogs.filter((l) => l.level === 'error').length;
    const refreshStats = typeof provider.getLastRefreshStats === 'function' ? provider.getLastRefreshStats() : null;
    let uxAuditSummary = null;
    if (args.includeUxAudit && typeof entry.session.runUxAudit === 'function') {
      const rawAudit = await entry.session.runUxAudit();
      uxAuditSummary = buildCompactUxSummaryForMcp(rawAudit, routeInfo.route);
    }
    const unmatchedRequests = buildMissingMockSuggestions(allLogs);
    const reloadMs = Math.round((performance.now() - t0) * 100) / 100;
    const timings = {
      buildMs,
      riskScanMs: roundMs(acquireTimings?.riskScanMs ?? 0),
      providerOpenMs,
      snapshotMs,
      totalMs: roundMs(reloadMs)
    };
    const routingMeta = entry.session.__routingMeta || null;
    const handoff = args.includeHandoff
      ? buildRouteHandoffForMcp({
          artifactRoot: entry.artifactRoot,
          route: routeInfo.route,
          providerName: entry.providerName,
          evidenceLevel: routingMeta?.evidenceLevel || provider.evidenceLevel,
          riskProfile,
          routeRiskProfile,
          wxApiStubsUsed,
          builtInStubHits,
          routingMeta
        })
      : null;

    const payload = {
      ok: true,
      sessionId: entry.sessionId,
      route: routeInfo.route,
      query: routeInfo.query,
      stackDepth: routeInfo.stackDepth,
      reloadMs,
      timings,
      warmPoolHit,
      artifactChanged,
      artifactFingerprint,
      ...(buildResult ? { build: buildResult } : {}),
      ...(refreshStats ? { refreshStats } : {}),
      preservedMocks: preserveMocks,
      preservedStorage: preserveStorage,
      ...(snapshotMode === 'diff' && snapshotDiff
        ? {
            snapshot: null,
            snapshotMode: 'diff',
            snapshotDiff,
            snapshotStats: sem.stats
          }
        : sem
        ? { snapshot: sem.tree, snapshotMode: 'full', snapshotStats: sem.stats }
        : { snapshot: null, snapshotMode: 'none', snapshotSkipped: true }),
      networkRequestCount: allLogs.length,
      unmatchedRequests,
      diagnosticsCount: diagnostics.length,
      consoleLogs: redactForEvidence(allConsoleLogs.slice(-30), { extraSecretValues: secretSet }),
      consoleErrorCount,
      unhandledRejections: summarizeRejectionsForMcp(entry.unhandledRejections, { maxGroups: 10 }),
      unhandledRejectionsTotal: entry.unhandledRejections.length,
      ...(uxAuditSummary ? { uxAudit: uxAuditSummary } : {}),
      ...(handoff ? { handoff } : {})
    };

    const content = [{ type: 'text', text: JSON.stringify(payload, null, 2) }];
    if (args.includeScreenshot && provider.capabilities().screenshot) {
      const data = await captureInlinePngBase64(entry.session, `mp-mcp-reload-${entry.sessionId}`);
      content.push({
        type: 'image',
        data,
        mimeType: 'image/png'
      });
    }
    return { content };
  }

  async function handleSnapshot(args, lockedEntry = null) {
    const entry = lockedEntry || requireSession(args.sessionId);
    const { routeInfo, rendered, sem, secretSet } = await captureSessionSnapshot(entry, {
      withinRef: args.withinRef || null,
      maxNodes: args.maxNodes,
      includeStaticText: args.includeStaticText
    });
    const redactOpts = { extraSecretValues: secretSet };
    const toast = redactForEvidence(await entry.session.toastInfo(), redactOpts);
    const navTitle = redactForEvidence(await entry.session.navTitle(), redactOpts);
    return textResult({
      sessionId: entry.sessionId,
      route: routeInfo.route,
      query: routeInfo.query,
      stackDepth: routeInfo.stackDepth,
      navTitle,
      toast,
      snapshot: sem.tree,
      stats: sem.stats,
      ...(args.includeRawWxml
        ? { rawWxml: redactForEvidence((rendered.wxml || '').slice(0, 16384), redactOpts) }
        : {})
    });
  }

  async function handleAct(args, lockedEntry = null) {
    const entry = lockedEntry || requireSession(args.sessionId);
    const action = args.action;
    const prevNetCount = (await entry.session.requestLog()).length;
    const prevConsoleCount = (await readSessionConsoleLogs(entry.session)).length;
    const prevRejCount = entry.unhandledRejections.length;
    const prevSnapshotTree = entry.lastSnapshotTree || '';
    const portableStep = buildPortableStepFromAct(entry, args);

    await activeSessionStorage.run(entry, async () => {
      const s = entry.session;
      if (action === 'navigateTo') {
        if (!args.route) throw new Error('action "navigateTo" requires route');
        s.session.navigateTo(args.route);
        await s.wait(args.ms ?? 60);
      } else if (action === 'reLaunch') {
        if (!args.route) throw new Error('action "reLaunch" requires route');
        s.session.reLaunch(args.route);
        await s.wait(args.ms ?? 60);
      } else if (action === 'switchTab') {
        if (!args.route) throw new Error('action "switchTab" requires route');
        await s.switchTab({ route: args.route });
      } else if (action === 'back') {
        await s.back({ delta: args.delta ?? 1 });
      } else if (action === 'waitText') {
        if (!args.expected) throw new Error('action "waitText" requires expected');
        await s.waitText(args.expected, args.timeoutMs ?? 2500);
      } else if (action === 'wait') {
        await s.wait(args.ms ?? 100);
      } else if (action === 'scroll') {
        const loc = args.ref || args.selector || args.className || args.id ? resolveLocatorFromArgs(entry, args) : {};
        await s.scroll({
          ...loc,
          scrollTop: args.scrollTop,
          reachBottom: args.reachBottom,
          pullDownRefresh: args.pullDownRefresh,
          scrollToLower: args.scrollToLower
        });
      } else {
        const loc = resolveLocatorFromArgs(entry, args);
        if (action === 'tap') {
          await s.tap(loc);
        } else if (action === 'longpress') {
          await s.longpress({ ...loc, detail: args.detail });
        } else if (action === 'input') {
          if (args.value === undefined) throw new Error('action "input" requires value');
          await s.input({ ...loc, value: String(args.value) });
        } else if (action === 'blur') {
          await s.blur({ ...loc, ...(args.value !== undefined ? { value: String(args.value) } : {}) });
        } else if (action === 'change') {
          if (args.value === undefined) throw new Error('action "change" requires value');
          await s.change({ ...loc, value: args.value, detail: args.detail });
        } else if (action === 'confirm') {
          await s.confirm({ ...loc, value: args.value !== undefined ? String(args.value) : '' });
        } else if (action === 'trigger') {
          if (!args.event) throw new Error('action "trigger" requires event');
          await s.trigger({ ...loc, event: args.event, detail: args.detail });
        } else {
          throw new Error(`unsupported action: ${action}`);
        }
      }
      // Settle microtasks for async rejections
      await new Promise((r) => setTimeout(r, 15));
    });

    if (portableStep) {
      entry.recordedSteps.push(portableStep);
    }

    const effectiveSnapshotMode =
      args.snapshotMode || (args.includeSnapshot === false ? 'none' : 'full');

    let routeInfo;
    let sem = null;
    let snapshotDiff = null;
    let secretSet = null;
    if (effectiveSnapshotMode === 'none') {
      const rawRoute = await entry.session.routeInfo();
      secretSet = await collectMcpSessionSecretValues(entry, rawRoute);
      routeInfo = sanitizeMcpRouteInfo(rawRoute, secretSet);
    } else {
      ({ routeInfo, sem, secretSet } = await captureSessionSnapshot(entry));
      if (effectiveSnapshotMode === 'diff') {
        snapshotDiff = diffSemanticSnapshots(prevSnapshotTree, sem.tree);
      }
    }
    const [allLogs, allConsoleLogs] = await Promise.all([
      entry.session.requestLog(),
      readSessionConsoleLogs(entry.session)
    ]);
    const redactOpts = { extraSecretValues: secretSet };
    const newRequests = redactNetworkLogs(allLogs.slice(prevNetCount));
    const newConsoleLogs = redactForEvidence(allConsoleLogs.slice(prevConsoleCount), redactOpts);
    const newRejections = entry.unhandledRejections.slice(prevRejCount);
    const toast = redactForEvidence(await entry.session.toastInfo(), redactOpts);

    return textResult({
      ok: true,
      action,
      route: routeInfo.route,
      query: routeInfo.query,
      stackDepth: routeInfo.stackDepth,
      toast,
      ...(effectiveSnapshotMode === 'diff' && snapshotDiff
        ? {
            snapshot: null,
            snapshotMode: 'diff',
            snapshotDiff,
            snapshotStats: sem.stats
          }
        : sem
        ? { snapshot: sem.tree, snapshotMode: 'full', snapshotStats: sem.stats }
        : { snapshot: null, snapshotMode: 'none', snapshotSkipped: true }),
      newRequests,
      newConsoleLogs,
      newUnhandledRejections: summarizeRejectionsForMcp(newRejections, { maxGroups: 10 }),
      newUnhandledRejectionsTotal: newRejections.length
    });
  }

  async function handleInspectState(args, lockedEntry = null) {
    const entry = lockedEntry || requireSession(args.sessionId);
    const s = entry.session;
    const rawRouteInfo = await s.routeInfo();
    const secretSet = await collectMcpSessionSecretValues(entry, rawRouteInfo);
    const redactOpts = { extraSecretValues: secretSet };
    const safeRouteInfo = sanitizeMcpRouteInfo(rawRouteInfo, secretSet);
    const pageData = typeof s.pageDataSnapshot === 'function' ? redactForEvidence(await s.pageDataSnapshot(), redactOpts) : null;
    const storage = sanitizeStateForTrace(await s.storageSnapshot());
    const toast = redactForEvidence(await s.toastInfo(), redactOpts);
    const modals = redactForEvidence(await s.modalLogs(), redactOpts);
    const navTitle = redactForEvidence(await s.navTitle(), redactOpts);
    const diagnostics = redactSensitiveData(await s.diagnostics(), 0, { maxDepth: 8, maxStringLength: 1000 });
    const consoleLogs = redactForEvidence((await readSessionConsoleLogs(s)).slice(-50), redactOpts);
    const components = collectComponentIds(s.session);
    const rawWxml = args.includeRawWxml ? redactForEvidence((await s.lastWxml()).slice(0, 16384), redactOpts) : undefined;

    return textResult({
      sessionId: entry.sessionId,
      routeInfo: safeRouteInfo,
      pageData,
      storage,
      toast,
      modals,
      navTitle,
      components,
      diagnostics,
      consoleLogs,
      unhandledRejections: summarizeRejectionsForMcp(entry.unhandledRejections, { maxGroups: 10 }),
      unhandledRejectionsTotal: entry.unhandledRejections.length,
      ...(rawWxml !== undefined ? { rawWxml } : {})
    });
  }

  async function handleNetwork(args, lockedEntry = null) {
    const entry = lockedEntry || requireSession(args.sessionId);
    let logs = await entry.session.requestLog();
    if (args.urlIncludes) {
      logs = logs.filter((l) => String(l.url || '').includes(args.urlIncludes));
    }
    if (args.unmatchedOnly) {
      logs = logs.filter((l) => l.matched === false);
    }
    const total = logs.length;
    const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : 30;
    return textResult({
      sessionId: entry.sessionId,
      total,
      requests: redactNetworkLogs(logs.slice(-limit))
    });
  }

  async function handleScreenshot(args, lockedEntry = null) {
    const entry = lockedEntry || requireSession(args.sessionId);
    if (!entry.provider.capabilities().screenshot) {
      return textResult(
        {
          status: 'UNSUPPORTED',
          message:
            'mp_screenshot requires provider="browser-visual". Relaunch with provider="browser-visual" to capture Chromium DOM-projected screenshots and layout checks.'
        },
        true
      );
    }
    if (args.outPath && args.path && path.resolve(args.outPath) !== path.resolve(args.path)) {
      const err = new Error('mp_screenshot received both "outPath" and "path" with different values; pass only one.');
      err.code = 'CONFLICTING_ARGUMENTS';
      throw err;
    }
    const requestedOutPath = args.outPath ?? args.path;
    const outPath = requestedOutPath
      ? path.resolve(requestedOutPath)
      : path.join(os.tmpdir(), `mp-mcp-${entry.sessionId}-${Date.now()}-${randomUUID().slice(0, 6)}.png`);
    if (requestedOutPath) {
      await fs.mkdir(path.dirname(outPath), { recursive: true });
    }
    if (!requestedOutPath && entry.tempFiles instanceof Set) {
      while (entry.tempFiles.size >= 20) {
        const oldest = entry.tempFiles.values().next().value;
        entry.tempFiles.delete(oldest);
        await fs.rm(oldest, { force: true }).catch(() => {});
      }
      entry.tempFiles.add(outPath);
    }
    const shotOpts =
      args.includeWeChatChrome !== undefined ? { includeWeChatChrome: Boolean(args.includeWeChatChrome) } : undefined;
    const meta = await entry.session.screenshot(outPath, shotOpts);
    let layout = null;
    if (args.layoutCheck) {
      layout = await entry.session.layoutCheck({ check: args.layoutCheck });
    }

    const content = [
      {
        type: 'text',
        text: JSON.stringify(
          {
            sessionId: entry.sessionId,
            path: outPath,
            outPath,
            bytes: meta.bytes,
            viewport: meta.viewport,
            deviceScaleFactor: meta.deviceScaleFactor,
            ...(layout ? { layoutCheck: { check: args.layoutCheck, ...layout } } : {})
          },
          null,
          2
        )
      }
    ];
    if (args.returnImage !== false) {
      const buf = await fs.readFile(outPath);
      content.push({
        type: 'image',
        data: buf.toString('base64'),
        mimeType: 'image/png'
      });
    }
    return { content };
  }

  async function handleUxAudit(args, lockedEntry = null) {
    const entry = lockedEntry || requireSession(args.sessionId);
    if (typeof entry.session?.runUxAudit !== 'function') {
      return textResult(
        {
          status: 'UNSUPPORTED',
          code: 'UNSUPPORTED_CAPABILITY',
          message:
            'mp_ux_audit requires provider="browser-visual". Relaunch with provider="browser-visual" to inspect live DOM layout, contrast, tap target size, and setData UX metrics.'
        },
        true
      );
    }

    const auditOpts = {
      ...(typeof args.minScore === 'number' ? { minScore: args.minScore } : {}),
      ...(typeof args.maxErrors === 'number' ? { maxErrors: args.maxErrors } : {}),
      ...(typeof args.minTapTargetPx === 'number' ? { minTapTargetPx: args.minTapTargetPx } : {}),
      ...(typeof args.minContrast === 'number' ? { minContrast: args.minContrast } : {}),
      ...(typeof args.minFontSizePx === 'number' ? { minFontSizePx: args.minFontSizePx } : {}),
      ...(Array.isArray(args.ignoreRules) ? { ignoreRules: args.ignoreRules } : {})
    };

    const [audit, routeInfo] = await Promise.all([
      entry.session.runUxAudit(auditOpts),
      entry.session.routeInfo().catch(() => ({ route: null }))
    ]);

    const summary = buildCompactUxSummaryForMcp(audit, routeInfo.route);
    const payload = {
      sessionId: entry.sessionId,
      ...summary
    };

    const content = [{ type: 'text', text: JSON.stringify(payload, null, 2) }];
    if (args.includeScreenshot) {
      const data = await captureInlinePngBase64(entry.session, `mp-mcp-ux-${entry.sessionId}`);
      content.push({
        type: 'image',
        data,
        mimeType: 'image/png'
      });
    }
    return { content };
  }

  async function handleMock(args, lockedEntry = null) {
    const entry = lockedEntry || requireSession(args.sessionId);
    const coreSession = entry.session.session;
    let addedMocks = 0;
    if (Array.isArray(args.requestMocks)) {
      for (const rule of args.requestMocks) {
        entry.recordedMocks.push(rule);
        coreSession.mockRequest({
          url: rule.urlRegex ? new RegExp(rule.urlRegex) : rule.url,
          method: rule.method,
          delay: rule.delay ?? 0,
          statusCode: rule.statusCode ?? 200,
          response: () => ({
            data: rule.response ?? {},
            statusCode: rule.statusCode ?? 200,
            header: rule.header ?? { 'content-type': 'application/json' }
          })
        });
        addedMocks += 1;
      }
    }
    let updatedStorageKeys = [];
    if (args.storage && typeof args.storage === 'object') {
      for (const [k, v] of Object.entries(args.storage)) {
        coreSession.callWxMethod('setStorageSync', k, v);
        updatedStorageKeys.push(k);
      }
    }
    return textResult({
      ok: true,
      sessionId: entry.sessionId,
      addedMocks,
      updatedStorageKeys
    });
  }

  async function handleVerifyGate(args) {
    if (!args?.artifact) throw new Error('mp_verify_gate requires "artifact"');
    let contract = args.contract;
    if (!contract && args.contractPath) {
      contract = JSON.parse(await fs.readFile(path.resolve(args.contractPath), 'utf8'));
    }
    const hasSpecMode = Boolean(args.specPath || args.testDir);
    if (!contract && !hasSpecMode) {
      throw new Error('mp_verify_gate requires one of "contractPath", "contract", "specPath", or "testDir"');
    }

    const providerName = args.provider || 'headless-logic';
    const providerOptions = extractProviderOptions(args);
    const provider = getProviderInstance(providerName, providerOptions);
    const outDir = args.outDir ? path.resolve(args.outDir) : await fs.mkdtemp(path.join(os.tmpdir(), 'mp-mcp-gate-'));

    const specFiles = hasSpecMode
      ? await discoverTestFiles({
          ...(args.specPath ? { specs: [path.resolve(args.specPath)] } : {}),
          ...(args.testDir ? { testDir: path.resolve(args.testDir) } : {})
        })
      : [];
    if (hasSpecMode && specFiles.length === 0) {
      throw new Error(`mp_verify_gate found no spec files (specPath=${args.specPath || ''}, testDir=${args.testDir || ''})`);
    }

    const res = hasSpecMode
      ? await runProgrammaticTests({
          artifact: path.resolve(args.artifact),
          files: specFiles,
          outDir,
          provider,
          retries: args.retries ?? 0,
          caseTimeoutMs: args.caseTimeoutMs ?? 0,
          trace: args.trace ?? (providerName === 'browser-visual' || providerName === 'hybrid' ? 'retain-on-failure' : 'off'),
          acFilter: Array.isArray(args.ac) && args.ac.length ? args.ac : null,
          routeFilter: Array.isArray(args.routes) && args.routes.length ? args.routes : null,
          changedFiles: Array.isArray(args.changedFiles) && args.changedFiles.length ? args.changedFiles : null,
          redaction: args.redaction && typeof args.redaction === 'object' ? args.redaction : null,
          strictMocks: Boolean(args.strictMocks),
          uxAudit: Boolean(args.uxAudit),
          cpuProfile: Boolean(args.cpuProfile)
        })
      : await runContract({
          artifact: path.resolve(args.artifact),
          contract,
          outDir,
          provider,
          concurrency: args.concurrency ?? 1,
          retries: args.retries ?? 0,
          caseTimeoutMs: args.caseTimeoutMs ?? 0,
          trace: args.trace ?? (providerName === 'browser-visual' || providerName === 'hybrid' ? 'retain-on-failure' : 'off'),
          acFilter: Array.isArray(args.ac) && args.ac.length ? args.ac : null,
          caseFilter: Array.isArray(args.cases) && args.cases.length ? args.cases : null,
          routeFilter: Array.isArray(args.routes) && args.routes.length ? args.routes : null,
          changedFiles: Array.isArray(args.changedFiles) && args.changedFiles.length ? args.changedFiles : null,
          redaction: args.redaction && typeof args.redaction === 'object' ? args.redaction : null,
          strictMocks: Boolean(args.strictMocks),
          uxAudit: Boolean(args.uxAudit),
          cpuProfile: Boolean(args.cpuProfile)
        });
    const gateOpts = {
      strictMocks: Boolean(args.strictMocks),
      failOnFlaky: Boolean(args.failOnFlaky),
      enforceRiskRouting: Boolean(args.enforceRiskRouting),
      ...(typeof args.minRouteCoverage === 'number' ? { minRouteCoverage: args.minRouteCoverage } : {}),
      ...(typeof args.minUxScore === 'number' ? { minUxScore: args.minUxScore } : {}),
      ...(typeof args.maxUxErrors === 'number' ? { maxUxErrors: args.maxUxErrors } : {}),
      ...(args.failOnPerfWarnings ? { failOnPerfWarnings: true } : {})
    };
    const gate = await evaluateGate(res.dir, gateOpts);
    const html = await generateHtmlReport(res.dir);
    const junit = await generateJUnitXml(res.dir);
    const prSummary = await generatePrSummary(res.dir, gateOpts);
    const htmlPath = path.join(res.dir, 'report.html');
    const junitPath = path.join(res.dir, 'junit.xml');
    const prPath = path.join(res.dir, 'pr-summary.md');
    const aiSummaryPath = path.join(res.dir, 'ai-summary.json');
    const aiSummary = buildAiRunSummary({ manifest: res.manifest, results: res.results, gate });
    await fs.writeFile(htmlPath, html);
    await fs.writeFile(junitPath, junit);
    await fs.writeFile(prPath, prSummary);
    await fs.writeFile(path.join(res.dir, 'gate.json'), stableJson(gate));
    await fs.writeFile(aiSummaryPath, stableJson(aiSummary));

    const failures = res.results
      .filter((r) => r.status !== 'PASS' && r.status !== 'FLAKY' && r.status !== 'EXPECTED_FAIL')
      .map((r) => ({
        caseId: r.caseId,
        ac: r.ac,
        status: r.status,
        errorMessage: r.errorMessage,
        tracePath: r.tracePath ? path.join(res.dir, r.tracePath) : null,
        failedAssertions: (r.assertions || []).filter((a) => !a.pass).slice(0, 5)
      }));

    return textResult({
      ok: gate.ok,
      layerVerdict: gate.layerVerdict,
      runDir: res.dir,
      htmlReport: htmlPath,
      aiSummaryPath,
      junitXml: junitPath,
      prSummary: prPath,
      summary: gate.summary,
      reasons: gate.reasons,
      routeCoverage: aiSummary.routeCoverage,
      suggestedCoverageTests: aiSummary.suggestedCoverageTests,
      handoff: aiSummary.handoff ?? null,
      failures,
      aiSummary
    });
  }

  async function handleInspectArtifact(args) {
    if (!args?.artifact) throw new Error('mp_inspect_artifact requires "artifact"');
    const artifactRoot = path.resolve(args.artifact);
    if (typeof args.buildCwd === 'string' && args.buildCwd.trim()) {
      resolveBuildCwd(args.buildCwd.trim(), artifactRoot);
    }
    const prepared = await prepareArtifactForSimulator(artifactRoot);
    let handle = null;
    try {
      const appJson = parseJsonLenient(await fs.readFile(path.join(prepared.miniprogramRoot, 'app.json'), 'utf8'));
      const pages = Array.isArray(appJson.pages) ? appJson.pages : [];
      const subpackages = (appJson.subpackages || appJson.subPackages || []).map((sp) => ({
        root: sp.root,
        pages: sp.pages || []
      }));
      const targetRoute = args.route || (pages[0] ? `/${pages[0].replace(/^\/+/, '')}` : '/pages/index/index');
      const [riskProfile, routeRiskProfile] = await Promise.all([
        analyzeArtifactRisk(artifactRoot),
        analyzeArtifactRiskByRoute(artifactRoot).catch(() => null)
      ]);

      handle = await launchWithFidelity({
        projectPath: prepared.launchProjectPath,
        initialRoute: targetRoute,
        configureSession(session) {
          session.mockRequest({
            url: /.*/,
            response: { data: { code: 0, data: {}, items: [], list: [], records: [] }, statusCode: 200 }
          });
        }
      });
      await new Promise((r) => setTimeout(r, 80));
      const rendered = handle.session.renderCurrentPage();
      const sem = buildSemanticSnapshot(rendered, { route: targetRoute });
      const reqLogs = handle.session.getRequestLogs().map((r) => ({ method: r.method, url: r.url }));
      const liveWx = typeof handle.session.getWx === 'function' ? handle.session.getWx() : {};
      const supportedWxNames = Object.keys(liveWx).filter((k) => typeof liveWx[k] === 'function');
      const wxApiGaps = await scanArtifactWxApiGaps(artifactRoot, supportedWxNames);
      const handoff = buildHandoffManifest({
        artifactRoot,
        provider: 'headless-logic',
        evidenceLevel: 'HEADLESS_LOGIC',
        riskProfile,
        routeRiskProfile,
        visitedRoutes: [targetRoute],
        builtInStubHits: [...(handle.session.__mpBuiltInStubHits || [])]
      });

      return textResult({
        artifact: artifactRoot,
        miniprogramRoot: prepared.miniprogramRoot,
        pages: pages.map((p) => `/${p.replace(/^\/+/, '')}`),
        subpackages,
        inspectedRoute: targetRoute,
        riskProfile,
        handoff,
        wxApiGaps,
        snapshot: sem.tree,
        snapshotStats: sem.stats,
        requestsObserved: reqLogs
      });
    } finally {
      if (handle) {
        try {
          await handle.close();
        } catch {
          // ignore
        }
      }
      await prepared.cleanup();
    }
  }

  async function handleDiagnose(args, lockedEntry = null) {
    const entry = lockedEntry || requireSession(args.sessionId);
    const s = entry.session;
    const routeInfo = await s.routeInfo();
    const rendered = s.session.renderCurrentPage();
    const sem = buildSemanticSnapshot(rendered, { route: routeInfo.route, query: routeInfo.query });
    const allLogs = await s.requestLog();
    const missingMocks = buildMissingMockSuggestions(allLogs);
    const diagnostics = await s.diagnostics();
    const mountedComponents = collectComponentIds(s.session);

    // Check declared usingComponents for the active page + app.json vs actually mounted components
    const declaredAliases = new Set();
    try {
      const resolved = await resolveMiniprogramRootReadOnly(entry.artifactRoot);
      const mpRoot = resolved.miniprogramRoot;
      for (const rel of ['app.json', `${String(routeInfo.route || '').replace(/^\/+/, '')}.json`]) {
        try {
          const cfg = parseJsonLenient(await fs.readFile(path.join(mpRoot, rel), 'utf8'));
          if (cfg?.usingComponents && typeof cfg.usingComponents === 'object') {
            for (const alias of Object.keys(cfg.usingComponents)) declaredAliases.add(alias);
          }
        } catch {
          // ignore missing json
        }
      }
    } catch {
      // ignore
    }
    const mountedAliases = new Set(mountedComponents.map((c) => c.alias).filter(Boolean));
    const unmountedComponents = [...declaredAliases].filter((a) => !mountedAliases.has(a));

    // Scan diagnostics + unhandledRejections for missing wx.* API TypeErrors
    const missingWxApis = new Set();
    const scanText = (txt) => {
      if (typeof txt !== 'string') return;
      for (const m of txt.matchAll(/(?:wx|Taro|uni|[A-Za-z_$][\w$]*\(\))\.([A-Za-z_$][\w$]*)\s+is not a function/g)) {
        missingWxApis.add(m[1]);
      }
    };
    for (const d of diagnostics) {
      scanText(d?.message);
      for (const a of d?.args || []) {
        scanText(typeof a === 'string' ? a : a?.message);
      }
    }
    for (const u of entry.unhandledRejections) {
      scanText(u?.message);
    }

    const [wxApiStubsUsed, builtInStubHits, allConsoleLogs] = await Promise.all([
      typeof s.usedWxStubs === 'function' ? s.usedWxStubs().catch(() => []) : Promise.resolve([]),
      typeof s.usedBuiltInStubs === 'function' ? s.usedBuiltInStubs().catch(() => []) : Promise.resolve([]),
      readSessionConsoleLogs(s)
    ]);
    const consoleErrorCount = allConsoleLogs.filter((l) => l.level === 'error').length;
    const routingMeta = s.__routingMeta || null;
    const handoff = buildRouteHandoffForMcp({
      artifactRoot: entry.artifactRoot,
      route: routeInfo.route,
      providerName: entry.providerName,
      evidenceLevel: routingMeta?.evidenceLevel || entry.provider.evidenceLevel,
      riskProfile: entry.riskProfile || null,
      routeRiskProfile: entry.routeRiskProfile || null,
      wxApiStubsUsed,
      builtInStubHits,
      routingMeta
    });

    const likelyBlankScreen = sem.stats.emittedNodes <= 2 && sem.stats.interactiveRefs === 0;
    const findings = [];
    if (consoleErrorCount > 0) {
      const latestErr = [...allConsoleLogs].reverse().find((l) => l.level === 'error');
      findings.push({
        severity: 'HIGH',
        category: 'CONSOLE_ERRORS',
        summary: `${consoleErrorCount} console.error call(s) recorded (latest: ${latestErr?.text || ''}).`,
        nextAction: 'Inspect consoleLogs for stack/context and fix the runtime error before continuing.'
      });
    }
    if (handoff.activeRouteRequiresHandoff) {
      findings.push({
        severity: 'MEDIUM',
        category: 'HANDOFF_REQUIRED',
        summary: `Active route ${routeInfo.route} uses out-of-scope native/Skyline capabilities (${handoff.activeRouteItems.filter((h) => h.severity === 'required').flatMap((h) => h.reasons).join(', ')}).`,
        nextAction: `Do not work around Skyline/strict-native behavior in headless; hand off to official-ide / real device (${handoff.activeRouteItems.find((h) => h.severity === 'required')?.suggestedCommand || ''}).`
      });
    }
    if (missingMocks.totalUnmatchedEndpoints > 0) {
      findings.push({
        severity: 'HIGH',
        category: 'UNMATCHED_NETWORK_REQUESTS',
        summary: `${missingMocks.totalUnmatchedEndpoints} endpoint(s) (${missingMocks.totalUnmatchedCalls} call(s)) had no matching mock rule.`,
        nextAction: 'Pass suggestedMocks into mp_launch(mocks) or mp_mock(requestMocks) so page startup requests resolve.'
      });
    }
    if (missingWxApis.size > 0) {
      findings.push({
        severity: 'HIGH',
        category: 'MISSING_WX_API',
        summary: `Runtime called unsupported API(s): ${[...missingWxApis].join(', ')}.`,
        nextAction: 'Provide temporary stubs via mp_launch(wxApiMocks) or add built-in defaults in fidelity-shims.mjs.'
      });
    }
    const runtimeRejections = entry.unhandledRejections.filter((r) => (r.kind || classifyRejectionKind(r.message)) !== 'mock-miss');
    if (runtimeRejections.length > 0) {
      findings.push({
        severity: 'HIGH',
        category: 'UNHANDLED_REJECTIONS',
        summary: `${runtimeRejections.length} unhandled Promise rejection(s) observed (latest: ${runtimeRejections[runtimeRejections.length - 1].message}).`,
        nextAction: 'Inspect error details and fix underlying async logic or missing mocks.'
      });
    }
    if (likelyBlankScreen) {
      findings.push({
        severity: 'MEDIUM',
        category: 'BLANK_OR_MINIMAL_SCREEN',
        summary: `Page rendered only ${sem.stats.emittedNodes} semantic node(s) and 0 interactive refs (rawWxmlChars=${sem.stats.rawWxmlChars}).`,
        nextAction: 'Wait for async initialization (mp_act wait / initialSettleMs) or check unmatched startup mocks above.'
      });
    }
    if (unmountedComponents.length > 0) {
      findings.push({
        severity: 'INFO',
        category: 'UNMOUNTED_DECLARED_COMPONENTS',
        summary: `${unmountedComponents.length} declared component(s) are not currently mounted: ${unmountedComponents.slice(0, 12).join(', ')}.`,
        nextAction: 'Normal if conditionally rendered behind wx:if; otherwise verify startup data/mocks.'
      });
    }

    return textResult({
      sessionId: entry.sessionId,
      route: routeInfo.route,
      query: redactSensitiveData(routeInfo.query || {}),
      healthy: findings.every((f) => f.severity !== 'HIGH') && !likelyBlankScreen,
      likelyBlankScreen,
      snapshotStats: sem.stats,
      findings,
      handoff,
      unmatchedRequests: missingMocks,
      missingWxApis: [...missingWxApis],
      mountedComponents,
      unmountedComponents,
      diagnosticsCount: diagnostics.length,
      recentDiagnostics: redactSensitiveData(diagnostics.slice(-10), 0, { maxDepth: 8, maxStringLength: 1000 }),
      consoleLogs: allConsoleLogs.slice(-30),
      consoleErrorCount,
      unhandledRejections: summarizeRejectionsForMcp(entry.unhandledRejections, { maxGroups: 10 }),
      unhandledRejectionsTotal: entry.unhandledRejections.length,
      cleanupWarnings: entry.cleanupWarnings
    });
  }

  async function handleExportContract(args, lockedEntry = null) {
    const entry = lockedEntry || requireSession(args.sessionId);
    const routeInfo = await entry.session.routeInfo();
    const rendered = entry.session.session.renderCurrentPage();
    const sem = buildSemanticSnapshot(rendered, { route: routeInfo.route, query: routeInfo.query, maxNodes: 80 });
    const logs = await entry.session.requestLog();

    const steps = [...entry.recordedSteps];
    if (args.includeDefaultAssertions !== false) {
      const routeAssertStep = {
        op: 'routeAssert',
        expectedRoute: routeInfo.route,
        expectedDepth: routeInfo.stackDepth,
        ...(routeInfo.query && Object.keys(routeInfo.query).length > 0
          ? { expectedQueryContains: routeInfo.query }
          : {})
      };
      steps.push(routeAssertStep);

      // Extract up to 2 representative visible text snippets from current snapshot (excluding attr values like id="...")
      const textSamples = [];
      for (const line of sem.tree.split('\n')) {
        if (line.startsWith('- page ')) continue;
        const withoutAttrs = line.replace(/\b(?:id|placeholder|value|src|scope)="[^"]*"/g, '');
        const m = /"([^"]{2,40})"/.exec(withoutAttrs);
        if (m && !textSamples.includes(m[1])) {
          textSamples.push(m[1]);
          if (textSamples.length >= 2) break;
        }
      }
      for (const txt of textSamples) {
        steps.push({ op: 'text', expected: txt });
      }

      const firstMatched = logs.find((l) => l.matched !== false && l.url);
      if (firstMatched) {
        try {
          const u = new URL(firstMatched.url);
          if (u.pathname && u.pathname !== '/') {
            steps.push({ op: 'requestAssert', urlIncludes: u.pathname, minCount: 1 });
          }
        } catch {
          // ignore
        }
      }
    }

    const caseId = args.caseId || 'TC-MCP-01';
    const ac = args.ac || 'AC-MCP-01';
    const contract = validateContract({
      schemaVersion: 2,
      name: args.name || `mcp-exported-${entry.sessionId}`,
      requirements: [ac],
      cases: [
        {
          id: caseId,
          ac,
          route: entry.initialRoute,
          ...(args.title ? { title: args.title } : {}),
          ...(args.summary ? { summary: args.summary } : {}),
          ...(entry.initialStorage ? { storage: entry.initialStorage } : {}),
          ...(entry.recordedMocks.length || entry.recordedWxApiMocks
            ? {
                mocks: {
                  ...(entry.recordedMocks.length ? { request: entry.recordedMocks } : {}),
                  ...(entry.recordedWxApiMocks ? { wxApi: entry.recordedWxApiMocks } : {})
                }
              }
            : {}),
          steps
        }
      ]
    });

    const format = args.format === 'sdk' ? 'sdk' : 'json';
    const renderedContent = format === 'sdk' ? renderExportedSdk(contract) : stableJson(contract);
    let writtenPath = null;
    if (args.outPath) {
      writtenPath = path.resolve(args.outPath);
      await fs.mkdir(path.dirname(writtenPath), { recursive: true });
      await fs.writeFile(writtenPath, renderedContent);
    }

    return textResult({
      ok: true,
      sessionId: entry.sessionId,
      format,
      stepsCount: steps.length,
      mocksCount: entry.recordedMocks.length,
      ...(writtenPath ? { writtenPath } : {}),
      ...(format === 'sdk' ? { sdkCode: renderedContent } : { contract })
    });
  }

  async function handleClose(args = {}) {
    if (args.all) {
      const closed = await sessionManager.closeAllSessions({ releasePool: Boolean(args.releasePool) });
      return textResult({ ok: true, closed, poolReleased: Boolean(args.releasePool) });
    }
    if (!args.sessionId) throw new Error('mp_close requires "sessionId" or "all: true"');
    const closedId = await sessionManager.closeSession(args.sessionId);
    const poolReleased = Boolean(args.releasePool && sessions.size === 0);
    if (poolReleased) {
      await releaseAllWarmProviders();
    }
    return textResult({ ok: true, closed: [closedId], poolReleased });
  }

  const LOCKED_SESSION_HANDLERS = {
    mp_reload: handleReload,
    mp_snapshot: handleSnapshot,
    mp_act: handleAct,
    mp_inspect_state: handleInspectState,
    mp_network: handleNetwork,
    mp_screenshot: handleScreenshot,
    mp_ux_audit: handleUxAudit,
    mp_mock: handleMock,
    mp_diagnose: handleDiagnose,
    mp_export_contract: handleExportContract
  };

  async function callTool(name, rawArgs = {}) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    try {
      assertKnownToolArgs(name, args);
      const lockedHandler = LOCKED_SESSION_HANDLERS[name];
      if (lockedHandler) {
        return await withSessionLock(args.sessionId, (entry) => lockedHandler(args, entry));
      }
      switch (name) {
        case 'mp_launch':
          return await handleLaunch(args);
        case 'mp_verify_gate':
          return await handleVerifyGate(args);
        case 'mp_inspect_artifact':
          return await handleInspectArtifact(args);
        case 'mp_close':
          return await handleClose(args);
        default:
          return textResult({ error: `unknown tool: ${name}` }, true);
      }
    } catch (err) {
      return textResult(
        {
          error: String(err?.message || err),
          code: err?.code ?? null,
          ...(err?.actionability ? { actionability: err.actionability } : {})
        },
        true
      );
    }
  }

  async function closeAll() {
    process.off('unhandledRejection', onUnhandledRejection);
    await sessionManager.disposeAll();
  }

  return {
    toolDefinitions: MCP_TOOL_DEFINITIONS,
    callTool,
    closeAll,
    getStats: () => sessionManager.getStats()
  };
}
