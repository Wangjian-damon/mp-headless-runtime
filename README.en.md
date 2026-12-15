<p align="center">
  <img src="https://raw.githubusercontent.com/Wangjian-damon/mp-headless-runtime/main/docs/assets/social-preview.png" alt="mp-headless-runtime — Playwright-grade headless E2E runtime & AI MCP Server for WeChat Mini Programs" width="100%" />
</p>

# `mp-headless-runtime`

**Playwright-grade headless runtime, multi-device UX audit, hybrid router, tamper-evident quality gate, interactive Report 3.0 (flow graph, 3-lane waterfall, route coverage, CPU profiler), and AI-native MCP Server for compiled WeChat Mini Programs.**

[简体中文](./README.md) | **English** · [Live Interactive Demo](https://wangjian-damon.github.io/mp-headless-runtime/) · [Runnable Examples (`examples/`)](./examples/README.md) · [Changelog](./CHANGELOG.md) · [Discussions](https://github.com/Wangjian-damon/mp-headless-runtime/discussions)

[![npm version](https://img.shields.io/npm/v/mp-headless-runtime.svg)](https://www.npmjs.com/package/mp-headless-runtime)
[![CI (3-OS Matrix)](https://github.com/Wangjian-damon/mp-headless-runtime/actions/workflows/ci.yml/badge.svg)](https://github.com/Wangjian-damon/mp-headless-runtime/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/demo-Report%203.0%20Live-10b981.svg)](https://wangjian-damon.github.io/mp-headless-runtime/)
[![Node.js >= 22](https://img.shields.io/badge/node-22%20%7C%2024%20LTS-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Version](https://img.shields.io/badge/version-1.4.0-0ea5e9.svg)](./CHANGELOG.md)
[![Zero node_modules Patching](https://img.shields.io/badge/node__modules_patching-zero-success.svg)](./CONTRIBUTING.md)

---

### Try in 10 Seconds: Live Demo · 30s Init · Cursor / Claude Code MCP

> **Explore live CI-generated interactive reports directly in your browser (zero install)**:
> - **[Interactive Report 3.0 (Route Coverage, SVG Page Flow Graph, 3-Lane Waterfall, Trace Tap Dot, V8 CPU Hotspots)](https://wangjian-damon.github.io/mp-headless-runtime/report-3.0.html)**
> - **[4-Device Responsive, Dark Mode & 22px WeChat Care Large-Font Matrix](https://wangjian-damon.github.io/mp-headless-runtime/matrix-report.html)**

```bash
# 1) 30-second zero-config onboarding (zero pre-install; Node 22 LTS or Node 24 LTS recommended)
npx mp-headless-runtime init

# 2) Give Cursor / Claude Code / Codex a 14-tool WeChat Mini Program MCP Server (with hot mp_reload & stale-proof fingerprinting):
# { "mcpServers": { "mp-headless": { "command": "npx", "args": ["-y", "mp-headless-runtime", "mcp"] } } }
```

---

> **Why this exists:** Web engineers and coding agents have Playwright + Playwright MCP to close the *"code → build → verify → self-heal"* loop in seconds during local development and CI. WeChat Mini Program teams and AI coding agents have lacked a fast, stale-proof headless verification inner loop with explicit handoff boundaries.
>
> `mp-headless-runtime` runs **your own compiled WeChat Mini Program artifacts** (**Native WeChat**, **Taro 3/4**, and **UniApp Vue 2/3**) read-only on macOS, Windows, and Linux CI—handling everyday logic & DOM/WXSS layout routes in seconds (`mp_reload` hot-reloads after edits with zero stale cache), while explicitly disclosing any out-of-scope **Skyline, strict native components, plugins, or real payment/hardware flows** in a structured **`handoff`** manifest (or routing them via `--provider hybrid` to `official-ide`) alongside Playwright-style `test()` / `expect()` specs, a 4-device matrix, Report 3.0, and a 14-tool MCP Server.

### At a Glance: Why `mp-headless-runtime`?

| Dimension | Official `miniprogram-automator` | `mp-headless-runtime` |
|---|---|---|
| **Environment & Login** | Requires WeChat DevTools GUI + QR login session | **Zero DevTools, zero login** — pure CLI on Linux / macOS / Windows CI |
| **Regression Speed** | ~28m 22s (real 98-case Taro + Vue 3 suite) | **5m 12s (5.4× faster)** with multi-core worker pool |
| **First-Time Setup** | Manual DevTools CLI & project config | **`npx mp-headless init`** — 30s auto-detect, UX preview & `.spec.ts` scaffold |
| **UI Ecosystem** | Official simulator | Verified on **Native, Taro 3/4, UniApp Vue 2/3** + **`@vant/weapp`**, **`tdesign-miniprogram`**, **`weui-miniprogram`** (`0` `wx.*` gaps) |
| **Visual & UX Matrix** | Single simulator viewport | 4-device side-by-side matrix (**iPhone SE / 15 Pro / Dark / 22px Care Large Font**) + UX Scorecard |
| **AI Coding Agents** | Manual GUI check | Built-in **14-tool MCP Server** (`npx -y mp-headless-mcp`, stale-proof `mtime+size` pool, **`mp_reload`**, live `mp_ux_audit`, `.spec` gating & explicit **`handoff`** manifest) |
| **Security & Air-Gap** | Manual log scrubbing | **Zero-plaintext PII redaction** + SHA-256 `seal.json` gate + offline `.zip` bundle |
| **Strict Native / Skyline** | Native DevTools / real device | **`--provider hybrid`** auto-routes strict native/payment/Skyline back to official DevTools |

---

## Visual Preview (Rendered Headlessly from Real Compiled Artifacts)

### 1. Five Landmark Open-Source Mini Programs · 3-Stack Headless Verification
Zero WeChat DevTools, zero artifact mutations (`artifactBefore.sha256 === artifactAfter.sha256`) across **Taro 4.2 (`taroify/taroify`)**, **UniApp Vue 3 (`feige996/unibest`)**, and **Native WeChat (`wechat-app-mall` 21.9k★, `miniprogram-demo` 7.2k★, `tdesign-miniprogram-starter-retail`)**:

![3-Stack Real Open-Source Mini Programs Showcase](https://raw.githubusercontent.com/Wangjian-damon/mp-headless-runtime/main/docs/assets/oss-3stack-showcase.png)

### 2. Interactive Report 3.0 — Approver Overview, Route Coverage & SVG Page Flow Graph
Tamper-evident SHA-256 verdict banner, UX Scorecard KPI (per-rule capped Lighthouse-style scoring & `setData` peak payload), **app.json Route Coverage**, and **auto-aggregated inline SVG Page Interaction Flow Graph**—self-contained in a single offline `report.html` ([open live demo](https://wangjian-damon.github.io/mp-headless-runtime/report-3.0.html)).

![Report 3.0 Approver Overview & Page Flow Graph](https://raw.githubusercontent.com/Wangjian-damon/mp-headless-runtime/main/docs/assets/report-overview.png)

### 3. Interactive Trace Viewer & Coordinate-Level UX Visual Overlay
Inspect any step with Before / Action (exact red tap coordinate dot) / After screenshot toggling, per-step `setData` state diff, redacted `wx.request` delta, **numbered UX issue bounding boxes overlaid on the screenshot**, and **3-Lane Millisecond Timeline Waterfall**—plus optional `--playwright-trace` `.zip` export openable in `npx playwright show-trace`.

![Report 3.0 Interactive Trace Viewer](https://raw.githubusercontent.com/Wangjian-damon/mp-headless-runtime/main/docs/assets/report-trace-viewer.png)

![Report 3.0 UX Visual Overlay](https://raw.githubusercontent.com/Wangjian-damon/mp-headless-runtime/main/docs/assets/report-waterfall.png)

### 4. Multi-Device Responsive, Dark Mode & WeChat Care Large Font Matrix
Run one spec across `iphone-se`, `iphone-15-pro`, `wechat-dark`, and `wechat-large-font` (`22px` WeChat accessibility mode) side-by-side to catch overflow, truncation, and UX regressions automatically ([open live demo](https://wangjian-damon.github.io/mp-headless-runtime/matrix-report.html)).

![Multi-Device Responsive Matrix Report](https://raw.githubusercontent.com/Wangjian-damon/mp-headless-runtime/main/docs/assets/device-matrix.png)

---

## Key Capabilities

- **3-Stack Read-Only Compilation Fidelity** (zero `node_modules` patching; `artifactBefore.sha256 === artifactAfter.sha256`):
  - **Native WeChat**, **Taro 3/4 (`dist/weapp`)**, and **UniApp Vue 2/3 (`dist/build/mp-weixin`)** — verified against **`@vant/weapp@1.11.7`**, **`tdesign-miniprogram@1.18.0`**, and **`weui-miniprogram@1.5.6`** (`0` `wx.*` API gaps), and end-to-end field-tested on 3 landmark open-source Mini Programs: **`EastWorld/wechat-app-mall`** (21.9k★, 97 routes), **`wechat-miniprogram/miniprogram-demo`** (7.2k★, 356 routes), and **`Tencent/tdesign-miniprogram-starter-retail`** (29 routes, `custom-tab-bar`, zero-DevTools npm).
  - **Zero-DevTools Virtual `miniprogram_npm` & Real WeChat Module Resolution**: resolves `miniprogram_npm/<pkg>` directly from `node_modules/<pkg>/<pkg.miniprogram || main>` in memory on Linux CI after `npm ci` (never requiring WeChat DevTools "Build npm"), normalizes WeChat bare local / root-relative JS requires (`require('config.js')`, `require('/utils/auth')`), projects `custom-tab-bar` styles without double-chrome, and aligns `statusBarHeight` + `wx.getMenuButtonBoundingClientRect()` across notch & tablet presets.
  - WXML comment stripping (prevents `wx:if`/`wx:elif`/`wx:else` chain breaks inside `<include>`), `<template data="{{a, b}}"/>` ES6 shorthand expansion, WXS tokenizer-based `.constructor` & `getRegExp(pattern[, flags])` alignment, Taro dynamic/duplicate `id` & `selectComponent('#id')` sync, custom component host tap delegation (`van-button bind:click`, `t-button catch:tap`), `virtualHost: true` (`display: contents`) & `<block>` text geometry, native `<picker>` `change`/`detail`, `[hidden]` visual & hit-test projection, UniApp Vue 3 scoped slots / `:class` array literals / `externalClasses` (`data-v-*`), and 45+ built-in startup `wx.*` APIs.
- **Playwright-Style Programmatic Runner (`mp-headless-runtime/test`, `.spec.ts` / `.spec.mjs` & `npx mp-headless init`)**:
  - **30-Second Zero-Config Init (`npx mp-headless init`)**: auto-detects your compiled Mini Program, auto-stubs cold-boot APIs, captures a live Report 3.0 + UX scorecard preview, and scaffolds a passing starter `mp-test.config.mjs` + `mp-tests/smoke.spec.{ts,mjs}`.
  - Full JS/TS `.spec.ts` / `.spec.mjs` authoring with `test`, `test.describe`, `beforeEach`/`afterEach`, `test.use`, `test.step`, `test.extend(...)` custom fixtures, chainable `Locator` (`locator`, `getByText`, `getByPlaceholder`, `getByRole`, `.within`, `.first`, `.nth`, `.waitFor`, `.boundingBox`, `.screenshot`), `page.waitForSelector`, and auto-retrying `expect(page)` / `expect(locator)` (`toHaveText`, `toHaveNoOverflow`, `toMatchScreenshot`, `toHaveCSS`, `toBeInViewport`, `toBeDisabled`, `toBeChecked`, `toHaveValue`, `toHaveAttribute`, `toPassUxAudit`) / `expect.soft`.
  - Configurable **`bootMode: 'entry-navigate' | 'direct'`** (defaults to `entry-navigate` so entry-page login guards & `app.globalData` initialize naturally before route navigation; opt into `--boot-mode direct` for maximum speed).
- **Bidirectional Chromium WebView Engine v2 & `--provider hybrid` Auto-Escalation to Built-In WeChat IDE**:
  - **Bidirectional Layout & Event Feedback**: Bridges Chromium's real CSS `getBoundingClientRect()` / `scrollOffset` / `computedStyle` back into `wx.createSelectorQuery()`, dispatches real `<image bindload>` natural dimensions, performs zero-`innerHTML` incremental DOM patching (preserving scroll positions), inlines local `.ttf/.woff/.woff2` webfonts offline, and projects `<swiper>`, `<progress>`, `<radio>`, `<checkbox>`, and WeChat `<button type="primary|warn">` widgets faithfully.
  - **Clean-Room Native Component Bridges**: MIT bridges for `<canvas type="2d">` & legacy `<canvas>` (replayed on Chromium's native Skia `<canvas>` + `wx.canvasToTempFilePath`), `<map>` (`wx.createMapContext` + live SVG projection), `<video>` (state machine + danmu + offline `<mp-video>` UI), and Skyline `wx.worklet` / `applyAnimatedStyle` anti-crash shims.
  - **Production Dual-Track UI/UX Gate (`--provider hybrid`)**: Runs ~90% of routes on fast local headless while routing strict native/Skyline/payment pages and explicit **`--official-routes`** globs directly to WeChat DevTools (`official-ide`); with **`autoEscalate: true` (default)**, any out-of-scope complex-component blank screen or headless render failure automatically escalates to built-in/WS WeChat DevTools—and `official-ide` now runs the exact same **UX Scorecard (`runUxAudit`)** and **pixel-diff snapshot approval (`compareScreenshots`)**, emitting a unified **`PASS_HYBRID`** sealed run & sticky PR card.
- **Multi-Device Matrix, MiniTest-Grade Performance Audits & Report 3.0**:
  - Reuses `playwright-core` `devices`, `colorScheme`, `locator.screenshot()`, `locator.boundingBox()`, and native `context.tracing` (`--playwright-trace` → `.zip`).
  - Built-in WeChat presets (`mp-headless devices`): `iphone-15-pro`, `iphone-se`, `iphone-se-compact`, `android-360`, `pixel-7`, `ipad-mini`, `wechat-dark`, `wechat-large-font` + `--devices a,b,c` side-by-side matrix runner.
  - **Report 3.0 Observability (zero-dependency offline HTML)**: automatic **Page Route Coverage** (`app.json` main + subPackages vs executed routes), inline SVG **Page Interaction Flow Graph**, **3-Lane Millisecond Timeline Waterfall** (Steps + timed `wx.request` + `setData` pulses), one-stop **Failure Root-Cause Diagnosis Card**, and opt-in **V8 CPU Flamegraph Profiler** (`--cpu-profile` → Chrome DevTools `.cpuprofile` + inline hot-function flame bars).
  - **Automated UX & Mini-Program Performance Audits + Enforceable CI Gate Thresholds (`--ux-audit` / `--min-route-coverage` / `--min-ux-score` / `--max-ux-errors` / `--fail-on-perf-warnings`)**: touch target size, WCAG color contrast (placeholder/disabled exempt), tiny font readability, safe-area/fixed-bar overlap, broken/distorted images, accessible names, `setData` payload (>256KB) / burst / **redundant unbound keys (`redundant-setdata`)**, **duplicate endpoint requests (`duplicate-network-request`)**, **serial request waterfall (`serial-request-waterfall`)**, tap latency, and dead-tap detection—with Lighthouse-style per-rule capped scoring and configurable CI/MCP gate thresholds + `suggestedCoverageTests` for AI self-healing.
- **Multi-Core Worker Pool, Visual Snapshot Approval CLI & First-Party GitHub Action**:
  - **Visual Snapshot Approval Workbench (`--update-snapshots [all|changed|missing|none]` / `-u` + `snapshots` / `snapshots approve`)**: Playwright-compatible update modes (`-u` updates only changed baselines with zero churn on matching PNGs), offline interactive `snapshots-review.html` (3-Up Trio, Curtain Slider, Blink Toggle, Diff Heatmap), and safe SHA-256-audited baseline promotion (`snapshots approve --dry-run | --id | --all`) that never alters `seal.json`.
  - **First-Party GitHub Action (`uses: Wangjian-damon/mp-headless-runtime@v1`) & Sticky PR Comment Card (`pr-comment`)**: 5-line CI integration that runs headless E2E + UX/Route-Coverage gates, uploads Report 3.0 + `snapshots-review.html`, and upserts a single zero-plaintext sticky PR quality gate summary card in place.
  - `--concurrency N` (`--parallel-mode auto|workers|async`), `--retries N` (`FLAKY` classification + `--fail-on-flaky`), `expectedFail` (known-gap tracking with expiry), `--shard K/N` + cryptographically verified `merge-reports`, JUnit XML, and `pr-summary.md`.
- **AI-Native MCP Server (14 Tools, 95%+ Token Compression, Incremental `mp_reload`, Console Telemetry & Actionable `handoff` Closure)**:
  - Zero-dependency stdio JSON-RPC 2.0 MCP server (`mp-headless-mcp` / `node src/cli.mjs mcp`): `mp_launch` (`device` / `viewport` / `colorScheme` / `wechatChrome` / `buildCommand` / `hybrid` + `mtime+size` stale-proof pool + zero-plaintext **`consoleLogs`**), **`mp_reload` (optional safe `runBuild` / `buildCommand` pre-reload execution that preserves the live session on build failure, incremental asset/file reuse via `refreshStats`, selective route CSS invalidation, live Chromium keepalive, optional `includeUxAudit` single-roundtrip check)**, `mp_snapshot`, `mp_act` (`newConsoleLogs`), `mp_inspect_state`, `mp_network`, `mp_screenshot` (`includeWeChatChrome` + automatic custom-navbar floating capsule & **`capsule-overlap`** UX check), **`mp_ux_audit`**, `mp_mock`, `mp_diagnose` (includes `CONSOLE_ERRORS` & route `handoff`), `mp_export_contract`, `mp_verify_gate`, `mp_inspect_artifact`, and `mp_close`.
  - **Actionable Handoff Export & Merge CLI**: `mp-headless handoff --run <dir>` slices out-of-scope required routes into `handoff-contract.json` + `handoff-ticket.md`; after `official-ide` verification, `mp-headless handoff merge --headless <dir> --official <dir> --out runs` cryptographically merges both runs into a sealed `RELEASE_GATE_PASS_HYBRID` run.
- **Tamper-Evident Quality Gate & Automatic PII Redaction**:
  - SHA-256 `seal.json` binding artifact, contract, results, screenshots, and trace bundles; read-only `gate` verification and two-tier `policy --mode pr|release`.
  - Unified zero-plaintext redaction across `results.json`, trace JSON (`stateDiff`, `pageData`, `networkDelta`, `diagnostics`, `wxml`), `events.jsonl`, `assertions.csv`, `report.html`, `inspect`, and MCP responses for tokens, cookies, `openid`/`union_id`/`sessionId`, phone/card/ID numbers, and enterprise customer/operator IDs (`custNo`, `customerNo`, `custId`, `cifNo`, `acctNo`, `certNo`, `operNo`, `staffNo`, `empNo`, including nested/truncated JSON strings and console logs).

---

## Quick Start (30-Second First Win)

### 1. Install & Run Zero-Config `init`

```bash
# Install in your Mini Program project (Node.js >= 22 required)
npm install -D mp-headless-runtime

# Auto-detect compiled artifact (dist/weapp, dist/build/mp-weixin, or native),
# capture a live UX preview Report 2.0, and scaffold a passing smoke.spec.{ts,mjs}!
npx mp-headless init

# Run the generated starter test right away
npx mp-headless test --config mp-test.config.mjs
```

> Or run directly from a cloned repo with **zero project required** (10-second live demo on the built-in Taro fixture):
> ```bash
> git clone https://github.com/Wangjian-damon/mp-headless-runtime.git && cd mp-headless-runtime && npm ci
> node src/cli.mjs run --artifact fixtures/taro-app/dist/weapp --contract fixtures/contracts/taro-8ac.json --provider browser-visual --ux-audit --trace on --out runs
> # Open runs/<runId>/report.html to inspect the interactive Report 2.0!
> ```
> Uses your existing system Chrome / Edge automatically (or set `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH`). No separate Playwright browser download required for air-gapped machines.

### 2. Inspect Any Compiled Mini Program & Scaffold Tests

```bash
npx mp-headless inspect \
  --artifact dist/weapp \
  --generate-contract /tmp/starter.json \
  --generate-spec /tmp/starter.spec.mjs
```

`inspect` automatically scans pages, subPackages, native risk profiles, static `wx.*` API gaps, and produces a deduplicated **`startupSummary`** (`topEndpoints` + ready-to-paste `suggestedStartupMocks` + large-WXML timing hints).

### 3. Write & Run Playwright-Style Specs (`mp-headless-runtime/test`)

```js
import { test, expect } from 'mp-headless-runtime/test';

test.describe('Work Order Approval Flow', () => {
  test.beforeEach(async ({ mp }) => {
    await mp.mockRequest(/\/orders\?/, {
      items: [
        { id: 'WO-101', title: 'Core Gateway Scaling', status: 'pending', priority: 'high', amount: 8800, owner: 'Chen' }
      ]
    });
    await mp.mockRequest(/\/orders\/approve/, { ok: true }, { method: 'POST' });
  });

  test('approves urgent order and passes layout + UX checks', { ac: 'AC-01' }, async ({ page }) => {
    await expect(page).toHaveText('WO-101 · Core Gateway Scaling');

    await test.step('Quick approve', async () => {
      await page.getByText('快速审批 WO-101').tap();
      await expect(page).toHaveToast('已快速审批 WO-101');
      await expect(page).toHaveRequest('/orders/approve', { method: 'POST', bodyContains: { id: 'WO-101' } });
    });

    await expect(page).toHaveNoOverflow();
    await expect(page).toPassUxAudit({ minScore: 70, maxErrors: 0 });
  });
});
```

Run with Report 2.0, UX Audit, and optional native Playwright `.zip` trace:

```bash
npx mp-headless test \
  --artifact dist/weapp \
  --spec path/to/approval.spec.mjs \
  --provider browser-visual \
  --ux-audit \
  --trace retain-on-failure \
  --playwright-trace \
  --out runs
```

### 4. Multi-Device Matrix (`--devices`)

```bash
# List all built-in WeChat & Playwright device presets
npx mp-headless devices

# Run across 4 device/theme/accessibility presets -> matrix-report.html
npx mp-headless test \
  --artifact dist/weapp \
  --spec path/to/approval.spec.mjs \
  --devices iphone-se,iphone-15-pro,wechat-dark,wechat-large-font \
  --ux-audit \
  --out runs
```

### 5. Hybrid Dual-Engine Routing & Built-In WeChat IDE Auto-Escalation (`--provider hybrid`)

```bash
# autoEscalate is ON by default: 90% routes run fast headlessly; out-of-scope blank complex parsers, strict native/Skyline,
# or --official-routes globs seamlessly offload to local/WS WeChat DevTools with unified UX Audit & visual diff snapshots!
npx mp-headless-runtime test \
  --artifact dist/weapp \
  --test-dir mp-tests \
  --provider hybrid \
  --official-routes "/pages/parser/*,/pages/checkout/*" \
  --hybrid-policy smart \
  --hybrid-fallback \
  --ux-audit \
  --trace on \
  --out runs
```

### 6. AI Coding Agents (MCP Server)

Add to **Claude Code**, **Cursor**, **Codex**, **Windsurf**, or **Antigravity** MCP configuration:

```json
{
  "mcpServers": {
    "miniprogram": {
      "command": "npx",
      "args": ["-y", "mp-headless-mcp"]
    }
  }
}
```

> In air-gapped / offline environments, point directly to the local install instead: `"command": "node", "args": ["/path/to/mp-headless-runtime/src/mcp/index.mjs"]`.

Example autonomous AI verification loop:
1. `mp_launch({ artifact: "./dist/weapp", provider: "browser-visual", device: "iphone-15-pro", buildCommand: "npm run build:weapp", mocks: [...] })` → returns `sessionId`, structured `handoff` checklist, and semantic snapshot with `[ref=e1]`, `[ref=e2]`, ...
2. After editing source code: call **`mp_reload({ sessionId, runBuild: true, snapshotMode: "diff", includeUxAudit: true })`** (or rebuild first and omit `runBuild`) → runs direct build safely without shell chaining (preserving the live session on `BUILD_FAILED`), refreshes changed files while keeping Chromium warm & preserving mocks/storage, and returns minimal semantic diff + `consoleLogs` + optional `uxAudit`.
3. `mp_act({ sessionId, action: "tap", ref: "e4" })` → returns snapshot diff & new `wx.request` calls.
4. `mp_diagnose({ sessionId })` → one-call blank-screen / missing-mock / error root-cause & `handoff` summary.
5. `mp_screenshot({ sessionId, layoutCheck: "noHorizontalOverflow" })` → returns inline PNG + layout verdict.
6. `mp_export_contract({ sessionId, outPath: "./tests/flow.json" })` → freezes the explored trajectory into a reusable regression contract.
7. `mp_verify_gate({ artifact: "./dist/weapp", contractPath: "./tests/flow.json", strictMocks: true })` (or pass `specPath` for `.spec.ts`) → emits SHA-256 `seal.json`, `ai-summary.json` (with full `handoff` manifest), and `report.html`.

### 7. Official First-Party GitHub Action (5-Line CI + Sticky PR Summary)

```yaml
- uses: Wangjian-damon/mp-headless-runtime@v1
  with:
    artifact: dist/weapp              # Taro: dist/weapp | UniApp: dist/build/mp-weixin | Native: .
    test-dir: mp-tests                # or use contract: tests/contract.json
    ux-audit: 'true'
    min-route-coverage: '60'
    min-ux-score: '80'
    comment-pr: 'true'                # Upserts a sticky PR quality gate card & uploads Report 3.0
```

### 8. Visual Snapshot Baseline Approval CLI (`--update-snapshots` & `snapshots approve`)

```bash
# Auto-create missing baselines, or update only changed baselines (-u) with zero churn
npx mp-headless-runtime test --artifact dist/weapp --test-dir mp-tests --provider browser-visual --update-snapshots=missing
npx mp-headless-runtime test --artifact dist/weapp --test-dir mp-tests --provider browser-visual -u

# Generate interactive offline diff workbench (3-Up Trio / Curtain Slider / Blink Toggle) without breaking seal.json
npx mp-headless-runtime snapshots --run runs/<run-uuid>

# Preview and safely promote verified actual captures into tracked baseline PNGs
npx mp-headless-runtime snapshots approve --run runs/<run-uuid> --all --dry-run
npx mp-headless-runtime snapshots approve --run runs/<run-uuid> --id "TC-HOME#iter1-step1"

# Render or upsert a zero-plaintext sticky GitHub PR summary card manually
npx mp-headless-runtime pr-comment --run runs/<run-uuid> --out pr-comment.md --post --pr 42 --repo owner/repo
```

### 9. Contract Runner, Recorder, Sharding & Quality Gate CLI

```bash
# Run frozen JSON contract with multi-core workers, retries, and strict mocks
npx mp-headless run \
  --artifact dist/weapp \
  --contract tests/contract.json \
  --provider browser-visual \
  --concurrency 4 \
  --retries 1 \
  --trace retain-on-failure \
  --strict-mocks \
  --out runs

# Sharded CI execution + cryptographically verified merge
npx mp-headless run --artifact dist/weapp --contract contract.json --shard 1/2 --out runs
npx mp-headless run --artifact dist/weapp --contract contract.json --shard 2/2 --out runs
npx mp-headless merge-reports --runs runs/<shard-1-id>,runs/<shard-2-id> --out runs

# Interactive Chromium Recorder (click UI -> contract.json + JS spec)
npx mp-headless record --artifact dist/weapp --out recorded.json --spec recorded.mjs

# Read-only SHA-256 gate verification, actionable handoff export/merge & two-tier release policy
npx mp-headless gate --run runs/<run-uuid> --strict-mocks
npx mp-headless handoff --run runs/<headless-run-uuid>
npx mp-headless handoff merge --headless runs/<headless-run-uuid> --official runs/<official-run-uuid> --out runs
npx mp-headless policy --run runs/<run-uuid> --mode pr

# Full automated test suite, engineering guardrails, and zero-network AI-loop/handoff benchmark
npm run check && npm test && npm run bench:ai
```

---

## Verified Frameworks, UI Libraries & 5 Landmark Open-Source Mini Programs

### 1. Real-World 3-Stack Open-Source Verification (`PASS_BROWSER_VISUAL`, Read-Only)

| Open-Source Project | Stack | Scale & Real-World Complexity | Verified Flows |
|---|---|---|---|
| [`EastWorld/wechat-app-mall`](https://github.com/EastWorld/wechat-app-mall) (21.9k★) | Native WeChat | 97 routes, 5 subPackages, `@vant/weapp` + `apifm-wxapi`, bare `require('config.js')`, custom navbar | `inspect`, `init`, `iphone-15-pro` (`navHeight=99`), 3-tab journey + Report 3.0 |
| [`wechat-miniprogram/miniprogram-demo`](https://github.com/wechat-miniprogram/miniprogram-demo) (7.2k★) | Native WeChat | 356 routes, 11 subPackages, Tencent official showcase | `inspect`, `init`, accordion tap expansion + tab switch + Report 3.0 |
| [`Tencent/tdesign-miniprogram-starter-retail`](https://github.com/Tencent/tdesign-miniprogram-starter-retail) | Native WeChat | 29 routes, 5 subPackages, `tdesign-miniprogram`, `custom-tab-bar`, **no DevTools "Build npm"** | Virtual `miniprogram_npm` → `node_modules`, 4 tabs + subPackage search + Report 3.0 |
| [`taroify/taroify`](https://github.com/taroify/taroify) (1.1k★) | **Taro 4.2.1 + React 18** | 74 routes, 6 subPackages, 3,230 compiled files, Webpack 5 | `inspect`, `init`, tap into subPackage + `back()` + Switch/Dialog/Tabs switching + Report 3.0 |
| [`feige996/unibest`](https://github.com/feige996/unibest) (2.3k★) | **UniApp Vue 3 + Vite 5** | Pinia + UnoCSS + Vue custom TabBar (`tabBar.custom: true` without physical `custom-tab-bar/`) | `inspect` (`0` `wx.*` gaps), `init`, 100% route coverage (3/3) + Report 3.0 |

### 2. Framework & Public UI Library Compatibility Matrix

| Stack / UI Library | Tested Version | Status | Notes |
|---|---|---|---|
| **Native WeChat** | Standard `app.json` + `miniprogram_npm` / virtual `node_modules` | Verified | Full WXML, WXS, `<template>` shorthand, subPackages, `custom-tab-bar`, bare/root `require` |
| **Taro** | `3.5.7` (Vue 3, 15MB / 381-route) & `4.2.1` / `4.3` (React 18 TS) | Verified | Dynamic/duplicate `id`, `selectComponent('#id')`, native `<picker>`, subPackage nav |
| **UniApp** | Vue 3 (Vite 5 + Pinia + UnoCSS + easycom) & Vue 2 | Verified | Scoped slots, `:class` arrays, `virtualHost`, `externalClasses`, Vue custom TabBar |
| **`@vant/weapp`** | `1.11.7` | Verified (`0` `wx.*` gaps) | `van-nav-bar`, `van-tabs`, `van-cell`, `van-field`, `van-switch`, `van-button` (`bind:click`), `van-popup` |
| **`tdesign-miniprogram`** | `1.18.0` | Verified (`0` `wx.*` gaps) | `t-navbar`, `t-tabs`, `t-cell`, `t-switch`, `t-tag`, `t-button` (`virtualHost: true`, `boundingBox`, `screenshot`) |
| **`weui-miniprogram`** | `1.5.6` | Verified (`0` `wx.*` gaps) | `mp-navigation-bar`, `mp-cells`, `mp-badge`, `mp-dialog` (`<template>` shorthand), `mp-toptips` |
| **`wot-design-uni`** | `UniApp Vue 3` component conventions | Verified (`0` `wx.*` gaps) | `wd-tabs`, `wd-cell`, `wd-button`, `wd-popup` (`virtualHost`, `custom-class`, `SelectorQuery.in(this)`, MCP gate) |
| **`uview-plus`** | `UniApp` custom-navbar conventions | Verified (`0` `wx.*` gaps) | `u-navbar` (`getMenuButtonBoundingClientRect()` clearance, 0 `capsule-overlap`), `u-input`, `u-button` |
| **`nutui-taro`** | `Taro 4` React CSS-var conventions | Verified (`0` `wx.*` gaps) | `nut-tabs`, `nut-cell`, `nut-popup`, `nut-button` (`--nutui-brand-color` CSS vars, MCP gate) |

> Clone and run 3 ready-to-execute starter templates in [`examples/README.md`](./examples/README.md) (Native / Taro `.spec.ts` / UniApp Vue 3 `.spec.ts`).

---

## Honest Capability & Fidelity Matrix

| Capability | `headless-logic` | `browser-visual` | `hybrid` | `official-ide` |
|---|---|---|---|---|
| Native / Taro / UniApp logic, WXML, WXS, `selectComponent`, routing, `wx.request` mocks, storage, toast/modal | Full | Full | Full | Full |
| Chromium DOM/WXSS projection (`rpx->px` incl. inline `style` & `<rich-text>`, `[hidden]`, `<image mode>`, `styleIsolation: "shared"`, `externalClasses`, `:host`, assets, TabBar, Lazy Sync), hit-test actionability, overflow/overlap/truncation, masked PNG `visualDiff`, UX Audit, Multi-Device Matrix | `UNSUPPORTED` (honest fail; use `--fail-fast-unsupported` to abort upfront) | Full (DOM projection) | Full (headless routes) | Native simulator |
| `<canvas type="2d">`, `<map>` (`MapContext`), `<video>` (`VideoContext`), Skyline `wx.worklet` | Logic shims + risk warning | Clean-room Skia / SVG / UI projection + risk warning | `smart`: bridged headless<br/>`strict`: auto-routed to `official-ide` | Native simulator |
| Strict native components (`camera`, `live-player`, `live-pusher`, `web-view`, `plugin://`), real `wx.login` / `wx.requestPayment`, Skyline native rendering | Risk-routed warning | Risk-routed warning | Auto-routed to `official-ide` (optional `--hybrid-fallback`) | Official simulator / real device |

### Operational Notes
- **Boot Mode (`--boot-mode`)**: Defaults to `entry-navigate` (boots `app.json`'s entry page first so login guards and global state run before navigating to each case's `route`). Use `--boot-mode direct` (or case-level `bootMode: 'direct'`) for maximum speed when entry-page initialization is not needed.
- **UX Audit Scope**: Passing `--ux-audit` (CLI) or `uxAudit: true` (API / device matrix) automatically audits every executed case at teardown; `expect(page).toPassUxAudit(...)` enforces inline pass/fail thresholds.
- **Large Render Trees (>500KB compiled WXML)**: Prefer `await page.waitForSelector('#parser', { timeout: 20000 })` or `initialSettleMs >= 20000` when waiting for async component mounting. Note that `waitForSelector` observes WXML/DOM mounting/visibility only and does not trigger application-side `init()` loops; unpolled `$nextTick` parsers still require app-side initialization polling.
- **Artifact Integrity**: Keep compiled artifact directories pristine—do not write temporary files inside the artifact directory during runs, as the anti-tamper seal hashes the entire artifact tree.

---

## Air-Gapped / Offline Enterprise Bundle

```bash
npm run pack:offline
```

Builds `dist-offline/mp-headless-runtime-offline-v1.4.0.zip` (and `.tar.gz`) containing:
- Zero-network `npm-cache/` (verified offline install)
- `LICENSES.json` & `SHA256SUMS.txt`
- `ci-templates/` (GitHub Actions, GitLab CI, Jenkins)
- `pilot-kit/` (AI workflow prompts, governance rules, evaluation scorecard)
- Cross-platform offline installers & platform acceptance suite (`install-offline.sh`, `install-offline.ps1`, `verify-windows.ps1`)

---

## v1.0.0 Stability & SemVer Guarantee

Starting with **`v1.0.0`**, `mp-headless-runtime` adheres strictly to [SemVer 2.0.0](https://semver.org/):
- **Stable Public Exports**: `mp-headless-runtime`, `mp-headless-runtime/test`, `mp-headless-runtime/mcp`, and `types/*.d.ts` signatures remain backwards-compatible throughout `1.x`.
- **Stable CLI, Gate Schema & MCP Tool Contract**: Core CLI commands (`init`, `test`, `run`, `gate`, `report`, `inspect`, `mcp`, `doctor`, `merge-reports`, `policy`), contract `schemaVersion: 2`, `seal.json` attestation format, and the 13 MCP tool names remain stable across `1.x`.
- **Node.js Recommendation**: Supports `Node >= 22`; **`Node 22 LTS` or `Node 24 LTS` is recommended** for a completely clean install with zero transitive `EBADENGINE` warnings.

---

## Roadmap & Community

- [x] Native / Taro 3 & 4 / UniApp Vue 2 & 3 read-only fidelity (zero `node_modules` patching)
- [x] End-to-end verification across 5 landmark open-source Mini Programs (Native / Taro 4.2 / UniApp Vue 3) and `@vant/weapp`, `tdesign-miniprogram`, `weui-miniprogram`
- [x] 30-second `npx mp-headless init`, native `.spec.ts`, 4-device UX matrix, Report 3.0 (flow graph, 3-lane waterfall, route coverage, CPU profiler), 14-tool MCP Server (`mp_reload` + structured `handoff`) & Official MCP Registry `server.json`
- [x] Full-chain zero-plaintext PII redaction, SHA-256 tamper-evident gate, npm OIDC SLSA Provenance, and air-gapped offline bundles
- [x] Live GitHub Pages interactive Report 3.0 demo & runnable 3-stack `examples/`
- [x] Interactive visual snapshot approval CLI (`--update-snapshots [all|changed|missing|none]` / `-u` + `snapshots` diff workbench + `snapshots approve`)
- [x] First-party Composite GitHub Action (`uses: Wangjian-damon/mp-headless-runtime@v1`) with zero-plaintext sticky PR comment summary (`pr-comment`)
- [x] Expanded public UI library matrix (`wot-design-uni`, `uview-plus`, `nutui-taro`) — [request a library](https://github.com/Wangjian-damon/mp-headless-runtime/issues/new?template=compat_request.yml)

Have a question, compatibility request, or CI story to share?
- **Questions & showcase**: [GitHub Discussions](https://github.com/Wangjian-damon/mp-headless-runtime/discussions)
- **Bug reports & component compatibility**: [GitHub Issues](https://github.com/Wangjian-damon/mp-headless-runtime/issues)
- **Security disclosures**: See [SECURITY.md](./SECURITY.md)

---

## Contributing, Disclaimer & License

- See [CONTRIBUTING.md](./CONTRIBUTING.md) for engineering principles, architecture map, and dev workflow.
- See [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md), [SECURITY.md](./SECURITY.md), and [CHANGELOG.md](./CHANGELOG.md).
- **Independent Project & Scope Disclaimer**: `mp-headless-runtime` is an independent MIT-licensed developer testing tool and is not affiliated with, endorsed by, or sponsored by Tencent or WeChat. It contains zero proprietary WeChat runtime libraries, closed-source base libraries, or DevTools binaries—all headless capabilities are clean-room implementations built on public open-source dependencies (`@mpcore/simulator`, `playwright-core`) and the official open-source `miniprogram-automator`. This tool is intended solely for developers and teams to test their own compiled Mini Program builds in local/CI workflows and complements (rather than replaces) pre-release verification in official WeChat DevTools and on real devices.
- Licensed under [MIT](./LICENSE).
