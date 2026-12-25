import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { AsyncLocalStorage } from 'node:async_hooks';
import { digestTree, sha256, stableJson, toCsv, serializeDiagnosticValue } from './evidence.mjs';
import { validateContract, resolveContractDefaults, requiredCapabilityForOp, analyzeContractCapabilities } from './contract.mjs';
import { normalizeTraceMode, parseShardSpec } from './config.mjs';
import {
  analyzeArtifactRisk,
  analyzeArtifactRiskByRoute,
  matchesRoutePattern
} from './risk-router.mjs';
import { buildHandoffManifest } from './handoff.mjs';
import { buildRecordedMocksFixture, buildMissingMockSuggestions, loadReplayMocks } from './network-mocks.mjs';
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
import { runTasksInWorkerPool } from './worker-pool.mjs';
import { computeStateDiff } from './ux-audit.mjs';
import {
  startCpuProfiler,
  recordRouteTransitionIfChanged,
  finalizeCaseObservability,
  finalizeRunObservability
} from './observability.mjs';
import {
  handleRunnerUnhandledRejection,
  prepareRedactedEvidence,
  resolveEffectiveRouteFilter,
  summarizeRunMockMissRejections,
  summarizeRunUx,
  interpolateVars,
  normalizeExpectedFail,
  isExpectedFailExpired,
  writeSealedEvidenceBundle
} from './runner/shared-matchers.mjs';
import { executeContractStep } from './runner/contract-step-executor.mjs';

function recordCleanupWarning(caseResult, tc, effectiveContract, iteration, recordEvent, warning) {
  if (!caseResult.cleanupWarning) {
    caseResult.cleanupWarning = warning;
  } else {
    if (!Array.isArray(caseResult.cleanupWarning.additional)) {
      caseResult.cleanupWarning.additional = [];
    }
    caseResult.cleanupWarning.additional.push(warning);
  }
  recordEvent({
    caseId: tc.id,
    iteration,
    kind: 'cleanupWarning',
    source: warning.source || 'close',
    previousStatus: caseResult.status,
    message: warning.message,
    stack: warning.stack ?? null
  });
  // Never overwrite an existing FAIL / BLOCKED / UNSUPPORTED assertion verdict
  // with a teardown error (e.g. mini-program onUnload/detached throwing or pending navigateTo
  // canceling during session.close()). Only escalate to ERROR when caller explicitly opts into strictCleanup.
  if ((tc.strictCleanup || effectiveContract.strictCleanup) && caseResult.status === 'PASS') {
    caseResult.status = 'ERROR';
    if (!caseResult.errorMessage) {
      caseResult.errorMessage = `CLEANUP_ERROR: ${warning.message}`;
    }
  }
}

export function filterContractCases(
  contract,
  { acFilter = null, caseFilter = null, routeFilter = null, shard = null } = {}
) {
  const acSet = acFilter && acFilter.length ? new Set(acFilter) : null;
  const caseSet = caseFilter && caseFilter.length ? new Set(caseFilter) : null;
  const routePatterns = Array.isArray(routeFilter)
    ? routeFilter.filter(Boolean)
    : typeof routeFilter === 'string' && routeFilter.trim()
    ? [routeFilter.trim()]
    : null;
  const hasRouteFilter = Boolean(routePatterns && routePatterns.length > 0);
  const parsedShard = parseShardSpec(shard);
  if (!acSet && !caseSet && !hasRouteFilter && !parsedShard) {
    return { effectiveContract: contract, filtered: false, filterSummary: null, shardInfo: null };
  }
  let cases = contract.cases.filter((tc) => {
    if (acSet && !acSet.has(tc.ac)) return false;
    if (caseSet && !caseSet.has(tc.id)) return false;
    if (hasRouteFilter && !matchesRoutePattern(tc.route, routePatterns)) return false;
    return true;
  });
  const preShardTotal = cases.length;
  let shardInfo = null;
  if (parsedShard) {
    // Deterministic round-robin sharding keeps heavy/light cases balanced across workers
    cases = cases.filter((_tc, idx) => idx % parsedShard.total === parsedShard.index - 1);
    shardInfo = {
      index: parsedShard.index,
      total: parsedShard.total,
      selectedCases: cases.length,
      totalCases: preShardTotal,
      fullContractSha256: sha256(stableJson(contract))
    };
  }
  if (cases.length === 0) {
    throw new Error(
      `case selection matched 0 cases (ac=${acFilter?.join(',') || ''}, case=${caseFilter?.join(',') || ''}, route=${routePatterns?.join(',') || ''}, shard=${parsedShard ? `${parsedShard.index}/${parsedShard.total}` : ''})`
    );
  }
  const requirements = [...new Set(cases.map((c) => c.ac))];
  const filtered = Boolean(acSet || caseSet || hasRouteFilter);
  return {
    effectiveContract: { ...contract, requirements, cases },
    filtered,
    filterSummary: filtered
      ? {
          acFilter: acFilter || [],
          caseFilter: caseFilter || [],
          routeFilter: routePatterns || [],
          selectedCases: cases.length,
          totalCases: contract.cases.length
        }
      : null,
    shardInfo
  };
}

function hasNonSerializableMockRules(rules = []) {
  if (!Array.isArray(rules)) return false;
  return rules.some(
    (r) => r && (r.url instanceof RegExp || typeof r.response === 'function')
  );
}

function canRunInWorkerPool(provider, effectiveContract, runtimeOptions, requestCodec, configPath) {
  if (!provider?._workerSpec) return false;
  if (requestCodec && !configPath) return false;
  if (hasNonSerializableMockRules(runtimeOptions?.replayMocks)) return false;
  if (hasNonSerializableMockRules(effectiveContract?.mocks?.request)) return false;
  for (const tc of effectiveContract?.cases || []) {
    if (hasNonSerializableMockRules(tc?.mocks?.request)) return false;
  }
  return true;
}

/**
 * Reusable case-task executor shared by both in-process runs and multi-core child-process workers.
 */
export function createTaskExecutor({
  root,
  dir,
  runId,
  provider,
  caps,
  effectiveContract,
  runtimeOptions,
  traceMode,
  retries = 0,
  caseTimeoutMs = 0,
  globalTimeoutMs = 0,
  globalDeadline = Infinity,
  maxFailures = 0,
  expectedRuntimeNonce = null,
  strictMocks = false,
  updateBaselines = false,
  updateSnapshots = undefined,
  requestCodec = null,
  uxAudit = false
}) {
  const globalEvents = [];
  let totalLoadMs = 0;
  let totalInteractionMs = 0;
  let totalScreenshotMs = 0;
  let nonPassingCount = 0;

  // P0-1 + v0.11 parallel attribution: AsyncLocalStorage binds unhandled Promise rejections
  // raised inside mini-program async code to the exact owning case even under concurrency > 1.
  const caseCtxStorage = new AsyncLocalStorage();
  const onUnhandledRejection = (reason) => {
    const activeCaseCtx = caseCtxStorage.getStore();
    handleRunnerUnhandledRejection({
      reason,
      ctx: activeCaseCtx ? { ...activeCaseCtx, treatAllTeardownAsWarning: true } : null,
      globalEvents,
      onTeardownWarning: (ctx, { message, stack }) => {
        recordCleanupWarning(ctx.caseResult, ctx.tc, effectiveContract, ctx.iteration, ctx.recordEvent, {
          source: 'teardownRejection',
          message,
          stack
        });
      }
    });
  };

  async function executeSingleAttempt({ iteration, tc, attempt, shouldTrace }) {
    const events = [];
    const assertionRows = [];
    const evidenceIndex = [];
    const runtimeIdentities = [];
    const createdTraceFiles = [];
    const createdExplicitFiles = [];
    const stepTraceFrames = [];
    const vars = {};

    const recordEvent = (obj) => {
      const e = { id: randomUUID(), at: new Date().toISOString(), ...(attempt > 0 ? { attempt } : {}), ...obj };
      events.push(e);
      return e.id;
    };

    async function captureTraceScreenshot(session, tcArg, iterArg, stepIdx, tag) {
      if (!shouldTrace || !caps.screenshot) return null;
      try {
        const t0 = performance.now();
        const attemptSuffix = attempt > 0 ? `-a${attempt}` : '';
        const shotName = `trace-${tcArg.id}-iter${iterArg}${attemptSuffix}-step${stepIdx}-${tag}.png`;
        const shotRel = path.join('screenshots', shotName);
        const shotAbs = path.join(dir, shotRel);
        const meta = await session.screenshot(shotAbs);
        totalScreenshotMs += performance.now() - t0;
        const shotHash = sha256(await fs.readFile(shotAbs));
        const eid = recordEvent({
          caseId: tcArg.id,
          iteration: iterArg,
          step: stepIdx,
          kind: 'traceScreenshot',
          tag,
          path: shotRel,
          sha256: shotHash,
          viewport: meta.viewport,
          deviceScaleFactor: meta.deviceScaleFactor
        });
        evidenceIndex.push({ evidenceId: eid, type: 'screenshot', kind: 'trace', path: shotRel, sha256: shotHash });
        createdTraceFiles.push(shotRel);
        return { evidenceId: eid, path: shotRel, sha256: shotHash, tag };
      } catch {
        return null;
      }
    }

    let prevFrameData = null;
    let prevFrameShot = null;

    async function captureStepTraceFrame(session, stepIdx, stepRecord, prevNetCount) {
      if (!shouldTrace || !session) return;
      let wxml = null;
      let pageData = null;
      let netDelta = [];
      try {
        if (typeof session.lastWxml === 'function') {
          const rawWxml = await session.lastWxml();
          wxml = rawWxml ? redactString(rawWxml.slice(0, 65536)) : null;
        }
      } catch {
        // ignore
      }
      try {
        if (typeof session.pageDataSnapshot === 'function') {
          pageData = await session.pageDataSnapshot();
        }
      } catch {
        // ignore
      }
      try {
        if (typeof session.requestLog === 'function') {
          const allLogs = await session.requestLog();
          netDelta = redactNetworkLogs(allLogs.slice(prevNetCount));
        }
      } catch {
        // ignore
      }
      const safePageData = pageData ? sanitizeStateForTrace(pageData) : null;
      const curDataObj = safePageData?.data || null;
      const stateDiff = prevFrameData && curDataObj ? computeStateDiff(prevFrameData, curDataObj) : [];
      if (curDataObj) prevFrameData = curDataObj;
      const beforeScreenshot = stepRecord.beforeScreenshot ?? prevFrameShot ?? null;
      const afterShot = stepRecord.screenshot?.path ?? null;
      if (afterShot) prevFrameShot = afterShot;
      stepTraceFrames.push({
        step: stepIdx,
        op: stepRecord.op,
        target: stepRecord.target,
        status: stepRecord.status,
        durationMs: stepRecord.durationMs,
        beforeScreenshot,
        screenshot: afterShot,
        actionPoint: stepRecord.detail?.point ?? null,
        actionRect: stepRecord.detail?.rect ?? null,
        stateDiff,
        wxml,
        pageData: safePageData,
        networkDelta: netDelta
      });
    }

    let session = null;
    let rawNetworkLogs = [];
    let rawSetDataLog = [];
    const caseSecretValues = new Set();
    collectSensitiveValues(tc.route, caseSecretValues);
    collectSensitiveValues(tc.mocks, caseSecretValues);
    collectSensitiveValues(tc.storage, caseSecretValues);
    collectSensitiveValues(runtimeOptions?.replayMocks, caseSecretValues);
    const interactionMetrics = [];
    const caseResult = {
      caseId: tc.id,
      ac: tc.ac,
      route: tc.route,
      routeTransitions: [],
      iteration,
      attempt,
      retryCount: attempt,
      flaky: false,
      expectedFail: null,
      status: 'PASS',
      evidenceLevel: provider.evidenceLevel,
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
    const caseStartAt = Date.now();
    const caseStart = performance.now();
    const effectiveTimeoutMs = typeof tc.timeoutMs === 'number' && tc.timeoutMs > 0 ? tc.timeoutMs : caseTimeoutMs;

    const runBody = async () => {
      let timerHandle = null;
      let timedOut = false;
      const withTimeout = (promise) => {
        if (!effectiveTimeoutMs || effectiveTimeoutMs <= 0) return promise;
        return new Promise((resolve, reject) => {
          timerHandle = setTimeout(() => {
            timedOut = true;
            reject(
              Object.assign(new Error(`CASE_TIMEOUT: case ${tc.id} exceeded ${effectiveTimeoutMs}ms`), {
                code: 'CASE_TIMEOUT'
              })
            );
          }, effectiveTimeoutMs);
          promise.then(
            (val) => {
              clearTimeout(timerHandle);
              resolve(val);
            },
            (err) => {
              clearTimeout(timerHandle);
              reject(err);
            }
          );
        });
      };

      const executeStepsBody = async () => {
        const loadStart = performance.now();
        session = await provider.open(root, tc, runtimeOptions);
        totalLoadMs += performance.now() - loadStart;
        if (session?.__routingMeta) {
          caseResult.routing = session.__routingMeta;
          caseResult.providerUsed = session.__routingMeta.providerUsed;
        }
        if (timedOut) return;

        const ri = await session.runtimeIdentity(7);
        if (timedOut) return;
        caseResult.runtimeIdentity = ri;
        runtimeIdentities.push({ caseId: tc.id, iteration, ...ri });

        if (expectedRuntimeNonce && ri.buildNonce !== expectedRuntimeNonce) {
          const eid = recordEvent({
            caseId: tc.id,
            iteration,
            step: -1,
            kind: 'runtimeIdentityMismatch',
            expected: expectedRuntimeNonce,
            actual: ri.buildNonce
          });
          caseResult.status = 'FAIL';
          caseResult.assertions.push({
            step: -1,
            op: 'runtimeIdentityCheck',
            evidenceId: eid,
            expected: expectedRuntimeNonce,
            actual: ri.buildNonce,
            status: 'FAIL',
            pass: false,
            evidenceLevel: provider.evidenceLevel
          });
        }

        let prevNetCount = 0;
        let lastTrackedRoute = (await session.routeInfo().catch(() => null))?.route || tc.route;
        for (const [stepIdx, rawStep] of tc.steps.entries()) {
          if (timedOut) return;
          const step = interpolateVars(rawStep, vars);
          const stepStartAt = Date.now();
          const stepStart = performance.now();
          const stepRecord = {
            index: stepIdx,
            op: step.op,
            startedAt: stepStartAt,
            target:
              step.name ||
              step.text ||
              step.className ||
              step.id ||
              step.placeholder ||
              step.selector ||
              step.key ||
              (step.urlIncludes ? redactUrl(step.urlIncludes) : '') ||
              step.expectedRoute ||
              step.check ||
              step.event ||
              (typeof step.expected === 'string' ? redactUrl(step.expected) : '') ||
              '',
            status: 'PASS',
            durationMs: 0,
            expected: null,
            actual: null,
            screenshot: null,
            detail: null
          };

          const reqCap = requiredCapabilityForOp(step.op);
          if (!caps[reqCap]) {
            const eid = recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'unsupported',
              op: step.op,
              requiredCapability: reqCap,
              provider: provider.name
            });
            caseResult.assertions.push({
              step: stepIdx,
              op: step.op,
              evidenceId: eid,
              expected: step.expected ?? step.check ?? step.op,
              actual: 'UNSUPPORTED',
              status: 'UNSUPPORTED',
              pass: false,
              evidenceLevel: provider.evidenceLevel
            });
            assertionRows.push({
              run_id: runId,
              ac_id: tc.ac,
              case_id: tc.id,
              assertion_id: `${tc.id}#${stepIdx}`,
              expected: step.expected ?? step.check ?? step.op,
              actual: 'UNSUPPORTED',
              status: 'UNSUPPORTED',
              provider: provider.name,
              runtime_identity: ri.sentinel || ri.buildNonce || 'NONE',
              evidence_id: eid,
              evidence_path: 'events.jsonl'
            });
            stepRecord.status = 'UNSUPPORTED';
            stepRecord.actual = `requires capability: ${reqCap}`;
            stepRecord.durationMs = Math.round((performance.now() - stepStart) * 100) / 100;
            caseResult.steps.push(stepRecord);
            if (caseResult.status === 'PASS') caseResult.status = 'UNSUPPORTED';
            continue;
          }

          await executeContractStep(step, {
            session,
            tc,
            iteration,
            attempt,
            stepIdx,
            stepRecord,
            ri,
            dir,
            runId,
            provider,
            caps,
            caseResult,
            assertionRows,
            evidenceIndex,
            vars,
            createdExplicitFiles,
            interactionMetrics,
            requestCodec,
            updateBaselines,
            updateSnapshots,
            shouldTrace,
            recordEvent,
            captureTraceScreenshot,
            getPrevFrameShot: () => prevFrameShot,
            setPrevFrameShot: (p) => {
              prevFrameShot = p;
            },
            addInteractionMs: (ms) => {
              totalInteractionMs += ms;
            },
            addScreenshotMs: (ms) => {
              totalScreenshotMs += ms;
            }
          });
          if (timedOut) return;
          stepRecord.durationMs = Math.round((performance.now() - stepStart) * 100) / 100;
          caseResult.steps.push(stepRecord);
          try {
            const afterRt = (await session.routeInfo())?.route;
            lastTrackedRoute = recordRouteTransitionIfChanged(
              caseResult.routeTransitions,
              lastTrackedRoute,
              afterRt,
              step.op,
              stepIdx
            );
          } catch {
            // ignore route tracking error
          }
          await captureStepTraceFrame(session, stepIdx, stepRecord, prevNetCount);
          if (timedOut) return;
          try {
            prevNetCount = (await session.requestLog()).length;
          } catch {
            // ignore
          }
        }

        if (timedOut) return;
        // Capture case-level network, storage, pageData, and diagnostics snapshots for HTML report & trace
        rawNetworkLogs = await session.requestLog();
        rawSetDataLog = typeof session.setDataTelemetry === 'function' ? await session.setDataTelemetry().catch(() => []) : [];
        const rawStorageSnap = await session.storageSnapshot();
        collectSensitiveValues(rawNetworkLogs, caseSecretValues);
        collectSensitiveValues(rawStorageSnap, caseSecretValues);
        caseResult.networkLogs = redactNetworkLogs(rawNetworkLogs);
        caseResult.storageFinal = sanitizeStateForTrace(rawStorageSnap);
        caseResult.diagnostics = redactSensitiveData(await session.diagnostics(), 0, { maxDepth: 10, maxStringLength: 2000 });
        caseResult.consoleLogs = typeof session.consoleLogs === 'function' ? redactSensitiveData(await session.consoleLogs().catch(() => []), 0, { maxDepth: 6, maxStringLength: 1000 }) : [];
        caseResult.wxApiStubsUsed = typeof session.usedWxStubs === 'function' ? await session.usedWxStubs() : [];
        caseResult.builtInStubsUsed = typeof session.usedBuiltInStubs === 'function' ? await session.usedBuiltInStubs() : [];
        caseResult.renderTelemetry = typeof session.renderTelemetry === 'function' ? await session.renderTelemetry().catch(() => null) : null;
        caseResult.deadMockRules = typeof session.deadMockRules === 'function' ? await session.deadMockRules().catch(() => []) : [];
        caseResult._sharedMockUsage = typeof session.sharedMockRuleUsage === 'function' ? await session.sharedMockRuleUsage().catch(() => []) : [];
        if (typeof session.pageDataSnapshot === 'function') {
          try {
            caseResult.pageDataFinal = sanitizeStateForTrace(await session.pageDataSnapshot());
          } catch {
            // ignore
          }
        }
        if (uxAudit && !caseResult.uxAudit && typeof session.runUxAudit === 'function') {
          try {
            caseResult.uxAudit = await session.runUxAudit({
              ...(typeof uxAudit === 'object' ? uxAudit : {}),
              interactionMetrics
            });
          } catch {
            // ignore auto UX audit errors
          }
        }
        if (typeof session.exportPlaywrightTrace === 'function') {
          try {
            const pwZipRel = path.join('traces', `pw-trace-${tc.id}-iter${iteration}.zip`);
            const saved = await session.exportPlaywrightTrace(path.join(dir, pwZipRel));
            if (saved) caseResult.playwrightTracePath = pwZipRel;
          } catch {
            // ignore
          }
        }
        if (caseResult.status !== 'PASS' && typeof session.lastWxml === 'function') {
          try {
            const wxml = await session.lastWxml();
            caseResult.lastWxmlSnippet = wxml ? redactString(wxml.slice(0, 4000)) : null;
          } catch {
            // ignore
          }
        }

        // P0-1 Strict Mock Gate: fail if any unmocked/unexpected wx.request occurred
        const useStrictMocks = Boolean(strictMocks || effectiveContract.strictMocks || tc.strictMocks);
        if (useStrictMocks) {
          const unmatched = caseResult.networkLogs.filter((l) => l.matched === false);
          if (unmatched.length > 0) {
            caseResult.status = 'FAIL';
            caseResult.errorMessage = `UNMATCHED_NETWORK_REQUEST: ${unmatched.map((u) => `${u.method} ${u.url}`).join(', ')}`;
            recordEvent({
              caseId: tc.id,
              iteration,
              kind: 'unmatchedRequest',
              unmatched: unmatched.map((u) => ({ method: u.method, url: u.url }))
            });
          }
        }
        // Allow one microtask/timer turn for any fire-and-forget async rejections to settle into activeCaseCtx
        await new Promise((r) => setTimeout(r, 15));

        // P0-1: Surface unhandled mini-program Promise rejections honestly as case ERROR (unless explicitly opted out)
        if (
          caseResult.unhandledRejections.length > 0 &&
          !tc.allowUnhandledRejections &&
          !effectiveContract.allowUnhandledRejections
        ) {
          const firstRej = caseResult.unhandledRejections[0];
          caseResult.status = 'ERROR';
          if (!caseResult.errorMessage) {
            caseResult.errorMessage = `UNHANDLED_REJECTION: ${firstRej.message}`;
          }
          if (!caseResult.errorStack && firstRej.stack) {
            caseResult.errorStack = firstRej.stack;
          }
          caseResult.steps.push({
            index: caseResult.steps.length,
            op: 'unhandledRejection',
            target: 'async-exception',
            status: 'ERROR',
            durationMs: 0,
            expected: 'no unhandled Promise rejection',
            actual: caseResult.errorMessage,
            screenshot: null,
            detail: caseResult.unhandledRejections.slice(0, 5)
          });
        }
      };

      try {
        await withTimeout(executeStepsBody());
      } catch (err) {
        const isBlocked = err && err.code === 'BLOCKED';
        const isActionabilityFail =
          err &&
          (err.code === 'ACTIONABILITY_OBSCURED' ||
            err.code === 'ELEMENT_NOT_VISIBLE' ||
            err.code === 'ELEMENT_ZERO_SIZE');
        caseResult.status = isBlocked ? 'BLOCKED' : isActionabilityFail ? 'FAIL' : 'ERROR';
        caseResult.errorMessage = redactString(String(err?.message || err));
        caseResult.errorStack =
          typeof err?.stack === 'string' ? redactString(err.stack.split('\n').slice(0, 12).join('\n')) : null;
        if (session && typeof session.lastWxml === 'function') {
          try {
            const wxml = await session.lastWxml();
            caseResult.lastWxmlSnippet = wxml ? redactString(wxml.slice(0, 4000)) : null;
          } catch {
            // ignore
          }
        }
        if (session && typeof session.pageDataSnapshot === 'function') {
          try {
            caseResult.pageDataFinal = sanitizeStateForTrace(await session.pageDataSnapshot());
          } catch {
            // ignore
          }
        }
        const failShot = session
          ? await captureTraceScreenshot(session, tc, iteration, caseResult.steps.length, 'error')
          : null;
        caseResult.steps.push({
          index: caseResult.steps.length,
          op: isActionabilityFail ? 'actionability' : err?.code === 'CASE_TIMEOUT' ? 'timeout' : 'error',
          target: err?.code || 'exception',
          status: caseResult.status,
          durationMs: 0,
          expected: 'actionable / no error',
          actual: caseResult.errorMessage,
          screenshot: failShot,
          detail: err?.actionability ?? null
        });
        recordEvent({
          caseId: tc.id,
          iteration,
          kind: isBlocked ? 'blocked' : isActionabilityFail ? 'actionabilityFail' : 'error',
          code: err?.code ?? null,
          message: caseResult.errorMessage
        });
        if (session) {
          try {
            rawNetworkLogs = await session.requestLog();
            const catchRawStorage = await session.storageSnapshot();
            collectSensitiveValues(rawNetworkLogs, caseSecretValues);
            collectSensitiveValues(catchRawStorage, caseSecretValues);
            caseResult.networkLogs = redactNetworkLogs(rawNetworkLogs);
            caseResult.storageFinal = sanitizeStateForTrace(catchRawStorage);
            caseResult.diagnostics = redactSensitiveData(await session.diagnostics(), 0, { maxDepth: 10, maxStringLength: 2000 });
            caseResult.consoleLogs = typeof session.consoleLogs === 'function' ? redactSensitiveData(await session.consoleLogs().catch(() => []), 0, { maxDepth: 6, maxStringLength: 1000 }) : [];
            caseResult.wxApiStubsUsed = typeof session.usedWxStubs === 'function' ? await session.usedWxStubs().catch(() => []) : [];
            caseResult.builtInStubsUsed = typeof session.usedBuiltInStubs === 'function' ? await session.usedBuiltInStubs().catch(() => []) : [];
            caseResult.renderTelemetry = typeof session.renderTelemetry === 'function' ? await session.renderTelemetry().catch(() => null) : null;
            caseResult.deadMockRules = typeof session.deadMockRules === 'function' ? await session.deadMockRules().catch(() => []) : [];
            caseResult._sharedMockUsage = typeof session.sharedMockRuleUsage === 'function' ? await session.sharedMockRuleUsage().catch(() => []) : [];
            rawSetDataLog = typeof session.setDataTelemetry === 'function' ? await session.setDataTelemetry().catch(() => []) : [];
          } catch {
            // ignore secondary error
          }
        }
      } finally {
        if (timerHandle) clearTimeout(timerHandle);
        if (session) {
          activeCaseCtx.inTeardown = true;
          try {
            await session.close();
          } catch (closeErr) {
            const closeMsg = String(closeErr?.message || closeErr);
            const closeStack =
              typeof closeErr?.stack === 'string' ? closeErr.stack.split('\n').slice(0, 10).join('\n') : null;
            recordCleanupWarning(caseResult, tc, effectiveContract, iteration, recordEvent, {
              source: 'close',
              message: closeMsg,
              stack: closeStack
            });
          }
          // Flush pending microtasks + one macrotask turn while still inside activeCaseCtx (inTeardown=true)
          // so async Promise rejections triggered by HeadlessSession.close() -> unloadAllPages() ->
          // HeadlessRouteEvents.beforeUnload() settle deterministically as cleanupWarning rather than unhandledRejection.
          await new Promise((r) => setTimeout(r, 0));
        }
      }

      caseResult.durationMs = Math.round((performance.now() - caseStart) * 100) / 100;
      finalizeCaseObservability(caseResult, { caseStartAt, setDataLog: rawSetDataLog });
      return {
        caseResult,
        rawNetworkLogs,
        caseSecretValues: [...caseSecretValues],
        events,
        assertionRows,
        evidenceIndex,
        runtimeIdentities,
        stepTraceFrames,
        createdTraceFiles,
        createdExplicitFiles
      };
    };

    const activeCaseCtx = { caseResult, tc, iteration, recordEvent, inTeardown: false };
    return await caseCtxStorage.run(activeCaseCtx, runBody);
  }

  async function pruneFiles(relPaths) {
    for (const relPath of relPaths) {
      try {
        await fs.rm(path.join(dir, relPath), { force: true });
      } catch {
        // ignore
      }
    }
  }

  async function writeTraceBundle(tc, iteration, attempt, caseResult, stepTraceFrames, evidenceIndex, extraSecretValues = null) {
    const attemptSuffix = attempt > 0 ? `-a${attempt}` : '';
    const traceRel = path.join('traces', `trace-${tc.id}-iter${iteration}${attemptSuffix}.json`);
    const traceAbs = path.join(dir, traceRel);
    await fs.mkdir(path.dirname(traceAbs), { recursive: true });
    const bundle = redactForEvidence({
      schemaVersion: 1,
      caseId: tc.id,
      ac: tc.ac,
      route: tc.route,
      iteration,
      attempt,
      status: caseResult.status,
      durationMs: caseResult.durationMs,
      errorMessage: caseResult.errorMessage,
      errorStack: caseResult.errorStack,
      steps: stepTraceFrames,
      finalState: {
        wxml: caseResult.lastWxmlSnippet,
        pageData: caseResult.pageDataFinal,
        storage: caseResult.storageFinal,
        networkLogs: caseResult.networkLogs,
        diagnostics: caseResult.diagnostics,
        unhandledRejections: caseResult.unhandledRejections
      }
    }, { extraSecretValues });
    const jsonText = stableJson(bundle);
    await fs.writeFile(traceAbs, jsonText);
    const traceHash = sha256(jsonText);
    const eid = `trace-${tc.id}-iter${iteration}${attemptSuffix}`;
    evidenceIndex.push({ evidenceId: eid, type: 'trace', path: traceRel, sha256: traceHash });
    caseResult.tracePath = traceRel;
    return traceRel;
  }

  async function executeTask({ iteration, tc }) {
    // Check global timeout / fail-fast before launching this task
    if (Date.now() >= globalDeadline) {
      const caseResult = {
        caseId: tc.id,
        ac: tc.ac,
        route: tc.route,
        iteration,
        attempt: 0,
        retryCount: 0,
        flaky: false,
        expectedFail: null,
        status: 'ERROR',
        evidenceLevel: provider.evidenceLevel,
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
        cleanupWarning: null,
        errorMessage: `GLOBAL_TIMEOUT: exceeded ${globalTimeoutMs}ms`,
        errorStack: null,
        lastWxmlSnippet: null,
        extractedVars: {},
        durationMs: 0
      };
      const ev = {
        id: randomUUID(),
        at: new Date().toISOString(),
        caseId: tc.id,
        iteration,
        kind: 'error',
        code: 'GLOBAL_TIMEOUT',
        message: caseResult.errorMessage
      };
      return { caseResult, events: [ev], assertionRows: [], evidenceIndex: [], runtimeIdentities: [] };
    }
    if (maxFailures > 0 && nonPassingCount >= maxFailures) {
      const caseResult = {
        caseId: tc.id,
        ac: tc.ac,
        route: tc.route,
        iteration,
        attempt: 0,
        retryCount: 0,
        flaky: false,
        expectedFail: null,
        status: 'SKIPPED',
        evidenceLevel: provider.evidenceLevel,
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
        cleanupWarning: null,
        errorMessage: `SKIPPED: maxFailures (${maxFailures}) reached`,
        errorStack: null,
        lastWxmlSnippet: null,
        extractedVars: {},
        durationMs: 0
      };
      const ev = {
        id: randomUUID(),
        at: new Date().toISOString(),
        caseId: tc.id,
        iteration,
        kind: 'skipped',
        reason: 'MAX_FAILURES_REACHED'
      };
      return { caseResult, events: [ev], assertionRows: [], evidenceIndex: [], runtimeIdentities: [] };
    }

    const caseRetries = Number.isSafeInteger(tc.retries) && tc.retries >= 0 ? Math.min(tc.retries, 5) : retries;
    const maxAttempts = 1 + caseRetries;
    const attemptHistory = [];
    let finalOut = null;

    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const shouldTrace =
        traceMode === 'on' ||
        traceMode === 'retain-on-failure' ||
        (traceMode === 'on-first-retry' && attempt >= 1);

      const out = await executeSingleAttempt({ iteration, tc, attempt, shouldTrace });
      attemptHistory.push({
        attempt,
        status: out.caseResult.status,
        durationMs: out.caseResult.durationMs,
        errorMessage: out.caseResult.errorMessage
      });

      const retryable = out.caseResult.status === 'FAIL' || out.caseResult.status === 'ERROR';
      if (retryable && attempt + 1 < maxAttempts && Date.now() < globalDeadline) {
        // Clean up superseded attempt files so evidence-index stays strictly bound to winning attempt
        await pruneFiles([...out.createdTraceFiles, ...out.createdExplicitFiles]);
        continue;
      }

      finalOut = out;
      break;
    }

    const {
      caseResult,
      rawNetworkLogs,
      caseSecretValues,
      events,
      assertionRows,
      evidenceIndex,
      runtimeIdentities,
      stepTraceFrames,
      createdTraceFiles
    } = finalOut;
    caseResult.attempts = attemptHistory;

    // Classify FLAKY when case passed on a retry attempt
    if (caseResult.status === 'PASS' && caseResult.attempt > 0) {
      caseResult.status = 'FLAKY';
      caseResult.flaky = true;
    }

    // Apply expectedFail (xfail / known product defect) semantics
    const xfailSpec = normalizeExpectedFail(tc.expectedFail);
    if (xfailSpec) {
      const expired = isExpectedFailExpired(xfailSpec);
      caseResult.expectedFail = { ...xfailSpec, expired };
      if (caseResult.status === 'FAIL' || caseResult.status === 'ERROR') {
        if (!expired) {
          caseResult.status = 'EXPECTED_FAIL';
        } else {
          caseResult.errorMessage = `EXPECTED_FAIL_EXPIRED (${xfailSpec.expiresAt}): ${caseResult.errorMessage || xfailSpec.reason}`;
        }
      } else if (caseResult.status === 'PASS' || caseResult.status === 'FLAKY') {
        caseResult.status = 'UNEXPECTED_PASS';
        caseResult.errorMessage = `UNEXPECTED_PASS: case marked expectedFail (${xfailSpec.reason}) passed; remove stale expectedFail`;
      }
    }

    // Apply trace retention policy cleanly BEFORE sealing
    const isFailedOrFlaky = caseResult.status !== 'PASS';
    const shouldKeepTrace =
      traceMode === 'on' ||
      (traceMode === 'retain-on-failure' && isFailedOrFlaky) ||
      (traceMode === 'on-first-retry' && caseResult.attempt >= 1);

    if (shouldKeepTrace) {
      await writeTraceBundle(tc, iteration, caseResult.attempt, caseResult, stepTraceFrames, evidenceIndex, caseSecretValues);
    } else if (createdTraceFiles.length > 0) {
      await pruneFiles(createdTraceFiles);
      const removedSet = new Set(createdTraceFiles);
      for (let idx = evidenceIndex.length - 1; idx >= 0; idx -= 1) {
        if (evidenceIndex[idx].kind === 'trace' && removedSet.has(evidenceIndex[idx].path)) {
          evidenceIndex.splice(idx, 1);
        }
      }
      for (const st of caseResult.steps) {
        if (st.screenshot && removedSet.has(st.screenshot.path)) {
          st.screenshot = null;
        }
      }
    }

    if (caseResult.status !== 'PASS' && caseResult.status !== 'FLAKY' && caseResult.status !== 'EXPECTED_FAIL') {
      nonPassingCount += 1;
    }

    return { caseResult, rawNetworkLogs, caseSecretValues, events, assertionRows, evidenceIndex, runtimeIdentities };
  }

  return {
    executeTask,
    getTimings: () => ({
      loadMs: totalLoadMs,
      interactionMs: totalInteractionMs,
      screenshotMs: totalScreenshotMs
    }),
    getGlobalEvents: () => globalEvents,
    installRejectionListener: () => {
      process.on('unhandledRejection', onUnhandledRejection);
    },
    removeRejectionListener: () => {
      process.off('unhandledRejection', onUnhandledRejection);
    }
  };
}

export async function runContract({
  artifact,
  contract,
  outDir,
  provider,
  repeat = 1,
  concurrency = 1,
  parallelMode = 'auto',
  retries = 0,
  caseTimeoutMs = 0,
  globalTimeoutMs = 0,
  maxFailures = 0,
  shard = null,
  expectedRuntimeNonce = null,
  trace = undefined,
  acFilter = null,
  caseFilter = null,
  routeFilter = null,
  changedFiles = null,
  strictMocks = false,
  failFastUnsupported = false,
  updateBaselines = false,
  updateSnapshots = undefined,
  networkMode = 'mock',
  allowHosts = [],
  replayMocksPath = null,
  recordMocksPath = null,
  sharedDefaults = null,
  requestCodec = null,
  configPath = null,
  projectName = null,
  uxAudit = false,
  bootMode = null,
  cpuProfile = false,
  redaction = null
}) {
  const composedContract = resolveContractDefaults(contract, sharedDefaults);
  validateContract(composedContract);
  const effectiveBootMode = bootMode || composedContract.bootMode || 'entry-navigate';
  if (effectiveBootMode !== 'entry-navigate' && effectiveBootMode !== 'direct') {
    throw new Error(`invalid bootMode: ${effectiveBootMode} (expected entry-navigate | direct)`);
  }
  const { effectiveRouteFilter, changedResolution } = await resolveEffectiveRouteFilter({
    artifactRoot: artifact,
    routeFilter,
    changedFiles
  });
  const { effectiveContract, filtered, filterSummary, shardInfo } = filterContractCases(composedContract, {
    acFilter,
    caseFilter,
    routeFilter: effectiveRouteFilter.length > 0 ? effectiveRouteFilter : null,
    shard
  });
  if (filterSummary && changedResolution) {
    filterSummary.changedFiles = changedResolution.normalizedFiles;
    filterSummary.changedGlobalFallback = changedResolution.globalChange;
  }
  validateContract(effectiveContract);

  let replayMocks = [];
  if (replayMocksPath) {
    const loaded = await loadReplayMocks(replayMocksPath);
    replayMocks = loaded.rules;
  }
  const ownRequestMockCountsByCaseId = {};
  for (const tc of composedContract.cases || []) {
    if (typeof tc.__ownRequestMockCount === 'number') {
      ownRequestMockCountsByCaseId[tc.id] = tc.__ownRequestMockCount;
    }
  }
  const runtimeOptions = {
    networkMode,
    allowHosts,
    replayMocks,
    ownRequestMockCountsByCaseId,
    wxApiMocks: effectiveContract.mocks?.wxApi || null,
    systemInfo: effectiveContract.systemInfo || null,
    bootMode: effectiveBootMode,
    lazySync: true
  };

  if (!Number.isSafeInteger(repeat) || repeat < 1 || repeat > 100) {
    throw new Error('repeat must be an integer between 1 and 100');
  }
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 16) {
    throw new Error('concurrency must be an integer between 1 and 16');
  }
  if (!['auto', 'workers', 'async'].includes(parallelMode)) {
    throw new Error(`invalid parallelMode: ${parallelMode} (expected auto | workers | async)`);
  }
  if (!Number.isSafeInteger(retries) || retries < 0 || retries > 5) {
    throw new Error('retries must be an integer between 0 and 5');
  }
  if (caseTimeoutMs !== 0 && (!Number.isFinite(caseTimeoutMs) || caseTimeoutMs < 50)) {
    throw new Error('caseTimeoutMs must be 0 or >= 50');
  }
  if (globalTimeoutMs !== 0 && (!Number.isFinite(globalTimeoutMs) || globalTimeoutMs < 100)) {
    throw new Error('globalTimeoutMs must be 0 or >= 100');
  }
  if (!Number.isSafeInteger(maxFailures) || maxFailures < 0) {
    throw new Error('maxFailures must be a non-negative integer');
  }

  const root = path.resolve(artifact);
  const resolvedArtifact = await resolveMiniprogramRootReadOnly(root);
  const digestRoot = resolvedArtifact.miniprogramRoot;
  const output = path.resolve(outDir);
  const rel = path.relative(digestRoot, output);
  if (rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel))) {
    throw new Error('outDir must be outside artifact directory');
  }

  const caps = provider.capabilities();
  const capabilityPreflight = analyzeContractCapabilities(effectiveContract, provider.name, caps);
  if (!capabilityPreflight.compatible) {
    const preflightMsg =
      `provider "${provider.name}" lacks capabilities [${capabilityPreflight.missingCapabilities.join(', ')}] ` +
      `required by ${capabilityPreflight.unsupportedCases}/${capabilityPreflight.totalCases} case(s) ` +
      `(ops: ${capabilityPreflight.unsupportedOps.join(', ')}). ${capabilityPreflight.recommendation || ''}`;
    console.error(`[mp-headless-runtime] WARN: ${preflightMsg}`);
    if (failFastUnsupported) {
      throw Object.assign(new Error(`CAPABILITY_MISMATCH: ${preflightMsg}`), {
        code: 'CAPABILITY_MISMATCH',
        capabilityPreflight
      });
    }
  }

  const artifactBefore = await digestTree(digestRoot);
  const [riskProfile, routeRiskProfile] = await Promise.all([
    analyzeArtifactRisk(root),
    analyzeArtifactRiskByRoute(root).catch(() => null)
  ]);
  const runId = randomUUID();
  const dir = path.join(output, runId);
  await fs.mkdir(output, { recursive: true });
  await fs.mkdir(dir);

  const defaultTraceMode = caps.screenshot ? 'on' : 'off';
  const traceMode = normalizeTraceMode(trace, defaultTraceMode);
  const enableTrace = traceMode !== 'off';

  const tasks = [];
  for (let iteration = 1; iteration <= repeat; iteration++) {
    for (const tc of effectiveContract.cases) {
      tasks.push({ iteration, tc });
    }
  }
  const effectiveConcurrency = caps.parallelSafe ? Math.min(concurrency, Math.max(1, tasks.length)) : 1;
  const runStart = performance.now();
  const globalDeadline = globalTimeoutMs > 0 ? Date.now() + globalTimeoutMs : Infinity;

  // Auto mode engages true multi-process worker pool when workload justifies fork + Chromium startup
  // (real multi-file apps >= 50 files or larger suites >= max(8, concurrency * 2)), while avoiding
  // 4x Chromium cold-start overhead on tiny 2-4 case smoke fixtures. Explicit 'workers' always uses the pool.
  const autoPrefersWorkers =
    tasks.length >= Math.max(8, effectiveConcurrency * 2) ||
    artifactBefore.files >= 50;
  const useWorkerPool =
    !cpuProfile &&
    effectiveConcurrency > 1 &&
    tasks.length >= 2 &&
    (parallelMode === 'workers' || (parallelMode === 'auto' && autoPrefersWorkers)) &&
    canRunInWorkerPool(provider, effectiveContract, runtimeOptions, requestCodec, configPath);

  const effectiveParallelMode = effectiveConcurrency <= 1 ? 'serial' : useWorkerPool ? 'workers' : 'async';
  const cpuProfilerHandle = cpuProfile ? await startCpuProfiler() : null;

  let taskOutputs = new Array(tasks.length);
  let globalEvents = [];
  let totalLoadMs = 0;
  let totalInteractionMs = 0;
  let totalScreenshotMs = 0;
  let workerPids = [];
  let runObservability = null;

  try {
    if (useWorkerPool) {
    const poolResult = await runTasksInWorkerPool({
      tasks,
      workerCount: effectiveConcurrency,
      initPayload: {
        root,
        dir,
        runId,
        providerSpec: provider._workerSpec,
        effectiveContract,
        runtimeOptions,
        traceMode,
        retries,
        caseTimeoutMs,
        globalTimeoutMs,
        expectedRuntimeNonce,
        strictMocks,
        updateBaselines,
        updateSnapshots,
        uxAudit,
        configPath,
        projectName
      },
      evidenceLevel: provider.evidenceLevel,
      globalDeadline,
      globalTimeoutMs,
      maxFailures
    });
    taskOutputs = poolResult.taskOutputs;
    globalEvents = poolResult.globalEvents;
    totalLoadMs = poolResult.timings.loadMs;
    totalInteractionMs = poolResult.timings.interactionMs;
    totalScreenshotMs = poolResult.timings.screenshotMs;
    workerPids = poolResult.workerPids;
  } else {
    const executor = createTaskExecutor({
      root,
      dir,
      runId,
      provider,
      caps,
      effectiveContract,
      runtimeOptions,
      traceMode,
      retries,
      caseTimeoutMs,
      globalTimeoutMs,
      globalDeadline,
      maxFailures,
      expectedRuntimeNonce,
      strictMocks,
      updateBaselines,
      updateSnapshots,
      requestCodec,
      uxAudit
    });
    executor.installRejectionListener();
    try {
      if (typeof provider.beginRun === 'function') {
        await provider.beginRun(root);
      }
      let nextIdx = 0;
      const workerCount = Math.min(effectiveConcurrency, tasks.length);
      const workers = Array.from({ length: workerCount }, async () => {
        while (true) {
          const myIdx = nextIdx;
          nextIdx += 1;
          if (myIdx >= tasks.length) break;
          taskOutputs[myIdx] = await executor.executeTask(tasks[myIdx]);
        }
      });
      await Promise.all(workers);
    } finally {
      executor.removeRejectionListener();
      if (typeof provider.dispose === 'function') {
        try {
          await provider.dispose();
        } catch {
          // ignore dispose error
        }
      }
    }
    globalEvents = executor.getGlobalEvents();
    const t = executor.getTimings();
    totalLoadMs = t.loadMs;
    totalInteractionMs = t.interactionMs;
    totalScreenshotMs = t.screenshotMs;
    }
  } catch (runErr) {
    if (cpuProfilerHandle?.session) {
      try {
        cpuProfilerHandle.session.disconnect();
      } catch {
        // ignore
      }
    }
    throw runErr;
  }

  // Merge per-task outputs in strict deterministic contract order
  const results = [];
  const rawResultsForRecording = [];
  const events = [];
  const assertionRows = [];
  const evidenceIndex = [];
  const runtimeIdentities = [];
  for (const out of taskOutputs) {
    if (!out) continue;
    results.push(out.caseResult);
    rawResultsForRecording.push({ ...out.caseResult, networkLogs: out.rawNetworkLogs ?? out.caseResult.networkLogs });
    events.push(...out.events);
    assertionRows.push(...out.assertionRows);
    evidenceIndex.push(...out.evidenceIndex);
    runtimeIdentities.push(...out.runtimeIdentities);
  }
  events.push(...globalEvents);

  runObservability = await finalizeRunObservability({ digestRoot, results, cpuProfilerHandle, dir });

  const artifactAfter = await digestTree(digestRoot);
  const totalMs = Math.round((performance.now() - runStart) * 100) / 100;
  const sumCaseMs = Math.round(results.reduce((acc, r) => acc + (r.durationMs || 0), 0) * 100) / 100;
  const uniqueNonces = [...new Set(runtimeIdentities.map((r) => r.buildNonce).filter(Boolean))];
  const uniqueSentinels = [...new Set(runtimeIdentities.map((r) => r.sentinel).filter(Boolean))];

  const allWxStubs = [...new Set(results.flatMap((r) => r.wxApiStubsUsed || []))];
  const allBuiltInStubs = [...new Set(results.flatMap((r) => r.builtInStubsUsed || []))];
  const hybridSummary = typeof provider.getRoutingSummary === 'function' ? provider.getRoutingSummary() : null;
  const handoff = buildHandoffManifest({
    artifactRoot: root,
    provider: provider.name,
    evidenceLevel: provider.evidenceLevel,
    riskProfile,
    routeRiskProfile,
    results,
    wxApiStubsUsed: allWxStubs,
    builtInStubHits: allBuiltInStubs,
    hybridSummary
  });
  const unmatchedRequestsSummary = buildMissingMockSuggestions(results);
  const mockMissRejectionsSummary = summarizeRunMockMissRejections(results);
  let recordedMocksOutput = null;
  if (recordMocksPath) {
    const fixture = buildRecordedMocksFixture(rawResultsForRecording, { redact: true });
    const absRec = path.resolve(recordMocksPath);
    await fs.mkdir(path.dirname(absRec), { recursive: true });
    await fs.writeFile(absRec, stableJson(fixture));
    recordedMocksOutput = { path: absRec, ruleCount: fixture.ruleCount, redacted: true };
  }

  const runtimeMeta = await getRuntimeMetadata();
  const manifest = {
    schemaVersion: 2,
    runId,
    createdAt: new Date().toISOString(),
    runtime: runtimeMeta,
    provider: provider.name,
    evidenceLevel: provider.evidenceLevel,
    capabilities: caps,
    capabilityPreflight,
    concurrency: {
      requested: concurrency,
      effective: effectiveConcurrency
    },
    parallelExecution: {
      mode: effectiveParallelMode,
      workerProcesses: workerPids.length
    },
    unmatchedRequestsSummary,
    mockMissRejectionsSummary,
    retries,
    caseTimeoutMs,
    globalTimeoutMs,
    maxFailures,
    shard: shardInfo,
    filtered,
    filterSummary,
    traceEnabled: enableTrace,
    traceMode,
    strictMocks: Boolean(strictMocks || effectiveContract.strictMocks),
    bootMode: effectiveBootMode,
    networkMode,
    allowHosts,
    replayMocksUsed: Boolean(replayMocksPath),
    recordedMocks: recordedMocksOutput,
    wxApiStubsUsed: allWxStubs,
    builtInStubHits: allBuiltInStubs,
    riskProfile,
    handoff,
    device: provider.deviceProfile || null,
    uxSummary: summarizeRunUx(results),
    routeCoverage: runObservability?.routeCoverage || null,
    flowGraph: runObservability?.flowGraph || null,
    cpuProfileSummary: runObservability?.cpuProfileSummary || null,
    hybridSummary,
    runtimeIdentity: {
      source: 'LIVE_APP_MODULE',
      expectedNonce: expectedRuntimeNonce,
      observedNonces: uniqueNonces,
      observedSentinels: uniqueSentinels,
      attested: uniqueNonces.length > 0 && uniqueSentinels.length > 0
    },
    artifactBefore: { files: artifactBefore.files, sha256: artifactBefore.sha256 },
    artifactAfter: { files: artifactAfter.files, sha256: artifactAfter.sha256 },
    contractSourceSha256: sha256(stableJson(effectiveContract)),
    contractSha256: sha256(stableJson(effectiveContract)),
    redactionCount: 0,
    redactedPaths: [],
    repeat,
    timings: {
      totalMs,
      sumCaseMs,
      loadMs: Math.round(totalLoadMs * 100) / 100,
      interactionMs: Math.round(totalInteractionMs * 100) / 100,
      screenshotMs: Math.round(totalScreenshotMs * 100) / 100
    }
  };

  const redactionAllowlist = Array.isArray(redaction?.allowlist)
    ? redaction.allowlist
    : Array.isArray(effectiveContract.redaction?.allowlist)
    ? effectiveContract.redaction.allowlist
    : null;
  const collectOpts = redactionAllowlist ? { allowlist: redactionAllowlist } : {};
  const runSecretValues = new Set();
  for (const src of [replayMocks, effectiveContract.mocks, effectiveContract.storage, effectiveContract.sharedMocks, effectiveContract.sharedStorage, effectiveContract.presets]) {
    collectSensitiveValues(src, runSecretValues, collectOpts);
  }
  for (const tc of effectiveContract.cases || []) {
    collectSensitiveValues(tc.route, runSecretValues, collectOpts);
    collectSensitiveValues(tc.storage, runSecretValues, collectOpts);
    collectSensitiveValues(tc.mocks, runSecretValues, collectOpts);
  }
  for (const out of taskOutputs) {
    if (!out) continue;
    collectSensitiveValues(out.rawNetworkLogs, runSecretValues, collectOpts);
    if (Array.isArray(out.caseSecretValues)) {
      for (const s of out.caseSecretValues) runSecretValues.add(s);
    }
  }
  const { safeContract, safeResults, safeEvents, safeAssertionRows } = prepareRedactedEvidence({
    contract: effectiveContract,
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

  return { dir, runId, manifest, results: safeResults };
}
