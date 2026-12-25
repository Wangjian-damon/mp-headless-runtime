import type {
  Contract,
  ExpectedFailSpec,
  LocatorSpec,
  MaskRect,
  MocksConfig,
  MpTestConfig,
  ProviderName,
  RequestCodec,
  RequestMockRule,
  TraceMode,
  UpdateSnapshotsMode,
  UxAuditCoverage,
  UxScorecard
} from './index.js';

export type { UxAuditCoverage, UxScorecard };

export interface MpLocator {
  readonly spec: LocatorSpec;
  locator(selectorOrOpts: string | LocatorSpec): MpLocator;
  within(parent: MpLocator | string | LocatorSpec): MpLocator;
  nth(index: number): MpLocator;
  first(): MpLocator;
  last(): MpLocator;
  filter(opts: { hasText?: string }): MpLocator;
  tap(opts?: { force?: boolean; settleMs?: number }): Promise<unknown>;
  click(opts?: { force?: boolean; settleMs?: number }): Promise<unknown>;
  longpress(opts?: { detail?: Record<string, unknown>; settleMs?: number }): Promise<unknown>;
  fill(value: string, opts?: { settleMs?: number }): Promise<unknown>;
  input(value: string, opts?: { settleMs?: number }): Promise<unknown>;
  blur(value?: string, opts?: { settleMs?: number }): Promise<unknown>;
  change(value: unknown, opts?: { settleMs?: number }): Promise<unknown>;
  confirm(value?: string, opts?: { settleMs?: number }): Promise<unknown>;
  trigger(event: string, detail?: unknown, opts?: { settleMs?: number }): Promise<unknown>;
  scroll(opts?: { scrollTop?: number; reachBottom?: boolean; pullDownRefresh?: boolean; scrollToLower?: boolean }): Promise<unknown>;
  count(): Promise<number>;
  isVisible(): Promise<boolean>;
  boundingBox(): Promise<{ x: number; y: number; width: number; height: number; inViewport: boolean } | null>;
  screenshot(name?: string): Promise<{ path: string; relPath: string; sha256: string; boundingBox: { x: number; y: number; width: number; height: number } | null }>;
  getAttribute(attrName: string): Promise<string | null>;
  inputValue(): Promise<string>;
  textContent(): Promise<string>;
  isDisabled(): Promise<boolean>;
  isChecked(): Promise<boolean>;
  waitFor(opts?: { state?: 'attached' | 'detached' | 'visible' | 'hidden'; timeout?: number }): Promise<unknown>;
}

export interface MpPage {
  locator(selectorOrOpts: string | LocatorSpec): MpLocator;
  getByText(text: string): MpLocator;
  getByPlaceholder(placeholder: string): MpLocator;
  getByRole(role: string, opts?: { name?: string }): MpLocator;
  getById(id: string): MpLocator;
  goto(route: string, opts?: { mode?: 'reLaunch' | 'navigateTo'; settleMs?: number }): Promise<void>;
  switchTab(route: string): Promise<unknown>;
  back(delta?: number, opts?: { settleMs?: number }): Promise<unknown>;
  waitForText(expected: string, timeoutMs?: number): Promise<unknown>;
  waitForSelector(selectorOrOpts: string | LocatorSpec, opts?: { state?: 'attached' | 'detached' | 'visible' | 'hidden'; timeout?: number }): Promise<unknown>;
  wait(ms?: number): Promise<unknown>;
  /**
   * Simulates mobile soft-keyboard height in px (`browser-visual` renders an occlusion overlay and fires `wx.onKeyboardHeightChange`;
   * on `official-ide`, only `heightPx === 0` calls `wx.hideKeyboard` — positive keyboard heights cannot be synthesized by DevTools automator).
   */
  setKeyboardHeight(heightPx: number): Promise<unknown>;
  screenshot(name?: string, opts?: { fullPage?: boolean; includeWeChatChrome?: boolean }): Promise<{ path: string; relPath: string; sha256: string }>;
  routeInfo(): Promise<{ route: string | null; query: Record<string, unknown>; stackDepth: number; routes: string[] }>;
  pageData(): Promise<Record<string, unknown> | null>;
  toast(): Promise<Record<string, unknown> | null>;
  modal(): Promise<Array<Record<string, unknown>>>;
  navTitle(): Promise<string | null>;
  requests(): Promise<Array<Record<string, unknown>>>;
  storage(): Promise<Record<string, unknown>>;
  snapshot(opts?: { maxNodes?: number; includeStaticText?: boolean }): Promise<{ tree: string; stats: Record<string, unknown> }>;
  diagnostics(): Promise<unknown[]>;
  uxAudit(opts?: UxAuditOptions): Promise<UxScorecard>;
}

export interface UxAuditOptions {
  minScore?: number;
  maxErrors?: number;
  maxWarnings?: number;
  minTapTargetPx?: number;
  minContrast?: number;
  minFontSizePx?: number;
  maxSetDataBytes?: number;
  maxSetDataBurst?: number;
  slowInteractionMs?: number;
  ignoreRules?: string[];
}

export interface MpController {
  mockRequest(urlOrRegex: string | RegExp, response: unknown, opts?: Partial<RequestMockRule>): Promise<void>;
  route(urlOrRegex: string | RegExp, response: unknown, opts?: Partial<RequestMockRule>): Promise<void>;
  mockSse(urlOrRegex: string | RegExp, chunks: RequestMockRule['chunks'], opts?: Partial<RequestMockRule>): Promise<void>;
  mockModal(def: unknown): Promise<void>;
  mockWxApi(apiName: string, result: unknown): Promise<void>;
  setStorage(kv: Record<string, unknown>): Promise<void>;
  clearRequests(): Promise<void>;
}

export interface BaseFixtures {
  mp: MpController;
  page: MpPage;
}

export interface TestCaseMeta {
  id?: string;
  ac?: string;
  title?: string;
  summary?: string;
  route?: string;
  storage?: Record<string, unknown>;
  mocks?: MocksConfig;
  systemInfo?: Record<string, unknown>;
  bootMode?: 'entry-navigate' | 'direct';
  provider?: ProviderName;
  requireOfficialIde?: boolean;
  retries?: number;
  timeoutMs?: number;
  strictMocks?: boolean;
  initialSettleMs?: number;
  allowUnhandledRejections?: boolean;
  expectedFail?: boolean | string | ExpectedFailSpec;
  reason?: string;
  tags?: string[];
}

export type FixtureDef<T, F extends BaseFixtures> = (fixtures: F, use: (value: T) => Promise<void>) => Promise<void> | void;

export interface TestType<F extends BaseFixtures = BaseFixtures> {
  (title: string, fn: (fixtures: F) => Promise<void> | void): void;
  (title: string, meta: TestCaseMeta, fn: (fixtures: F) => Promise<void> | void): void;
  skip: {
    (title: string, fn?: (fixtures: F) => Promise<void> | void): void;
    (title: string, meta: TestCaseMeta, fn?: (fixtures: F) => Promise<void> | void): void;
  };
  only: {
    (title: string, fn: (fixtures: F) => Promise<void> | void): void;
    (title: string, meta: TestCaseMeta, fn: (fixtures: F) => Promise<void> | void): void;
  };
  fail: {
    (title: string, fn: (fixtures: F) => Promise<void> | void): void;
    (title: string, meta: TestCaseMeta, fn: (fixtures: F) => Promise<void> | void): void;
  };
  describe: {
    (name: string, fn: () => void): void;
    skip(name: string, fn: () => void): void;
    only(name: string, fn: () => void): void;
  };
  beforeEach(fn: (fixtures: F) => Promise<void> | void): void;
  afterEach(fn: (fixtures: F) => Promise<void> | void): void;
  use(opts: Partial<TestCaseMeta>): void;
  step<T>(label: string, fn: () => Promise<T> | T): Promise<T>;
  extend<Extra extends Record<string, unknown>>(
    fixtures: { [K in keyof Extra]: FixtureDef<Extra[K], F> }
  ): TestType<F & Extra>;
}

export interface PageMatchers {
  toHaveText(expected: string | RegExp, opts?: { timeout?: number }): Promise<void>;
  toContainText(expected: string | RegExp, opts?: { timeout?: number }): Promise<void>;
  toHaveRoute(expectedRoute: string, opts?: { depth?: number; query?: string | Record<string, unknown>; timeout?: number }): Promise<void>;
  toHaveToast(expectedOrOpts: string | { expected?: string; includes?: string }, opts?: { timeout?: number }): Promise<void>;
  toHaveModal(includesOrOpts: string | { includes?: string; minCount?: number }): Promise<void>;
  toHaveNavTitle(expected: string): Promise<void>;
  toHaveRequest(urlIncludes: string, opts?: { method?: string; queryParams?: Record<string, unknown>; bodyContains?: unknown; headerContains?: Record<string, string>; minCount?: number; maxCount?: number; timeout?: number }): Promise<void>;
  toHaveStorage(key: string, expected: unknown): Promise<void>;
  toHaveNoOverflow(tolerancePx?: number): Promise<void>;
  toHaveNoOverlap(selector?: string, tolerancePx?: number): Promise<void>;
  toHaveNoTextTruncation(selector?: string, tolerancePx?: number): Promise<void>;
  toPassUxAudit(opts?: UxAuditOptions): Promise<void>;
  toMatchScreenshot(baseline: string, opts?: { maxDiffRatio?: number; channelTolerance?: number; createBaselineIfMissing?: boolean; updateBaseline?: boolean; mask?: Array<string | MaskRect> }): Promise<void>;
  readonly not: Omit<PageMatchers, 'not'>;
}

export interface LocatorMatchers {
  toBeVisible(opts?: { timeout?: number }): Promise<void>;
  toBeHidden(opts?: { timeout?: number }): Promise<void>;
  toHaveCount(expectedOrRange: number | { expected?: number; min?: number; max?: number }, opts?: { timeout?: number }): Promise<void>;
  toHaveText(expected: string | RegExp, opts?: { timeout?: number }): Promise<void>;
  toContainText(expected: string | RegExp, opts?: { timeout?: number }): Promise<void>;
  toHaveCSS(propertyName: string, expected: string | RegExp, opts?: { timeout?: number }): Promise<void>;
  toBeInViewport(opts?: { timeout?: number }): Promise<void>;
  toBeDisabled(opts?: { timeout?: number }): Promise<void>;
  toBeEnabled(opts?: { timeout?: number }): Promise<void>;
  toBeChecked(opts?: { timeout?: number }): Promise<void>;
  toHaveValue(expected: string | RegExp, opts?: { timeout?: number }): Promise<void>;
  toHaveAttribute(attrName: string, expected?: string | RegExp, opts?: { timeout?: number }): Promise<void>;
  toMatchScreenshot(baseline: string, opts?: { maxDiffRatio?: number; channelTolerance?: number; createBaselineIfMissing?: boolean; updateBaseline?: boolean }): Promise<void>;
  readonly not: Omit<LocatorMatchers, 'not'>;
}

export interface ValueMatchers {
  toBe(expected: unknown): void;
  toEqual(expected: unknown): void;
  toContain(item: unknown): void;
  toMatch(pattern: string | RegExp): void;
  toBeTruthy(): void;
  toBeFalsy(): void;
  toBeNull(): void;
  toBeUndefined(): void;
  toBeDefined(): void;
  toBeGreaterThan(n: number): void;
  toBeGreaterThanOrEqual(n: number): void;
  toBeLessThan(n: number): void;
  toBeLessThanOrEqual(n: number): void;
  toHaveLength(n: number): void;
  toHaveProperty(key: string, value?: unknown): void;
  readonly not: Omit<ValueMatchers, 'not'>;
}

export interface ExpectApi {
  (actual: MpPage): PageMatchers;
  (actual: MpLocator): LocatorMatchers;
  (actual: unknown): ValueMatchers;
  soft: ExpectApi;
}

export const test: TestType<BaseFixtures>;
export const expect: ExpectApi;

export function discoverTestFiles(opts?: {
  testDir?: string | null;
  specs?: string[] | null;
  testMatch?: string | RegExp;
}): Promise<string[]>;

export function runProgrammaticTests(opts: {
  artifact: string;
  files?: string[];
  defineSuite?: (t: TestType<BaseFixtures>, e: ExpectApi) => Promise<void> | void;
  suiteName?: string;
  outDir?: string;
  provider?: ProviderName | Record<string, unknown>;
  retries?: number;
  caseTimeoutMs?: number;
  globalTimeoutMs?: number;
  maxFailures?: number;
  shard?: string | { index: number; total: number } | null;
  grep?: string | RegExp | null;
  acFilter?: string[] | null;
  trace?: TraceMode;
  strictMocks?: boolean;
  updateBaselines?: boolean;
  updateSnapshots?: UpdateSnapshotsMode | boolean;
  networkMode?: 'mock' | 'passthrough';
  allowHosts?: string[];
  replayMocksPath?: string | null;
  sharedDefaults?: { sharedStorage?: Record<string, unknown>; sharedMocks?: MocksConfig } | null;
  requestCodec?: RequestCodec | null;
  defaultRoute?: string | null;
  uxAudit?: boolean | Record<string, unknown>;
  bootMode?: 'entry-navigate' | 'direct';
  cpuProfile?: boolean;
}): Promise<{
  dir: string;
  runId: string;
  manifest: Record<string, unknown>;
  results: Array<Record<string, unknown>>;
  contract: Contract;
}>;

export function defineConfig(config: MpTestConfig): MpTestConfig;
