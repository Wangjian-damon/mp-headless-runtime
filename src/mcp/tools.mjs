import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createHeadlessLogicProvider } from '../providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../providers/browser-visual.mjs';
import { runContract } from '../core/runner.mjs';
import { evaluateGate } from '../core/gate.mjs';
import { generateHtmlReport } from '../core/html-report.mjs';
import { generateJUnitXml, generatePrSummary } from '../core/ci-export.mjs';
import { analyzeArtifactRisk, scanArtifactWxApiGaps } from '../core/risk-router.mjs';
import { prepareArtifactForSimulator, resolveMiniprogramRootReadOnly } from '../core/artifact-resolver.mjs';
import { launchWithFidelity } from '../core/fidelity-shims.mjs';
import { getRuntimeMetadata } from '../core/runtime-meta.mjs';
import { stableJson, serializeDiagnosticValue } from '../core/evidence.mjs';
import { redactNetworkLogs, redactSensitiveData, redactString, sanitizeStateForTrace } from '../core/redaction.mjs';
import { buildMissingMockSuggestions } from '../core/network-mocks.mjs';
import { validateContract } from '../core/contract.mjs';
import { buildAiRunSummary } from '../core/ai-summary.mjs';
import { buildSemanticSnapshot, diffSemanticSnapshots } from './snapshot.mjs';
import { MCP_TOOL_DEFINITIONS } from './tool-schemas.mjs';
import { createMcpSessionManager } from './session-manager.mjs';

export { MCP_TOOL_DEFINITIONS };

function textResult(payload, isError = false) {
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

function getProviderInstance(name = 'headless-logic') {
  if (name === 'browser-visual') return createBrowserVisualProvider();
  if (name === 'headless-logic') return createHeadlessLogicProvider();
  throw new Error(`unsupported provider "${name}" (expected headless-logic | browser-visual)`);
}

function collectComponentIds(coreSession) {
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

export function createMcpToolset(options = {}) {
  const activeSessionStorage = new AsyncLocalStorage();
  const sessionManager = createMcpSessionManager({
    getProviderInstance,
    analyzeArtifactRisk,
    activeSessionStorage,
    ...options
  });
  const { sessions, acquireWarmProvider, releaseAllWarmProviders, requireSession } = sessionManager;

  const onUnhandledRejection = (reason) => {
    const entry = activeSessionStorage.getStore();
    if (!entry) return;
    const serialized = redactSensitiveData(serializeDiagnosticValue(reason), 0, { maxDepth: 8, maxStringLength: 1000 });
    const message = redactString(
      typeof serialized === 'object' && serialized !== null && serialized.message
        ? `${serialized.name || 'Error'}: ${serialized.message}`
        : String(reason?.message || reason)
    );
    if (entry.inTeardown) {
      entry.cleanupWarnings.push({ at: new Date().toISOString(), message, detail: serialized });
      return;
    }
    entry.unhandledRejections.push({ at: new Date().toISOString(), message, detail: serialized });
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
    const routeInfo = await entry.session.routeInfo();
    const rendered = entry.session.session.renderCurrentPage();
    const sem = buildSemanticSnapshot(rendered, {
      route: routeInfo.route,
      query: routeInfo.query,
      maxNodes: opts.maxNodes ?? 250,
      includeStaticText: opts.includeStaticText ?? true,
      withinNodeId
    });
    entry.lastRefMap = sem.refMap;
    if (!withinNodeId) {
      entry.lastSnapshotTree = sem.tree;
    }
    return { routeInfo, rendered, sem };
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
        selector: `[data-sim-node="${refInfo.nodeId}"]`,
        timeoutMs: args.timeoutMs ?? 2000,
        force: Boolean(args.force)
      };
    }
    const loc = {};
    for (const k of ['selector', 'id', 'text', 'className', 'placeholder', 'dataKey', 'role', 'name', 'nth', 'within', 'timeoutMs', 'force']) {
      if (args[k] !== undefined) loc[k] = args[k];
    }
    return loc;
  }

  async function handleLaunch(args) {
    if (!args?.artifact) throw new Error('mp_launch requires "artifact"');
    const providerName = args.provider || 'headless-logic';
    const artifactRoot = path.resolve(args.artifact);
    let initialRoute = args.route;
    if (!initialRoute) {
      const resolved = await resolveMiniprogramRootReadOnly(artifactRoot);
      const appJson = JSON.parse(await fs.readFile(path.join(resolved.miniprogramRoot, 'app.json'), 'utf8'));
      const entryPage = appJson.entryPagePath || appJson.pages?.[0] || 'pages/index/index';
      initialRoute = `/${String(entryPage).replace(/^\/+/, '')}`;
    }

    const evictedSessionIds = await sessionManager.ensureSessionCapacity();

    const skipRiskScan = Boolean(args.skipRiskScan);
    const skipInitialSnapshot = Boolean(args.skipInitialSnapshot);
    const [{ provider, riskProfile, warmPoolHit }, runtimeMeta] = await Promise.all([
      acquireWarmProvider(providerName, artifactRoot, { skipRiskScan }),
      getRuntimeMetadata()
    ]);
    const sessionId = `mp_${randomUUID().slice(0, 8)}`;
    const initialMocks = Array.isArray(args.mocks) ? args.mocks : [];
    const initialStorage = args.storage && typeof args.storage === 'object' ? { ...args.storage } : null;
    const entry = {
      sessionId,
      artifactRoot,
      providerName,
      provider,
      initialRoute,
      initialStorage,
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
      bootMode: args.bootMode || (args.route ? 'direct' : 'entry-navigate'),
      ...(typeof args.initialSettleMs === 'number' ? { initialSettleMs: args.initialSettleMs } : {}),
      storage: initialStorage || undefined,
      mocks: {
        request: initialMocks,
        ...(entry.recordedWxApiMocks ? { wxApi: entry.recordedWxApiMocks } : {})
      },
      ...(args.systemInfo && typeof args.systemInfo === 'object' ? { systemInfo: args.systemInfo } : {})
    };

    await activeSessionStorage.run(entry, async () => {
      entry.session = await provider.open(artifactRoot, testCase, {
        networkMode: args.networkMode || 'mock',
        allowHosts: Array.isArray(args.allowHosts) ? args.allowHosts : [],
        lazySync: true
      });
    });

    sessionManager.registerSession(sessionId, entry);
    let routeInfo;
    let sem = null;
    if (skipInitialSnapshot) {
      routeInfo = await entry.session.routeInfo();
    } else {
      ({ routeInfo, sem } = await captureSessionSnapshot(entry));
    }
    const netLogs = await entry.session.requestLog();

    return textResult({
      sessionId,
      provider: providerName,
      evidenceLevel: provider.evidenceLevel,
      warmPoolHit,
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
      ...(sem
        ? { snapshot: sem.tree, snapshotStats: sem.stats }
        : { snapshot: null, snapshotSkipped: true }),
      networkRequestCount: netLogs.length,
      unhandledRejections: entry.unhandledRejections
    });
  }

  async function handleSnapshot(args) {
    const entry = requireSession(args.sessionId);
    const { routeInfo, rendered, sem } = await captureSessionSnapshot(entry, {
      withinRef: args.withinRef || null,
      maxNodes: args.maxNodes,
      includeStaticText: args.includeStaticText
    });
    const toast = await entry.session.toastInfo();
    const navTitle = await entry.session.navTitle();
    return textResult({
      sessionId: entry.sessionId,
      route: routeInfo.route,
      query: routeInfo.query,
      stackDepth: routeInfo.stackDepth,
      navTitle,
      toast,
      snapshot: sem.tree,
      stats: sem.stats,
      ...(args.includeRawWxml ? { rawWxml: (rendered.wxml || '').slice(0, 16384) } : {})
    });
  }

  async function handleAct(args) {
    const entry = requireSession(args.sessionId);
    const action = args.action;
    const prevNetCount = (await entry.session.requestLog()).length;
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
    if (effectiveSnapshotMode === 'none') {
      routeInfo = await entry.session.routeInfo();
    } else {
      ({ routeInfo, sem } = await captureSessionSnapshot(entry));
      if (effectiveSnapshotMode === 'diff') {
        snapshotDiff = diffSemanticSnapshots(prevSnapshotTree, sem.tree);
      }
    }
    const allLogs = await entry.session.requestLog();
    const newRequests = redactNetworkLogs(allLogs.slice(prevNetCount));
    const newRejections = entry.unhandledRejections.slice(prevRejCount);
    const toast = await entry.session.toastInfo();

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
      newUnhandledRejections: newRejections
    });
  }

  async function handleInspectState(args) {
    const entry = requireSession(args.sessionId);
    const s = entry.session;
    const routeInfo = await s.routeInfo();
    const safeRouteInfo = routeInfo ? { ...routeInfo, query: redactSensitiveData(routeInfo.query || {}) } : routeInfo;
    const pageData = typeof s.pageDataSnapshot === 'function' ? await s.pageDataSnapshot() : null;
    const storage = sanitizeStateForTrace(await s.storageSnapshot());
    const toast = await s.toastInfo();
    const modals = await s.modalLogs();
    const navTitle = await s.navTitle();
    const diagnostics = redactSensitiveData(await s.diagnostics(), 0, { maxDepth: 8, maxStringLength: 1000 });
    const components = collectComponentIds(s.session);
    const rawWxml = args.includeRawWxml ? redactString((await s.lastWxml()).slice(0, 16384)) : undefined;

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
      unhandledRejections: entry.unhandledRejections,
      ...(rawWxml !== undefined ? { rawWxml } : {})
    });
  }

  async function handleNetwork(args) {
    const entry = requireSession(args.sessionId);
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

  async function handleScreenshot(args) {
    const entry = requireSession(args.sessionId);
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
    const outPath = args.outPath
      ? path.resolve(args.outPath)
      : path.join(os.tmpdir(), `mp-mcp-${entry.sessionId}-${Date.now()}.png`);
    const meta = await entry.session.screenshot(outPath);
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

  async function handleUxAudit(args) {
    const entry = requireSession(args.sessionId);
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
      nextActions.push(`Fix ${errIssues.length} error-level UX issue(s), starting with ${errIssues[0].rule} on ${errIssues[0].selector || routeInfo.route || 'page'}.`);
    }
    if (perfIssues.length > 0) {
      nextActions.push(`Optimize ${perfIssues.length} performance issue(s) (${[...new Set(perfIssues.map((p) => p.rule))].join(', ')}).`);
    }
    if (nextActions.length === 0 && (safeAudit.warningCount || 0) > 0) {
      nextActions.push(`Review ${safeAudit.warningCount} warning-level UX suggestion(s) to improve UX score (${safeAudit.score}/100).`);
    } else if (nextActions.length === 0) {
      nextActions.push('Page passes all Mini Program UX & performance audit checks cleanly.');
    }

    const payload = {
      sessionId: entry.sessionId,
      route: routeInfo.route || null,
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

    const content = [{ type: 'text', text: JSON.stringify(payload, null, 2) }];
    if (args.includeScreenshot) {
      const shotPath = path.join(os.tmpdir(), `mp-mcp-ux-${entry.sessionId}-${Date.now()}.png`);
      await entry.session.screenshot(shotPath);
      const buf = await fs.readFile(shotPath);
      content.push({
        type: 'image',
        data: buf.toString('base64'),
        mimeType: 'image/png'
      });
    }
    return { content };
  }

  async function handleMock(args) {
    const entry = requireSession(args.sessionId);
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
    if (!contract) throw new Error('mp_verify_gate requires either "contractPath" or inline "contract"');

    const providerName = args.provider || 'headless-logic';
    const provider = getProviderInstance(providerName);
    const outDir = args.outDir ? path.resolve(args.outDir) : await fs.mkdtemp(path.join(os.tmpdir(), 'mp-mcp-gate-'));

    const res = await runContract({
      artifact: path.resolve(args.artifact),
      contract,
      outDir,
      provider,
      concurrency: args.concurrency ?? 1,
      retries: args.retries ?? 0,
      caseTimeoutMs: args.caseTimeoutMs ?? 0,
      trace: args.trace ?? (providerName === 'browser-visual' ? 'retain-on-failure' : 'off'),
      acFilter: Array.isArray(args.ac) && args.ac.length ? args.ac : null,
      caseFilter: Array.isArray(args.cases) && args.cases.length ? args.cases : null,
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
      failures,
      aiSummary
    });
  }

  async function handleInspectArtifact(args) {
    if (!args?.artifact) throw new Error('mp_inspect_artifact requires "artifact"');
    const artifactRoot = path.resolve(args.artifact);
    const prepared = await prepareArtifactForSimulator(artifactRoot);
    let handle = null;
    try {
      const appJson = JSON.parse(await fs.readFile(path.join(prepared.miniprogramRoot, 'app.json'), 'utf8'));
      const pages = Array.isArray(appJson.pages) ? appJson.pages : [];
      const subpackages = (appJson.subpackages || appJson.subPackages || []).map((sp) => ({
        root: sp.root,
        pages: sp.pages || []
      }));
      const targetRoute = args.route || (pages[0] ? `/${pages[0].replace(/^\/+/, '')}` : '/pages/index/index');
      const riskProfile = await analyzeArtifactRisk(artifactRoot);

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

      return textResult({
        artifact: artifactRoot,
        miniprogramRoot: prepared.miniprogramRoot,
        pages: pages.map((p) => `/${p.replace(/^\/+/, '')}`),
        subpackages,
        inspectedRoute: targetRoute,
        riskProfile,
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

  async function handleDiagnose(args) {
    const entry = requireSession(args.sessionId);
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
          const cfg = JSON.parse(await fs.readFile(path.join(mpRoot, rel), 'utf8'));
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

    const likelyBlankScreen = sem.stats.emittedNodes <= 2 && sem.stats.interactiveRefs === 0;
    const findings = [];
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
    if (entry.unhandledRejections.length > 0) {
      findings.push({
        severity: 'HIGH',
        category: 'UNHANDLED_REJECTIONS',
        summary: `${entry.unhandledRejections.length} unhandled Promise rejection(s) observed (latest: ${entry.unhandledRejections[entry.unhandledRejections.length - 1].message}).`,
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
      unmatchedRequests: missingMocks,
      missingWxApis: [...missingWxApis],
      mountedComponents,
      unmountedComponents,
      diagnosticsCount: diagnostics.length,
      recentDiagnostics: redactSensitiveData(diagnostics.slice(-10), 0, { maxDepth: 8, maxStringLength: 1000 }),
      unhandledRejections: entry.unhandledRejections,
      cleanupWarnings: entry.cleanupWarnings
    });
  }

  function renderExportedSdk(contract) {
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

  async function handleExportContract(args) {
    const entry = requireSession(args.sessionId);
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

  async function callTool(name, rawArgs = {}) {
    const args = rawArgs && typeof rawArgs === 'object' ? rawArgs : {};
    try {
      switch (name) {
        case 'mp_launch':
          return await handleLaunch(args);
        case 'mp_snapshot':
          return await handleSnapshot(args);
        case 'mp_act':
          return await handleAct(args);
        case 'mp_inspect_state':
          return await handleInspectState(args);
        case 'mp_network':
          return await handleNetwork(args);
        case 'mp_screenshot':
          return await handleScreenshot(args);
        case 'mp_ux_audit':
          return await handleUxAudit(args);
        case 'mp_mock':
          return await handleMock(args);
        case 'mp_verify_gate':
          return await handleVerifyGate(args);
        case 'mp_inspect_artifact':
          return await handleInspectArtifact(args);
        case 'mp_diagnose':
          return await handleDiagnose(args);
        case 'mp_export_contract':
          return await handleExportContract(args);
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
