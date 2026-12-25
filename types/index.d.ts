export type ProviderName = 'headless-logic' | 'browser-visual' | 'official-ide' | 'hybrid';
export type TraceMode = 'on' | 'off' | 'retain-on-failure' | 'on-first-retry' | boolean;
export type UpdateSnapshotsMode = 'none' | 'missing' | 'changed' | 'all';
export type CaseStatus =
  | 'PASS'
  | 'FLAKY'
  | 'EXPECTED_FAIL'
  | 'UNEXPECTED_PASS'
  | 'FAIL'
  | 'ERROR'
  | 'UNSUPPORTED'
  | 'BLOCKED'
  | 'SKIPPED';

export interface LocatorSpec {
  selector?: string;
  id?: string;
  role?: string;
  name?: string;
  text?: string;
  className?: string;
  placeholder?: string;
  dataKey?: string;
  index?: number;
  nth?: number;
  within?: LocatorSpec;
  timeoutMs?: number;
  force?: boolean;
}

export interface RequestMockRule {
  url?: string;
  urlRegex?: string;
  method?: string;
  delay?: number;
  statusCode?: number;
  header?: Record<string, string>;
  response?: unknown;
  sequence?: unknown[];
  chunks?: Array<string | { data: string; delay?: number }>;
  error?: string;
}

export interface MocksConfig {
  request?: RequestMockRule[];
  wxApi?: Record<string, unknown>;
  modal?: unknown;
  actionSheet?: unknown;
}

export interface ExpectedFailSpec {
  reason: string;
  issue?: string;
  expiresAt?: string;
}

export interface MaskRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ContractStep extends Partial<LocatorSpec> {
  op:
    | 'waitText'
    | 'text'
    | 'absentText'
    | 'tap'
    | 'longpress'
    | 'trigger'
    | 'selectorTrigger'
    | 'input'
    | 'blur'
    | 'change'
    | 'confirm'
    | 'scroll'
    | 'switchTab'
    | 'back'
    | 'extract'
    | 'elementCount'
    | 'visible'
    | 'hidden'
    | 'requestAssert'
    | 'routeAssert'
    | 'storageAssert'
    | 'toastAssert'
    | 'modalAssert'
    | 'navTitleAssert'
    | 'runtimeIdentityAssert'
    | 'screenshot'
    | 'setKeyboardHeight'
    | 'visualDiff'
    | 'layoutAssert'
    | 'wait';
  expected?: unknown;
  value?: unknown;
  event?: string;
  detail?: unknown;
  delta?: number;
  ms?: number;
  route?: string;
  from?: 'request' | 'storage' | 'pageData' | 'text' | 'routeQuery';
  path?: string;
  key?: string;
  regex?: string;
  group?: number;
  required?: boolean;
  urlIncludes?: string;
  method?: string;
  queryParams?: Record<string, string | number | boolean>;
  bodyContains?: unknown;
  headerContains?: Record<string, string>;
  minCount?: number;
  maxCount?: number;
  expectedRoute?: string;
  expectedDepth?: number;
  expectedQueryContains?: string | Record<string, string | number | boolean | null>;
  includes?: string;
  baseline?: string;
  maxDiffRatio?: number;
  channelTolerance?: number;
  createBaselineIfMissing?: boolean;
  mask?: Array<string | MaskRect>;
  check?: 'noHorizontalOverflow' | 'noOverlap' | 'noTextTruncation' | 'elementBounds';
  tolerancePx?: number;
  settleMs?: number;
  height?: number;
  fullPage?: boolean;
  includeWeChatChrome?: boolean;
  [extra: string]: unknown;
}

export interface ContractCase {
  id: string;
  ac: string;
  route: string;
  title?: string;
  summary?: string;
  storage?: Record<string, unknown>;
  mocks?: MocksConfig;
  systemInfo?: Record<string, unknown>;
  strictMocks?: boolean;
  strictCleanup?: boolean;
  allowUnhandledRejections?: boolean;
  initialSettleMs?: number;
  settleStrategy?: 'auto' | 'adaptive' | 'fixed';
  maxSettleMs?: number;
  quietWindowMs?: number;
  retries?: number;
  timeoutMs?: number;
  expectedFail?: boolean | string | ExpectedFailSpec;
  extends?: string | string[];
  skipBeforeSteps?: boolean;
  steps: ContractStep[];
}

export interface PresetConfig {
  storage?: Record<string, unknown>;
  mocks?: MocksConfig;
  beforeSteps?: ContractStep[];
}

export interface RedactionConfig {
  allowlist?: string[];
  typedPlaceholders?: boolean;
}

export interface Contract {
  schemaVersion: 1 | 2;
  name?: string;
  title?: string;
  description?: string;
  requirements: string[];
  sharedStorage?: Record<string, unknown>;
  sharedMocks?: MocksConfig;
  beforeSteps?: ContractStep[];
  presets?: Record<string, PresetConfig>;
  redaction?: RedactionConfig;
  strictMocks?: boolean;
  enforceRiskRouting?: boolean;
  cases: ContractCase[];
}

export interface RequestCodec {
  decodeRequest?: (entry: Record<string, unknown>) => unknown;
  decodeResponse?: (entry: Record<string, unknown>) => unknown;
}

export interface ProjectConfig {
  name: string;
  artifact?: string;
  contract?: string;
  testDir?: string;
  testMatch?: string | RegExp;
  outDir?: string;
  provider?: ProviderName;
  concurrency?: number;
  parallelMode?: 'auto' | 'workers' | 'async';
  retries?: number;
  failOnFlaky?: boolean;
  caseTimeoutMs?: number;
  globalTimeoutMs?: number;
  maxFailures?: number;
  trace?: TraceMode;
  strictMocks?: boolean;
  failFastUnsupported?: boolean;
  enforceRiskRouting?: boolean;
  requestCodec?: RequestCodec;
  ac?: string | string[];
  case?: string | string[];
  routeFilter?: string | string[];
  changedFiles?: string | string[];
  redaction?: RedactionConfig;
  sharedStorage?: Record<string, unknown>;
  sharedMocks?: MocksConfig;
  beforeSteps?: ContractStep[];
  uxAudit?: boolean | Record<string, unknown>;
  cpuProfile?: boolean;
  updateBaselines?: boolean;
  updateSnapshots?: UpdateSnapshotsMode | boolean;
  officialRoutes?: string[];
  autoEscalate?: boolean;
  routeComplexParsersToOfficial?: boolean;
  hybridPolicy?: 'smart' | 'strict';
  hybridFallback?: boolean;
  bootMode?: 'entry-navigate' | 'direct';
  minRouteCoverage?: number;
  minUxScore?: number;
  maxUxErrors?: number;
  failOnPerfWarnings?: boolean;
  maxFastRendererFallbacks?: number;
  maxSingleRenderMs?: number;
  failOnDeadMocks?: boolean;
  maxUnmatchedEndpoints?: number;
  unmatchedAllowlist?: Array<string | RegExp>;
}

export interface MpTestConfig extends Omit<ProjectConfig, 'name'> {
  projects?: ProjectConfig[];
}

export interface GateOptions {
  requireRuntimeIdentity?: boolean;
  expectedNonce?: string | null;
  strictMocks?: boolean;
  enforceRiskRouting?: boolean;
  strictDirName?: boolean;
  failOnFlaky?: boolean;
  minRouteCoverage?: number;
  minUxScore?: number;
  maxUxErrors?: number;
  failOnPerfWarnings?: boolean;
  maxFastRendererFallbacks?: number;
  maxSingleRenderMs?: number;
  failOnDeadMocks?: boolean;
  maxUnmatchedEndpoints?: number;
  unmatchedAllowlist?: Array<string | RegExp>;
}

export interface GateResult {
  ok: boolean;
  layerVerdict: string;
  evidenceLevel: string;
  nativeVerdict: string;
  releaseVerdict: string;
  reasons: string[];
  summary?: {
    runId: string;
    provider: string;
    cases: number;
    passedCases: number;
    flakyCases: number;
    expectedFailCases: number;
    unexpectedPassCases: number;
    skippedCases: number;
    blockedCases: number;
    unsupportedCases: number;
    assertions: number;
    passedAssertions: number;
    [k: string]: unknown;
  };
}

export interface CaseBuilder {
  title(title: string, summary?: string): this;
  storage(seed: Record<string, unknown>): this;
  mockRequest(urlRegex: string, response: unknown, opts?: Partial<RequestMockRule>): this;
  mockSse(urlRegex: string, chunks: RequestMockRule['chunks'], opts?: Partial<RequestMockRule>): this;
  mockModal(def: unknown): this;
  mockWxApi(apiName: string, result: unknown): this;
  retries(count: number): this;
  timeout(ms: number): this;
  expectedFail(reasonOrSpec?: boolean | string | ExpectedFailSpec): this;
  extends(presets: string | string[]): this;
  strictMocks(enabled?: boolean): this;
  waitText(expected: string, timeoutMs?: number): this;
  waitForSelector(locator: string | LocatorSpec, opts?: { state?: 'attached' | 'detached' | 'visible' | 'hidden'; timeoutMs?: number }): this;
  wait(ms?: number): this;
  tap(locator: string | LocatorSpec): this;
  tapButton(name: string): this;
  longpress(locator: string | LocatorSpec): this;
  trigger(locator: string | LocatorSpec, event: string, detail?: unknown): this;
  back(delta?: number, opts?: { settleMs?: number }): this;
  extract(name: string, opts: Pick<ContractStep, 'from' | 'key' | 'path' | 'urlIncludes' | 'regex' | 'group' | 'required'> & Partial<LocatorSpec>): this;
  switchTab(route: string): this;
  scrollToLower(locator: string | LocatorSpec): this;
  fill(locator: string | LocatorSpec, value: string): this;
  blur(locator: string | LocatorSpec, value?: string): this;
  change(locator: string | LocatorSpec, value: unknown): this;
  confirm(locator: string | LocatorSpec, value?: string): this;
  scroll(opts?: { scrollTop?: number; reachBottom?: boolean; pullDownRefresh?: boolean; selector?: string }): this;
  expectText(expected: string): this;
  expectAbsentText(expected: string): this;
  expectVisible(locator: string | LocatorSpec): this;
  expectHidden(locator: string | LocatorSpec): this;
  expectCount(classNameOrLocator: string | LocatorSpec, expected: number | { expected?: number; min?: number; max?: number }): this;
  expectRoute(expectedRoute: string, expectedDepthOrOpts?: number | { expectedDepth?: number; expectedQueryContains?: ContractStep['expectedQueryContains'] }): this;
  expectRequest(urlIncludes: string, minCountOrOpts?: number | Partial<ContractStep>): this;
  expectNoOverlap(selector?: string, tolerancePx?: number): this;
  expectNoTextTruncation(selector?: string, tolerancePx?: number): this;
  expectVisualDiff(baseline: string, opts?: { maxDiffRatio?: number; channelTolerance?: number; createBaselineIfMissing?: boolean; mask?: Array<string | MaskRect> }): this;
  expectStorage(key: string, expected: unknown): this;
  expectToast(expectedOrOpts: string | { expected?: string; includes?: string }): this;
  expectModal(includes: string, minCount?: number): this;
  expectNavTitle(expected: string): this;
  expectNoOverflow(tolerancePx?: number): this;
  screenshot(): this;
  build(): ContractCase;
}

export interface SuiteBuilder {
  sharedStorage(seed: Record<string, unknown>): this;
  sharedMockRequest(urlRegex: string, response: unknown, opts?: Partial<RequestMockRule>): this;
  sharedMockWxApi(apiName: string, result: unknown): this;
  beforeEach(configureFn: (b: CaseBuilder) => void): this;
  preset(presetName: string, def: PresetConfig): this;
  test(id: string, ac: string, route: string, configureFn: (b: CaseBuilder) => void): this;
  toContract(): Contract;
  run(opts: {
    artifact: string;
    outDir?: string;
    provider?: ProviderName | Record<string, unknown>;
    device?: string | Record<string, unknown>;
    viewport?: { width: number; height: number };
    uxAudit?: boolean;
    cpuProfile?: boolean;
    concurrency?: number;
    retries?: number;
    caseTimeoutMs?: number;
    globalTimeoutMs?: number;
    maxFailures?: number;
    shard?: string | { index: number; total: number };
    trace?: TraceMode;
    updateBaselines?: boolean;
    updateSnapshots?: UpdateSnapshotsMode | boolean;
    gateOptions?: GateOptions;
    [k: string]: unknown;
  }): Promise<{ dir: string; runId: string; manifest: Record<string, unknown>; results: unknown[]; gate: GateResult }>;
}

export function defineConfig(config: MpTestConfig): MpTestConfig;
export function createSuite(name: string): SuiteBuilder;
export function loadTestConfig(opts?: { configPath?: string | null; cwd?: string }): Promise<{ configPath: string; configDir: string; config: MpTestConfig } | null>;
export function resolveProjectRunConfig(loaded: { configPath: string; configDir: string; config: MpTestConfig } | null, projectName?: string | null): Record<string, unknown>;
export function runContract(opts: Record<string, unknown>): Promise<{ dir: string; runId: string; manifest: Record<string, unknown>; results: unknown[] }>;
export function evaluateGate(runDir: string, options?: GateOptions): Promise<GateResult>;
export function mergeShardRuns(opts: { shardDirs: string[]; outDir: string; gateOptions?: GateOptions }): Promise<{ dir: string; runId: string; manifest: Record<string, unknown>; results: unknown[]; gate: GateResult }>;
export { test, expect, runProgrammaticTests, discoverTestFiles } from './test.js';
export function createHeadlessLogicProvider(): unknown;
export function createBrowserVisualProvider(opts?: {
  device?: string | Record<string, unknown>;
  viewport?: { width: number; height: number };
  deviceScaleFactor?: number;
  colorScheme?: 'light' | 'dark';
  fontScale?: number;
  statusBarHeight?: number;
  safeAreaBottom?: number;
  navBarHeight?: number;
  safeAreaInsets?: { top?: number; bottom?: number; left?: number; right?: number };
  wechatChrome?: boolean;
  playwrightTrace?: boolean;
}): unknown;
export function createOfficialIdeProvider(opts?: {
  cliPath?: string;
  wsEndpoint?: string;
  port?: number;
  automator?: Record<string, unknown>;
  assumeAvailable?: boolean;
  [k: string]: unknown;
}): unknown;
export function probeWeChatDevTools(opts?: {
  cliPath?: string;
  wsEndpoint?: string;
  port?: number;
  automator?: Record<string, unknown>;
  assumeAvailable?: boolean;
}): Promise<{
  available: boolean;
  mode?: string;
  cliPath?: string;
  wsEndpoint?: string;
  loggedIn?: boolean;
  reason?: string;
  remediation?: string;
  raw?: string;
}>;
export function createHybridProvider(opts?: {
  policy?: 'smart' | 'strict';
  onOfficialUnavailable?: 'block' | 'fallback';
  primaryProvider?: string | unknown;
  officialProvider?: unknown;
  officialOptions?: Record<string, unknown>;
  officialRoutes?: Array<string | RegExp>;
  autoEscalate?: boolean;
  routeComplexParsersToOfficial?: boolean;
  device?: string | Record<string, unknown>;
  viewport?: { width: number; height: number };
  deviceScaleFactor?: number;
  colorScheme?: 'light' | 'dark';
  fontScale?: number;
  statusBarHeight?: number;
  safeAreaBottom?: number;
  navBarHeight?: number;
  wechatChrome?: boolean;
  playwrightTrace?: boolean;
}): unknown;
export function matchOfficialRoutePattern(route: string, patterns?: Array<string | RegExp>): string | null;
export function assessHeadlessRenderHealth(session: unknown): Promise<{
  healthy: boolean;
  reason: string | null;
  health?: Record<string, unknown> | null;
  diagnosticsCount?: number;
  fatalMessage?: string;
}>;
export interface ArtifactFingerprintResult {
  fingerprint: string;
  fileCount: number;
  mpRoot: string;
  computedMs: number;
}

export interface HandoffRouteBucket {
  route: string;
  cases: string[];
  screenshotsCount: number;
  status: string;
  evidenceLevel?: string;
  reason?: string;
  escalated?: boolean;
  fallback?: boolean;
}

export interface HandoffItem {
  id: string;
  route: string | null;
  category: 'skyline' | 'strict-native-component' | 'native-api' | 'plugin' | 'headless-fallback' | 'bridged-visual-parity' | 'runtime-stub' | string;
  severity: 'required' | 'advisory';
  target: 'official-ide' | 'real-device' | string;
  reasons: string[];
  suggestedCommand: string;
  manualChecklist: string[];
}

export interface HandoffManifest {
  schemaVersion: 1;
  provider: string | null;
  evidenceLevel: string | null;
  verifiedInHeadless: HandoffRouteBucket[];
  verifiedInOfficialIde: HandoffRouteBucket[];
  handoffRequired: HandoffItem[];
  summary: {
    headlessCoveredRoutes: number;
    officialVerifiedRoutes: number;
    handoffRequiredCount: number;
    requiredCount: number;
    advisoryCount: number;
    requiresManualOrOfficialHandoff: boolean;
  };
  globalNotes: string[];
}

export function computeArtifactFingerprint(artifactRoot: string): Promise<ArtifactFingerprintResult>;
export function buildHandoffManifest(opts?: {
  artifactRoot?: string | null;
  provider?: string | null;
  evidenceLevel?: string | null;
  riskProfile?: Record<string, unknown> | null;
  routeRiskProfile?: Record<string, unknown> | null;
  results?: Array<Record<string, unknown>>;
  visitedRoutes?: string[];
  wxApiStubsUsed?: string[];
  builtInStubHits?: string[];
  hybridSummary?: Record<string, unknown> | null;
}): HandoffManifest;
export interface HandoffExportResult {
  outDir: string;
  sourceRunId: string;
  artifactSha256: string | null;
  requiredCount: number;
  advisoryCount: number;
  requiredRoutes: string[];
  slicedCaseCount: number;
  synthesizedCaseCount: number;
  files: {
    manifestPath: string;
    contractPath: string;
    ticketPath: string;
  };
  commands: {
    runOfficial: string;
    mergeBack: string;
  };
  handoff: HandoffManifest;
}

export interface HandoffMergeResult {
  dir: string;
  runId: string;
  manifest: Record<string, unknown>;
  results: unknown[];
  gate: GateResult;
  releasePolicy: Record<string, unknown>;
  htmlReport: string;
  aiSummaryPath: string;
}

export function exportHandoffPackage(runDir: string, opts?: { outDir?: string | null }): Promise<HandoffExportResult>;
export function mergeHandoffRun(opts: {
  headlessRunDir: string;
  officialRunDir: string;
  outDir?: string;
  gateOptions?: GateOptions;
}): Promise<HandoffMergeResult>;

export function analyzeArtifactRisk(artifactRoot: string): Promise<Record<string, unknown>>;
export function analyzeArtifactRiskByRoute(artifactRoot: string): Promise<Record<string, unknown>>;
export const WECHAT_DEVICE_PRESETS: Record<string, Record<string, unknown>>;
export function listDevicePresets(): string[];
export function resolveDeviceProfile(device: string | Record<string, unknown>): Record<string, unknown>;
export function runDeviceMatrix(opts: Record<string, unknown>): Promise<{ dir: string; htmlReport: string; summary: Record<string, unknown> }>;
export function generateDeviceMatrixHtml(summary: Record<string, unknown>, opts?: Record<string, unknown>): Promise<string>;
export interface UxAuditCoverage {
  mode: string;
  supportedRules: string[];
  unsupportedRules: string[];
}

export interface UxScorecard {
  pass: boolean;
  score: number;
  grade: 'A' | 'B' | 'C' | 'D';
  errorCount: number;
  warningCount: number;
  byCategory?: Record<string, { errors: number; warnings: number }>;
  thresholds?: { minScore: number; maxErrors: number; maxWarnings: number | null };
  checked?: { interactive: number; textNodes: number; images: number };
  viewport?: { width: number; height: number } | null;
  telemetry: Record<string, number>;
  auditCoverage?: UxAuditCoverage;
  issues: Array<{
    rule: string;
    category: string;
    severity: 'error' | 'warning';
    selector: string;
    text: string;
    rect: { x: number; y: number; width: number; height: number } | null;
    message: string;
    suggestion?: string;
    metrics?: Record<string, unknown>;
  }>;
}

export function auditBrowserDomUx(browserPage: unknown, opts?: Record<string, unknown>): Promise<Record<string, unknown>>;
export function buildUxScorecard(auditResult: Record<string, unknown>, opts?: Record<string, unknown>): UxScorecard;
export function computeStateDiff(before: unknown, after: unknown): Array<Record<string, unknown>>;
export function buildAiRunSummary(opts?: {
  manifest?: Record<string, unknown>;
  results?: Array<Record<string, unknown>>;
  gate?: GateResult | null;
  extraSecretValues?: Iterable<string> | null;
}): Record<string, unknown>;
export function computeRouteCoverage(miniprogramRoot: string, results?: Array<Record<string, unknown>>): Promise<Record<string, unknown>>;
export function buildPageFlowGraph(results?: Array<Record<string, unknown>>): Record<string, unknown>;
export function buildTimelineWaterfall(opts?: {
  caseStartAt?: number | null;
  caseDurationMs?: number;
  steps?: Array<Record<string, unknown>>;
  networkLogs?: Array<Record<string, unknown>>;
  setDataLog?: Array<Record<string, unknown>>;
}): Record<string, unknown>;
export function detectRedundantSetData(opts?: {
  setDataLog?: Array<Record<string, unknown>>;
  routeWxmlBindings?: Record<string, unknown> | null;
  options?: Record<string, unknown>;
}): Array<Record<string, unknown>>;
export function detectNetworkAnomalies(
  requestLogs?: Array<Record<string, unknown>>,
  options?: Record<string, unknown>
): Array<Record<string, unknown>>;
export function loadRouteWxmlBindings(miniprogramRoot: string, routes?: string[]): Promise<Record<string, unknown>>;
export function summarizeCpuProfile(profile: Record<string, unknown>, profilePath?: string | null): Record<string, unknown> | null;
export function detectMiniProgramArtifact(cwd?: string): Promise<{ artifactPath: string; miniprogramRoot: string; hint: string } | null>;
export function initMiniProgramProject(opts?: {
  cwd?: string;
  artifact?: string | null;
  outDir?: string | null;
  testDir?: string;
  ts?: boolean | null;
  force?: boolean;
  importFrom?: string;
  configImportFrom?: string;
  skipPreview?: boolean;
  device?: string;
}): Promise<Record<string, unknown>>;

export interface VisualSnapshotEntry {
  id: string;
  caseId: string;
  ac: string;
  iteration: number;
  stepIndex: number;
  target: string;
  baselineTargetPath: string | null;
  currentRelPath: string | null;
  baselineCopyRelPath: string | null;
  diffRelPath: string | null;
  status: 'MATCH' | 'CHANGED' | 'MISSING' | 'UPDATED' | 'CREATED';
  passed: boolean;
  needsReview: boolean;
  diffRatio: number | null;
  diffPixels: number | null;
  totalPixels: number | null;
  maxDiffRatio: number;
  maskedRegions: number;
  sizeMismatch: boolean;
  dimensions: Record<string, unknown> | null;
  error: string | null;
}

export interface VisualSnapshotsSummary {
  runId: string;
  runDir: string;
  device: string | null;
  total: number;
  matched: number;
  changed: number;
  missing: number;
  updated: number;
  created: number;
  needsReview: number;
  items: VisualSnapshotEntry[];
}

export function normalizeUpdateSnapshotsMode(opts?: {
  updateSnapshots?: UpdateSnapshotsMode | boolean | string | null;
  updateBaselines?: boolean;
}): UpdateSnapshotsMode;

export function collectVisualSnapshotsFromRun(runDir: string): Promise<VisualSnapshotsSummary>;

export function generateSnapshotsReviewHtml(
  runDir: string,
  opts?: { title?: string | null }
): Promise<string>;

export function approveVisualSnapshots(
  runDir: string,
  opts?: { ids?: string[] | null; all?: boolean; includeMissing?: boolean; dryRun?: boolean }
): Promise<{
  ok: boolean;
  runId: string;
  runDir: string;
  dryRun: boolean;
  approvedCount: number;
  skippedCount: number;
  approved: Array<{
    id: string;
    previousStatus: string;
    baselinePath: string;
    sourcePath: string;
    beforeSha256: string | null;
    afterSha256: string;
    written: boolean;
  }>;
  skipped: Array<{ id: string; status: string; reason: string }>;
}>;

export const PR_COMMENT_MARKER_PREFIX: string;

export function buildStickyPrMarker(markerKey?: string): string;

export function formatStickyPrComment(
  runDir: string,
  opts?: {
    title?: string | null;
    markerKey?: string;
    gateOptions?: GateOptions;
    reportUrl?: string | null;
    maxFailures?: number;
  }
): Promise<{
  marker: string;
  ok: boolean;
  verdict: string;
  markdown: string;
  stats: {
    cases: number;
    passedCases: number;
    routeCoveragePct: number | null;
    uxScore: number | null;
    perfWarnings: number;
    snapshotsNeedsReview: number;
  };
}>;

export function upsertGitHubPrComment(opts: {
  body: string;
  marker: string;
  repo: string;
  prNumber: number | string;
  token: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}): Promise<{
  ok: boolean;
  action: 'created' | 'updated';
  commentId: number | null;
  htmlUrl: string | null;
  repo: string;
  prNumber: number;
  marker: string;
}>;

export interface PngPixelDiffResult {
  pass: boolean;
  identicalBytes: boolean;
  sizeMismatch: boolean;
  leftSize: { width: number; height: number } | null;
  rightSize: { width: number; height: number } | null;
  diffPixels: number | null;
  totalPixels: number | null;
  diffRatio: number | null;
  similarityPct: number | null;
}

export interface ParityScorecard {
  grade: 'A+' | 'A' | 'B' | 'C' | 'D' | 'BLOCKED' | 'N/A';
  logicGrade: 'A+' | 'A' | 'B' | 'C' | 'D' | 'BLOCKED' | 'N/A';
  visualGrade: 'A+' | 'A' | 'B' | 'C' | 'D' | 'BLOCKED' | 'INCOMPARABLE' | 'N/A';
  uxGrade: 'A+' | 'A' | 'B' | 'C' | 'D' | 'N/A';
  parityWarnings: string[];
  overallParityPct: number | null;
  logicParityPct: number | null;
  visualParityPct: number | null;
  rawVisualParityPct?: number | null;
  comparableCases: number;
  divergedCases: number;
  uxParity: {
    leftAvgScore: number | null;
    rightAvgScore: number | null;
    uxScoreDelta: number | null;
    sharedRules: string[];
    leftOnlyRules: string[];
    rightOnlyRules: string[];
    ruleJaccardPct: number | null;
    ruleRecallPct: number | null;
  };
  screenshotParity: {
    visualMode?: 'same-engine-strict' | 'cross-engine-structural';
    comparedCount: number;
    matchedCount: number;
    rawMatchedCount?: number;
    sizeMismatchCount: number;
    avgPixelSimilarityPct: number | null;
    avgContentAaSimilarityPct?: number | null;
    avgStructuralSsimPct?: number | null;
    maxTileNonAaDiffPct?: number | null;
    pairs: Array<Record<string, any>>;
  };
  ecosystemMatrix?: Array<Record<string, any>>;
}

export interface StructuredDiffReport {
  status: 'MATCH' | 'DIVERGED' | 'PARTIAL_CAPABILITY_DIFF' | 'BOTH_FAILED' | 'BLOCKED';
  left: Record<string, any>;
  right: Record<string, any>;
  summary: {
    total: number;
    match: number;
    bothFailed: number;
    blocked: number;
    logicDiff: number;
    visualDiff: number;
    capabilityDiff: number;
    speedupRatio: number | null;
  };
  parityScorecard: ParityScorecard;
  comparisons: Array<Record<string, any>>;
}

export function comparePngBuffersNode(
  bufA: Buffer,
  bufB: Buffer,
  options?: { channelTolerance?: number; maxDiffRatio?: number }
): PngPixelDiffResult;

export function computeStructuredDiff(
  leftDir: string,
  rightDir: string,
  options?: {
    compareScreenshots?: boolean;
    channelTolerance?: number;
    maxPixelDiffRatio?: number;
    ecosystemMatrix?: Array<Record<string, any>>;
  }
): Promise<StructuredDiffReport>;

export function formatParityScorecardMarkdown(diffReport: StructuredDiffReport): string;

export function renderParityDashboardHtml(
  diffReport: StructuredDiffReport,
  options?: { title?: string }
): string;

export interface BuiltInWxShimCatalogEntry {
  api: string;
  kind: 'behavior-patch' | 'synthetic-shim' | 'noop-stub';
  note: string;
}

export const BUILT_IN_WX_SHIM_CATALOG: BuiltInWxShimCatalogEntry[];

export function matchesRoutePattern(route: string, patterns: string | RegExp | Array<string | RegExp>): boolean;

export function resolveAffectedRoutesFromChangedFiles(
  artifactRoot: string,
  changedFiles: string[]
): Promise<{ routes: string[]; globalChange: boolean; normalizedFiles: string[] }>;

export function scanArtifactWxApiGaps(
  artifactRoot: string,
  supportedApiNames?: string[],
  builtInShimCatalog?: BuiltInWxShimCatalogEntry[]
): Promise<{
  totalDetectedApis: number;
  supportedCount: number;
  missingCount: number;
  missingApis: Array<{ api: string; count: number; files: string[] }>;
  builtInShimsCount: number;
  builtInShimsUsed: Array<{ api: string; kind: BuiltInWxShimCatalogEntry['kind']; count: number; files: string[]; note: string }>;
  noopStubsCount: number;
  noopStubsUsed: Array<{ api: string; kind: 'noop-stub'; count: number; files: string[]; note: string }>;
}>;

export function formatRejectionReason(reason: unknown, serialized?: unknown): string;

export function summarizeRejectionsForMcp(
  list: Array<Record<string, unknown>>,
  options?: { maxGroups?: number }
): Array<{ kind: 'runtime' | 'mock-miss'; message: string; count: number; at?: string; detail?: unknown }>;
