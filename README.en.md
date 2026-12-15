<p align="center">
  <img src="https://raw.githubusercontent.com/Wangjian-damon/mp-headless-runtime/main/docs/assets/social-preview.png" alt="mp-headless-runtime — Playwright-grade headless E2E runtime & AI MCP Server for WeChat Mini Programs" width="100%" />
</p>

# `mp-headless-runtime`

**Headless E2E for WeChat Mini Programs on Linux CI: no WeChat DevTools, no QR login — run your own compiled artifacts (Native / Taro / UniApp) read-only, and give AI coding agents a verification loop they can close themselves.**

[简体中文](./README.md) | **English** · [Live Interactive Demo](https://wangjian-damon.github.io/mp-headless-runtime/) · [Support Matrix & Boundaries](./docs/SUPPORT_MATRIX.md) · [Full Capabilities](./docs/CAPABILITIES.en.md) · [Runnable Examples (`examples/`)](./examples/README.md) · [Changelog](./CHANGELOG.md) · [Discussions](https://github.com/Wangjian-damon/mp-headless-runtime/discussions)

[![npm version](https://img.shields.io/npm/v/mp-headless-runtime.svg)](https://www.npmjs.com/package/mp-headless-runtime)
[![CI (3-OS Matrix)](https://github.com/Wangjian-damon/mp-headless-runtime/actions/workflows/ci.yml/badge.svg)](https://github.com/Wangjian-damon/mp-headless-runtime/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/demo-Report%203.0%20Live-10b981.svg)](https://wangjian-damon.github.io/mp-headless-runtime/)
[![Node.js >= 22](https://img.shields.io/badge/node-22%20%7C%2024%20LTS-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Zero node_modules Patching](https://img.shields.io/badge/node__modules_patching-zero-success.svg)](./CONTRIBUTING.md)

---

## 30-Second Result

```bash
# In your Mini Program project (Node.js >= 22)
npm install -D mp-headless-runtime
npx mp-headless init     # auto-detect compiled artifact -> render home -> report + starter spec
npx mp-headless test --config mp-test.config.mjs
```

Actual run on the bundled Taro fixture (macOS / Node 22, `--provider browser-visual --ux-audit --trace on`):

| Cases | Assertions | Duration | Verdict | Artifacts |
|---|---|---|---|---|
| **9 / 9 passed** | **40 / 40 passed** | **~8s** | `PASS_BROWSER_VISUAL` | offline single-file `report.html` + 11 screenshots + traces |

> No Mini Program at hand? Open the **[live Report 3.0 demo](https://wangjian-damon.github.io/mp-headless-runtime/report-3.0.html)** (zero install) to see a real CI-generated interactive report, or the **[4-device matrix report](https://wangjian-damon.github.io/mp-headless-runtime/matrix-report.html)**.

### Give AI Coding Agents a Verification Loop (Cursor / Claude Code / Codex)

```json
{ "mcpServers": { "mp-headless": { "command": "npx", "args": ["-y", "mp-headless-runtime", "mcp"] } } }
```

14 MCP tools cover compile -> headless render -> `mp_reload` hot reload -> act -> screenshot / UX audit -> self-heal. Out-of-scope pages (Skyline, strict native components, real payment/hardware) are emitted as a structured `handoff` manifest for the official DevTools or a real device — **no fake green**.

---

## Why It Exists

- **For AI coding**: agents no longer need a human to click around WeChat DevTools after every edit — compile -> render -> hot reload -> interact -> screenshot -> fix, in seconds.
- **For front-end & QA teams**: WeChat DevTools has no Linux build, CI automation means maintaining Windows boxes with QR-login sessions that drop, and official `miniprogram-automator` takes ~half an hour for ~100 cases. `mp-headless-runtime` runs straight from the CLI on Linux CI — 98 cases in 5m 12s in our measurement.
- **Honest boundaries**: it runs your own compiled artifacts read-only; everyday logic & layout routes go through the headless engine, while strict native / Skyline / payment routes are routed to the official tool via `--provider hybrid` or emitted as a `handoff` manifest — complementary to real-device release verification.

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

## Key Capabilities at a Glance

> The full capability details, implementation notes and measured numbers now live in **[docs/CAPABILITIES.en.md](./docs/CAPABILITIES.en.md)**; below is a one-screen summary.

| Capability | In One Line | Details |
|---|---|---|
| 3-Stack Read-Only Fidelity | Native / Taro 3&4 / UniApp Vue 2&3, zero `node_modules` patching, artifact SHA-256 unchanged before/after | [CAPABILITIES.en.md](./docs/CAPABILITIES.en.md) |
| Programmatic Test Runner | `mp-headless-runtime/test`: `.spec.ts` / `test()` / `expect()` / chainable `Locator`, zero-config `init` | [CAPABILITIES.en.md](./docs/CAPABILITIES.en.md) |
| Bidirectional Chromium Engine + hybrid Escalation | Real Chromium layout feeds `createSelectorQuery`; out-of-scope routes escalate to the official IDE | [CAPABILITIES.en.md](./docs/CAPABILITIES.en.md) |
| Device Matrix & UX Audit | 8 built-in presets, 4-device side-by-side matrix, Lighthouse-style scoring with hard CI thresholds | [CAPABILITIES.en.md](./docs/CAPABILITIES.en.md) |
| Report 3.0 & Visual Baseline Approval | Route coverage / page flow graph / 3-lane waterfall / CPU hotspots; `snapshots` diff review workbench | [CAPABILITIES.en.md](./docs/CAPABILITIES.en.md) |
| MCP Server (14 tools) | `mp_reload` hot reload, semantic snapshots, `mp_ux_audit`, structured `handoff` closure | [CAPABILITIES.en.md](./docs/CAPABILITIES.en.md) |
| Tamper-Evident Gate & Full-Chain Redaction | `seal.json` SHA-256 sealing, `policy --mode pr\|release`, zero-plaintext PII redaction | [CAPABILITIES.en.md](./docs/CAPABILITIES.en.md) |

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

> Full version (handoff checklist, approximation notes, verified versions, non-promises, reproduction commands) lives in **[docs/SUPPORT_MATRIX.md](./docs/SUPPORT_MATRIX.md)**.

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
