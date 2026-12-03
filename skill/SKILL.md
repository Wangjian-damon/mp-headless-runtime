---
name: mp-headless-runtime
description: Playwright-grade headless runtime, tamper-evident quality gate, interactive Trace Viewer, and AI-native MCP server for compiled WeChat Mini Programs (Native, Taro, UniApp) without launching WeChat DevTools.
---

# Mini Program Headless Runtime & MCP Skill (`v0.14.0`)

## Two Workflows in One Runtime
1. **Interactive AI Coding Loop (MCP Server — `mp-headless-mcp`)**:
   - Build your Native / Taro / UniApp mini-program -> call `mp_launch` (reuses warm Artifact/Browser pool; supports `skipInitialSnapshot`, `skipRiskScan`, `initialSettleMs`) -> inspect compact semantic WXML tree (`mp_snapshot`, supports `withinRef` subtree drill-down) -> drive UI with `mp_act` (`snapshotMode: "diff"` for 80–95% lower token overhead) -> diagnose blank screens or missing mocks in one call with `mp_diagnose` -> visually verify in Chromium via `mp_screenshot` -> export the verified trajectory into a frozen contract with `mp_export_contract` -> seal final verification with `mp_verify_gate`.
2. **CI Quality Gate (`mp-headless` CLI & TS-First SDK)**:
   - Maps Acceptance Criteria (`AC01`, `AC02`, ...) 1:1 to frozen contracts or `createSuite()` specs with unified `mp-test.config.mjs` (incl. `requestCodec` for encrypted payloads), **multi-core Worker Pool** (`--concurrency N --parallel-mode auto|workers|async`), **Lazy DOM Sync** in `browser-visual`, `--retries N` (`FLAKY` classification), `expectedFail`, `--timeout` / `--max-failures`, `--fail-fast-unsupported` capability preflight, `--trace retain-on-failure` (Interactive HTML Trace Viewer with Taro Page Data Semantic Summary + unified PII/secret redaction), masked PNG `visualDiff`, `--shard K/N` + `merge-reports`, and SHA-256 tamper-evident `seal.json`.

## MCP Tools Reference (`node src/mcp/index.mjs` / `node src/cli.mjs mcp`)
- `mp_launch`: Open a compiled mini-program with warm artifact/browser pooling (`artifact`, `route?`, `provider?: headless-logic | browser-visual`, `storage?`, `mocks?`, `wxApiMocks?`, `initialSettleMs?`, `skipInitialSnapshot?`, `skipRiskScan?`). Returns `sessionId`, `warmPoolHit`, `riskProfile`, and initial semantic snapshot.
- `mp_snapshot`: Refresh low-token semantic WXML tree (~95-99.6% smaller than raw WXML) with fresh `ref` IDs (`e1`, `e2`, ...); pass `withinRef` to drill into a single component/modal subtree.
- `mp_act`: Interact by `ref` or locator (`tap`, `longpress`, `input`, `blur`, `change`, `confirm`, `trigger`, `scroll`, `switchTab`, `navigateTo`, `reLaunch`, `back`, `waitText`, `wait`). Supports `snapshotMode: "full" | "diff" | "none"` (`diff` returns only changed lines with fresh refs).
- `mp_inspect_state`: Inspect route/query, redacted page `data`, redacted `wx.storage`, toast/modals, navTitle, active component IDs, diagnostics, and unhandled rejections.
- `mp_network`: Query captured & redacted `wx.request` logs (`urlIncludes`, `unmatchedOnly`).
- `mp_screenshot`: Capture Chromium PNG screenshot + inline MCP image block + optional `layoutCheck` (`browser-visual`).
- `mp_mock`: Dynamically add `wx.request` mocks or update `wx.storage` in a live session.
- `mp_diagnose`: One-call root-cause diagnostic aggregating unmatched requests (with ready-to-paste `suggestedMocks`), missing `wx.*` API errors, unmounted components, and blank-screen checks.
- `mp_export_contract`: Export the session's recorded actions, mocks, storage, and final assertions into a validated `schemaVersion=2` contract JSON or `createSuite()` JS SDK spec (`format: "json" | "sdk"`, optional `outPath`).
- `mp_verify_gate`: Run a contract and evaluate SHA-256 `seal.json` gate + generate `report.html`, `junit.xml`, `pr-summary.md`.
- `mp_inspect_artifact`: Static + first-render discovery (pages, subpackages, Risk Profile, static `wx.*` API gap scan, semantic tree).
- `mp_close`: Close one or all live sessions cleanly (pass `releasePool: true` to dispose pooled Chromium/caches).

## Capabilities & Honest Evidence Levels
- `headless-logic` (`HEADLESS_LOGIC`): Use for **logic/state-only contracts** (no `screenshot`/`layoutAssert`/`visible`/`hidden`/`visualDiff`). Node.js `@mpcore/simulator` + WeChat fidelity shims (WXML comment stripping, WXS `.constructor` & `getRegExp` semantics, Taro `uid/sid -> hostId` mount/selectComponent sync, global `usingComponents`, native `<picker>` `change`, `wx.nextTick` post-render alignment, built-in `wx.*` startup APIs incl. `getScreenBrightness`). Visual assertions return `UNSUPPORTED` (never silently pass; use `--fail-fast-unsupported` to abort before launching sessions).
- `browser-visual` (`BROWSER_VISUAL`): Use for **any contract containing visual/layout/screenshot steps**. Node simulator logic + headless Chromium DOM/CSS projection (inline + WXSS `rpx -> px`, `<image mode>`, `styleIsolation: "shared"`, `:host`, `@import`, local assets, TabBar) for hit-test actionability, PNG screenshots, layout assertions, and masked `visualDiff`.
- `official-ide` (`OFFICIAL_SIMULATOR`): WeChat DevTools differential verification; returns exit `2` (`BLOCKED`) when absent or unauthenticated.
- **Automatic Risk Routing**: Discloses native components (`map`, `canvas`, `video`, `camera`, `live-player`, `web-view`, `cover-view`), native APIs, `plugin://`, `renderer: "skyline"`, and `.wxs`.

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

# Read-only SHA-256 gate & two-tier release policy
node src/cli.mjs gate --run runs/<run-id> --strict-mocks
node src/cli.mjs policy --run runs/<run-id> --mode pr
```

## Non-Negotiable Rules for Coding Agents
1. Always test the real compiled mini-program artifact (`dist/weapp`, `dist/build/mp-weixin`, or native root with `project.config.json`), NEVER an H5 build.
2. NEVER delete or weaken failing assertions to force a green gate; fix the underlying code or report failures honestly.
3. NEVER edit sealed run files (`manifest.json`, `results.json`, `events.jsonl`, `seal.json`); always validate via `gate --run <dir>`.
4. Always preserve `riskProfile`, `wxApiStubsUsed`, `FLAKY`, and `EXPECTED_FAIL` disclosures in approval summaries.

## Exit Codes
- `0`: Layer/Policy verdict passed.
- `1`: Assertion failure, runtime error, `UNEXPECTED_PASS`, `FLAKY` (under `--fail-on-flaky`), unsupported capability, strict-mock violation, risk-routing block, or seal integrity failure.
- `2`: Environment/CLI error or external `BLOCKED`.
