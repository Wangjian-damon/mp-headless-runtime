import { validateContract, resolveContractDefaults } from './core/contract.mjs';
import { runContract } from './core/runner.mjs';
import { evaluateGate } from './core/gate.mjs';
import { defineConfig, loadTestConfig, resolveProjectRunConfig } from './core/config.mjs';
import { mergeShardRuns } from './core/shard.mjs';
import { test, expect, runProgrammaticTests, discoverTestFiles } from './core/test-runner.mjs';
import { createHeadlessLogicProvider } from './providers/headless-logic.mjs';
import { createBrowserVisualProvider } from './providers/browser-visual.mjs';
import { createOfficialIdeProvider, probeWeChatDevTools } from './providers/official-ide.mjs';
import { createHybridProvider, matchOfficialRoutePattern, assessHeadlessRenderHealth } from './providers/hybrid.mjs';
import {
  analyzeArtifactRisk,
  analyzeArtifactRiskByRoute,
  matchesRoutePattern,
  resolveAffectedRoutesFromChangedFiles,
  scanArtifactWxApiGaps
} from './core/risk-router.mjs';
import { BUILT_IN_WX_SHIM_CATALOG } from './core/shims/runtime-wx-shims.mjs';
import { formatRejectionReason, summarizeRejectionsForMcp } from './core/runner/shared-matchers.mjs';
import { buildHandoffManifest } from './core/handoff.mjs';
import { exportHandoffPackage, mergeHandoffRun } from './core/handoff-workflow.mjs';
import { computeArtifactFingerprint } from './core/artifact-fingerprint.mjs';
import { WECHAT_DEVICE_PRESETS, resolveDeviceProfile, listDevicePresets } from './core/devices.mjs';
import { runDeviceMatrix, generateDeviceMatrixHtml } from './core/device-matrix.mjs';
import { auditBrowserDomUx, buildUxScorecard, computeStateDiff } from './core/ux-audit.mjs';
import { buildAiRunSummary } from './core/ai-summary.mjs';
import {
  computeRouteCoverage,
  buildPageFlowGraph,
  buildTimelineWaterfall,
  detectRedundantSetData,
  detectNetworkAnomalies,
  loadRouteWxmlBindings,
  summarizeCpuProfile
} from './core/observability.mjs';
import { initMiniProgramProject, detectMiniProgramArtifact } from './core/init.mjs';
import {
  normalizeUpdateSnapshotsMode,
  collectVisualSnapshotsFromRun,
  generateSnapshotsReviewHtml,
  approveVisualSnapshots
} from './core/snapshots.mjs';
import {
  PR_COMMENT_MARKER_PREFIX,
  buildStickyPrMarker,
  formatStickyPrComment,
  upsertGitHubPrComment
} from './core/pr-comment.mjs';
import {
  computeStructuredDiff,
  comparePngBuffersNode,
  formatParityScorecardMarkdown,
  renderParityDashboardHtml
} from './core/diff.mjs';

export {
  defineConfig,
  loadTestConfig,
  resolveProjectRunConfig,
  runContract,
  evaluateGate,
  mergeShardRuns,
  test,
  expect,
  runProgrammaticTests,
  discoverTestFiles,
  createHeadlessLogicProvider,
  createBrowserVisualProvider,
  createOfficialIdeProvider,
  probeWeChatDevTools,
  createHybridProvider,
  matchOfficialRoutePattern,
  assessHeadlessRenderHealth,
  analyzeArtifactRisk,
  analyzeArtifactRiskByRoute,
  matchesRoutePattern,
  resolveAffectedRoutesFromChangedFiles,
  scanArtifactWxApiGaps,
  BUILT_IN_WX_SHIM_CATALOG,
  formatRejectionReason,
  summarizeRejectionsForMcp,
  buildHandoffManifest,
  exportHandoffPackage,
  mergeHandoffRun,
  computeArtifactFingerprint,
  WECHAT_DEVICE_PRESETS,
  resolveDeviceProfile,
  listDevicePresets,
  runDeviceMatrix,
  generateDeviceMatrixHtml,
  auditBrowserDomUx,
  buildUxScorecard,
  computeStateDiff,
  buildAiRunSummary,
  computeRouteCoverage,
  buildPageFlowGraph,
  buildTimelineWaterfall,
  detectRedundantSetData,
  detectNetworkAnomalies,
  loadRouteWxmlBindings,
  summarizeCpuProfile,
  initMiniProgramProject,
  detectMiniProgramArtifact,
  normalizeUpdateSnapshotsMode,
  collectVisualSnapshotsFromRun,
  generateSnapshotsReviewHtml,
  approveVisualSnapshots,
  PR_COMMENT_MARKER_PREFIX,
  buildStickyPrMarker,
  formatStickyPrComment,
  upsertGitHubPrComment,
  computeStructuredDiff,
  comparePngBuffersNode,
  formatParityScorecardMarkdown,
  renderParityDashboardHtml
};

/**
 * Playwright-style fluent test authoring SDK that compiles to a frozen
 * schemaVersion=2 contract for deterministic execution, sealing, and gating.
 */
class CaseBuilder {
  constructor(id, ac, route) {
    this._case = {
      id,
      ac,
      route,
      storage: undefined,
      mocks: { request: [] },
      steps: []
    };
  }
  title(title, summary) {
    this._case.title = title;
    if (summary) this._case.summary = summary;
    return this;
  }
  storage(seed) {
    this._case.storage = { ...(this._case.storage || {}), ...seed };
    return this;
  }
  mockRequest(urlRegex, response, opts = {}) {
    this._case.mocks.request.push({ urlRegex, response, ...opts });
    return this;
  }
  mockSse(urlRegex, chunks, opts = {}) {
    this._case.mocks.request.push({ urlRegex, chunks, response: '', ...opts });
    return this;
  }
  mockModal(def) {
    this._case.mocks.modal = def;
    return this;
  }
  mockWxApi(apiName, result) {
    this._case.mocks.wxApi = { ...(this._case.mocks.wxApi || {}), [apiName]: result };
    return this;
  }
  waitText(expected, timeoutMs = 2000) {
    this._case.steps.push({ op: 'waitText', expected, timeoutMs });
    return this;
  }
  waitForSelector(locator, opts = {}) {
    this._case.steps.push({
      op: 'waitForSelector',
      ...(typeof locator === 'string' ? { selector: locator } : locator),
      ...opts
    });
    return this;
  }
  wait(ms = 80) {
    this._case.steps.push({ op: 'wait', ms });
    return this;
  }
  tap(locator) {
    this._case.steps.push({ op: 'tap', ...(typeof locator === 'string' ? { text: locator } : locator) });
    return this;
  }
  tapButton(name) {
    this._case.steps.push({ op: 'tap', role: 'button', name });
    return this;
  }
  longpress(locator) {
    this._case.steps.push({ op: 'longpress', ...(typeof locator === 'string' ? { text: locator } : locator) });
    return this;
  }
  trigger(locator, event, detail) {
    this._case.steps.push({
      op: 'trigger',
      ...(typeof locator === 'string' ? { selector: locator } : locator),
      event,
      ...(detail !== undefined ? { detail } : {})
    });
    return this;
  }
  back(delta = 1, opts = {}) {
    this._case.steps.push({ op: 'back', delta, ...opts });
    return this;
  }
  extract(name, opts) {
    this._case.steps.push({ op: 'extract', name, ...opts });
    return this;
  }
  retries(count) {
    this._case.retries = count;
    return this;
  }
  timeout(ms) {
    this._case.timeoutMs = ms;
    return this;
  }
  expectedFail(reasonOrSpec) {
    this._case.expectedFail = reasonOrSpec ?? true;
    return this;
  }
  extends(presets) {
    this._case.extends = presets;
    return this;
  }
  switchTab(route) {
    this._case.steps.push({ op: 'switchTab', route });
    return this;
  }
  scrollToLower(locator) {
    this._case.steps.push({ op: 'scroll', scrollToLower: true, ...(typeof locator === 'string' ? { className: locator } : locator) });
    return this;
  }
  fill(locator, value) {
    this._case.steps.push({ op: 'input', ...(typeof locator === 'string' ? { placeholder: locator } : locator), value: String(value) });
    return this;
  }
  blur(locator, value) {
    this._case.steps.push({ op: 'blur', ...(typeof locator === 'string' ? { placeholder: locator } : locator), ...(value !== undefined ? { value } : {}) });
    return this;
  }
  change(locator, value) {
    this._case.steps.push({ op: 'change', ...(typeof locator === 'string' ? { dataKey: locator } : locator), value });
    return this;
  }
  confirm(locator, value) {
    this._case.steps.push({ op: 'confirm', ...(typeof locator === 'string' ? { placeholder: locator } : locator), value: String(value ?? '') });
    return this;
  }
  scroll(opts = { scrollTop: 300 }) {
    this._case.steps.push({ op: 'scroll', ...opts });
    return this;
  }
  expectText(expected) {
    this._case.steps.push({ op: 'text', expected });
    return this;
  }
  expectAbsentText(expected) {
    this._case.steps.push({ op: 'absentText', expected });
    return this;
  }
  expectVisible(locator) {
    this._case.steps.push({ op: 'visible', ...(typeof locator === 'string' ? { selector: locator } : locator) });
    return this;
  }
  expectHidden(locator) {
    this._case.steps.push({ op: 'hidden', ...(typeof locator === 'string' ? { selector: locator } : locator) });
    return this;
  }
  expectCount(classNameOrLocator, expected) {
    const loc = typeof classNameOrLocator === 'string' ? { className: classNameOrLocator } : classNameOrLocator;
    const countSpec = typeof expected === 'number' ? { expected } : expected;
    this._case.steps.push({ op: 'elementCount', ...loc, ...countSpec });
    return this;
  }
  expectRoute(expectedRoute, expectedDepthOrOpts) {
    const extra =
      typeof expectedDepthOrOpts === 'number'
        ? { expectedDepth: expectedDepthOrOpts }
        : expectedDepthOrOpts && typeof expectedDepthOrOpts === 'object'
        ? expectedDepthOrOpts
        : {};
    this._case.steps.push({ op: 'routeAssert', expectedRoute, ...extra });
    return this;
  }
  strictMocks(enabled = true) {
    this._case.strictMocks = enabled;
    return this;
  }
  expectRequest(urlIncludes, minCountOrOpts = 1) {
    if (typeof minCountOrOpts === 'number') {
      this._case.steps.push({ op: 'requestAssert', urlIncludes, minCount: minCountOrOpts });
    } else {
      this._case.steps.push({ op: 'requestAssert', urlIncludes, ...minCountOrOpts });
    }
    return this;
  }
  expectNoOverlap(selector = '*', tolerancePx = 1) {
    this._case.steps.push({ op: 'layoutAssert', check: 'noOverlap', selector, tolerancePx });
    return this;
  }
  expectNoTextTruncation(selector = 'text, view, button', tolerancePx = 2) {
    this._case.steps.push({ op: 'layoutAssert', check: 'noTextTruncation', selector, tolerancePx });
    return this;
  }
  expectVisualDiff(baseline, opts = {}) {
    this._case.steps.push({ op: 'visualDiff', baseline, ...opts });
    return this;
  }
  expectStorage(key, expected) {
    this._case.steps.push({ op: 'storageAssert', key, expected });
    return this;
  }
  expectToast(expectedOrOpts) {
    if (typeof expectedOrOpts === 'string') {
      this._case.steps.push({ op: 'toastAssert', includes: expectedOrOpts });
    } else {
      this._case.steps.push({ op: 'toastAssert', ...expectedOrOpts });
    }
    return this;
  }
  expectModal(includes, minCount = 1) {
    this._case.steps.push({ op: 'modalAssert', includes, minCount });
    return this;
  }
  expectNavTitle(expected) {
    this._case.steps.push({ op: 'navTitleAssert', expected });
    return this;
  }
  expectNoOverflow(tolerancePx = 1) {
    this._case.steps.push({ op: 'layoutAssert', check: 'noHorizontalOverflow', tolerancePx });
    return this;
  }
  screenshot() {
    this._case.steps.push({ op: 'screenshot' });
    return this;
  }
  build() {
    return this._case;
  }
}

export function createSuite(name) {
  const cases = [];
  const requirements = new Set();
  const sharedStorage = {};
  const sharedMocks = { request: [], wxApi: {} };
  const beforeSteps = [];
  const presets = {};

  return {
    sharedStorage(seed) {
      Object.assign(sharedStorage, seed);
      return this;
    },
    sharedMockRequest(urlRegex, response, opts = {}) {
      sharedMocks.request.push({ urlRegex, response, ...opts });
      return this;
    },
    sharedMockWxApi(apiName, result) {
      sharedMocks.wxApi[apiName] = result;
      return this;
    },
    beforeEach(configureFn) {
      const b = new CaseBuilder('__before__', '__before__', '/');
      configureFn(b);
      beforeSteps.push(...b.build().steps);
      return this;
    },
    preset(presetName, def) {
      presets[presetName] = def;
      return this;
    },
    test(id, ac, route, configureFn) {
      requirements.add(ac);
      const b = new CaseBuilder(id, ac, route);
      configureFn(b);
      cases.push(b.build());
      return this;
    },
    toContract() {
      const contract = {
        schemaVersion: 2,
        name,
        requirements: [...requirements],
        ...(Object.keys(sharedStorage).length ? { sharedStorage } : {}),
        ...(sharedMocks.request.length || Object.keys(sharedMocks.wxApi).length ? { sharedMocks } : {}),
        ...(beforeSteps.length ? { beforeSteps } : {}),
        ...(Object.keys(presets).length ? { presets } : {}),
        cases
      };
      return validateContract(resolveContractDefaults(contract));
    },
    async run({ artifact, outDir = 'runs', provider = 'headless-logic', gateOptions = {}, ...opts }) {
      const visualProviderOpts = {
        ...(opts.device !== undefined ? { device: opts.device } : {}),
        ...(opts.viewport !== undefined ? { viewport: opts.viewport } : {}),
        ...(opts.deviceScaleFactor !== undefined ? { deviceScaleFactor: opts.deviceScaleFactor } : {}),
        ...(opts.colorScheme !== undefined ? { colorScheme: opts.colorScheme } : {}),
        ...(opts.fontScale !== undefined ? { fontScale: opts.fontScale } : {}),
        ...(opts.playwrightTrace !== undefined ? { playwrightTrace: opts.playwrightTrace } : {}),
        ...(opts.officialRoutes !== undefined ? { officialRoutes: opts.officialRoutes } : {}),
        ...(opts.autoEscalate !== undefined ? { autoEscalate: opts.autoEscalate } : {}),
        ...(opts.routeComplexParsersToOfficial !== undefined ? { routeComplexParsersToOfficial: opts.routeComplexParsersToOfficial } : {}),
        ...(opts.policy !== undefined ? { policy: opts.policy } : {}),
        ...(opts.onOfficialUnavailable !== undefined ? { onOfficialUnavailable: opts.onOfficialUnavailable } : {})
      };
      const prov =
        typeof provider === 'object' && provider !== null
          ? provider
          : provider === 'browser-visual'
          ? createBrowserVisualProvider(visualProviderOpts)
          : provider === 'official-ide'
          ? createOfficialIdeProvider()
          : provider === 'hybrid'
          ? createHybridProvider(visualProviderOpts)
          : createHeadlessLogicProvider();
      const res = await runContract({ artifact, contract: this.toContract(), outDir, provider: prov, ...opts });
      const gate = await evaluateGate(res.dir, gateOptions);
      return { ...res, gate };
    }
  };
}
