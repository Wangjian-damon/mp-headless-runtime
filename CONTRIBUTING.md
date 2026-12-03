# Contributing to `mp-headless-runtime`

Thank you for contributing to `mp-headless-runtime`!

## Core Engineering Principles

1. **Zero `node_modules` Patching**: Never mutate `node_modules/@mpcore/simulator` or user mini-program artifacts on disk (`artifactBefore.sha256 === artifactAfter.sha256`). All WeChat / Taro / UniApp fidelity shims belong in `src/core/fidelity-shims.mjs` (in-memory read-only WXML/WXS/JSON overlays and VM/session hooks) or `src/providers/`.
2. **Honest Evidence & Capabilities**: Never fake-pass an unsupported capability. If `headless-logic` runs a visual/layout assertion, it must report `UNSUPPORTED` and fail the quality gate rather than silently passing.
3. **Real Compiled Fixtures**: When adding framework support (Taro, UniApp Vue 2/3, native WeChat), verify against real compiled compiler outputs—not hand-written stubs alone.

## Development Workflow

```bash
# 1. Install dependencies (Node.js >= 22)
npm ci

# 2. Run engineering static lint, export/.d.ts parity & architecture guardrails
npm run check

# 3. Verify environment & providers
npm run doctor

# 4. Run full automated test suite
npm test

# 5. Run targeted suite during iteration
node --test tests/v15-programmatic-runner.test.mjs

# 6. Run quick 3-stack benchmark (Native + Taro + UniApp Vue 3)
node scripts/run-benchmarks.mjs --quick --no-write

# 7. Verify clean npm tarball & offline intranet bundle
npm pack --dry-run
npm run pack:offline
```

## Architecture Map

- `src/core/simulator-adapter.mjs`: Sole boundary allowed to import upstream `@mpcore/simulator` & `@mpcore/test` packages (enforced by `npm run check`).
- `src/core/lifecycle.mjs`: Process `SIGINT` / `SIGTERM` graceful cleanup registry for Chromium browsers & multi-core worker children.
- `src/core/fidelity-shims.mjs` + `src/core/shims/` (`wxs-shim`, `wxml-overlay`, `framework-shims`, `runtime-wx-shims`): Read-only WXML/WXS overlays, Taro `uid/sid` mount sync, UniApp Vue 3/2 runtime & scoped-slot shims, and 30+ built-in `wx.*` startup APIs.
- `src/core/native-component-shims.mjs` + `src/core/native-shims/` (`common`, `canvas-shim`, `map-shim`, `video-shim`, `worklet-shim`): Clean-room MIT Canvas 2D, MapContext, VideoContext, and Skyline worklet shims.
- `src/core/runner.mjs` + `src/core/test-runner.mjs` + `src/core/runner/` (`shared-matchers`, `contract-step-executor`, `programmatic-context`, `programmatic-handles`, `programmatic-expect`) + `src/core/worker-pool.mjs`: Contract runner, Playwright-style programmatic `test()` / `expect()` / `Locator` runner, and multi-core IPC worker pool.
- `src/core/devices.mjs` + `src/core/device-matrix.mjs` + `src/core/ux-audit.mjs`: Playwright/WeChat device presets, multi-device visual matrix runner, and automated Mini-Program UX audit + `setData` profiler.
- `src/core/gate.mjs` + `src/core/shard.mjs` + `src/core/html-report.mjs` + `src/core/report/` (`report-styles`, `report-client-script`): Read-only SHA-256 tamper-evident quality gate, shard merger, and XSS-hardened HTML Report 2.0.
- `src/providers/`: `headless-logic` (Node V8), `browser-visual` + `visual/` (`wxss-projector`, `dom-checks`), `hybrid` (per-route auto-router), `official-ide` (WeChat DevTools bridge).
- `src/mcp/`: Zero-dependency JSON-RPC 2.0 stdio MCP server (`server`, `tools`, `tool-schemas`, `session-manager` with LRU + idle TTL reaping, `snapshot`).
