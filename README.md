<p align="center">
  <img src="https://raw.githubusercontent.com/Wangjian-damon/mp-headless-runtime/main/docs/assets/social-preview.png" alt="mp-headless-runtime — Playwright-grade headless E2E runtime & AI MCP Server for WeChat Mini Programs" width="100%" />
</p>

# `mp-headless-runtime`

**在 Linux CI 里无头跑微信小程序 E2E：不用微信开发者工具、不用扫码，以只读方式直接运行你编译出来的真实产物（原生 / Taro / UniApp），同时给 AI 编程助手一个能自己验证的闭环。**

**简体中文** | [English](./README.en.md) · [在线交互 Demo](https://wangjian-damon.github.io/mp-headless-runtime/) · [支持矩阵与边界](./docs/SUPPORT_MATRIX.md) · [完整能力说明](./docs/CAPABILITIES.md) · [示例工程 (`examples/`)](./examples/README.md) · [更新日志](./CHANGELOG.md) · [交流讨论区](https://github.com/Wangjian-damon/mp-headless-runtime/discussions)

[![npm version](https://img.shields.io/npm/v/mp-headless-runtime.svg)](https://www.npmjs.com/package/mp-headless-runtime)
[![CI (三端矩阵)](https://github.com/Wangjian-damon/mp-headless-runtime/actions/workflows/ci.yml/badge.svg)](https://github.com/Wangjian-damon/mp-headless-runtime/actions/workflows/ci.yml)
[![Live Demo](https://img.shields.io/badge/demo-Report%203.0%20Live-10b981.svg)](https://wangjian-damon.github.io/mp-headless-runtime/)
[![Node.js >= 22](https://img.shields.io/badge/node-22%20%7C%2024%20LTS-brightgreen.svg)](https://nodejs.org/)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](./LICENSE)
[![零魔改 node_modules](https://img.shields.io/badge/node__modules_%E9%9B%B6%E9%AD%94%E6%94%B9-zero-success.svg)](./CONTRIBUTING.md)

---

## 30 秒看到结果

```bash
# 在你的小程序工程里（需要 Node.js >= 22）
npm install -D mp-headless-runtime
npx mp-headless init     # 自动识别编译产物 → 跑首页 → 出报告 + 生成起步用例
npx mp-headless test --config mp-test.config.mjs
```

仓库自带 Taro 示例的真实运行结果（macOS / Node 22，`--provider browser-visual --ux-audit --trace on`）：

| 用例 | 断言 | 耗时 | 结论 | 产物 |
|---|---|---|---|---|
| **9 / 9 通过** | **40 / 40 通过** | **约 8 秒** | `PASS_BROWSER_VISUAL` | 单文件离线 `report.html` + 11 张截图 + Trace |

> 手头没有小程序工程？直接打开 **[在线 Report 3.0 Demo](https://wangjian-damon.github.io/mp-headless-runtime/report-3.0.html)**，不用装任何东西就能看到真实 CI 跑出的交互报告；也可以看 **[4 端矩阵报告](https://wangjian-damon.github.io/mp-headless-runtime/matrix-report.html)**。

### 给 AI 编程助手接上验证闭环（Cursor / Claude Code / Codex）

```json
{ "mcpServers": { "mp-headless": { "command": "npx", "args": ["-y", "mp-headless-runtime", "mcp"] } } }
```

14 个 MCP 工具覆盖「编译 → 无头渲染 → `mp_reload` 热重载 → 点击 → 截图 / UX 体检 → 自愈」；超出无头能力范围的页面（Skyline、严格原生组件、真机支付/硬件）会输出结构化 `handoff` 清单交给官方开发者工具或真机复验，**不虚假报绿**。

---

## 为什么需要它

- **给 AI Coding**：Agent 写完小程序后不用人工切去微信开发者工具点点点，秒级完成「编译 → 渲染 → 热更新 → 交互 → 看截图 → 修复」闭环。
- **给前端与测试团队**：微信开发者工具没有 Linux 版，CI 自动化得养 Windows 机器且扫码登录态动辄掉线；官方 `miniprogram-automator` 跑近百条用例要近半小时。`mp-headless-runtime` 在 Linux CI 里纯命令行直跑，实测 98 条用例 5 分 12 秒。
- **边界说清楚**：只读运行你自有工程的真实编译产物；常规逻辑与布局路由走无头引擎，严格原生 / Skyline / 支付类路由交给 `--provider hybrid` 分流至官方工具，或输出 `handoff` 交接单，与真机发版复验形成互补。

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

## 核心能力速览

> 完整的能力明细、实现细节与实测数据已移至 **[docs/CAPABILITIES.md](./docs/CAPABILITIES.md)**，下面只保留一屏速览。

| 能力 | 一句话 | 详见 |
|---|---|---|
| 三栈只读保真 | 原生 / Taro 3&4 / UniApp Vue 2&3，零 `node_modules` 魔改，产物 SHA-256 前后一致 | [CAPABILITIES.md](./docs/CAPABILITIES.md) |
| 编程式测试框架 | `mp-headless-runtime/test`：`.spec.ts` / `test()` / `expect()` / 链式 `Locator`，`init` 零配置起步 | [CAPABILITIES.md](./docs/CAPABILITIES.md) |
| 双向 Chromium 渲染 + hybrid 升舱 | Chromium 真实排版回流给 `createSelectorQuery`；超范围路由自动转交官方 IDE | [CAPABILITIES.md](./docs/CAPABILITIES.md) |
| 多端矩阵与 UX 审计 | 8 款机型预设、4 端同屏矩阵、Lighthouse 风格评分与 CI 硬阈值 | [CAPABILITIES.md](./docs/CAPABILITIES.md) |
| Report 3.0 与视觉基线审批 | 路由覆盖率 / 流转图 / 三泳道瀑布 / CPU 热点；`snapshots` Diff 审批台 | [CAPABILITIES.md](./docs/CAPABILITIES.md) |
| MCP Server（14 工具） | `mp_reload` 热重载、语义快照、`mp_ux_audit`、结构化 `handoff` 闭环 | [CAPABILITIES.md](./docs/CAPABILITIES.md) |
| 防篡改门禁与全链路脱敏 | `seal.json` SHA-256 封签、`policy --mode pr\|release`、零明文 PII 脱敏 | [CAPABILITIES.md](./docs/CAPABILITIES.md) |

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
1. `mp_launch({ artifact: "./dist/weapp", provider: "browser-visual", device: "iphone-15-pro", buildCommand: "npm run build:weapp", mocks: [...] })` → 返回 `sessionId`、`handoff`（自动标明需交接路由）与带 `[ref=e1]` 标识的语义快照。
2. AI 修改源码后：调用 **`mp_reload({ sessionId, runBuild: true, snapshotMode: "diff", includeUxAudit: true })`**（或先自行构建后省略 `runBuild`）→ 安全无 Shell 注入执行构建（失败则保留现存会话不丢失现场）、零陈旧指纹自动失效重载、保持 Chromium 温热并保留已有 Mock 与 Storage，返回最小语义 Diff 与控制台日志。
3. `mp_act({ sessionId, action: "tap", ref: "e4" })` → 返回增量快照与新触发的 `wx.request`。
4. `mp_diagnose({ sessionId })` → 一键定位白屏、未匹配 Mock、异常报错根因与当前页 `handoff` 交接要求。
5. `mp_screenshot({ sessionId, layoutCheck: "noHorizontalOverflow" })` → 返回实拍 PNG 与布局结论。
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

> 完整版（含必须 handoff 的清单、近似实现说明、已验证版本、未承诺事项、复现命令）见 **[docs/SUPPORT_MATRIX.md](./docs/SUPPORT_MATRIX.md)**。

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
