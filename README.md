<p align="center">
  <img src="https://raw.githubusercontent.com/Wangjian-damon/mp-headless-runtime/main/docs/assets/social-preview.png" alt="mp-headless-runtime — Playwright-grade headless E2E runtime & AI MCP Server for WeChat Mini Programs" width="100%" />
</p>

# `mp-headless-runtime`

**微信小程序界的 Playwright + AI MCP 闭环验证引擎：免微信开发者工具、免扫码养肉鸡，Linux / macOS / Windows CI 直跑原生 / Taro / UniApp 真实编译产物，自带多端暗黑/大字 UX 矩阵、交互式 Report 3.0（流转图 / 三泳道瀑布图 / 路由覆盖率 / CPU 热点剖析）与全链路零明文脱敏。**

**简体中文** | [English](./README.en.md) · [在线交互 Demo](https://wangjian-damon.github.io/mp-headless-runtime/) · [示例工程 (`examples/`)](./examples/README.md) · [更新日志](./CHANGELOG.md) · [交流讨论区](https://github.com/Wangjian-damon/mp-headless-runtime/discussions)

[![npm version](https://img.shields.io/npm/v/mp-headless-runtime.svg)](https://www.npmjs.com/package/mp-headless-runtime)
[![CI (三端矩阵)](https://github.com/Wangjian-damon/mp-headless-runtime/actions/workflows/ci.yml/badge.svg)](https://github.com/Wangjian-damon/mp-headless-runtime/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/demo-Report%203.0%20Live-10b981.svg)](https://wangjian-damon.github.io/mp-headless-runtime/)
[![Node.js >= 22](https://img.shields.io/badge/node-22%20%7C%2024%20LTS-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![Version](https://img.shields.io/badge/version-1.4.0-0ea5e9.svg)](./CHANGELOG.md)
[![零魔改 node_modules](https://img.shields.io/badge/node__modules_%E9%9B%B6%E9%AD%94%E6%94%B9-zero-success.svg)](./CONTRIBUTING.md)

---

### 10 秒体验：在线 Demo · 30 秒上手 · Cursor / Claude Code MCP

> **立即点开真实 CI 跑出的在线交互报告（免安装）**：
> - **[交互式 Report 3.0（路由覆盖率 / SVG 页面流转图 / 三泳道瀑布图 / Trace 红点 / V8 CPU 热点）](https://wangjian-damon.github.io/mp-headless-runtime/report-3.0.html)**
> - **[4 端响应式 / 暗黑模式 / 22px 微信关怀大字版矩阵报告](https://wangjian-damon.github.io/mp-headless-runtime/matrix-report.html)**

```bash
# 1) 30 秒零配置上手（免预装，推荐 Node 22 LTS 或 Node 24 LTS）
npx mp-headless-runtime init

# 2) 一键给 Cursor / Claude Code / Codex 装上 14 工具微信小程序 MCP（含代码修改热重载 mp_reload 与防陈旧指纹）
# 在 MCP 配置中添加:
# { "mcpServers": { "mp-headless": { "command": "npx", "args": ["-y", "mp-headless-runtime", "mcp"] } } }
```

---

> **为什么需要它？**
> - **核心定位（AI Coding 极速无头内环 + 诚实可控 Handoff）**：让 AI Agent（Cursor / Claude Code / Codex）写完小程序后无需人工切去微信开发者工具点点点，即可在秒级内完成「编译 → 无头渲染 → `mp_reload` 热更新 → 点击交互 → 看截图 & UX 体检 → 自愈修复」闭环；并将 Skyline、严格原生组件与真机支付/硬件能力通过结构化 **`handoff` 清单**（含精确路由、源码定位、复验命令与人工清单）诚实交接至 `official-ide` 或真机，绝不虚假报绿。
> - **对前端与测试团队**：微信开发者工具没有 Linux 版、CI 自动化得养肉鸡且扫码登录态动辄掉线、官方 `miniprogram-automator` 跑近百条用例要近半小时；`mp-headless-runtime` 让你在 Linux CI 里 **5 分钟跑完 98 条用例（提速 5.4 倍）**，并输出带点击落点、状态 Diff 和大字模式溢出标注的交互式审批报告。
>
> `mp-headless-runtime` 直接以**只读方式**运行你**自有工程的真实编译产物**（**原生微信小程序**、**Taro 3/4 `dist/weapp`**、**UniApp Vue 2/3 `dist/build/mp-weixin`**），数秒覆盖常规逻辑与布局路由，并通过 `--provider hybrid` 将严格原生 / Skyline 路由自动分流至微信官方开发者工具（`miniprogram-automator`）或输出结构化 `handoff` 交接单，与真机发版复验形成互补。

### 一眼看懂：对比传统微信开发者工具自动化

| 对比维度 | 官方 `miniprogram-automator` | `mp-headless-runtime` |
|---|---|---|
| **运行环境与登录态** | 依赖微信开发者工具 GUI + 扫码登录（CI 需养肉鸡且会掉线） | **免开发者工具、免登录** — Linux / macOS / Windows CI 纯命令行直跑 |
| **实测回归速度** | 约 28 分 22 秒（真实 98 用例 Taro + Vue 3 工程） | **5 分 12 秒（提速 5.4 倍）**，支持多核并发池与 CI 分片 |
| **首次上手成本** | 需手工配 CLI 端口、登录与用例脚手架 | **`npx mp-headless init`** — 30 秒自动识别项目、出 UX 报告与 `.spec.ts` |
| **生态与组件库** | 官方模拟器 | 实测通过 **原生 / Taro 3&4 / UniApp Vue 2&3** + **`@vant/weapp`、`tdesign-miniprogram`、`weui-miniprogram`**（`0` `wx.*` 缺口） |
| **多端与体验审计** | 单一模拟器视口 | 4 端矩阵同屏对比（**iPhone SE / 15 Pro / 暗黑 / 22px 微信关怀大字版**）+ UX 体验评分卡 |
| **AI 编程闭环** | 需人工切窗口查看结果 | 内置 **14 工具 MCP Server**（`npx -y mp-headless-mcp`，含**防陈旧 `mtime+size` 温热缓存池**、**`mp_reload` 热重载**、实时 `mp_ux_audit`、`.spec` 门禁执行与显式 **`handoff` 交接清单**） |
| **企业安全与内网** | 需手工清洗日志 | **全链路 0 明文自动脱敏** + SHA-256 防篡改 `seal.json` 门禁 + 纯离线内网 `.zip` 包 |
| **严格原生 / Skyline** | 官方模拟器 / 真机 | **`--provider hybrid`** 自动将严格原生/支付/Skyline 路由分流回官方工具 |

---

## 效果预览（均由真实运行产物无头渲染产出）

### 1. 五大真实开源小程序 · 三栈无头渲染实拍（免微信开发者工具）
在无微信开发者工具、零源码篡改（`artifactBefore.sha256 === artifactAfter.sha256`）前提下，端到端跑通 **Taro 4.2（`taroify/taroify`）**、**UniApp Vue 3（`feige996/unibest`）** 与 **原生微信小程序（`wechat-app-mall` 21.9k★ / `miniprogram-demo` 7.2k★ / `tdesign-miniprogram-starter-retail`）**：

![五大开源小程序三栈无头渲染实拍](https://raw.githubusercontent.com/Wangjian-damon/mp-headless-runtime/main/docs/assets/oss-3stack-showcase.png)

### 2. Report 3.0 — 审批者业务总览、路由覆盖率与 SVG 页面交互流转图
包含防事后篡改 SHA-256 封签结论、UX 综合体验评分（Lighthouse 风格按规则封顶扣分 + `setData` 峰值追踪）、**页面路由覆盖率**与**自动聚合 SVG 页面交互流转图**，全部内联为单个离线可打开的 `report.html`（[在线体验交互版](https://wangjian-damon.github.io/mp-headless-runtime/report-3.0.html)）。

![Report 3.0 审批总览与页面交互流转图](https://raw.githubusercontent.com/Wangjian-damon/mp-headless-runtime/main/docs/assets/report-overview.png)

### 3. 交互式 Trace Viewer & UX 页面视觉坐标标注叠加层
逐步回放每一次交互：支持 **Before 点击前 / Action 落点（红色精准坐标标点） / After 点击后** 一键切换、单步 `setData` 状态变更 Diff、脱敏网络请求增量、**页面坐标级 UX 问题编号框标注**与 **Steps + `wx.request` + `setData` 三泳道毫秒瀑布图**；同时支持 `--playwright-trace` 导出标准 `.zip`，可直接用 `npx playwright show-trace` 打开。

![Report 3.0 交互式 Trace Viewer](https://raw.githubusercontent.com/Wangjian-damon/mp-headless-runtime/main/docs/assets/report-trace-viewer.png)

![Report 3.0 UX 坐标标注叠加层](https://raw.githubusercontent.com/Wangjian-damon/mp-headless-runtime/main/docs/assets/report-waterfall.png)

### 4. 多机型响应式、暗黑模式与微信关怀大字版矩阵（`matrix-report.html`）
一次命令横跨 `iphone-se`、`iphone-15-pro`、`wechat-dark`、`wechat-large-font`（22px 微信关怀大字模式）同屏比对截图、耗时、溢出与 UX 分数（[在线体验矩阵版](https://wangjian-damon.github.io/mp-headless-runtime/matrix-report.html)）。

![多机型响应式矩阵报告](https://raw.githubusercontent.com/Wangjian-damon/mp-headless-runtime/main/docs/assets/device-matrix.png)

---

## 核心能力亮点

- **三栈真实产物与主流组件库只读保真（零 `node_modules` 魔改，`artifactBefore.sha256 === artifactAfter.sha256`）**：
  - 全面覆盖 **原生小程序**、**Taro 3/4（`dist/weapp`）**、**UniApp Vue 2/3（`dist/build/mp-weixin`）**，已完成 **`@vant/weapp@1.11.7`**、**`tdesign-miniprogram@1.18.0`**、**`weui-miniprogram@1.5.6`** 全量实测（`0` `wx.*` 缺口），并端到端跑通三大标杆开源小程序：**`EastWorld/wechat-app-mall`**（21.9k★ / 97 路由）、**`wechat-miniprogram/miniprogram-demo`**（7.2k★ / 356 路由）、**`Tencent/tdesign-miniprogram-starter-retail`**（29 路由 / `custom-tab-bar` / 免构建 npm）以及 15MB / 381 路由企业级生产包。
  - **免微信开发者工具虚拟 `miniprogram_npm` 映射与真实微信模块解析**：Linux CI 执行 `npm ci` 后无需打开开发者工具点击「构建 npm」，内存只读直连 `node_modules/<pkg>/<pkg.miniprogram || main>`；同时支持微信裸本地/根路径 `require('config.js')`、`require('/utils/auth')` 与 `custom-tab-bar` 样式投影 + 灵动岛/胶囊几何精准对齐。
  - 内置 WXML 注释清理（防止 `<include>` 内打断 `wx:if`/`wx:elif`/`wx:else` 链）、`<template data="{{a, b}}"/>` ES6 简写展开、WXS 分词级 `.constructor` 与 `getRegExp(pattern[, flags])` 语义对齐、Taro 动态/重复 `id` 与 `selectComponent('#id')` 同步、自定义组件宿主点击委派（Vant `bind:click` / TDesign `catch:tap`）、`virtualHost: true`（`display: contents`）与 `<block>` 文本几何投影、`<picker>` 原生 `change`/`detail`、`[hidden]` 显隐与命中穿透投影、UniApp Vue 3 作用域插槽 / `:class` 数组表达式 / `externalClasses`（`data-v-*`），以及 45+ 常用冷启动 `wx.*` API。
- **Playwright 风格编程式测试框架（`mp-headless-runtime/test`、原生 `.spec.ts` / `.spec.mjs` & `npx mp-headless init`）**：
  - **30 秒零配置上手（`npx mp-headless init`）**：自动识别编译产物与框架栈、自动兜底冷启动接口、立刻产出首页实拍 Report 3.0 + UX 体验体检报告，并生成可直接跑绿的 `mp-test.config.mjs` 与 `mp-tests/smoke.spec.{ts,mjs}`。
  - 支持标准 JS/TS `.spec.ts` / `.spec.mjs`：`test`、`test.describe`、`beforeEach`/`afterEach`、`test.use`、`test.step`、`test.extend(...)` 自定义 Fixture、链式 `Locator`（`locator`、`getByText`、`getByPlaceholder`、`getByRole`、`.within`、`.first`、`.nth`、`.waitFor`、`.boundingBox`、`.screenshot`）、`page.waitForSelector`，以及自动重试断言 `expect(page)` / `expect(locator)`（`toHaveText`、`toHaveNoOverflow`、`toMatchScreenshot`、`toHaveCSS`、`toBeInViewport`、`toBeDisabled`、`toBeChecked`、`toHaveValue`、`toHaveAttribute`、`toPassUxAudit`）与 `expect.soft`。
  - 支持 **`bootMode: 'entry-navigate' | 'direct'`**：默认 `entry-navigate` 先走 `app.json` 入口页生命周期（保留登录守卫与全局上下文初始化）再跳转业务路由；无需入口页初始化时可通过 `--boot-mode direct` 获得极致冷启动提速。
- **双向 Chromium WebView 渲染引擎 v2 & `--provider hybrid` 双引擎自动升舱至内置微信 IDE**：
  - **双向布局与事件闭环**：真实将 Chromium 排出的 `getBoundingClientRect()` / `scrollOffset` / `computedStyle` 回传给 `wx.createSelectorQuery()`，真实回流 `<image bindload>` 宽高，支持同路由增量 DOM Patch（保留滚动位置与字体）、本地 `.ttf/.woff/.woff2` 字体图标离线内联，以及 `<swiper>` / `<progress>` / `<radio>` / `<checkbox>` / `<button type="primary|warn">` 微信原生控件保真。
  - **洁净室原生组件桥接**：MIT 洁净室桥接 `<canvas type="2d">` / 旧版 `<canvas>`（Chromium Skia `<canvas>` 逐条重放真实像素 + `wx.canvasToTempFilePath`）、`<map>`（`wx.createMapContext` + 实时 SVG 点线圆投影）、`<video>`（状态机 + 弹幕 + 离线播放器 UI），以及 Skyline `wx.worklet` / `applyAnimatedStyle` 防崩溃垫片。
  - **`--provider hybrid` 双轨 UI/UX 门禁（无头极速 + 超范围自动转交微信 IDE）**：90% 常规与桥接页走本地无头引擎；支持 **`--official-routes /pages/parser/*,/pages/pay/*`** 按路径精准分流，且默认开启 **`autoEscalate`**（一旦检测到复杂组件空屏或无头渲染报错，自动无缝升舱至本地/WS 微信开发者工具 `official-ide`）；`official-ide` 现已完整支持同等 **UX 评分审计（`runUxAudit`）** 与 **像素级视觉基线审批（`compareScreenshots` / `snapshots`）**，统一合出 **`PASS_HYBRID`** 封签报告与 Sticky PR 卡片。
- **多端矩阵、小程序专项 UX/性能体检与 Report 3.0**：
  - 复用 `playwright-core` 内置 `devices`、`colorScheme`、`locator.screenshot()`、`locator.boundingBox()` 与原生 `context.tracing`（`--playwright-trace`）。
  - 内置 8 款微信/移动端预设（`mp-headless devices`：`iphone-15-pro`、`iphone-se`、`iphone-se-compact`、`android-360`、`pixel-7`、`ipad-mini`、`wechat-dark`、`wechat-large-font`）。
  - **Report 3.0 专业可视化（零额外依赖单文件离线 HTML）**：自动产出 **页面路由覆盖率**（对比 `app.json` 主包与分包声明路由）、**SVG 页面交互流转图（Page Flow Graph）**、**Steps + `wx.request` + `setData` 三泳道联合毫秒瀑布图**、**一站式失败根因诊断卡**，以及按需开启的 **V8 CPU 热点剖析**（`--cpu-profile` 导出标准 `.cpuprofile` 火焰图 + 热点条形图）。
  - **自动化小程序 UX & MiniTest 级性能审计 + 可卡点 CI 门禁阈值（`--ux-audit` / `--min-route-coverage` / `--min-ux-score` / `--max-ux-errors` / `--fail-on-perf-warnings`）**：热区尺寸、WCAG 对比度（自动豁免 placeholder / disabled 控件）、极小字号、安全区/吸底遮挡、裂图/拉伸、无障碍名称、`setData` 单次体积（>256KB）/高频突发/**冗余未绑定字段（`redundant-setdata`）**、**重复网络请求（`duplicate-network-request`）**、**串行请求瀑布阻塞（`serial-request-waterfall`）**、`tap` 响应延迟与死点击检测，采用 Lighthouse 风格按规则封顶计分，并可在 `mp-test.config.mjs` / CLI / MCP 直接配置硬门禁阈值。
- **真多核并行池、视觉基线审批 CLI 与官方 GitHub Action**：
  - **视觉基线审批工作台（`--update-snapshots [all|changed|missing|none]` / `-u` + `snapshots` / `snapshots approve`）**：支持 Playwright 风格按需更新基线（`-u` 仅更新发生像素差异的基线，不产生无谓 Git 变更），生成单文件离线交互式 Diff 审批页 `snapshots-review.html`（3-Up / 卷帘滑块 / 闪烁切换 / 差异热图），并支持按 ID 或全量 `snapshots approve --dry-run` 安全晋升基线（绝不破坏 `seal.json` 封签）。
  - **官方 GitHub Action（`uses: Wangjian-damon/mp-headless-runtime@v1`）与零明文 Sticky PR 评论卡片（`pr-comment`）**：5 行 YAML 即可在 PR 中跑完无头测试 + UX/路由覆盖率门禁 + 自动上传 Report 3.0 产物，并原位更新（绝不刷屏）带 KPI 表格、失败根因、视觉 Diff 与待补路由建议的 PR 质量验收卡片。
  - `--concurrency N`（多进程 Worker 池 + Chromium 复用）、`--retries N`（`FLAKY` 归类 + `--fail-on-flaky`）、`expectedFail`（已知缺口标记与过期治理）、`--shard K/N` + SHA-256 验签合并 `merge-reports`、JUnit XML 与 `pr-summary.md`。
- **AI 原生 MCP Server（14 工具，95%+ Token 压缩 + 增量 `mp_reload` + 运行日志 + 结构化 `handoff`）**：
  - 零额外依赖 stdio JSON-RPC 2.0 MCP 服务（`mp-headless-mcp` / `node src/cli.mjs mcp`）：`mp_launch`（支持 `device` / `viewport` / `colorScheme` / `wechatChrome` / `buildCommand` / `hybrid` + `mtime+size` 指纹防陈旧温热池 + 零明文脱敏 **`consoleLogs`**）、**`mp_reload`（支持安全 `shell: false` 的 `runBuild` / `buildCommand` 构建后热重载，构建失败或超时保留活跃会话；增量复用未变资源、选择性清样式缓存、保活 Chromium 并支持 `includeUxAudit` 单轮审计与 `refreshStats`）**、`mp_snapshot`（语义 WXML 树与稳定 `[ref=e1]`）、`mp_act`（返回 `newConsoleLogs` 与增量请求）、`mp_inspect_state`、`mp_network`、`mp_screenshot`（支持 `includeWeChatChrome` 原生顶栏与胶囊渲染，自定义导航栏自动校验 **`capsule-overlap`**）、**`mp_ux_audit`**、`mp_mock`、`mp_diagnose`（一键白屏、缺 Mock、`CONSOLE_ERRORS` 与 `handoff` 诊断）、`mp_export_contract`、`mp_verify_gate`、`mp_inspect_artifact`、`mp_close`。
  - **可执行 Handoff 闭环 CLI**：`mp-headless handoff --run <dir>` 一键导出仅含超范围路由的 `handoff-contract.json` 与 GFM 检查单 `handoff-ticket.md`；`official-ide` 补跑后通过 `mp-headless handoff merge --headless <dir> --official <dir> --out runs` 验签归并产出 `RELEASE_GATE_PASS_HYBRID` 封签报告。
- **防篡改质量门禁 & 全链路敏感信息脱敏**：
  - `seal.json` 对被测产物、契约、结果、截图、Trace 全量 SHA-256 封签；支持只读 `gate` 复核与 `policy --mode pr|release` 两级放行策略。
  - 全链路 0 明文自动脱敏覆盖 `results.json`、Trace（含 `stateDiff` / `pageData` / `networkDelta` / `diagnostics` / `wxml`）、`events.jsonl`、`assertions.csv`、`report.html`、`inspect` 与 MCP 输出，覆盖 Token、Cookie、`openid`/`union_id`/`sessionId`、手机号/卡号/证件号以及企业客户号与操作员号（`custNo`、`customerNo`、`custId`、`cifNo`、`acctNo`、`certNo`、`operNo`、`staffNo`、`empNo`，含嵌套/截断 JSON 字符串与控制台日志）。

---

## 快速上手（30 秒零配置体验）

### 1. 安装并一键初始化（`init`）

```bash
# 在你的小程序工程中安装（需要 Node.js >= 22）
npm install -D mp-headless-runtime

# 自动探测编译产物（dist/weapp / dist/build/mp-weixin / 原生目录），
# 立刻产出首页实拍 UX 体检报告（Report 2.0）并生成可直接跑绿的起步用例！
npx mp-headless init

# 立即运行生成的起步测试
npx mp-headless test --config mp-test.config.mjs
```

> **手头暂时没有小程序项目？10 秒本地试玩内置 Taro 示例：**
> ```bash
> git clone https://github.com/Wangjian-damon/mp-headless-runtime.git && cd mp-headless-runtime && npm ci
> node src/cli.mjs run --artifact fixtures/taro-app/dist/weapp --contract fixtures/contracts/taro-8ac.json --provider browser-visual --ux-audit --trace on --out runs
> # 在浏览器打开 runs/<runId>/report.html 即可体验交互式 Report 2.0！
> ```
> 默认自动复用本机已安装的 Chrome / Edge（也可通过环境变量 `PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH` 指定路径），离线/内网机器无需额外交网下载 Playwright 浏览器。

### 2. 探测任意编译产物并自动生成起步测试

```bash
npx mp-headless inspect \
  --artifact dist/weapp \
  --generate-contract /tmp/starter.json \
  --generate-spec /tmp/starter.spec.mjs
```

`inspect` 会自动扫描页面、分包、原生组件风险画像、静态 `wx.*` API 缺口，并输出去重后的 **`startupSummary`**（冷启动缺失 Mock 接口汇总、`suggestedStartupMocks` 模板与大 WXML 页面耗时提示）。

### 3. 编写并运行 Playwright 风格测试（`mp-headless-runtime/test`）

```js
import { test, expect } from 'mp-headless-runtime/test';

test.describe('工单审批主干流程', () => {
  test.beforeEach(async ({ mp }) => {
    await mp.mockRequest(/\/orders\?/, {
      items: [
        { id: 'WO-101', title: '核心网关扩容', status: 'pending', priority: 'high', amount: 8800, owner: '陈工' }
      ]
    });
    await mp.mockRequest(/\/orders\/approve/, { ok: true }, { method: 'POST' });
  });

  test('快速审批工单并校验排版与 UX 体验', { ac: 'AC-01' }, async ({ page }) => {
    await expect(page).toHaveText('WO-101 · 核心网关扩容');

    await test.step('执行快速审批', async () => {
      await page.getByText('快速审批 WO-101').tap();
      await expect(page).toHaveToast('已快速审批 WO-101');
      await expect(page).toHaveRequest('/orders/approve', { method: 'POST', bodyContains: { id: 'WO-101' } });
    });

    await expect(page).toHaveNoOverflow();
    await expect(page).toPassUxAudit({ minScore: 70, maxErrors: 0 });
  });
});
```

执行并输出 Report 2.0、UX 审计与原生 Playwright `.zip` Trace：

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

### 4. 多端响应式 / 暗黑 / 关怀大字矩阵（`--devices`）

```bash
# 查看内置微信与移动端机型预设
npx mp-headless devices

# 一次运行 4 端矩阵并生成 matrix-report.html
npx mp-headless test \
  --artifact dist/weapp \
  --spec path/to/approval.spec.mjs \
  --devices iphone-se,iphone-15-pro,wechat-dark,wechat-large-font \
  --ux-audit \
  --out runs
```

### 5. 双引擎混合自动分流与内置微信 IDE 自动升舱（`--provider hybrid`）

```bash
# 默认开启 autoEscalate：常规与桥接页走极速无头；复杂 parser 空屏、严格原生/Skyline 或 --official-routes 命中的页面自动转交本地/WS 微信 IDE，并跑同一套 UX 审计与视觉基线 Diff！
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

### 6. 接入 AI Coding Agent（MCP Server）

在 **Claude Code**、**Cursor**、**Codex**、**Windsurf** 或 **Antigravity** 中添加 MCP 配置：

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

> 零外网 / 离线内网环境请改为指向本地安装路径：`"command": "node", "args": ["/path/to/mp-headless-runtime/src/mcp/index.mjs"]`。

典型 AI 自主验证闭环：
1. `mp_launch({ artifact: "./dist/weapp", provider: "browser-visual", device: "iphone-15-pro", buildCommand: "npm run build:weapp", mocks: [...] })` → 返回 `sessionId`、分阶段耗时 `timings`（`riskScanMs`/`providerOpenMs`/`snapshotMs`/`totalMs`）、路由级 `handoff.activeRouteRisk` 与带 `[ref=e1]` 标识的语义快照。
2. AI 修改源码后：调用 **`mp_reload({ sessionId, runBuild: true, snapshotMode: "diff", includeUxAudit: true })`**（或先自行构建后省略 `runBuild`）→ 安全无 Shell 注入执行构建（失败则保留现存会话不丢失现场）、零陈旧指纹自动失效重载、保持 Chromium 温热并保留已有 Mock 与 Storage，返回最小语义 Diff 与控制台日志。
3. `mp_act({ sessionId, action: "tap", ref: "e4" })` → 返回增量快照与新触发的 `wx.request`。
4. `mp_diagnose({ sessionId })` → 一键定位白屏、未匹配 Mock、异常报错根因与当前页 `handoff.activeRouteRisk` 交接要求。
5. `mp_screenshot({ sessionId, outPath: "./screenshots/page.png", layoutCheck: "noHorizontalOverflow" })` → 返回实拍 PNG（同时兼容 `path` 别名，返回对齐的 `outPath`/`path` 字段）与布局结论。
6. `mp_export_contract({ sessionId, outPath: "./tests/flow.json" })` → 将探索轨迹直接固化为回归契约。
7. `mp_verify_gate({ artifact: "./dist/weapp", contractPath: "./tests/flow.json", strictMocks: true })`（或传 `specPath` 直跑 `.spec.ts`）→ 产出 `seal.json`、`ai-summary.json`（含全量 `handoff` 清单）与 `report.html`。

### 7. 官方 GitHub Action（5 行接入 CI + Sticky PR 质量卡片）

```yaml
- uses: Wangjian-damon/mp-headless-runtime@v1
  with:
    artifact: dist/weapp              # Taro: dist/weapp | UniApp: dist/build/mp-weixin | 原生: .
    test-dir: mp-tests                # 或改用 contract: tests/contract.json
    ux-audit: 'true'
    min-route-coverage: '60'
    min-ux-score: '80'
    comment-pr: 'true'                # 原位更新 Sticky PR 质量汇总卡片 + 自动上传 Report 3.0
```

### 8. 视觉快照基线对比审批 CLI（`--update-snapshots` & `snapshots approve`）

```bash
# 仅自动创建缺失基线 / -u 仅更新发生变化的基线（不改未变化文件）
npx mp-headless-runtime test --artifact dist/weapp --test-dir mp-tests --provider browser-visual --update-snapshots=missing
npx mp-headless-runtime test --artifact dist/weapp --test-dir mp-tests --provider browser-visual -u

# 生成离线交互式 Diff 审批工作台（3-Up / 卷帘滑块 / 闪烁切换），不破坏 seal.json
npx mp-headless-runtime snapshots --run runs/<run-uuid>

# 先预览再按 ID 或全量安全晋升基线 PNG
npx mp-headless-runtime snapshots approve --run runs/<run-uuid> --all --dry-run
npx mp-headless-runtime snapshots approve --run runs/<run-uuid> --id "TC-HOME#iter1-step1"

# 手动生成或原位更新 GitHub PR 粘性质量汇总卡片
npx mp-headless-runtime pr-comment --run runs/<run-uuid> --out pr-comment.md --post --pr 42 --repo owner/repo
```

### 9. 契约回归、交互录制、CI 分片与只读门禁

```bash
# 多核并发跑冻结契约 + 失败重试 + 失败留痕 Trace + 严格 Mock
npx mp-headless run \
  --artifact dist/weapp \
  --contract tests/contract.json \
  --provider browser-visual \
  --concurrency 4 \
  --retries 1 \
  --trace retain-on-failure \
  --strict-mocks \
  --out runs

# CI 多机分片与加密验签归并
npx mp-headless run --artifact dist/weapp --contract contract.json --shard 1/2 --out runs
npx mp-headless run --artifact dist/weapp --contract contract.json --shard 2/2 --out runs
npx mp-headless merge-reports --runs runs/<shard-1-id>,runs/<shard-2-id> --out runs

# 交互式 Chromium 录制器（点选页面自动生成 contract.json + JS spec）
npx mp-headless record --artifact dist/weapp --out recorded.json --spec recorded.mjs

# 只读 SHA-256 门禁、超范围 Handoff 导出归并与两级放行策略
npx mp-headless gate --run runs/<run-uuid> --strict-mocks
npx mp-headless handoff --run runs/<headless-run-uuid>
npx mp-headless handoff merge --headless runs/<headless-run-uuid> --official runs/<official-run-uuid> --out runs
npx mp-headless policy --run runs/<run-uuid> --mode pr

# 从源码仓库运行工程静态检查、自动化回归测试与 AI 闭环/交接基准测试（含 report/ai-loop-benchmark.json）
npm run check && npm test && npm run bench:ai
```

---

## 已实测兼容的框架、组件库与五大真实开源项目

### 1. 五大热门开源微信小程序三栈端到端实战验证（均 `PASS_BROWSER_VISUAL`，零改动源码）

| 开源项目 | 技术栈 | 规模与典型难点 | 验证通过项 |
|---|---|---|---|
| [`EastWorld/wechat-app-mall`](https://github.com/EastWorld/wechat-app-mall)（21.9k★） | Native WeChat | 97 路由、5 分包、`@vant/weapp` + `apifm-wxapi`、裸 `require('config.js')`、自定义导航栏 | `inspect`、`init`、`iphone-15-pro`（`navHeight=99`）、3 Tab 切换 + Report 3.0 |
| [`wechat-miniprogram/miniprogram-demo`](https://github.com/wechat-miniprogram/miniprogram-demo)（7.2k★） | Native WeChat | 356 路由、11 分包、腾讯官方组件与 API 演示 | `inspect`、`init`、点击展开组件列表 + Tab 切换 + Report 3.0 |
| [`Tencent/tdesign-miniprogram-starter-retail`](https://github.com/Tencent/tdesign-miniprogram-starter-retail) | Native WeChat | 29 路由、5 分包、`tdesign-miniprogram`、`custom-tab-bar`、**未执行开发者工具「构建 npm」** | 虚拟 `miniprogram_npm` 直连 `node_modules`、4 Tab + 分包搜索 + Report 3.0 |
| [`taroify/taroify`](https://github.com/taroify/taroify)（1.1k★） | **Taro 4.2.1 + React 18** | 74 路由、6 分包、3,230 编译文件、Webpack 5 | `inspect`、`init`、首页点击进分包返回 + Switch/Dialog/Tabs 交互切换 + Report 3.0 |
| [`feige996/unibest`](https://github.com/feige996/unibest)（2.3k★） | **UniApp Vue 3 + Vite 5** | Pinia + UnoCSS + Vue 自绘 TabBar（`tabBar.custom: true` 无物理 `custom-tab-bar/`） | `inspect`（0 `wx.*` 缺口）、`init`、100% 路由覆盖（3/3）+ Report 3.0 |

### 2. 框架与公开组件库验证矩阵

| 框架 / 组件库 | 实测版本 | 状态 | 验证范围 |
|---|---|---|---|
| **原生微信小程序** | 标准 `app.json` + `miniprogram_npm` / 虚拟 `node_modules` | 已验证 | WXML / WXS / `<template>` 简写 / 分包 / `custom-tab-bar` / 裸路径 `require` |
| **Taro** | `3.5.7`（Vue 3，15MB / 381 路由）与 `4.2.1` / `4.3`（React 18 TS） | 已验证 | 动态/重复 `id`、`selectComponent('#id')`、原生 `<picker>`、跨分包交互 |
| **UniApp** | Vue 3（Vite 5 + Pinia + UnoCSS + easycom）与 Vue 2 | 已验证 | 作用域插槽、`:class` 数组、`virtualHost`、`externalClasses`、Vue 自绘 TabBar |
| **`@vant/weapp`** | `1.11.7` | 已验证（`0` `wx.*` 缺口） | `van-nav-bar`、`van-tabs`、`van-cell`、`van-field`、`van-switch`、`van-button`（`bind:click`）、`van-popup` |
| **`tdesign-miniprogram`** | `1.18.0` | 已验证（`0` `wx.*` 缺口） | `t-navbar`、`t-tabs`、`t-cell`、`t-switch`、`t-tag`、`t-button`（`virtualHost: true`、`boundingBox`、元素截图） |
| **`weui-miniprogram`** | `1.5.6` | 已验证（`0` `wx.*` 缺口） | `mp-navigation-bar`、`mp-cells`、`mp-badge`、`mp-dialog`（`<template>` 简写）、`mp-toptips` |
| **`wot-design-uni`** | `UniApp Vue 3` 组件规范 | 已验证（`0` `wx.*` 缺口） | `wd-tabs`、`wd-cell`、`wd-button`、`wd-popup`（`virtualHost`、`custom-class`、`SelectorQuery.in(this)`、MCP 门禁） |
| **`uview-plus`** | `UniApp` 自定义导航栏规范 | 已验证（`0` `wx.*` 缺口） | `u-navbar`（`getMenuButtonBoundingClientRect()` 胶囊避让、0 `capsule-overlap`）、`u-input`、`u-button` |
| **`nutui-taro`** | `Taro 4` React CSS 变量规范 | 已验证（`0` `wx.*` 缺口） | `nut-tabs`、`nut-cell`、`nut-popup`、`nut-button`（`--nutui-brand-color` CSS 变量、MCP 门禁） |

> 可直接克隆运行仓内三栈最小示例工程：见 [`examples/README.md`](./examples/README.md)（原生 / Taro `.spec.ts` / UniApp Vue 3 `.spec.ts`）。

---

## 诚实能力与保真边界矩阵

| 能力项 | `headless-logic` | `browser-visual` | `hybrid` | `official-ide` |
|---|---|---|---|---|
| 原生 / Taro / UniApp 逻辑、WXML、WXS、`selectComponent`、路由栈、`wx.request` Mock、Storage、Toast/Modal | 完整支持 | 完整支持 | 完整支持 | 完整支持 |
| Chromium DOM/WXSS 投影（`rpx->px` 含内联 `style` 与 `<rich-text>`、`[hidden]`、`<image mode>`、`styleIsolation: "shared"`、`externalClasses`、`:host`、本地资源、TabBar、Lazy Sync）、命中可点击校验、溢出/遮挡/截断、遮罩 `visualDiff`、UX 审计、多机型矩阵 | `UNSUPPORTED`（诚实报错；CI 推荐加 `--fail-fast-unsupported`） | 完整支持（DOM 投影） | 完整支持（无头路由） | 官方模拟器 |
| `<canvas type="2d">`、`<map>`（`MapContext`）、`<video>`（`VideoContext`）、Skyline `wx.worklet` | 逻辑垫片 + 风险提示 | 洁净室 Skia / SVG / 播放器 UI 投影 + 风险提示 | `smart`：本地桥接<br/>`strict`：自动分流 `official-ide` | 官方模拟器 |
| 严格原生组件（`camera`、`live-player`、`live-pusher`、`web-view`、`plugin://`）、真实 `wx.login` / `wx.requestPayment`、Skyline 原生渲染 | 风险路由提醒 | 风险路由提醒 | 自动分流 `official-ide`（可选 `--hybrid-fallback`） | 官方模拟器 / 真机 |

### 使用说明与最佳实践
- **冷启动模式（`--boot-mode`）**：默认 `entry-navigate`（先执行 `app.json` 入口页，确保登录守卫与全局上下文生效后再跳转目标路由）；若确认无需入口页逻辑，可通过 `--boot-mode direct` 或单用例 `bootMode: 'direct'` 开启直达模式以进一步提速。
- **UX 审计覆盖范围**：传入 `--ux-audit`（CLI）或 `uxAudit: true`（API / 多端矩阵）时，所有用例都会在结束前自动产出 UX 评分；若需在用例内卡阈值，调用 `await expect(page).toPassUxAudit(...)`。
- **超大渲染树（编译后 WXML > 500KB）**：针对异步渲染/解析组件，优先使用 `await page.waitForSelector('#parser', { timeout: 20000 })` 或设置 `initialSettleMs >= 20000`；需注意 `waitForSelector` 仅等待组件 WXML/DOM 挂载与可见，不会替代业务侧 `init()` 调用（纯 `$nextTick` 产物仍需应用侧轮询初始化）。
- **产物完整性**：门禁封签会对整个产物目录做 SHA-256 校验，请勿在运行期间向被测编译产物目录内写入任何自定义临时文件。

---

## 零外网离线部署包（企业内网）

```bash
npm run pack:offline
```

一键打包 `dist-offline/mp-headless-runtime-offline-v1.4.0.zip`（与 `.tar.gz`），内含：
- 零外网 `npm-cache/`（构建时已自动验证纯离线安装）
- `LICENSES.json` 与全量 `SHA256SUMS.txt`
- `ci-templates/`（GitHub Actions、GitLab CI、Jenkins）
- `pilot-kit/`（AI 编码工作流集成 Prompt、试点规则书、评测打分卡）
- 跨平台离线安装与验收脚本（`install-offline.sh`、`install-offline.ps1`、`verify-windows.ps1`）

---

## v1.0.0 稳定契约与语义化版本承诺

自 **`v1.0.0`** 起，本仓库遵循严格 [SemVer 2.0.0](https://semver.org/) 稳定契约：
- **公共导出稳定**：`mp-headless-runtime`、`mp-headless-runtime/test`、`mp-headless-runtime/mcp` 导出符号与 `types/*.d.ts` 签名在 `1.x` 周期内保持向后兼容。
- **CLI 与门禁 Schema 稳定**：`mp-headless` 核心命令（`init` / `test` / `run` / `gate` / `report` / `inspect` / `mcp` / `doctor` / `merge-reports` / `policy`）、契约 `schemaVersion: 2`、`seal.json` 验签结构、以及 13 个 MCP 工具名在 `1.x` 内不做破坏性变更。
- **运行环境建议**：支持 `Node >= 22`，**推荐使用 `Node 22 LTS` 或 `Node 24 LTS`**（可避免上游传递依赖在奇数版 Node 上打印 `EBADENGINE` 提示）。

---

## 公开路线图与社区交流

- [x] 原生 / Taro 3&4 / UniApp Vue 2&3 只读编译保真（零 `node_modules` 魔改）
- [x] 五大标杆开源小程序（Native / Taro 4.2 / UniApp Vue 3）与 `@vant/weapp`、`tdesign-miniprogram`、`weui-miniprogram` 全量实战通过
- [x] 30 秒 `npx mp-headless init`、原生 `.spec.ts`、4 端 UX 矩阵、Report 3.0（流转图/三泳道瀑布图/路由覆盖率/CPU 热点）、14 工具 MCP Server（含 `mp_reload` 与结构化 `handoff`）与官方 MCP Registry `server.json`
- [x] 全链路 0 明文敏感脱敏、SHA-256 防篡改质量门禁、npm OIDC SLSA Provenance 与零外网企业离线包
- [x] GitHub Pages 在线交互式 Report 3.0 Demo 与 `examples/` 三栈可跑示例
- [x] 视觉基线对比审批 CLI（`--update-snapshots [all|changed|missing|none]` / `-u` + 交互式 `snapshots` Diff 审批台 + `snapshots approve`）
- [x] 官方封装 GitHub Action（`uses: Wangjian-damon/mp-headless-runtime@v1`）与零明文 Sticky PR 评论摘要卡片（`pr-comment`）
- [x] 扩展更多公开生态组件库验证（`wot-design-uni`、`uview-plus`、`nutui-taro`）— [提交组件库兼容需求](https://github.com/Wangjian-damon/mp-headless-runtime/issues/new?template=compat_request.yml)

欢迎参与反馈、共建生态或分享你的 CI / AI 编程实践：
- **使用答疑与经验交流**：[GitHub Discussions](https://github.com/Wangjian-damon/mp-headless-runtime/discussions)
- **Bug 反馈与组件库适配申请**：[GitHub Issues](https://github.com/Wangjian-damon/mp-headless-runtime/issues)
- **安全漏洞披露**：见 [SECURITY.md](./SECURITY.md)

---

## 贡献、独立声明与开源协议

- 研发原则、目录架构与本地调试流程见 [CONTRIBUTING.md](./CONTRIBUTING.md)。
- 社区行为准则、安全政策与完整变更记录见 [CODE_OF_CONDUCT.md](./CODE_OF_CONDUCT.md)、[SECURITY.md](./SECURITY.md) 与 [CHANGELOG.md](./CHANGELOG.md)。
- **独立开源项目与使用边界声明**：`mp-headless-runtime` 是基于 MIT 协议的独立开源开发测试工具，与腾讯或微信无官方关联、背书或赞助关系。本仓库不包含任何微信专有运行时、闭源基础库或开发者工具二进制文件，全部无头能力均基于公网 MIT 开源依赖（`@mpcore/simulator`、`playwright-core`）及官方开源的 `miniprogram-automator` 以洁净室方式构建。本工具仅用于开发者及团队在本地/CI 阶段测试自有小程序编译产物，定位于与微信官方开发者工具及真机发版前复验形成互补，而非替代。
- 基于 [MIT](./LICENSE) 协议开源。
