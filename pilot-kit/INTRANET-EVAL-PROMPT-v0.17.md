# `mp-headless-runtime v0.17.0` 内网真实小程序功能与 UI/UX 评测任务指令

> **使用方式**：将下方 ```markdown ... ``` 代码块里的内容**整段复制**给内网 AI Agent（Claude Code / Cursor / Codex / Windsurf 等）或测试工程师，只需把开头【待填写变量】中的路径与业务场景替换成你们内网小程序的实际信息即可直接启动评测。

---

```markdown
你现在需要作为独立测试与质量工程 Agent，在 **0 外网内网环境** 中，使用本地离线部署的 `mp-headless-runtime v0.17.0` 对我方一款真实微信小程序编译产物执行一次**全面功能、UI、UX 与报告 2.0 评测**，并产出一份客观、可验真、已脱敏的评测报告。

---

## 一、待填写变量（执行前先确认路径均存在）

- **离线工具解压目录 (`RUNTIME_DIR`)**：`<例如 D:\tools\mp-headless-runtime-offline 或 /opt/mp-headless-runtime-offline>`
- **小程序编译产物目录 (`ARTIFACT_DIR`)**：`<原生小程序根 / Taro dist/weapp / UniApp dist/build/mp-weixin>`
- **评测产物输出目录 (`EVAL_OUT`)**：`<必须位于 ARTIFACT_DIR 外部，例如 D:\eval-out\mp-v017 或 /tmp/mp-v017-eval>`
- **操作系统 / Shell**：`<Windows PowerShell / macOS zsh / Linux bash>`
- **（可选）本机浏览器路径**：`<若 Chrome/Edge 未装在默认目录，设置环境变量 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH>`
- **（可选）内网 UAT 测试服域名 (`UAT_HOST`)**：`<如需直连测试服并录制 Mock 夹具，填测试服域名，严禁填生产域名；否则写：纯离线 Mock>`
- **本次重点评测的真实业务场景（建议 3–5 条主干流程）**：
  1. `S1`：<例如：首页加载、列表展示与关键词搜索筛选>
  2. `S2`：<例如：进入详情页、表单填写/选择器切换与提交校验>
  3. `S3`：<例如：Tab 切换 / 二级分包页面跳转与返回栈校验>
  4. `S4（可选）`：<若包含 canvas 海报/图表、map 地图选点、video 播放或 Skyline 页面，务必列出>

---

## 二、硬性评测红线（违反任一条即本次评测无效）

1. **只测真实编译产物，严禁修改业务源码与产物目录**：全程只读访问 `ARTIFACT_DIR`，严禁改业务代码或用 H5 构建替代小程序产物；所有报告中 `artifactBefore.sha256` 必须等于 `artifactAfter.sha256`。
2. **严禁篡改工具代码或伪造通过**：严禁修改 `RUNTIME_DIR/src` 或 `node_modules`，严禁删除/放宽断言凑 `PASS`，严禁手改 `results.json`、`manifest.json`、`seal.json`。
3. **如实暴露问题，不要粉饰**：如果遇到冷启动报错、组件渲染偏差、缺失 `wx.*` API、定位困难、UX 误报或性能卡顿，必须原样保留失败证据并在最终评测表中如实分类记录。
4. **严格信息脱敏**：最终输出的文字评测汇总中，**禁止粘贴业务源代码、真实接口域名/内网 IP、Token/Cookie/OpenID/手机号/姓名/证件号等任何敏感数据**；仅保留脱敏后的结构化指标、报错类型/堆栈关键行与抽象化的场景描述。

---

## 三、请严格按以下 5 个阶段依次执行

### 阶段 0：零网络离线安装与环境体检
1. 若 `RUNTIME_DIR/node_modules` 尚未安装，执行离线安装脚本：
   - Windows PowerShell：`powershell -ExecutionPolicy Bypass -File "$RUNTIME_DIR\install-offline.ps1"`
   - macOS / Linux：`bash "$RUNTIME_DIR/install-offline.sh"`
2. 执行环境体检与内置机型列表核验：
   ```bash
   node "$RUNTIME_DIR/src/cli.mjs" doctor
   node "$RUNTIME_DIR/src/cli.mjs" devices
   ```
3. 记录 `runtimeVersion`、各 Provider 能力状态（`headless-logic` / `browser-visual` / `hybrid` / `official-ide`）以及本机是否已登录微信开发者工具。

---

### 阶段 1：10 秒静态摸底 + 冷启动首屏探查
对 `ARTIFACT_DIR` 执行只读探查，输出首屏截图与起步契约：
```bash
node "$RUNTIME_DIR/src/cli.mjs" inspect \
  --artifact "$ARTIFACT_DIR" \
  --screenshot "$EVAL_OUT/first-screen.png" \
  --generate-contract "$EVAL_OUT/starter-contract.json"
```
提取并记录：
- 识别出的技术栈特征（原生 / Taro / UniApp Vue2 / UniApp Vue3）、页面数、分包数；
- **`wxApiGaps`**：静态扫描出的未覆盖 `wx.*` API 清单及调用频次；
- **`riskProfile`**：识别出的原生组件（`map / canvas / video / camera / live-player / web-view`）、高风险原生 API、`plugin://`、`WXS` 与 `Skyline` 配置；
- 冷启动是否存在 `unhandledRejections` / `diagnostics` 报错，以及首屏截图是否正常出图（非白屏）。

---

### 阶段 2：Playwright 风格编程式 E2E + UI / UX 深度评测
在 `$EVAL_OUT/specs/intranet-eval.spec.mjs` 编写一套基于 `mp-headless-runtime/test`（从 `$RUNTIME_DIR/src/test.mjs` 导入 `test, expect`）的真实业务评测脚本，覆盖你在上面列出的 `S1 ~ S4` 场景，要求至少验证以下 5 类能力：
1. **核心功能交互**：`page.locator / getByText / getByPlaceholder / getByRole`、点击、输入、选择器/开关 `change`、页面跳转/返回栈 `toHaveRoute`、`toHaveText`、`toHaveRequest`、`toHaveStorage`、`toHaveToast / toHaveModal`；
2. **Mock / 联调模式**：
   - 纯离线模式使用 `mp.mockRequest(...)` / `mp.mockWxApi(...)` 构造稳定测试数据；
   - 若填写了 `UAT_HOST`，额外跑一次透传录制（`--network-mode passthrough --allow-hosts "$UAT_HOST"`）验证真实测试服接口契合度；
3. **Playwright 级 UI 断言**：至少 1 处元素级样式/几何/状态断言（`toHaveCSS`、`toBeInViewport`、`boundingBox()`、`toBeDisabled / toBeEnabled / toBeChecked / toHaveValue / toHaveAttribute`）、至少 1 处页面布局断言（`toHaveNoOverflow` / `toHaveNoOverlap` / `toHaveNoTextTruncation`）以及至少 1 处元素级视觉基线截图（`locator.screenshot()` 或 `expect(locator).toMatchScreenshot(..., { createBaselineIfMissing: true })`）；
4. **小程序 UX 体检**：对主干页面调用 `await page.uxAudit()`（或在规范页面调用 `await expect(page).toPassUxAudit({ minScore: 70, maxErrors: 0 })`），观察触控热区、WCAG 对比度、字号、安全区遮挡、裂图、`setData` 峰值体积与点击响应延迟；
5. **（若业务包含）原生高频组件实测**：若存在 `<canvas type="2d">`、`<map>`、`<video>` 或 `Skyline / wx.worklet`，专门写 1 条用例验证渲染出图、上下文交互与防崩溃表现。

执行命令（开启视觉引擎 + iPhone 15 Pro 预设 + UX 体检 + 全步骤 Trace + Playwright 原生 `.zip` Trace）：
```bash
node "$RUNTIME_DIR/src/cli.mjs" test \
  --artifact "$ARTIFACT_DIR" \
  --spec "$EVAL_OUT/specs/intranet-eval.spec.mjs" \
  --provider browser-visual \
  --device iphone-15-pro \
  --ux-audit \
  --trace on \
  --playwright-trace \
  --out "$EVAL_OUT/runs"
```
执行完成后，对产出的 `<RUN_DIR>` 执行只读门禁复核与策略判定：
```bash
node "$RUNTIME_DIR/src/cli.mjs" gate --run "<RUN_DIR>"
node "$RUNTIME_DIR/src/cli.mjs" policy --run "<RUN_DIR>" --mode pr
```

---

### 阶段 3：多机型响应式 + 暗黑 + 关怀大字矩阵评测
复用同一份 `intranet-eval.spec.mjs`，一次运行 4 种典型微信端环境，生成并排对比报告 `matrix-report.html`：
```bash
node "$RUNTIME_DIR/src/cli.mjs" test \
  --artifact "$ARTIFACT_DIR" \
  --spec "$EVAL_OUT/specs/intranet-eval.spec.mjs" \
  --devices iphone-se,iphone-15-pro,wechat-dark,wechat-large-font \
  --ux-audit \
  --out "$EVAL_OUT/matrix"
```
记录不同机型/暗黑模式/大字模式下是否新暴露出横向溢出、截断、对比度不足或布局错位。

---

### 阶段 4：Hybrid 双引擎自动分流评测（可选，按本机条件执行）
使用 `--provider hybrid` 运行同一份测试集，验证路由级风险分流：
```bash
node "$RUNTIME_DIR/src/cli.mjs" test \
  --artifact "$ARTIFACT_DIR" \
  --spec "$EVAL_OUT/specs/intranet-eval.spec.mjs" \
  --provider hybrid \
  --hybrid-fallback \
  --ux-audit \
  --trace on \
  --out "$EVAL_OUT/runs-hybrid"
```
- 检查 `manifest.json` 中的 `hybridSummary`（无头执行数 / 官方模拟器执行数 / 降级数 / 每个用例的 `routing.reason`）；
- 若本机已登录微信开发者工具，进一步去掉 `--hybrid-fallback` 实测真 `PASS_HYBRID` 门禁。

---

### 阶段 5：报告 2.0 验收 & 输出脱敏评测总结

检查产出的两份离线报告是否可正常生成且内容完整：
1. `<RUN_DIR>/report.html`：确认包含审批/开发双视图、Filmstrip 胶片条、Before/Action（点击红点）/After 切换、每步 `setData` Diff、截图问题标注 Overlay、UX 综合评分卡、步骤耗时瀑布流与 `npx playwright show-trace` 提示；
2. `<MATRIX_DIR>/matrix-report.html`：确认 4 端截图并排呈现清晰；
3. （可选）复跑一次并附加 `--compare-run "<第一次 RUN_DIR>"`，确认「基线趋势对比」卡片正常展示。

---

## 四、最终输出格式（请严格按以下模板输出脱敏评测报告）

### 1. 环境与被测对象概览（已脱敏）
- 运行环境：OS / Node 版本 / 浏览器类型 / `mp-headless-runtime` 版本
- 被测小程序特征：技术栈（原生 / Taro x.x / UniApp Vue2/3）、UI 组件库、页面总数/分包数、产物文件数
- 产物只读一致性：`artifactBefore.sha256 === artifactAfter.sha256`（是/否）

### 2. 核心评测打分表（每项给出 🟢可用 / 🟡部分可用 / 🔴阻塞 及实测数据）
| 评测维度 | 状态 | 关键实测数据 / 发现 |
|---|---|---|
| 零网络离线部署与 `doctor` | | 安装耗时、浏览器自动识别情况 |
| 冷启动与首屏渲染（`inspect`） | | 启动耗时、是否白屏、样式/图片还原度 |
| 核心业务 E2E（`mp-headless test`） | | 通过场景数/总数、断言数、总耗时、`gate` 结论 |
| 原生高频组件（Canvas / Map / Video / Skyline） | | 涉及哪些组件、实测覆盖效果与边界 |
| 多机型 / 暗黑 / 大字矩阵（`--devices`） | | 4 端通过情况、发现的真实适配问题数 |
| UX 自动审计与 `setData` 性能体检 | | UX 平均分、热区/对比度/安全区/`setData` 峰值 KB/死点检出情况（含误报率评估） |
| `--provider hybrid` 自动分流 | | `headlessCount / officialCount / fallbackCount` 与分流准确性 |
| 报告 2.0 与证据链（`report.html` / `seal.json`） | | Overlay / Filmstrip / Diff / Waterfall / 原生 `.zip` Trace 体验评价 |

### 3. 暴露出的问题与缺口清单（供外网迭代修复，务必脱敏）
1. **`wxApiGaps` 缺失 API 清单**：列出 API 名与调用次数
2. **运行时报错 / 兼容问题（P0 阻塞 & P1 体验）**：按「现象 → 触发组件/语法 → 脱敏报错堆栈前 5 行 → 复现条件」整理
3. **视觉投影 / UX 审计误报或漏报**：具体规则名与场景描述
4. **最希望下一版优先补齐的 Top 3 能力**

### 4. 本地验收产物路径清单（供内网人工复核）
- 首屏截图：`...`
- 单机型报告 2.0：`.../report.html`
- Playwright 原生 Trace：`.../traces/pw-trace-*.zip`
- 多机型矩阵对比报告：`.../matrix-report.html`
- Hybrid 运行报告：`.../runs-hybrid/.../report.html`
```
