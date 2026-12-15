# 支持矩阵与能力边界（v1.4.0）

> 这份文档只回答两个问题：**哪些东西它能可靠地测，哪些必须交回官方开发者工具或真机**。
> 凡标注「已验证」的，都写明了验证范围与复现命令；没验证过的不会写成支持。

---

## 1. 四种 Provider：先选对引擎

| Provider | 运行方式 | 适合 | 不适合 |
|---|---|---|---|
| `headless-logic` | Node V8 纯逻辑执行 | 逻辑、状态、接口 Mock、路由栈断言 | 任何视觉 / 布局断言会显式报 `UNSUPPORTED` 并失败（不会静默通过） |
| `browser-visual` | Chromium 投影 DOM / WXSS | 常规页面交互、布局断言、UX 审计、截图与视觉基线 | 严格原生组件、Skyline 原生渲染 |
| `hybrid` | 无头为主 + 自动升舱 | 既有常规页又有严格原生 / Skyline 页的混合工程 | 本机没有微信开发者工具时无法完成升舱 |
| `official-ide` | 驱动微信官方开发者工具（`miniprogram-automator`） | 严格原生 / Skyline / 支付 | 依赖 GUI 与扫码登录态，**Linux 不可用** |

---

## 2. 能力支持矩阵

| 能力 | `headless-logic` | `browser-visual` | `hybrid` | `official-ide` |
|---|---|---|---|---|
| 原生 / Taro / UniApp 逻辑、WXML、WXS、`selectComponent`、路由栈、`wx.request` Mock、Storage、Toast / Modal | 完整支持 | 完整支持 | 完整支持 | 完整支持 |
| Chromium DOM / WXSS 投影（`rpx→px`、`[hidden]`、`<image mode>`、`styleIsolation`、`externalClasses`、TabBar 等）、命中校验、溢出 / 遮挡 / 截断、UX 审计、多机型矩阵 | `UNSUPPORTED`（显式报错） | 完整支持 | 完整支持（无头路由） | 官方模拟器 |
| `<canvas type="2d">`、`<map>`（`MapContext`）、`<video>`（`VideoContext`）、Skyline `wx.worklet` | 逻辑垫片 + 风险提示 | 洁净室桥接 + 风险提示（**近似实现**，见第 4 节） | `smart`：本地桥接；`strict`：自动分流 `official-ide` | 官方模拟器 |
| 严格原生组件（`camera`、`live-player`、`live-pusher`、`web-view`、`plugin://`）、真实 `wx.login` / `wx.requestPayment`、Skyline 原生渲染 | 风险路由提醒 | 风险路由提醒 | 自动分流 `official-ide`（可选 `--hybrid-fallback`） | 官方模拟器 / 真机 |

---

## 3. 必须 handoff 的清单（不要拿无头结果当发版依据）

以下场景请交给 `official-ide` 或真机复验，无头结论最多只能当"冒烟"：

- **真实登录与支付链路**：`wx.login` 换 code / session、`wx.requestPayment`、手机号获取、用户信息授权等依赖真实用户态的能力
- **严格原生组件**：`camera`、`live-player`、`live-pusher`、`web-view`、`plugin://`
- **Skyline 原生渲染页面**，以及依赖其手势 / 动画语义的页面
- **真实硬件与系统能力**：蓝牙、NFC、定位精度、传感器、扫码
- **只有真机能确认的体验**：字体渲染、系统字体缩放、刘海 / 安全区、低端机性能与发热

> 注意：`hybrid` 默认开启 `autoEscalate`，检测到复杂组件空屏或渲染报错时会自动升舱；但**没有触发升舱 ≠ 真机行为一致**。

---

## 4. 桥接 ≠ 真机：近似实现说明

这些能力在无头模式下是**洁净室近似实现**，不是微信运行时的等价复刻：

| 能力 | 无头实现方式 | 建议 |
|---|---|---|
| `<canvas type="2d">` | 用 Chromium Skia `<canvas>` 重放绘制 + `wx.canvasToTempFilePath` | 可做存在性 / 明显错误检查，像素验收回真机 |
| `<map>` | `wx.createMapContext` + 实时 SVG 点线圆投影 | 可验证状态与标记数量，地图底图 / 手势以真机为准 |
| `<video>` | 状态机 + 弹幕 + 离线播放器 UI | 可验证控件与状态流转，真实播放回真机 |
| Skyline `wx.worklet` / `applyAnimatedStyle` | 防崩溃垫片 | 只保证不崩，不代表动画与手势一致 |
| 布局几何 | Chromium 真实排版后把 `getBoundingClientRect()` / `scrollOffset` / `computedStyle` 回传给 `wx.createSelectorQuery()` | 与微信 WebView 基本对齐，但**不是逐像素保证** |

结论：桥接页面适合做"快速冒烟、拦截明显错误"；视觉与交互验收请回官方工具或真机。

---

## 5. 已验证范围（版本写死）

### 框架与组件库

| 对象 | 已验证版本 | 状态 |
|---|---|---|
| 原生微信小程序 | 标准 `app.json` + `miniprogram_npm` / 虚拟 `node_modules` | 已验证 |
| Taro | `3.5.7`（Vue 3）、`4.2.1` / `4.3`（React 18 TS） | 已验证 |
| UniApp | Vue 3（Vite 5 + Pinia + UnoCSS）与 Vue 2 | 已验证 |
| `@vant/weapp` | `1.11.7` | 已验证（`0` `wx.*` 缺口） |
| `tdesign-miniprogram` | `1.18.0` | 已验证（`0` `wx.*` 缺口） |
| `weui-miniprogram` | `1.5.6` | 已验证（`0` `wx.*` 缺口） |
| `wot-design-uni` | UniApp Vue 3 组件规范 | 已验证 |
| `uview-plus` | UniApp 自定义导航栏规范 | 已验证 |
| `nutui-taro` | Taro 4 React CSS 变量规范 | 已验证 |

### 端到端跑通的公开开源小程序

`EastWorld/wechat-app-mall`（Native）、`wechat-miniprogram/miniprogram-demo`（Native）、`Tencent/tdesign-miniprogram-starter-retail`（Native + `custom-tab-bar`）、`taroify/taroify`（Taro 4.2.1）、`feige996/unibest`（UniApp Vue 3）。

详细验证范围与实测数据见 [CAPABILITIES.md](./CAPABILITIES.md)。

---

## 6. 未验证 / 不作承诺

**未验证（不代表不支持，只是没验证过）**
- 上表之外的其他组件库与脚手架
- 比上表更新的基础库 / 框架版本
- 新出现的微信原生组件、企业自定义插件、云开发能力

**明确不承诺**
- 不承诺像素级等同真机或官方模拟器
- 不承诺覆盖全部 `wx.*` API（内置的是 45+ 冷启动常用 API，不是全集）
- 不承诺跨基础库版本行为一致
- 不替代官方开发者工具与真机做发版验收

**已知限制**
- 超大渲染树（编译后 WXML > 500KB）：优先 `waitForSelector` 或 `initialSettleMs >= 20000`
- 运行期间不要向被测编译产物目录写入任何文件，否则 SHA-256 封签校验会失败
- `official-ide` 依赖本机安装微信开发者工具（仅 macOS / Windows）

---

## 7. 怎么自己验证这份矩阵

```bash
npm ci
npm run check
npm run doctor
npm test
# 跑仓库自带 Taro 示例并产出报告
node src/cli.mjs run --artifact fixtures/taro-app/dist/weapp \
  --contract fixtures/contracts/taro-8ac.json \
  --provider browser-visual --ux-audit --trace on --out runs
# 快速三栈基准
node scripts/run-benchmarks.mjs --quick --no-write
```

参考基线：v1.4.0 在 macOS / Node 22 上跑自带 Taro 示例，9/9 用例、40/40 断言通过，耗时约 8 秒，结论 `PASS_BROWSER_VISUAL`，产出单文件 `report.html` 与 11 张截图。

如果你发现实际行为与本矩阵不符，欢迎按 [Bug 模板](https://github.com/Wangjian-damon/mp-headless-runtime/issues/new?template=bug_report.yml) 提交 Issue。

---

## 8. 口径说明

- **「已验证」** = 在列出的版本与样本上跑通，不代表任意项目零风险
- **「完整支持」** = 无头模式下可运行并给出结论；**`UNSUPPORTED`** = 显式失败，不会静默通过
- 本项目与腾讯 / 微信无官方关联，仅用于测试自有小程序的编译产物

---

## English Summary

- **Pick the right provider**: `headless-logic` (logic only, visual assertions report `UNSUPPORTED`), `browser-visual` (Chromium DOM/WXSS projection), `hybrid` (headless by default, auto-escalates out-of-scope routes to `official-ide`), `official-ide` (drives WeChat DevTools; macOS/Windows only).
- **Must hand off** (do not treat headless results as release evidence): real login/payment (`wx.login`, `wx.requestPayment`), strict native components (`camera`, `live-player`, `live-pusher`, `web-view`, `plugin://`), Skyline native rendering, real hardware APIs, device-only rendering/performance.
- **Bridges are approximations**: `<canvas type="2d">`, `<map>`, `<video>` and Skyline `wx.worklet` are clean-room projections, good for smoke checks and catching obvious errors — visual sign-off belongs to official DevTools or a real device.
- **Verified scope is pinned to versions**: Taro 3.5.7 / 4.2.1 / 4.3, UniApp Vue 2/3, `@vant/weapp@1.11.7`, `tdesign-miniprogram@1.18.0`, `weui-miniprogram@1.5.6`, `wot-design-uni`, `uview-plus`, `nutui-taro`, plus 5 open-source Mini Programs.
- **Not promised**: pixel-identical rendering, full `wx.*` API coverage, behavior parity across base-library versions, or replacing official DevTools / real-device release verification.
- **Reproduce locally**: `npm ci && npm run check && npm test`, then run the bundled Taro fixture (see section 7). Baseline for v1.4.0: 9/9 cases, 40/40 assertions, ~8s, `PASS_BROWSER_VISUAL`.
