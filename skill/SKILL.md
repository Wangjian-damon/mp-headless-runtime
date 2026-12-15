---
name: mp-headless-runtime
description: Playwright-grade headless runtime, tamper-evident quality gate, interactive Trace Viewer, and AI-native MCP server for compiled WeChat Mini Programs (Native, Taro, UniApp) without launching WeChat DevTools.
---

# Mini Program Headless Runtime & MCP Skill (`v1.4.0`)

## Two Workflows in One Runtime
1. **Interactive AI Coding Loop (14-Tool MCP Server — `mp-headless-mcp`)**:
   - Launch once with `mp_launch` (supports `provider`, `device`, `viewport`, `colorScheme`, `wechatChrome`, `buildCommand`, `hybrid` options, incremental `mtime+size` pool, and captures redacted per-session `consoleLogs`) -> edit code -> call **`mp_reload`** (`runBuild?: true`, `snapshotMode: "diff"`, `includeUxAudit: true`, direct safe `shell: false` rebuild that preserves the live session on `BUILD_FAILED`, incremental file reload reusing unchanged assets, preserves mocks/storage/route and keeps Chromium warm) -> drive UI with `mp_act` (returns `newConsoleLogs`, `newRequests`) -> diagnose blank screens, missing mocks, or `console.error` in one call with `mp_diagnose` -> visually verify in Chromium via `mp_screenshot` (`includeWeChatChrome`) / `mp_ux_audit` (incl. custom-navbar `capsule-overlap` check) -> export contract via `mp_export_contract` -> seal with `mp_verify_gate`.
   - **Mandatory Honest Handoff Protocol**: Always inspect `handoff` (`handoff.verifiedInHeadless` and `handoff.handoffRequired`). When `handoffRequired` flags out-of-scope routes (`skyline`, `strict-native-component`, `native-api`, `plugin`, `headless-fallback`), export an actionable handoff bundle (`mp-headless handoff --run <dir>`) and merge official re-run results back into a sealed `HYBRID` release run (`mp-headless handoff merge --headless <dir> --official <dir> --out runs`).
2. **CI Quality Gate (`mp-headless` CLI & TS-First SDK)**:
   - Maps Acceptance Criteria (`AC01`, `AC02`, ...) 1:1 to frozen contracts or `createSuite()` specs with unified `mp-test.config.mjs` (incl. `requestCodec` for encrypted payloads), **multi-core Worker Pool** (`--concurrency N --parallel-mode auto|workers|async`), **Lazy DOM Sync** in `browser-visual`, `--retries N` (`FLAKY` classification), `expectedFail`, `--timeout` / `--max-failures`, `--fail-fast-unsupported` capability preflight, `--trace retain-on-failure` (Interactive HTML Trace Viewer with Taro Page Data Semantic Summary + unified PII/secret redaction), masked PNG `visualDiff`, `--shard K/N` + `merge-reports`, and SHA-256 tamper-evident `seal.json`.

## MCP Tools Reference (`node src/mcp/index.mjs` / `node src/cli.mjs mcp`) — 14 Tools
- `mp_launch`: Open a compiled mini-program with fingerprint-guarded warm pooling (`artifact`, `route?`, `provider?: headless-logic | browser-visual | hybrid`, `device?`, `viewport?`, `colorScheme?`, `wechatChrome?`, `buildCommand?`, `buildCwd?`, `buildTimeoutMs?`, `officialRoutes?`, `hybridFallback?`, `autoEscalate?`, `bootMode?`, `storage?`, `mocks?`, `wxApiMocks?`, `initialSettleMs?`, `skipInitialSnapshot?`, `skipRiskScan?`). Returns `sessionId`, `warmPoolHit`, `artifactChanged`, `artifactFingerprint`, `riskProfile`, `handoff`, `consoleLogs`, `consoleErrorCount`, and initial semantic snapshot.
- `mp_reload`: Incrementally hot-reload the live session after AI coding edits/rebuilds while keeping Chromium warm and preserving mocks, storage, and route (`sessionId`, `route?`, `preserveMocks?`, `preserveStorage?`, `runBuild?`, `buildCommand?`, `buildCwd?`, `buildTimeoutMs?`, `snapshotMode?: diff | full | none`, `includeScreenshot?`, `includeUxAudit?`, `includeHandoff?`). Rejects shell metacharacters (`UNSAFE_BUILD_COMMAND`), keeps the active session open on `BUILD_FAILED` / `BUILD_TIMEOUT`, and returns `build`, `refreshStats`, `consoleLogs`, optional `uxAudit`, and diff/full snapshot.
- `mp_snapshot`: Refresh low-token semantic WXML tree (~95-99.6% smaller than raw WXML) with fresh `ref` IDs (`e1`, `e2`, ...); pass `withinRef` to drill into a single component/modal subtree.
- `mp_act`: Interact by `ref` (direct live `data-sim-node` lookup across nested components) or locator (`selector` piercing custom component scopes for WXML tags like `picker`, `#id`, `.class`, `[data-sim-component="..."]`; or `id`/`text`/`className`/`placeholder`/`role`+`name`/`within`/`nth`) for `tap`, `longpress`, `input`, `blur`, `change`, `confirm`, `trigger`, `scroll`, `switchTab`, `navigateTo`, `reLaunch`, `back`, `waitText`, `wait`. Supports `snapshotMode: "full" | "diff" | "none"` (`diff` returns only changed lines with fresh refs) and returns `newRequests`, `newConsoleLogs`, `newUnhandledRejections`.
- `mp_inspect_state`: Inspect route/query, redacted page `data`, redacted `wx.storage`, toast/modals, navTitle, active component IDs, diagnostics, redacted `consoleLogs`, and unhandled rejections.
- `mp_network`: Query captured & redacted `wx.request` logs (`urlIncludes`, `unmatchedOnly`).
- `mp_screenshot`: Capture Chromium PNG screenshot + inline MCP image block + optional `layoutCheck` & `includeWeChatChrome` (`browser-visual`).
- `mp_ux_audit`: Run live Chromium DOM UX & MiniTest performance audit (`minScore`, `maxErrors`, tap target size, WCAG contrast, `capsule-overlap`, redundant `setData`, duplicate/waterfall requests) + actionable `nextActions`.
- `mp_mock`: Dynamically add `wx.request` mocks or update `wx.storage` in a live session.
- `mp_diagnose`: One-call root-cause diagnostic aggregating unmatched requests (with ready-to-paste `suggestedMocks`), missing `wx.*` API errors, unmounted components, blank-screen checks, and `handoff`.
- `mp_export_contract`: Export the session's recorded actions, mocks, storage, and final assertions into a validated `schemaVersion=2` contract JSON or `createSuite()` JS SDK spec (`format: "json" | "sdk"`, optional `outPath`).
- `mp_verify_gate`: Run a contract (`contractPath`/`contract`) OR programmatic spec (`specPath`/`testDir`) and evaluate SHA-256 `seal.json` gate + `handoff` + generate `report.html`, `junit.xml`, `pr-summary.md`, `ai-summary.json`.
- `mp_inspect_artifact`: Static + first-render discovery (pages, subpackages, Risk Profile, `handoff`, static `wx.*` API gap scan, semantic tree).
- `mp_close`: Close one or all live sessions cleanly (pass `releasePool: true` to dispose pooled Chromium/caches).

## Capabilities & Honest Evidence Levels
- `headless-logic` (`HEADLESS_LOGIC`): Use for **logic/state-only contracts** (no `screenshot`/`layoutAssert`/`visible`/`hidden`/`visualDiff`). Node.js `@mpcore/simulator` + WeChat fidelity shims (WXML comment stripping, WXS `.constructor` & `getRegExp` semantics, Taro `uid/sid -> hostId` mount/selectComponent sync, global `usingComponents`, native `<picker>` `change`, `wx.nextTick` post-render alignment, built-in `wx.*` startup APIs incl. `getScreenBrightness`). Visual assertions return `UNSUPPORTED` (never silently pass; use `--fail-fast-unsupported` to abort before launching sessions).
- `browser-visual` (`BROWSER_VISUAL`): Use for **any contract containing visual/layout/screenshot steps**. Node simulator logic + headless Chromium DOM/CSS projection (inline + WXSS `rpx -> px`, `<image mode>`, `styleIsolation: "shared"`, `:host`, `@import`, local assets, TabBar) for hit-test actionability, PNG screenshots, layout assertions, and masked `visualDiff`.
- `official-ide` (`OFFICIAL_SIMULATOR`): WeChat DevTools differential verification; returns exit `2` (`BLOCKED`) when absent or unauthenticated.
- **Automatic Risk Routing & Explicit Honest Handoff (`handoff`)**: Traces cross-module `require`/`import` chains up to depth 6, tracks runtime built-in `wx.*` stub hits, separates `verifiedInHeadless` from `handoffRequired` (`skyline`, `strict-native-component`, `native-api`, `plugin`, `headless-fallback`, `bridged-visual-parity`, `runtime-stub`), and emits copyable commands + manual verification checklists.

## Standard CLI Commands
```bash
# Start MCP stdio server for Claude Code / Cursor / Codex / Antigravity
node src/mcp/index.mjs

# Run with unified config + project matrix + retries + retain-on-failure trace
node src/cli.mjs run --config mp-test.config.mjs --project smoke --retries 1 --trace retain-on-failure

# Run sharded CI jobs & merge with cryptographic seal verification
node src/cli.mjs run --artifact dist/weapp --contract contract.json --shard 1/2 --out runs
node src/cli.mjs run --artifact dist/weapp --contract contract.json --shard 2/2 --out runs
node src/cli.mjs merge-reports --runs runs/<shard1>,runs/<shard2> --out runs

# Export actionable handoff ticket & sliced contract for out-of-scope routes, then merge official run back
node src/cli.mjs handoff --run runs/<headless-run-id>
node src/cli.mjs handoff merge --headless runs/<headless-run-id> --official runs/<official-run-id> --out runs

# Read-only SHA-256 gate & two-tier release policy
node src/cli.mjs gate --run runs/<run-id> --strict-mocks
node src/cli.mjs policy --run runs/<run-id> --mode pr
```

## Non-Negotiable Rules for Coding Agents
1. Always test the real compiled mini-program artifact (`dist/weapp`, `dist/build/mp-weixin`, or native root with `project.config.json`), NEVER an H5 build.
2. NEVER delete or weaken failing assertions to force a green gate; fix the underlying code or report failures honestly.
3. NEVER edit sealed run files (`manifest.json`, `results.json`, `events.jsonl`, `seal.json`); always validate via `gate --run <dir>`.
4. Always preserve `riskProfile`, `handoff`, `wxApiStubsUsed`, `builtInStubHits`, `FLAKY`, and `EXPECTED_FAIL` disclosures in approval summaries; NEVER mark `skyline` / `strict-native-component` / real payment flows as verified unless actually executed on `official-ide` or real devices.

## Exit Codes
- `0`: Layer/Policy verdict passed.
- `1`: Assertion failure, runtime error, `UNEXPECTED_PASS`, `FLAKY` (under `--fail-on-flaky`), unsupported capability, strict-mock violation, risk-routing block, or seal integrity failure.
- `2`: Environment/CLI error or external `BLOCKED`.
