# Changelog

All notable changes to `mp-headless-runtime` are documented in this file.

## [1.6.0] - 2026-12-25

### Added (Subpath/Behavior Observers, Dual-Engine Viewport Parity & Cross-Engine Visual Metrics)
- **WeChat Subpath, Wildcard & Behavior Observer Fidelity (`src/core/shims/observer-fidelity.mjs`, `src/core/simulator-adapter.mjs`)**:
  - Added full WeChat `observers` support for nested subpaths (`field.value`, `items[0].name`), wildcards (`field.**`, `**`), comma-separated multi-field observers, and `Behavior`-defined (including nested `Behavior`) observers alongside component observers without double-firing or mutating shared definitions.
- **Official WeChat DevTools Deep UX Audit, `auditCoverage` & Dual-Engine `wxApiMocks` (`src/providers/official-ide.mjs`, `src/core/network-mocks.mjs`, `src/core/runner/programmatic-handles.mjs`, `types/index.d.ts`)**:
  - Upgraded `official-ide` `runUxAudit` to pierce nested custom components for `tap-target-size`, `small-font`, `safe-area-overlap`, `horizontal-overflow`, and `broken-image`, exposing explicit `UxScorecard.auditCoverage` (`mode`, `supportedRules`, `unsupportedRules`) in runtime & TypeScript definitions.
  - Wired `mocks.wxApi` and runtime `mp.mockWxApi()` uniformly across `browser-visual`, `headless-logic`, and `official-ide` (via `miniProgram.mockWxMethod` with per-case restore and transparent `usedWxStubs()` disclosure), including WeChat single-slot `wx.getRecorderManager()` and async `wx.chooseMedia()` cancel/success flows.
- **Authentic WeChat Chrome Geometry, `transformRpx` Flooring & Visual Fidelity (`src/providers/visual/wechat-chrome.mjs`, `src/providers/visual/wxss-projector.mjs`, `src/providers/visual/dom-geometry-bridge.mjs`, `src/providers/browser-visual.mjs`, `src/cli.mjs`)**:
  - Added `--viewport`, `--dpr`, `--wechat-chrome`, `--status-bar-height`, and `--safe-bottom` CLI/runtime options plus `env(safe-area-inset-*)` / `constant(safe-area-inset-*)` projection, fullscreen modal clamping between native NavBar and TabBar, `app.json` `"style": "v2"` borderless buttons, guarded `scrollIntoView` in `assertActionable`, and `fullPage` bottom-fixed footer docking.
  - Aligned `convertRpxToPx()` with WeChat `WAWebview.js` integer-floor `transformRpx` semantics (preserving `1rpx -> 1px` borders), aligned `<switch>` (`flex-shrink: 0`, `52×32`, `color` tinting), and removed artificial `-webkit-font-smoothing: antialiased` override.
- **Zero-Dependency Cross-Engine Visual Parity Metrics (`src/core/visual-metrics.mjs`, `src/core/diff.mjs`, `src/core/signoff.mjs`, `types/index.d.ts`)**:
  - Preserved strict 5% full-frame pixel parity for same-engine comparisons (`visualMode: 'same-engine-strict'`) while introducing transparent cross-engine structural evaluation (`visualMode: 'cross-engine-structural'`): status-bar-only top ROI exclusion (`ignoreTopPx`), Vysniauskas 3×3 AA filter (`contentAaSimilarityPct`), Kotsarenko–Ramos YIQ perceptual color delta, Wang 8×8 luminance SSIM (`structuralSsimPct`), and 64×64 local spatial tile regression guard (`maxTileNonAaDiffPct`), reported side-by-side with raw `avgPixelSimilarityPct` and `rawVisualParityPct` across JSON, Markdown, HTML diff dashboard, and signoff reports.

### Added (Experiment-Driven Architecture & L1–L4 Quality Gates)
- **Single-Realm VM & Cross-Session `vm.Script` Cache (`src/core/shims/cached-module-loader.mjs`, `src/core/shims/runtime-wx-shims.mjs`)**:
  - Replaced per-module `vm.runInNewContext()` execution with a single per-session `vm.createContext()` realm plus a two-tier compiled `vm.Script` cache (`WeakMap<artifactSource>` zero-hash O(1) intra-run fast path + bounded global SHA-1 LRU without retaining source strings), cutting warm multi-case cold-boot module load time by ~78–86% while preserving 100% per-session closure isolation and cross-module `instanceof` (`Array`, `Date`, `Error`, `RegExp`, `Promise`) integrity.
- **Lazy Visual Asset & Style Loading (`src/providers/visual/wxss-projector.mjs`, `src/providers/browser-visual.mjs`)**:
  - Excluded `.js`/`.wxs` bodies from `virtualFiles` (keeping stat-only metadata for incremental change detection and on-demand component `styleIsolation` inspection), added `LazyAssetDataUriMap` so unused images/fonts perform zero disk reads or Base64 encoding on cold boot (`getLoadedCount() === 0`), parallelized directory/stat I/O, and overlapped Chromium startup with artifact preparation in `browser-visual.beginRun()`.
- **Adaptive Quiescence Engine (`settleStrategy: 'adaptive'`) & Render Flame Telemetry (`src/core/network-mocks.mjs`, `src/core/shims/cached-module-loader.mjs`, `src/core/shims/runtime-wx-shims.mjs`, `src/providers/headless-logic.mjs`, `src/providers/browser-visual.mjs`, `src/core/runner/shared-matchers.mjs`, `src/mcp/tools.mjs`)**:
  - Added `settleStrategy: 'adaptive'` (with `maxSettleMs` / `quietWindowMs`) that tracks in-flight `wx.request` calls, short one-shot timers (`<= 500ms`), pending `wx.nextTick`, and dirty renders to converge multi-stage cascading async forms without manual `initialSettleMs` or stalling on long `setInterval` heartbeats.
  - Surfaced structured `renderTelemetry` (`renderCount`, `fastRenderCount`, `fallbackCount`, `maxSingleRenderMs`, `totalRenderMs`, `slowRenders`, `vmModuleStats`) across `results.json`, `manifest.json`, and MCP `mp_launch` / `mp_reload` / `mp_diagnose`.
- **L1–L4 Automated Engineering & Anti-False-Green Gates (`scripts/check-engineering.mjs`, `src/core/gate.mjs`, `src/cli.mjs`, `src/mcp/tool-schemas.mjs`, `scripts/bench-comprehensive.mjs`)**:
  - **L1 Static Guardrails**: Added `MCP_SCHEMA_HANDLER_PARITY` (catches any handler `args.<prop>` missing from `tool-schemas.mjs`) and `FORBIDDEN_BARE_RUN_IN_NEW_CONTEXT` in `npm run check`.
  - **L2 Render Gates**: Added `maxFastRendererFallbacks` (`--max-fast-fallbacks`) and `maxSingleRenderMs` (`--max-render-ms`) to `evaluateGate`, CLI, and `mp_verify_gate`.
  - **L3 Contract Hygiene Gates**: Added per-case & manifest `deadMockRules` detection with `failOnDeadMocks` (`--fail-on-dead-mocks`) and allowlist-aware `maxUnmatchedEndpoints` + `unmatchedAllowlist` (`--max-unmatched-endpoints`, `--unmatched-allowlist`).
  - **L4 Benchmark Regression Suite**: Added Suite `S13` (VM realm fidelity, 1.8MB vendor + 120-component multi-session cache speedup, 1,100+ file lazy visual scale) and Suite `S14` (adaptive quiescence, render telemetry gate, anti-false-green hygiene gate) into `scripts/bench-comprehensive.mjs` with tracked `--compare` perf regression metrics.
- **Visual Fidelity, Custom-Component Drilling & Soft-Keyboard Occlusion (`src/providers/browser-visual.mjs`, `src/providers/headless-logic.mjs`, `src/providers/visual/dom-geometry-bridge.mjs`, `src/core/shims/runtime-wx-shims.mjs`, `src/core/runner/`)**:
  - Isolated synthetic native TabBar from page `position: fixed; bottom: 0` docks (eliminating false `ACTIONABILITY_OBSCURED` and `safe-area-overlap` errors), clamped `100vh` flex layouts above TabBar, mirrored `wx.pageScrollTo` into Chromium, and auto-drilled `getByPlaceholder` / `.input()` / `.blur()` into nested native `<input>` inside custom components (e.g. TDesign `<t-input>`).
  - Added Playwright-standard `expect(page|locator).toContainText(string | RegExp)` & `toHaveText(RegExp)`, built-in `wx.getRecorderManager` / `wx.chooseLocation` shims, `page.setKeyboardHeight(px)` soft-keyboard occlusion simulation (driving `wx.onKeyboardHeightChange`/`off`/`hideKeyboard` and Chromium `.mp-simulated-keyboard` hit-test overlay excluded from UX/overflow audits), and `page.screenshot(name, { fullPage: false })`.
- **Official WeChat DevTools Native Bridge Hardening (`src/providers/official-ide.mjs`, `src/providers/official/automator-dom-bridge.mjs`, `src/core/test-runner.mjs`, `src/core/runner.mjs`)**:
  - Passed `trustProject: true` by default, added deep custom-component Shadow DOM traversal (`findElementDeep` / `collectPageVisibleText`), cached `wx.getWindowInfo()` via `getWindowMetrics()` to eliminate deprecated `wx.getSystemInfoSync` warnings, added per-session PII-redacted `onConsole`/`onException` capture persisted into `results.json` `consoleLogs` & `diagnostics` (fixing latent `Array.map(serializeDiagnosticValue)` arity bug in `test-runner.mjs`), and added bounded cold-WebView `reLaunch` backoff retry.
- **AI-First Inner Loop (`--no-report`) & One-Page Human Sign-Off Pack (`src/cli.mjs`, `src/core/device-matrix.mjs`, `src/core/signoff.mjs`)**:
  - Added `--no-report` / `--ai-only` on `test`, `run`, and `--devices` matrix to skip heavy HTML/Markdown report generation while preserving sealed `gate.json` + `ai-summary.json` (and honoring explicit `--junit`/`--pr-summary` paths).
  - Added `signoff --run DIR [--official-run DIR] [--matrix-dir DIR]` generating a tamper-evident, XSS-safe offline `signoff.html` (KPI traffic lights, 1 hero keyframe per case with headless/official-IDE toggle, optional 4-device matrix row, sealed `manifest.json` `handoffRequired` real-device checklist, and signed JSON decision export) plus a concise `signoff-pr.md` summary.

## [1.5.1] - 2026-12-18

### Improved (v1.5.0 Field Feedback Optimizations)
- **Precision Value-Shape Redaction & Dual Contract SHA Provenance (`src/core/redaction.mjs`, `src/core/runner.mjs`, `src/core/test-runner.mjs`)**:
  - Eliminated false-positive redaction of non-secret business fields while keeping real PII/secrets redacted: preserves booleans (`is_allow_modify_phone`), small counters/enums (`uin_counter: 0`, `pay_pwd_check_type: "0"`), regex patterns (`^1[3-9]...`), pre-masked values (`6230********2487`), and recursively redacts container config objects (`auth_config`, `mobile_homepage_config`) instead of collapsing them to `"[REDACTED]"`.
  - Added configurable `redaction: { allowlist, typedPlaceholders }` (supporting semantic markers like `[REDACTED:phone]` / `[REDACTED:card]` / `[REDACTED:idcard]` / `[REDACTED:token]` / `[REDACTED:account]` / `[REDACTED:identity]` / `[REDACTED:secret]` when `typedPlaceholders: true`).
  - Preserved `manifest.contractSourceSha256` (pre-redaction source SHA) alongside `manifest.contractSha256` (sealed `contract.json` SHA) and added `manifest.redactionCount` / `manifest.redactedPaths` summary.
- **Memoized Per-Route Risk Scan, `mp_launch` Stage Timings & CLI `--route` / `--changed` Filtering (`src/core/risk-router.mjs`, `src/mcp/session-manager.mjs`, `src/mcp/tools.mjs`, `src/cli.mjs`, `src/core/runner.mjs`, `src/core/test-runner.mjs`)**:
  - Rewrote `analyzeArtifactRiskByRoute()` with single-pass JS sanitization, cross-route file/JSON/JS/unit memoization, optional selective `{ routes }` scanning, and artifact-fingerprint caching — eliminating redundant disk reads on 300+ route artifacts.
  - Added structured stage `timings` (`riskScanMs`, `providerBeginMs`, `providerOpenMs`, `snapshotMs`, `totalMs`) to `mp_launch` and `mp_reload`.
  - Added `--route <glob[,glob2]>` and `--changed <file1,file2>` (reverse component/JS dependency lookup via `resolveAffectedRoutesFromChangedFiles()`) to `run`, `test`, and `mp_verify_gate`.
- **`unhandledRejections` Noise Reduction & Object Rejection Formatting (`src/core/runner/shared-matchers.mjs`, `src/core/runner.mjs`, `src/core/test-runner.mjs`, `src/mcp/tools.mjs`)**:
  - Added `formatRejectionReason()` to extract `data.msg` / `errMsg` / `code` / `statusCode` / `url` or truncated JSON instead of displaying `"[object Object]"`.
  - Classified `No request mock matched in headless runtime` rejections as `kind: 'mock-miss'`, folded them per endpoint into `caseResult.mockMissRejections` & `manifest.mockMissRejectionsSummary` (instead of flooding `unhandledRejections` and `events.jsonl`), and grouped MCP `unhandledRejections` / `newUnhandledRejections` top-N with real `runtime` rejections prioritized first.
- **`mp_screenshot` Parameter Alignment & Strict Unknown-Argument Guard (`src/mcp/tool-schemas.mjs`, `src/mcp/tools.mjs`, `README.md`)**:
  - Accepted `path` as an alias for `outPath` in `mp_screenshot`, aligned response fields (`path` + `outPath`), auto-created parent directories, and added `UNKNOWN_TOOL_ARGUMENT` validation across MCP tools so misspelled parameters are never silently ignored.
- **Route-Level Risk Visibility, Built-In `wx.*` Shim Transparency & Deep Recursive Parser Regression Test (`src/core/handoff.mjs`, `src/core/shims/runtime-wx-shims.mjs`, `src/core/risk-router.mjs`, `tests/v151-feedback-optimizations.test.mjs`)**:
  - Surfaced `handoff.activeRouteRisk` (`riskLevel`, `requiresOfficialStrict`, `requiresOfficialSmart`, `complexParsers`, `strictNativeReasons`, `bridgedComponents`) and `complex-parser` advisory items in `mp_launch`, `mp_reload`, and `mp_diagnose`.
  - Exported `BUILT_IN_WX_SHIM_CATALOG` (explicitly documenting P1 built-in shims including `SDKVersion: '3.5.8'`, `wx.getStorageSync` returning `""` on missing keys, `wx.getUpdateManager`, and `wx.getRealtimeLogManager` no-op) and included `builtInShimsUsed` / `noopStubsUsed` inside `scanArtifactWxApiGaps()` (`inspect` & `mp_inspect_artifact`).
  - Added a dedicated unit regression test covering a 110+ nested-scope Taro + Vue3 recursive `<parser>` + `<trees>` page in `tests/v151-feedback-optimizations.test.mjs`.

## [1.5.0] - 2026-12-18

### Added (Ecosystem Fidelity, Official-IDE Parity Scorecard & Benchmark v3)
- **WeChat Two-Way Binding (`model:value` / `model:checked`) & Custom Form Controls (`wx://form-field` / `uni://form-field`) (`src/core/shims/fast-renderer-components.mjs`, `src/core/shims/fast-renderer.mjs`, `src/core/shims/event-fidelity-shim.mjs`)**:
  - Added full `model:prop="{{path}}"` bidirectional sync for custom components (including nested dot-path parent `setData` propagation) and handler-free native `<input>`, `<textarea>`, `<switch>`, and `<slider>` elements.
  - Added built-in `wx://form-field` and `uni://form-field` behavior support (`name`/`value` property sync, `<form bindsubmit>` value collection, and `<form bindreset>` reset closure).
- **Official-IDE Parity Scorecard & Zero-Dependency Pure-Node PNG Pixel Diff (`src/core/diff.mjs`, `src/cli.mjs`, `src/sdk.mjs`, `types/index.d.ts`)**:
  - Added `comparePngBuffersNode()` (pure `node:zlib` RGBA PNG pixel comparator requiring zero Chromium/C++ addons) and upgraded `computeStructuredDiff()` with a structured `parityScorecard` (`grade`, `overallParityPct`, `logicParityPct`, `visualParityPct`, `uxParity` score delta & rule Recall/Jaccard, and `screenshotParity` pixel similarity).
  - Exported `formatParityScorecardMarkdown()` and XSS-safe `renderParityDashboardHtml()`, and extended `mp-headless diff` with `--left-run`, `--right-run`, `--html`, and `--markdown` flags.
- **12-Suite / 63-Case Self-Upgrade Benchmark v3 & CI Regression Guard (`scripts/bench-comprehensive.mjs`, `scripts/bench-comprehensive/suite-s11-fast-renderer-and-scale.mjs`, `scripts/bench-comprehensive/suite-s12-ecosystem-and-parity.mjs`)**:
  - Added Suite `S11` (110+ component scale/perf ceiling, WXS VM security red-team probes, `fast-renderer` vs `@mpcore/simulator` differential equivalence, and `simIdRegistry` churn pruning/telemetry) and Suite `S12` (6-library / 3-framework real UI ecosystem compatibility matrix: Vant Weapp, TDesign MiniProgram, wot-design-uni, uView Plus, NutUI Taro, and WeUI Official + Official-IDE Parity Scorecard verification).
  - Added `--strict-probes`, `--compare <baseline.json>`, and `--max-perf-regression-pct <N>` CI gate flags (achieving 63/63 = 100%, P0=0/P1=0/P2=0).

### Security, Architecture & P2 Hardening
- **Hardened Fast WXS VM Sandbox (`src/core/shims/fast-wxml-engine.mjs`, `src/core/shims/fast-wxml-expr.mjs`, `src/core/shims/runtime-wx-shims.mjs`)**:
  - Isolated WXS module loading and WXML-invoked WXS calls inside a `codeGeneration: { strings: false, wasm: false }` VM context with zero host-realm object leakage (`module`, `exports`, `require`, `getDate`, `getRegExp`, and call arguments strictly isolated to VM realm), enforced `projectRoot` path containment on `require` / `<wxs src>` / `<import>` / `<include>`, and added load (500ms) & call (250ms) timeouts.
  - Prevented `runtime-wx-shims.mjs` from silently falling back to the unsandboxed upstream renderer on fatal WXS security/timeout errors, and exposed `__getFastRendererStats()` fallback telemetry.
- **Modular Fast-Renderer Split & Bounded Sim-ID Lifecycle (`src/core/shims/fast-renderer.mjs`, `src/core/shims/fast-renderer-components.mjs`, `src/core/shims/sim-id-registry.mjs`)**:
  - Split component resolution, property sync, batched lifecycle convergence, and relations into `fast-renderer-components.mjs` (`fast-renderer.mjs` reduced from 1,401 to ~850 lines), added WeChat-spec `wx:for` string/number iteration and removed-component `unlinked` callbacks, and added automatic `simIdRegistry` dead-entry pruning + `reLaunch`/`close` cleanup.
- **Cleared All Remaining P2 Fidelity & Protocol Gaps (`tests/v147-p2-and-fast-renderer-hardening.test.mjs`, `tests/v150-ecosystem-matrix-and-parity-scorecard.test.mjs`)**:
  - Scoped `instance.__lastInteractionEvent__` in `try/finally` across both enhanced and native dispatch (`event-fidelity-shim.mjs`) to eliminate stale `event.mark` leakage across programmatic `triggerEvent`.
  - Fixed `wxs-shim.mjs` optional chaining (`a?.b.constructor`, `a?.constructor`), `delete`/update expressions on `.constructor`, and ternary `getRegExp()` pattern-branch selection.
  - Skipped `opacity: 0` / `display: none` ancestor subtrees in `ux-audit.mjs`, supported arbitrary LSP header ordering (`Content-Type` before `Content-Length`) in `src/mcp/server.mjs`, and upgraded `risk-router.mjs` with single-pass comment/string sanitization plus bracket, destructuring, and optional-chain native API detection.

## [1.4.1] - 2026-12-18

### Performance (Deep Recursive Taro / Parser Rendering & Compact Sim IDs)
- **Fast Batched Page & Component Renderer (`src/core/shims/fast-renderer.mjs`, `src/core/shims/fast-wxml-engine.mjs`, `src/core/shims/fast-wxml-expr.mjs`, `src/core/simulator-adapter.mjs`)**:
  - Eliminated `@mpcore/simulator`'s `O(N_nodes * N_data)` `findObjectPaths` scans, per-render `cloneNode` deep copies, and `O(C^2)` full-page restart loops triggered when nested components call `setData()` inside `attached()`.
  - Added a zero-`eval` cached WXML expression compiler/evaluator (8,192-entry LRU AST cache, linear `O(N)` mustache scanner, safe WXS registry) and per-artifact cached WXML/include/import/WXS graph.
  - Batched `attached()` / `detached()` / `relations` / `ready()` lifecycle convergence and macrotask `requestRender` coalescing, reducing 110-component deep Taro parser launches from 10s–90s to ~120ms and steady-state renders from 1s–3s to ~15–25ms.
- **Compact `data-sim-node` / `data-sim-scope` IDs & Lazy WXML Serialization (`src/core/shims/sim-id-registry.mjs`, `src/providers/browser-visual.mjs`, `src/providers/visual/dom-geometry-bridge.mjs`, `src/mcp/snapshot.mjs`)**:
  - Replaced multi-kilobyte nested path attributes in serialized WXML and Chromium DOM with bidirectional `n<k>` / `s<k>` short IDs (omitting inherited `data-sim-scope` and pure structural `<block>` `data-sim-node` while preserving canonical paths in memory), shrinking deep-parser WXML by ~94.5% (1.58MB -> 87KB).
  - Made `rendered.wxml` lazily materialized on demand and added zero-allocation `estimateRawWxmlChars` for MCP snapshots so internal renders, `waitForStable`, event dispatch, and semantic snapshots incur zero WXML serialization cost.
- **Zero-Waste Polling & Action Fast Path (`src/providers/headless-logic.mjs`, `src/providers/browser-visual.mjs`, `src/core/shims/event-fidelity-shim.mjs`, `src/core/shims/runtime-wx-shims.mjs`)**:
  - Switched `waitForStable` to epoch-driven checks without `renderCostMs` lower-bound throttling, removed duplicate post-tap `waitForStable` passes and redundant pre/post `bumpRenderEpoch()` invalidations, reused `assertActionable` resolved `nodeId`/`epoch`, and added `O(1)` `rendered.__nodeById` lookup.

### Fixed & Hardened (P0/P1 Security, Concurrency, Gate Integrity & Runtime Fidelity)
- **Security, Redaction & Gate/Handoff Hardening (`src/core/redaction.mjs`, `src/core/gate.mjs`, `src/core/handoff-workflow.mjs`, `src/core/shard.mjs`, `src/core/ci-export.mjs`, `src/mcp/*`)**:
  - Extended cross-surface secret redaction across `contract.json`, MCP snapshots/`rawWxml`, and host console stdout; hardened `buildCommand` validation and redaction fuzzing.
  - Hardened `mergeHandoffRun`, `evaluateGate`, `mergeShardRuns`, and policy gates against self-merge/forgery, partial official route coverage, `repeat=0`, asset path traversal, missing `uxAudit`, and unbound `diffReport`.
  - Deduplicated concurrent cold `browser-visual` warm-pool launches (`session-manager.mjs`), made `resolveDeviceProfile` strictly idempotent, and fixed `hybrid` `**` globstar matching plus `uni.<api>` risk detection.
- **Runtime, Event & Visual Fidelity (`src/core/shims/*`, `src/providers/*`, `src/core/ux-audit.mjs`, `src/core/png-diff.mjs`, `src/core/native-shims/*`)**:
  - Hardened Chromium page-crash recovery on unchanged DOM, `SelectorQuery` post-`setData` freshness, `styleCache` dependency invalidation, WXSS projector edge cases, `PNG` `sizeMismatch`, `layoutAssert(noHorizontalOverflow)` parity, and UX audit blind spots.
  - Added semantic snapshot reorder detection, `hidden`/`display:none` exclusion, `mp_reload` route query preservation, virtual `miniprogram_npm` fingerprinting, multi-dynamic `tap`, `longpress` `mark`/capture, form `submit` under capture, `attached()` `triggerEvent`, host `bindtap`, `MapContext`, and `theme.json` support.

## [1.4.0] - 2026-12-15

### Added & Improved (Incremental Reload, Console Capture, WeChat Chrome & Actionable Handoff Closure)
- **Incremental `mp_reload` File/Asset Caching & Selective Style Invalidation (`src/providers/visual/wxss-projector.mjs`, `src/providers/browser-visual.mjs`, `src/providers/hybrid.mjs`)**:
  - Updated `loadVirtualFilesAndAssets(root, prevCache)` to reuse unchanged text files and base64-encoded image/font data URIs via `mtime+size` cache hits instead of re-reading and re-encoding unchanged multi-thousand-file bundles on every edit.
  - Added selective per-route `styleCache` invalidation on page-local edits and exposed `provider.getLastRefreshStats()` + `refreshStats` in `mp_reload`.
- **Per-Session Zero-Plaintext Mini-Program `console.*` Capture (`src/core/shims/runtime-wx-shims.mjs`, `src/providers/*`, `src/mcp/*`)**:
  - Subscribed to simulator `console` events into a bounded per-session ring buffer and redacted output using runtime secret taint collection + `redactForEvidence`.
  - Exposed `session.consoleLogs()` across providers and returned `consoleLogs` / `consoleErrorCount` in `mp_launch`, `mp_reload`, `mp_inspect_state`, `mp_diagnose` (with `CONSOLE_ERRORS` findings), plus `newConsoleLogs` in `mp_act`.
  - Added `includeUxAudit` to `mp_reload` so AI agents can reload, get semantic diff, inspect console logs, and audit UX in a single MCP round-trip (while extracting `src/mcp/tool-helpers.mjs`).
- **WeChat Native Navigation Bar / Floating Capsule Chrome & `capsule-overlap` Audit (`src/providers/browser-visual.mjs`, `src/core/ux-audit.mjs`, `src/mcp/tool-schemas.mjs`)**:
  - Added automatic non-interactive floating `.mp-simulated-capsule` projection on `navigationStyle: "custom"` routes plus opt-in `wechatChrome: true` / `mp_screenshot({ includeWeChatChrome: true })` `.mp-simulated-navbar` rendering synced with `wx.setNavigationBarTitle` and `wx.getMenuButtonBoundingClientRect()`.
  - Added `capsule-overlap` detection in `auditBrowserDomUx` to flag top-right interactive controls/labels colliding with the WeChat capsule button.
- **Actionable Handoff Package Export & Cryptographic Merge Closure (`src/core/handoff-workflow.mjs`, `src/cli.mjs`, `src/sdk.mjs`, `types/index.d.ts`)**:
  - Added `exportHandoffPackage` (`mp-headless handoff --run DIR`) to slice out-of-scope required routes into `handoff-contract.json`, synthesize smoke checks for uncovered required routes, and generate `handoff-ticket.md` without modifying sealed files.
  - Added `mergeHandoffRun` (`mp-headless handoff merge --headless DIR --official DIR --out DIR`) to cryptographically verify both runs against identical artifact SHA-256 hashes, deduplicate cases in favor of `official-ide`, resolve verified routes out of `handoffRequired`, and emit a newly sealed `HYBRID` release run achieving `RELEASE_GATE_PASS_HYBRID`.
- **Safe MCP `buildCommand` / `runBuild` & Extended Public UI Library Coverage (`src/mcp/build-runner.mjs`, `src/providers/visual/dom-geometry-bridge.mjs`, `tests/v141-ecosystem-ui-libraries.test.mjs`)**:
  - Added optional `buildCommand` / `buildCwd` / `buildTimeoutMs` to `mp_launch` and `runBuild` / `buildCommand` overrides to `mp_reload`, executing direct `shell: false` commands with metacharacter rejection (`UNSAFE_BUILD_COMMAND`), redacted bounded stdout/stderr tails, `SIGTERM -> SIGKILL` timeout handling, and live session preservation on `BUILD_FAILED` / `BUILD_TIMEOUT`.
  - Excluded `.mp-simulated-capsule` and `.mp-simulated-navbar` overlays from `captureBrowserDomGeometry` so simulated WeChat chrome never pollutes `SelectorQuery` geometry.
  - Verified `wot-design-uni`, `uview-plus`, and `nutui-taro` component conventions end-to-end under `browser-visual` and MCP quality gates.
- **P0/P1 Runtime & MCP Robustness Hardening (`src/mcp/*`, `src/providers/browser-visual.mjs`, `src/core/json-lenient.mjs`, `tests/v142-robustness-hardening.test.mjs`)**:
  - Isolated `wechatChrome` & `hybridFallback` in MCP warm pool keys (`buildWarmPoolKey`), added per-session serialized `withSessionLock` + busy-session reaper/LRU protection, auto-cleaned inline and temporary MCP screenshots, and added Chromium disconnect/page-crash self-healing in `browser-visual`.
  - Upgraded `build-runner.mjs` to terminate child+grandchild process trees cleanly (`detached` process groups / `taskkill`), hardened MCP stdio server against `EPIPE`, unbounded frame buffers, and hung shutdowns, upgraded artifact fingerprinting/caching to nanosecond `mtimeNs` with symlink cycle protection + `mp_reload.forceRefresh`, and added lenient read-only JSONC/BOM config parsing (`parseJsonLenient`).
- **Nested Custom-Component Query Piercing, Direct `ref`/`nodeId` Action Channel & Cross-Component Event Bubbling Fidelity (`src/core/shims/framework-shims.mjs`, `src/core/shims/event-fidelity-shim.mjs`, `src/providers/headless-logic.mjs`, `src/mcp/tools.mjs`, `tests/v143-nested-component-query-and-event-bubbling.test.mjs`)**:
  - Patched `HeadlessTestingNodeHandle.prototype.query` idempotently to use ancestor-scope prefix matching (while preserving direct-child `component` queries and component-scoped isolation), fixing selector/ref timeouts on nested `parser`/`trees`/`custom-select`/`picker` nodes.
  - Added direct live `nodeId` resolution in `mp_act({ ref })` and `headless-logic` (`resolveLiveHandle`) and skipped `hidden="true"` / `display: none` subtrees in `resolveCustomComponentTapTarget` so tapping component hosts never hijacks hidden modal `catchtap` masks.
  - Added `event-fidelity-shim.mjs` for full cross-component `tap` bubbling and `triggerEvent` fidelity: deletes empty/dynamic-empty `catchtap=""` bindings so they never swallow bubbling, collects ancestor `mark:*` attributes onto `event.mark`, supports `capture-bind`/`capture-catch`, `mut-bind` mutual exclusion, hyphenated/case-tolerant custom event bindings (`bindcustomtap` <-> `customTap`, `bindcustom-tap`), WeChat `catchtap="true"` stop-propagation idiom, slotted `!composed` boundary handling, and page-owned `selectOwnerComponent()`.

## [1.3.0] - 2026-12-14

### Added & Changed (AI Coding Fast Loop & Explicit Honest Handoff Release)
- **Zero-Stale MCP Warm Pool & Hot `mp_reload` Tool #14 (`src/core/artifact-fingerprint.mjs`, `src/mcp/session-manager.mjs`, `src/mcp/tools.mjs`, `src/providers/*`)**:
  - Added read-only metadata fingerprinting (`mtime+size` via `computeArtifactFingerprint`) across warm-pool acquisitions so rebuilt artifacts automatically invalidate cached bundles (`refreshArtifact`) while keeping the live Chromium browser instance warm.
  - Added MCP tool #14 **`mp_reload`**: rebuild-aware session hot-reload preserving active mocks, storage, and route (`snapshotMode: "diff" | "full" | "none"`, optional inline PNG screenshot & `handoff`).
  - Expanded MCP `mp_launch` with `device`, `viewport`, `colorScheme`, `officialRoutes`, `hybridFallback`, `autoEscalate`, `bootMode`, and expanded `mp_verify_gate` to execute `.spec.ts` / `.spec.mjs` or `testDir` directly alongside frozen contracts.
- **Cross-Module Risk Tracing, Built-In Stub Tracking & First-Class Structured `handoff` Manifest (`src/core/risk-router.mjs`, `src/core/handoff.mjs`, `src/core/shims/runtime-wx-shims.mjs`, `src/sdk.mjs`)**:
  - Upgraded `analyzeArtifactRiskByRoute` with local JS module graph scanning (`require` / `require.async` / `import` / `export ... from`, depth 6, skipping compiled runtime bundles) so page routes calling native APIs via helper modules accurately attribute `nativeApiSources`.
  - Tracked runtime built-in `wx.*` stub hits (`session.__mpBuiltInStubHits`) and surfaced first-class `handoff` (`verifiedInHeadless`, `verifiedInOfficialIde`, `handoffRequired` with `suggestedCommand` & `manualChecklist`) across `runner.mjs`, `test-runner.mjs`, `ai-summary.json`, `pr-comment.mjs`, `html-report.mjs`, and MCP tools (`mp_launch`, `mp_reload`, `mp_diagnose`, `mp_inspect_artifact`, `mp_verify_gate`).
- **First-Render `Page.onReady` & Navigation `wx.createSelectorQuery()` Real Chromium Geometry (`src/providers/visual/dom-geometry-bridge.mjs`, `src/providers/headless-logic.mjs`, `src/providers/browser-visual.mjs`)**:
  - Installed `configureSessionHook` prior to initial `reLaunch` and route-tagged `captureBrowserDomGeometry` with pending query queuing + `_selectorFlushDepth` flushing so `wx.createSelectorQuery()` inside `Page.onReady` and right after `wx.navigateTo` receives exact Chromium layout metrics instead of premature empty/static guesses.
- **Reproducible Zero-Network AI-Loop Benchmark (`scripts/bench-ai-loop.mjs`, `npm run bench:ai`)**:
  - Added deterministic 4-pillar benchmark verifying AI edit -> `mp_reload` latency & diff compression, 100% cross-module handoff recall with 0 false positives, 100% UX defect recall with 0 gradient/media/clipped-container false positives, and exact `Page.onReady` `SelectorQuery` geometry (`report/ai-loop-benchmark.json`).

### Fixed (Visual/UX False Positives & Reporting Honesty)
- **Visual/UX False-Positive Calibration (`src/providers/visual/wxss-projector.mjs`, `src/providers/browser-visual.mjs`, `src/core/ux-audit.mjs`)**:
  - Replaced `body { zoom: ... }` with typography-only `scaleCssFontSizes` + per-scale cache keys (`${route}@${fontScale}`) so `wechat-large-font` scales text cleanly without artificially inflating fixed `750rpx` box widths into false horizontal overflows.
  - Exempted `color-contrast` on non-flat CSS gradient / `backdrop-filter` / overlapping media (`img`, `canvas`, `svg`, `mp-video`) backgrounds unless separated by an opaque surface, and exempted `horizontal-overflow` when clipped inside an in-viewport `overflow: hidden|clip|auto|scroll` ancestor; preserved backwards-compatible legacy `ignoreRules` aliases (`tap-target-too-small`, `tiny-font`).
- **Honesty & Consistency Fixes (`src/providers/official-ide.mjs`, `src/core/diff.mjs`, `src/core/ci-export.mjs`)**:
  - Aligned `official-ide` `runUxAudit` rule names (`tap-target-size`, `small-font`), cropped `elementScreenshot` output PNGs to actual element bounds via Chromium `<canvas>`, and returned `{ pass: false, unsupported: true }` for unsupported `layoutCheck` operations instead of silent `pass: true`.
  - Classified double-failed provider comparisons (`ERROR`/`FAIL` on both sides) in `computeStructuredDiff` as `BOTH_FAILED` rather than `MATCH`, and recognized clean `HYBRID` sealed runs in `evaluatePolicyGate` as `RELEASE_GATE_PASS_HYBRID`.

## [1.2.0] - 2026-12-11

### Added
- **Bidirectional Chromium WebView Rendering Engine v2 (`src/providers/visual/dom-geometry-bridge.mjs`, `src/providers/browser-visual.mjs`, `src/providers/visual/wxss-projector.mjs`)**:
  - **Real `SelectorQuery` Geometry Feedback**: Wraps live `session.executeSelectorQuery()` (zero `node_modules` patching) so mini-program `wx.createSelectorQuery().select(...).boundingClientRect()` / `size` / `scrollOffset` / `computedStyle` receive real Chromium CSS layout measurements instead of static estimates.
  - **Real `<image bindload>` / `<image binderror>` Dispatch**: Automatically dispatches Chromium's decoded `naturalWidth` / `naturalHeight` back to WXML `bindload` / `binderror` handlers and re-syncs layout cleanly.
  - **Incremental In-Place DOM Patching**: Replaces full-page `setContent()` reloads on same-route updates via `DOMParser` + `replaceChildren` (zero `innerHTML`), preserving window/`scroll-view` scroll offsets and decoded fonts.
  - **Local Webfont Inlining & Built-In WeChat Widget Fidelity**: Inlines local `.ttf`, `.woff`, `.woff2`, `.otf`, and `.eot` iconfonts as offline base64 data URIs; adds authentic `<swiper current="N">` active-slide projection, `<progress percent="N">`, `<radio>`, `<checkbox>`, and WeChat `<button type="primary|warn" plain size="mini">` default styling.
- **Official WeChat DevTools (`official-ide`) Full UI/UX Gate Parity (`src/providers/official-ide.mjs`)**:
  - Added full `runUxAudit()` (real WeChat DevTools horizontal overflow, touch-target `<36px`, safe-area occlusion, tiny font `<11px`, and 0×0 broken-image auditing into unified `UxScorecard`), `compareScreenshots()` (pixel-level diff heatmap + selector/rect masks compatible with `--update-snapshots` & `snapshots approve`), `elementBoundingBox()`, `elementComputedStyle()`, `elementState()`, `elementScreenshot()`, `switchTab()`, `back()`, `longpress()`, `trigger()`, and `WECHAT_AUTOMATOR_PORT` auto-discovery.
- **Hybrid Smart Route Offloading & Automatic Blank-Screen Escalation (`src/providers/hybrid.mjs`, `src/core/risk-router.mjs`, `src/cli.mjs`, `action.yml`)**:
  - Added **`--official-routes`** / `officialRoutes` glob patterns (e.g. `['/pages/parser/*', '/pages/pay/*']`) to pin complex or business-critical visual pages directly to built-in WeChat DevTools while keeping 90% of routes on fast headless `browser-visual`.
  - Added **`autoEscalate: true` (default on in `hybrid`)**: automatically inspects headless render health (`assessHeadlessRenderHealth`) and seamlessly escalates blank complex-component screens or fatal headless render errors to local/WS WeChat DevTools when available (gracefully retaining headless with diagnostics on Linux runners without DevTools).
  - Enhanced `analyzeArtifactRiskByRoute()` to detect complex rich-text/parser components (`mp-html`, `towxml`, `wxParse`, `parser`) with opt-in `--route-complex-parsers` upfront routing.

## [1.1.0] - 2026-12-04

### Added
- **Playwright-Style Visual Snapshot Update Modes & Interactive Approval CLI (`src/core/snapshots.mjs`, `src/cli.mjs`, `src/sdk.mjs`)**:
  - Added `--update-snapshots [all|changed|missing|none]` (and `-u` shorthand for `--update-snapshots changed`, plus `updateSnapshots` in `mp-test.config.mjs` / `runContract` / `runProgrammaticTests` / `runDeviceMatrix`) across both programmatic `expect(page|locator).toMatchScreenshot()` and contract `visualDiff` steps:
    - `missing`: automatically creates missing baselines without touching existing ones.
    - `changed` (`-u`): creates missing baselines and updates only baselines whose pixel diff failed (zero git churn on matching baselines).
    - `all`: overwrites all baselines unconditionally (equivalent to legacy `--update-baselines`).
    - `none` (default): strict comparison without writing baselines.
  - Added **`mp-headless snapshots [review|list] --run DIR [--out snapshots-review.html]`**: generates a self-contained, XSS-safe offline visual approval workbench with **3-Up Trio**, interactive CSS `clip-path` **Curtain Slider**, **Blink Toggle**, **Diff Heatmap**, status filters, and copyable approve commands—without ever breaking `seal.json`.
  - Added **`mp-headless snapshots approve --run DIR [--id ID1,ID2 | --all] [--dry-run] [--no-missing]`**: promotes verified actual PNG captures to their tracked baseline paths with before/after SHA-256 audit output while keeping sealed evidence in `runDir` read-only.
- **Official First-Party Composite GitHub Action (`action.yml`, `ci-templates/github-actions.yml`)**:
  - Added first-party `uses: Wangjian-damon/mp-headless-runtime@v1` Composite GitHub Action with typed inputs (`artifact`, `config`, `test-dir`, `spec`, `contract`, `provider`, `device`, `devices`, `ux-audit`, `cpu-profile`, `min-route-coverage`, `min-ux-score`, `max-ux-errors`, `fail-on-perf-warnings`, `comment-pr`, `comment-key`, `upload-artifacts`) and outputs (`ok`, `verdict`, `run-dir`, `report-html`, `ux-score`, `route-coverage`).
  - Automatically installs Chromium when needed, generates `snapshots-review.html`, writes `GITHUB_STEP_SUMMARY`, posts/updates a sticky PR summary comment, uploads Report 3.0 + sealed evidence via `actions/upload-artifact@v4`, and enforces the quality gate exit code.
- **Zero-Plaintext Sticky GitHub PR Comment Summary Card (`src/core/pr-comment.mjs`, `mp-headless pr-comment`)**:
  - Added `mp-headless pr-comment --run DIR [--out FILE] [--marker-key KEY] [--report-url URL] [--post --pr N --repo OWNER/REPO]` (plus SDK exports `formatStickyPrComment`, `upsertGitHubPrComment`, `buildStickyPrMarker`).
  - Renders a redacted GitHub Flavored Markdown PR quality gate card with KPI table (Verdict, Cases/Assertions, Route Coverage, UX Scorecard, Perf Audits, Visual Snapshots, Duration/Device), Quality Threshold badges, collapsible Failed Cases, collapsible Visual Snapshot Diffs with approve CLI commands, and collapsible AI Suggested Coverage Gaps—and updates existing comments in place via an embedded sticky HTML marker (`GET` → `PATCH`/`POST`) to prevent PR comment spam.

## [1.0.1] - 2026-12-04

### Fixed (Live Post-Release Review)
- **Zero-Install `npx mp-headless-runtime` Default Bin (`package.json`)**:
  - Added `"mp-headless-runtime": "src/cli.mjs"` to `package.json#bin` so zero-install commands (`npx mp-headless-runtime init` and `npx -y mp-headless-runtime mcp`) resolve cleanly on npm 10+ without `could not determine executable to run`.
- **Official MCP Registry Live Validation & Automated OIDC Publishing (`server.json`, `.github/workflows/publish-mcp-registry.yml`)**:
  - Shortened `server.json#description` to 95 chars (`<= 100` limit enforced by `https://registry.modelcontextprotocol.io`, verified with `mcp-publisher validate server.json`).
  - Added GitHub Actions OIDC workflow (`.github/workflows/publish-mcp-registry.yml`) for automated Official MCP Registry publishing.
- **GitHub Pages Demo Zero-404 Favicon (`scripts/build-pages-demo.mjs`)**:
  - Added inline SVG `<link rel="icon">` to eliminate `/favicon.ico` 404 console noise on the live interactive demo hub.

## [1.0.0] - 2026-12-04

**First Stable Release (`v1.0.0` SemVer Guarantee)** — End-to-end verified across all 3 Mini Program stacks (**Native WeChat**, **Taro 3/4**, **UniApp Vue 2/3**) using 5 landmark open-source Mini Programs (`EastWorld/wechat-app-mall` 21.9k★, `wechat-miniprogram/miniprogram-demo` 7.2k★, `Tencent/tdesign-miniprogram-starter-retail`, `taroify/taroify` Taro 4.2.1, `feige996/unibest` UniApp Vue 3).

### Added
- **Official MCP Registry Manifest & Latest Protocol Negotiation (`server.json`, `package.json`, `src/mcp/server.mjs`)**:
  - Added standards-compliant `server.json` (`https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json`) and matching `package.json#mcpName` (`io.github.Wangjian-damon/mp-headless-runtime`) for Official MCP Registry / Smithery / Glama publishing.
  - Extended stdio MCP protocol negotiation to support `2025-11-25`, `2025-06-18`, `2025-03-26`, and `2024-11-05`.
- **Live CI-Generated Interactive Demo Site (`scripts/build-pages-demo.mjs`, `.github/workflows/pages.yml`)**:
  - Added automated GitHub Pages deployment publishing live interactive Report 3.0 (`report-3.0.html`) and 4-Device / Dark / 22px Care Large-Font Matrix (`matrix-report.html`) at `https://wangjian-damon.github.io/mp-headless-runtime/`.
- **Runnable 3-Stack Examples (`examples/`)**:
  - Added copy-pasteable starter templates for Native WeChat (`examples/native-weapp`), Taro TypeScript (`examples/taro-weapp`), and UniApp Vue 3 TypeScript (`examples/uniapp-vue3`).
- **`v1.0.0` SemVer Stability Contract**:
  - Frozen public exports (`mp-headless-runtime`, `mp-headless-runtime/test`, `mp-headless-runtime/mcp`), `types/*.d.ts` declarations, CLI command surface, contract `schemaVersion: 2`, `seal.json` attestation schema, and all 13 MCP tool names across `1.x`.

### Fixed (Real-World Taro 4.2 & UniApp Vue 3 Field Testing)
- **UniApp `tabBar.custom: true` Without Physical `custom-tab-bar/` (`src/core/shims/wxml-overlay.mjs`)**:
  - Discovered while testing `feige996/unibest`: UniApp apps commonly declare `"tabBar": { "custom": true }` to hide WeChat's native TabBar while rendering their own Vue TabBar inside page layouts (without a physical `custom-tab-bar/index.js` directory). Added a read-only in-memory virtual empty `custom-tab-bar/index.{js,json,wxml,wxss}` overlay so startup succeeds cleanly, synthetic `.mp-simulated-tabbar` stays suppressed, and artifact SHA-256 remains untouched.
- **Minified Vite UniApp Stack Detection in `mp-headless init` (`src/core/init.mjs`)**:
  - Improved `detectFrameworkStack()` to inspect `app.js`, expanded `common/vendor.js` slice, and `mp-weixin` output directory cues so minified Vite UniApp Vue 3 builds are accurately classified as `UniApp` even when `--artifact` points directly to `dist/build/mp-weixin`.

## [0.21.0] - 2026-12-03

### Added & Fixed (Real-World Open-Source Mini Program Field Testing)
Verified end-to-end (`inspect`, `init`, multi-page `browser-visual` + `--ux-audit`, and Report 3.0 HTML with `artifactBefore.sha256 === artifactAfter.sha256`) against 3 landmark open-source WeChat Mini Programs: **`EastWorld/wechat-app-mall`** (21.9k★, 97 routes, `@vant/weapp` + `apifm-wxapi`), **`wechat-miniprogram/miniprogram-demo`** (7.2k★, 356 routes, 11 subpackages), and **`Tencent/tdesign-miniprogram-starter-retail`** (29 routes, 5 subpackages, `custom-tab-bar`, `tdesign-miniprogram`).

- **Zero-DevTools Virtual `miniprogram_npm` Overlay (`src/core/shims/module-overlay.mjs`, `src/core/shims/wxml-overlay.mjs`, `src/providers/visual/wxss-projector.mjs`)**:
  - Added read-only in-memory `createVirtualNpmResolver()` that resolves missing `miniprogram_npm/<pkg>/...` (and `<subpkg>/miniprogram_npm/<pkg>/...`) modules, custom components, WXML, WXSS, WXS, and assets directly from `node_modules/<pkg>/<pkg.miniprogram || pkg.main || .>` for both scoped (`@scope/pkg`) and unscoped packages.
  - Native WeChat Mini Programs using npm UI libraries (e.g. `tdesign-miniprogram`, `@vant/weapp`, `dayjs`) can now run directly on Linux CI after `npm ci` without ever opening WeChat DevTools to click "构建 npm", while strictly preserving read-only artifact integrity (`miniprogram_npm/` is never written to disk).
- **WeChat Bare Local & Root-Relative JS Specifier Normalization (`src/core/shims/module-overlay.mjs`, `src/core/shims/wxml-overlay.mjs`)**:
  - Added `rewriteWechatLocalJsSpecifiers()` to rewrite verified WeChat bare local (`require('config.js')`, `require('utils/auth')`) and root-relative (`require('/utils/auth')`, `import cfg from '/config.js'`, `require.async('/...')`) specifiers to canonical relative `./` or `../` paths in memory — preserving singleton `moduleCache` identity across callers while never shadowing installed `miniprogram_npm` packages.
- **`custom-tab-bar` Visual Projection & Chrome Fidelity (`src/providers/visual/wxss-projector.mjs`, `src/providers/browser-visual.mjs`)**:
  - When `app.json` declares `tabBar.custom === true`, `browser-visual` now suppresses the synthetic `.mp-simulated-tabbar` overlay (preventing double tab bars) and `collectComponentStyles()` automatically projects `custom-tab-bar/index.wxss` together with its transitive `usingComponents` styles.
- **Notch/Tablet Capsule Geometry & Built-In `wx.*` Runtime APIs (`src/core/shims/runtime-wx-shims.mjs`, `src/sdk.mjs`)**:
  - Populated missing `session.systemInfo.statusBarHeight` (derived from `safeArea.top` / `safeAreaInsets.top` / `20`), `fontSizeSetting: 16`, and `theme: 'light'`, and aligned `wx.getMenuButtonBoundingClientRect()` dynamically with `statusBarHeight` & `windowWidth` (e.g., `iphone-15-pro`: `statusBarHeight: 59`, `menuButton.top: 63`, `navHeight: 99` instead of `NaN` or negative offset).
  - Added built-in callback + Promise shims for `wx.getExtConfigSync`, `wx.getExtConfig`, `wx.getAccountInfoSync`, `wx.getNetworkType`, `wx.onNetworkStatusChange`/`offNetworkStatusChange`, `wx.getUserInfo`, `wx.createInnerAudioContext`, TabBar APIs (`setTabBarStyle`, `setTabBarItem`, `showTabBar`, `hideTabBar`, `setTabBarBadge`, `removeTabBarBadge`, `showTabBarRedDot`, `hideTabBarRedDot`), and Share Menu APIs (`showShareMenu`, `hideShareMenu`, `updateShareMenu`).
  - Forwarded `device`, `viewport`, `deviceScaleFactor`, `colorScheme`, `fontScale`, and `playwrightTrace` options from `createSuite().run()` when using string `'browser-visual'` or `'hybrid'` providers.

## [0.20.0] - 2026-12-03

### Added (Report 3.0 CI Quality Gate Thresholds & AI Coverage Self-Healing)
- **Enforceable Report 3.0 Quality Gate Thresholds (`src/core/gate.mjs`, `src/cli.mjs`, `types/index.d.ts`, `src/core/ci-export.mjs`)**:
  - Added 4 opt-in CI gate thresholds (100% backwards compatible when omitted) usable in `mp-test.config.mjs`, CLI (`run` / `test` / `gate` / `merge-reports` / `policy`), SDK `evaluateGate()`, and MCP `mp_verify_gate`:
    - `minRouteCoverage` (`--min-route-coverage N`): fails gate with `ROUTE_COVERAGE_BELOW_THRESHOLD` when `app.json` route coverage falls below `N%`.
    - `minUxScore` (`--min-ux-score N`): fails gate with `UX_SCORE_BELOW_THRESHOLD` (or `UX_AUDIT_REQUIRED_FOR_THRESHOLD` if UX audit was not run).
    - `maxUxErrors` (`--max-ux-errors N`): fails gate with `UX_ERRORS_EXCEEDED` when error-level UX issues exceed `N`.
    - `failOnPerfWarnings` (`--fail-on-perf-warnings`): fails gate with `PERF_WARNINGS_DETECTED` when any MiniTest-grade performance warning (`redundant-setdata`, `duplicate-network-request`, `serial-request-waterfall`, `setdata-payload-large`, `setdata-high-frequency`) is detected.
  - Surfaced structured `qualityThresholds` results in `gate.summary`, `pr-summary.md`, and `ai-summary.json`.
- **AI Coverage Self-Healing & Performance Breakdown (`src/core/ai-summary.mjs`, `src/mcp/tools.mjs`, `src/mcp/tool-schemas.mjs`)**:
  - `buildAiRunSummary()` now emits `suggestedCoverageTests[]` (uncovered routes grouped by package with ready-to-use `suggestedCaseId` and MCP launch hints), `qualityThresholds`, `gateReasons`, and targeted `nextActions`.
  - `mp_verify_gate` accepts `uxAudit`, `cpuProfile`, `minRouteCoverage`, `minUxScore`, `maxUxErrors`, and `failOnPerfWarnings`, and returns `routeCoverage` + `suggestedCoverageTests` directly for Cursor / Claude Code / Codex self-healing loops.
  - `mp_ux_audit` now exposes a dedicated `perfAudit` breakdown (`redundantSetDataCount`, `duplicateRequestCount`, `serialWaterfallCount`, `issues[]`).

### Performance (Dogfooded from `--cpu-profile` Flamegraph)
- **Redaction Hot-Path & WXML Binding Caching (`src/core/redaction.mjs`, `src/core/observability.mjs`)**:
  - Added bounded memoization cache (`4096` entries) in `isSensitiveKey()`, pre-compiled inline redaction regexes, and added mathematically lossless fast-path guards in `redactInlineSensitivePatterns()` / `redactUrl()` (zero security behavior change, verified by full redaction suites).
  - Added per-run `WeakMap` caching for `buildRouteWxmlBindingsFromVirtualFiles()` so multi-case UX audits never re-parse the same route WXML repeatedly.
  - Measured **-12.4% active JS CPU** on the 9-case Taro suite via `--cpu-profile` (`2524ms` → `2211ms`), completely eliminating `splitKeySegments`, `isSensitiveKey`, and `extractWxmlBoundIdentifiers` from the Top CPU hotspots.

## [0.19.0] - 2026-12-03

### Added (Report 3.0 Observability & Deep Mini-Program Performance Audits)
- **Page Route Coverage (`computeRouteCoverage`, `src/core/observability.mjs`)**:
  - Automatically compares all declared routes in `app.json` (`pages` + `subPackages` / `subpackages`) against visited routes across both `runContract` and `runProgrammaticTests` (plus multi-shard `mergeShardRuns`).
  - Renders a visual **Route Coverage Card** (with main/subPackage breakdown pills and uncovered route gaps) in `report.html`, compact coverage metrics in `ai-summary.json`, and coverage summary lines in `pr-summary.md`.
- **Page Interaction Flow Graph (`buildPageFlowGraph` + inline SVG `renderFlowGraphSvg`, `src/core/report/report-charts.mjs`)**:
  - Tracks real runtime route transitions (`routeTransitions[]`) across every step/action (`tap`, `switchTab`, `back`, `navigateTo`) and renders a zero-dependency layered inline SVG directed flowchart with pass/fail node states, visit counts, average duration, and trigger labels.
- **3-Lane Millisecond Timeline Waterfall (`buildTimelineWaterfall` + `wx.request` timing)**:
  - Records exact `startedAt`, `endedAt`, and `durationMs` on both mocked and passthrough `wx.request` calls (`src/core/network-mocks.mjs`, `src/providers/headless-logic.mjs`) plus exact per-key `setData` byte telemetry (`src/core/shims/framework-shims.mjs`).
  - Aligns **Steps**, **`wx.request` Network**, and **`setData` Bridge Pulses** on a unified millisecond swimlane waterfall inside every case in `report.html` and adds a request latency column to the network table.
- **WeChat MiniTest Signature Performance Audits (`src/core/observability.mjs`, `src/core/ux-audit.mjs`)**:
  - **`redundant-setdata`**: Cross-checks per-key `setData` writes against route WXML `{{...}}` bindings (skipping Taro/UniApp framework internal keys like `root`, `$eS`, `uP`, `r0`, `_internal` and Taro template wrappers) to flag unused fields wasting bridge bandwidth.
  - **`duplicate-network-request`**: Flags identical `METHOD + normalizedUrl` endpoints fired `>= 3` times within a single case.
  - **`serial-request-waterfall`**: Detects `>= 3` strictly sequential timed requests (`>= 120ms` span) that can be parallelized with `Promise.all` (while ignoring concurrent overlapping requests).
- **Opt-In V8 CPU Flamegraph Profiler (`--cpu-profile` / `cpuProfile: true`)**:
  - Zero-dependency `node:inspector/promises` sampling profiler (OFF by default for zero CI overhead).
  - Writes standard Chrome DevTools / Speedscope `profiles/cpu-profile.cpuprofile` and renders an inline **Top Hot Functions Flame Bar Chart** in `report.html`, `manifest.cpuProfileSummary`, `ai-summary.json`, and `pr-summary.md`.

## [0.18.0] - 2026-12-03

### Added (Public Readiness, 30-Second Onboarding & Ecosystem Compatibility)
- **30-Second Zero-Config Onboarding (`npx mp-headless init`, `src/core/init.mjs`)**:
  - Auto-detects compiled Mini Program artifacts (`dist/weapp`, `dist/build/mp-weixin`, `unpackage/dist/build/mp-weixin`, `miniprogram`, or native root) and framework stack (`Taro`, `UniApp`, `Native WeChat`).
  - Runs an immediate zero-crash entry-page visual smoke + UX audit (auto-stubbing unmocked startup APIs) and emits an instant Report 2.0 (`report.html`) preview + screenshot.
  - Scaffolds immediately-runnable `mp-test.config.mjs` (with discovered startup endpoints redacted) and `mp-tests/smoke.spec.{mjs,ts}` without overwriting existing files unless `--force` is passed.
- **Native `.spec.ts` / `.spec.mts` Support (`src/core/test-runner.mjs`)**:
  - `discoverTestFiles` now discovers `*.spec.{mjs,ts,mts}` and `*.mp.test.{mjs,ts,mts}` automatically.
  - Supports native Node >= 22.18 / 23+ TypeScript execution and transparent `module.stripTypeScriptTypes` fallback on Node 22.13–22.17.

### Fixed (Verified Against `@vant/weapp@1.11.7`, `tdesign-miniprogram@1.18.0` & `weui-miniprogram@1.5.6`)
- **Custom Component Host Tap Delegation (`src/providers/headless-logic.mjs`)**:
  - Tapping a custom component host (`data-sim-component`, e.g. Vant `<van-button bind:click>`, `<van-switch>`, `<van-cell>`, TDesign `<t-button catch:tap>`, `<t-switch>`) via any locator (`selector`, `className`, `id`, `text`) now cleanly delegates to the inner interactive descendant while respecting component `disabled`/`loading` guards and avoiding double-firing.
- **`display: contents` (`virtualHost: true`) & `<block>` Text Geometry (`src/providers/browser-visual.mjs`)**:
  - Fixed `assertActionable`, `elementBoundingBox`, `elementScreenshot`, `elementState`, and `checkVisibility` for `virtualHost: true` custom components (TDesign, WeUI, UniApp Vue 3) and `<block>` text wrappers via rendered child union rects and DOM `Range.selectNodeContents()` measurement (eliminates false `ELEMENT_ZERO_SIZE` errors).
- **WXML `<template is="..." data="{{a, b, ...c}}"/>` ES6 Shorthand Expansion (`src/core/fidelity-shims.mjs`)**:
  - Expanded bare shorthand identifiers inside `<template data="{{...}}"/>` to `key: key` during read-only WXML normalization, fixing WeUI `<mp-dialog>` (title, buttons, fade-in overlay) and native Mini Program templates.
- **Public UI Library `wx.*` API Shims (`src/core/fidelity-shims.mjs`)**:
  - Added built-in shims for `wx.getUserProfile`, `wx.previewMedia`, `wx.createIntersectionObserver` (plus component/page `this.createIntersectionObserver()`), `wx.onMenuButtonBoundingClientRectWeightChange` / `off*`, `wx.onWindowResize` / `off*`, `wx.onAppShow` / `off*`, and `wx.onAppHide` / `off*` — achieving **0 `wx.*` API gaps** across `@vant/weapp@1.11.7`, `tdesign-miniprogram@1.18.0`, and `weui-miniprogram@1.5.6`.

### Engineering & Architecture Hardening (P0 + P1)
- **Process Lifecycle & Signal Cleanup (`src/core/lifecycle.mjs`)**:
  - Added LIFO `SIGINT` / `SIGTERM` cleanup registry wired into CLI, multi-core worker pool (`worker-pool.mjs` / `worker-entry.mjs`), Chromium browser sessions (`browser-visual.mjs`), and interactive recorder (`recorder.mjs`) so `Ctrl+C` or CI timeouts never leave zombie Chromium or worker processes.
- **MCP Server Bounded Session & Memory Governance (`src/mcp/session-manager.mjs`, `src/mcp/tool-schemas.mjs`)**:
  - Added configurable `maxSessions` (default `8`, `MP_MCP_MAX_SESSIONS`) with LRU eviction, `sessionIdleTtlMs` (default `15m`, `MP_MCP_SESSION_TTL_MS`) periodic & on-demand reaping, and warm pool capacity/TTL caps to prevent long-lived AI coding agent OOMs.
- **XSS Hardening (`src/core/report/report-client-script.mjs`, `src/core/html-report.mjs`, `src/core/recorder.mjs`)**:
  - Replaced `innerHTML` step rendering in `recorder.mjs` with safe DOM APIs (`textContent`), moved `report.html` lightbox captions to escaped `data-caption` attributes, added `safeImgSrc()` URL guardrails, and escaped `<`, `>`, `&`, `\u2028`, `\u2029` inside embedded JSON `<script>` payloads.
- **Actionable Missing-Browser Diagnostics & 100% `.d.ts` Parity**:
  - Added `launchChromiumWithGuidance()` (`MP_BROWSER_NOT_FOUND`) with exact 1-line remediation instructions (`npx playwright-core install chromium`, `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`, or `--provider headless-logic`).
  - Added `types/mcp.d.ts`, completed `types/index.d.ts` exports, and verified all declarations with `tsc --noEmit`.
- **AI Self-Healing Loop (`ai-summary.json` & MCP Tool #13 `mp_ux_audit`)**:
  - Added `src/core/ai-summary.mjs` (`buildAiRunSummary`): every `runContract` / `runProgrammaticTests` run automatically writes a compact, fully-redacted `ai-summary.json` (failures, unmatched requests, top UX issues, `nextActions`) alongside `results.json` & `seal.json`; `mp_verify_gate` also returns it inline.
  - Added MCP tool #13 **`mp_ux_audit`** so Cursor / Claude Code / Codex can run live UX audits (with actionable CSS/WXML suggestions and optional inline PNG) inside active `browser-visual` sessions.
- **Human Report 2.0 & UX Audit Calibration**:
  - Added a one-stop **Failure Root-Cause Diagnosis Card** (`fail-triage-card`) at the top of failing developer cases in `report.html` (failed step expected vs. actual, unhandled rejection, unmatched requests, severe UX blockers, stack trace, and failure-frame screenshot).
  - Applied WCAG 2.1 SC 1.4.3 incidental-text exemption in `src/core/ux-audit.mjs` so placeholder hints and disabled controls do not produce false `color-contrast` / `tap-target-size` noise while active low-contrast text remains strictly caught.
- **Simulator Adapter Seam & Modular Decomposition**:
  - Isolated all upstream `@mpcore/simulator` and `@mpcore/test` imports into the single `src/core/simulator-adapter.mjs` boundary.
  - Modularized all 7 large core files into cohesive domain submodules (`src/core/shims/*`, `src/core/native-shims/*`, `src/core/runner/*`, `src/core/report/*`, `src/providers/visual/*`, `src/mcp/*`), deduplicated shared matchers & sealed-evidence writers, and added zero-dependency `npm run check` (`scripts/check-engineering.mjs`) enforced in CI.

## [0.17.2] - 2026-12-02

### Fixed (Zero-Plaintext Redaction Hardening)
- **P1 — Zero-Plaintext Redaction Across All Evidence Files**:
  - Extended `src/core/redaction.mjs` sensitive key registry with operator/employee identifiers (`operNo`, `oper_no`, `operatorNo`, `operatorId`, `staffNo`, `empNo`, `tellerNo`, `clerkNo`, `cifId`, `ecifId`, `acctId`, `wxId`, `wechatId`, `realName`) while preserving zero false positives on benign keys (`sid`, `uid`, `genuine`, `detail`, `author`, `acct`, `orderId`).
  - Added strictly O(n) `redactInlineSensitivePatterns()` so secrets embedded inside truncated JSON strings, prefixed console logs, `util.inspect` single-quoted objects, double-escaped JSON (`\"open_id\":\"...\"`), numeric sensitive fields (`"operNo": 1000000001`), WXML attributes, or URL query strings inside arbitrary text are always scrubbed—even past object nesting depth limits.
  - Added per-run **value-based taint scrubbing** (`collectSensitiveValues()` + `extraSecretValues`): secret identifiers observed under sensitive keys in raw network/storage/replay-mock/route data are automatically scrubbed even if app code copies them into minified or anonymous keys (such as Taro virtual DOM `cn/v` nodes, `oid`, or console messages).
  - Fixed shared DAG reference handling in `redactSensitiveData()` (`seen` active ancestor stack backtracking instead of permanent visited set) so non-circular shared objects are never mislabeled `[Circular]`.
  - Upgraded `redactNetworkLogEntry()` to redact every property on network log entries (not only 6 named fields) and added `redactForEvidence()` as a final defense-in-depth sweep across `results.json`, `traces/*.json`, `events.jsonl`, `assertions.csv`, `manifest.json` (`unmatchedRequestsSummary`), `report.html`, `inspect` CLI output, and MCP `mp_inspect_state`/`mp_diagnose` responses (including `diagnostics`, `unhandledRejections`, `extractedVars`, `routeAssert` queries, and `wxml` snapshots).

### Documentation
- Clarified that `waitForSelector` observes WXML/DOM mounting/visibility only and does not trigger application-side `init()` loops (unpolled `$nextTick` async form parsers still require app-side initialization polling).

## [0.17.1] - 2026-12-02

### Fixed (Large-Scale Enterprise Field Acceptance Fixes)
- **P0 — Cold Boot Semantics (`bootMode: 'entry-navigate' | 'direct'`)**:
  - Restored `v0.13` entry-page lifecycle semantics by default (`bootMode: 'entry-navigate'`): cold boot launches `app.json`'s `entryPagePath`/`pages[0]` first (running entry-page login guards & global context initialization) before navigating to each case's `route`.
  - Preserved fast direct launch as opt-in `--boot-mode direct` (CLI, `mp-test.config.mjs`, contract-level, or case-level `bootMode: 'direct'`).
- **P1 — `<view hidden="true">` Visual & Hit-Test Projection**:
  - Added `[hidden]:not([hidden="false"]):not([hidden="0"]) { display: none !important; }` and stripped falsy `hidden="false"`/`hidden="0"` attributes in `browser-visual.mjs`, preventing hidden modal overlays/masks from polluting screenshots, UX audits, or click hit-testing.
- **P1 — Expanded Enterprise Customer ID Redaction**:
  - Extended `src/core/redaction.mjs` to redact `custNo` / `customerNo` / `custId` / `customerId` / `cifNo` / `ecifNo` / `acctNo` / `accountNo` / `certId` / `certNum` across request/response bodies (including nested JSON strings), `pageData`, `stateDiff` in trace files, and `report.html`.
- **P1 — Failing Attempt Trace Screenshot Preservation (`step0-initial.png`)**:
  - Fixed `src/core/test-runner.mjs` so temporary trace files are only pruned on superseded intermediate retry attempts (`attempt < maxRetries`) and never deleted on the final failing attempt, preventing gate `INVALID_OR_MISSING_EVIDENCE` errors on failing runs.
- **P1 — Lighthouse-Style Per-Rule Capped UX Scoring**:
  - Upgraded `src/core/ux-audit.mjs` to cap penalty per repeated rule so large multi-hundred-field forms retain informative 0–100 UX scores instead of collapsing to `0`; unaudited matrix cells now explicitly display `UX N/A`.
- **Report 2.0 Inline `<script>` Escaping Fix**:
  - Fixed template-literal single-quote escaping in `src/core/html-report.mjs` (`renderTraceInspector` Before/Action/After & lightbox handlers) and added automated JS syntax validation (`new Function(...)`) in `tests/v17-ui-ux-report.test.mjs`.

### Added
- **P2 — First-Class `waitForSelector` (`page.waitForSelector`, `locator.waitFor`, contract `waitForSelector`)**:
  - Deterministic polling for async/large-tree component mounting (e.g. `#parser` on 2.7MB Taro forms; supports `state: 'attached' | 'visible' | 'hidden' | 'detached'` and `timeout`).
- **P2 — `inspect` Deduplicated `startupSummary`**:
  - Summarizes cold-start unmocked endpoints (`topEndpoints` + ready-to-paste `suggestedStartupMocks`), Top 5 deduplicated `unhandledRejections` / `diagnostics` causes, and automatic large-WXML timing hints.
- **P2 — Reusable `fixtures/native-hybrid-demo` + `fixtures/contracts/hybrid-eval.spec.mjs`**:
  - Bundled into the offline kit for one-command verification of `--provider hybrid` (`smart` & `strict` policies) and official IDE fallback flows.

### Operational Notes
- **Boot Mode**: Default is `entry-navigate` (entry page boots first); pass `--boot-mode direct` when entry-page lifecycles are not required for maximum speed.
- **UX Audit Scope**: Passing `--ux-audit` (CLI) or `uxAudit: true` (API/matrix) automatically audits every executed case at teardown; `expect(page).toPassUxAudit(...)` enforces threshold gating inline.
- **Large Render Trees (>500KB WXML)**: Prefer `page.waitForSelector('#parser', { timeout: 20000 })` or `initialSettleMs >= 20000` when testing unpolled `$nextTick` async form parsers.

## [0.17.0] - 2026-12-02

### Added
- **Clean-Room Native Component Bridges (`src/core/native-component-shims.mjs`, `src/providers/browser-visual.mjs`)**:
  - **Canvas 2D + Legacy Canvas Chromium Bridge**: Intercepts `wx.createSelectorQuery().select(...).fields({ node: true, size: true })`, `wx.createOffscreenCanvas`, `wx.createCanvasContext`, and `wx.canvasToTempFilePath({ canvas })`; replays 2D commands (gradients, arcs, paths, images, text, transforms) directly on Chromium's native HTML5 `<canvas>` (Skia) for real pixel screenshots.
  - **MapContext + SVG Projection**: Added clean-room `wx.createMapContext` (`getCenterLocation`, `getRegion`, `getScale`, `moveToLocation`, `includePoints`, `translateMarker`, `addMarkers`, `removeMarkers`, `bindregionchange`/`bindmarkertap`) and live Chromium SVG map projection (`markers`, `polyline`, `circles`).
  - **Enhanced VideoContext State Machine**: Added `playbackRate`, `sendDanmu`, `seekcomplete`, virtual `timeupdate` & `ended` loop with teardown cleanup, and offline `<mp-video>` player UI projection.
  - **Skyline `wx.worklet` Anti-Crash Shim**: Added clean-room `wx.worklet` (`shared`, `derived`, `runOnUI`, `runOnJS`, `timing`, `spring`, `decay`, `Easing`), `wx.getSkylineInfoSync`, and `applyAnimatedStyle`/`clearAnimatedStyle` fallbacks.
- **Hybrid Dual-Engine Auto-Routing (`--provider hybrid`, `src/providers/hybrid.mjs`, `src/core/risk-router.mjs`)**:
  - Added `analyzeArtifactRiskByRoute` separating clean-room bridged components (`canvas`, `map`, `video`) from strict native/Skyline/hardware/payment routes (`camera`, `live-player`, `plugin://`, `renderer: "skyline"`, `wx.requestPayment`).
  - Added `createHybridProvider` (`--provider hybrid`, `--hybrid-policy smart|strict`, `--hybrid-fallback`, per-case `requireOfficialIde: true`), unified `HYBRID` evidence level, `PASS_HYBRID` gate verdict, and per-case routing badges in `report.html`.
- **Playwright-Grade UI Testing & Multi-Device Matrix (`src/core/devices.mjs`, `src/core/device-matrix.mjs`)**:
  - Reuses `playwright-core` built-in `devices`, `colorScheme`, `locator.screenshot()`, `locator.boundingBox()`, and native `context.tracing` (`.zip` export compatible with `npx playwright show-trace`).
  - Added WeChat presets (`iphone-15-pro`, `iphone-se`, `iphone-se-compact`, `android-360`, `pixel-7`, `ipad-mini`, `wechat-dark`, `wechat-large-font`), `mp-headless devices`, `--device`, `--devices` side-by-side matrix runner (`matrix-report.html`).
  - Added `locator.boundingBox()`, `locator.screenshot()`, `getAttribute()`, `inputValue()`, `textContent()`, `isDisabled()`, `isChecked()`, and auto-retrying `expect(locator).toMatchScreenshot()`, `toHaveCSS()`, `toBeInViewport()`, `toBeDisabled()`, `toBeEnabled()`, `toBeChecked()`, `toHaveValue()`, `toHaveAttribute()`.
- **Mini-Program UX Audit Engine & `setData` Profiler (`src/core/ux-audit.mjs`)**:
  - Added `page.uxAudit()`, `expect(page).toPassUxAudit()`, contract `uxAudit` op, and global `--ux-audit` auditing tap target size, WCAG contrast ratio, tiny fonts, safe-area/fixed-bar occlusion, broken/distorted images, accessible names, `setData` payload size (>256KB) & burst frequency, tap latency (INP-like), and dead-tap detection.
- **HTML Report 2.0 (`src/core/html-report.mjs`)**:
  - Added screenshot Visual Issue Overlays (`ov-box` bounding boxes), Filmstrip thumbnail timeline + Before/Action (red tap dot)/After switcher, per-step `setData` field Diff, UX Scorecard KPI + Step Duration Waterfall, native Playwright `.zip` trace link (`--playwright-trace`), and Baseline Run-over-Run comparison (`--compare-run`).

## [0.15.0] - 2026-12-01

### Added
- **Playwright-Style Programmatic Test Runner (`mp-headless-runtime/test` & `mp-headless test`)**:
  - Added full `test`, `test.describe`, `test.beforeEach`, `test.afterEach`, `test.use`, `test.skip`, `test.only`, `test.fail`, `test.step`, and `test.extend` custom fixtures API in `src/core/test-runner.mjs` & `src/test.mjs`.
  - Added chainable `Locator` (`page.locator`, `getByText`, `getByPlaceholder`, `getByRole`, `getById`, `.within`, `.nth`, `.first`, `.last`, `.filter`) and `mp` controller (`mockRequest`, `route`, `mockSse`, `mockModal`, `mockWxApi`, `setStorage`, `clearRequests`).
  - Added auto-retrying web-first `expect(page)` / `expect(locator)` matchers, sync value matchers, `.not`, and `expect.soft(...)` — every assertion records real cryptographically linked `evidenceId` rows, emitting the exact same SHA-256 `seal.json` bundle compatible with `evaluateGate()`, `report.html`, `junit.xml`, `pr-summary.md`, and `mergeShardRuns()`.
  - Added `mp-headless test` CLI command with automatic `*.spec.mjs` / `*.mp.test.mjs` discovery (`--spec`, `--test-dir`, `mp-test.config.mjs` `testDir`/`testMatch`), `--grep`, `--retries`, `--shard K/N`, `--strict-mocks`, and `--update-baselines`.
- **3-Stack Cross-Framework Benchmark & OSS Release Kit**:
  - Upgraded `scripts/run-benchmarks.mjs` to benchmark Native WeChat, Taro 4 React, and real compiled UniApp Vue 3 (including MCP Warm Pool & snapshot compression) with `--quick` CI mode.
  - Added `.github/workflows/ci.yml` cross-platform CI matrix (Linux/macOS/Windows), `types/test.d.ts`, `CHANGELOG.md`, and `CONTRIBUTING.md`.

## [0.14.0] - 2026-12-01

### Added
- **True Multi-Core Worker Pool & Lazy DOM Sync**:
  - Added dynamic work-stealing child-process worker pool (`src/core/worker-pool.mjs`, `src/core/worker-entry.mjs`) with `--parallel-mode auto|workers|async`.
  - Added `browser-visual` Lazy DOM Sync (skips Chromium `setContent` during pure logic steps).
- **AI-Native MCP v0.14 (12 Tools)**:
  - Added Warm Artifact/Browser Pool (`warmPoolHit`), scoped snapshots (`withinRef`), semantic snapshot diff mode (`mp_act({ snapshotMode: 'diff' })`), `mp_diagnose`, and `mp_export_contract`.
- **Real UniApp Vue 3 & Vue 2 Fidelity (Zero `node_modules` Patching)**:
  - Verified against real Vite + `@dcloudio/uni-mp-weixin` 5.34 + Pinia + easycom + subPackages builds (`fixtures/uniapp-vue3-app`).
  - Added AppService `global = globalThis`, `Component`-as-`Page` `triggerEvent`/`groupSetData` shims, dynamic Mustache `bindtap`/`catchtap` resolution, WXML `:class` array literal rewriting, UniApp Vue 3 scoped slot projection (`slot="{{v1.d}}"`), `virtualHost: true` (`display: contents`), `externalClasses` + Vue `data-v-*` scoped CSS inheritance, and UniApp/Pinia state summary in `report.html`.
- **Enterprise Onboarding & v0.13.1 Field Acceptance Fixes**:
  - Added preflight capability check (`--fail-fast-unsupported`), unified sensitive data & network body redaction (`src/core/redaction.mjs`), `close()` teardown rejection classification (`cleanupWarning`), pluggable `requestCodec` for encrypted payloads, missing-mock auto-suggestions (`unmatchedRequestsSummary`), static `wx.*` API gap scanner, `wx.nextTick` alignment, inline `style="...rpx..."`, `<image mode>`, `<rich-text>`, `styleIsolation: "shared"`, and Taro Page Data semantic summary.

## [0.13.0] - 2026-11-30
- Added zero-dependency stdio MCP Server (`mp-headless-mcp`), Semantic WXML Snapshot (~95%+ token compression with stable `[ref=eN]`), UniApp 3-stack fixture, and MIT OSS packaging.

## [0.12.0] - 2026-11-29
- Added Playwright-grade Trace Viewer (`report.html`), `--retries` (`FLAKY`), `expectedFail`, `--shard K/N` + `merge-reports`, `mp-test.config.mjs`, masked `visualDiff`, `extract` + `{{vars.xxx}}`, and TypeScript definitions.
