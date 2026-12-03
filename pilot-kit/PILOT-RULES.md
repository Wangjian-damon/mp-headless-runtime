# 内网小程序质量门禁试点执行规则书（Windows · AI 自动化工作流版）

> **定位**：本工具（`mp-headless-runtime`）承担研发自动化流水线中的 **【阶段 5：质量门禁验证】**：
> `Feature 输入 → 需求澄清 → Spec 拆分 (AC) → 分批执行 → 【质量门禁验证】 → 人工审核交付`
>
> 当前处于 **Phase 1（强门禁 + 人工审批）**：所有 AI/研发产出的小程序代码，必须经过本门禁生成**不可篡改机器证据 + 审批者可读验收单**，再由人审核放行；只有当门禁可靠性与稳定性经多轮真实任务验证达标后，才逐步放开自动发布、监控与回滚权限。

---

## 一、五条执行红线（人与 AI 编码 Agent 必须同时遵守）

1. **红线 1｜只测真实编译产物，严禁拿 H5 顶替**
   - 被测对象必须是真实小程序目录或 Taro 编译产物 `dist/weapp`（`v0.10+` 支持直接传入无 `project.config.json` 的 `dist/weapp` 或标准 Taro 工程根目录，只读不改动原产物）。
2. **红线 2｜严禁为“报绿”修改业务代码或删除失败断言**
   - 若测出真实业务异常（崩溃、未捕获 Promise 异步异常、白屏、接口入参错、按钮遮挡、排版溢出），必须如实保留 `FAIL / ERROR` 报告并回退给开发/执行阶段修复，**禁止在门禁阶段顺手改业务源码或删断言凑通过**。
3. **红线 3｜结论必须绑定防事后篡改证据目录（拒绝口头通过）**
   - 每次执行都会生成唯一的 `runs/<uuid>/` 目录（含 `seal.json` 防事后篡改封签 + 被测产物 SHA-256 指纹绑定；归档改名后仍可用只读命令 `node src/cli.mjs gate --run <dir>` 复核）。
4. **红线 4｜首次试点必须完成 1 次「反向抓 Bug 演练（Mutation Check）」**
   - 契约跑绿后，必须在业务代码或构建产物上临时故意破坏 1 处关键逻辑/文案/样式 → 复跑门禁确认准确拦截（退出码 `1`）→ 立即还原并复跑回绿。**没通过抓 Bug 演练的契约视为无效（防假绿）。**
5. **红线 5｜诚实分层，绝不隐瞒微信原生能力边界**
   - 必须保留自动风险扫描结果（`riskProfile`）。凡命中 `live-player` / `live-pusher` / `canvas` / `map` / `video` / `camera` / `web-view` / `plugin://` / `skyline`，报告中必须明确提醒审批者：**无头门禁仅覆盖逻辑与基础排版，正式发版前需由官方微信开发者工具（`official-ide`）或真机复验。**

---

## 二、Spec 拆分与测试契约的 1 对 1 映射规范

为了让**分批执行**与**审批者验收**完全对齐，AI 编码 Agent 在将 Spec 拆分为测试契约（`pilot-contract.json`）时必须遵守：

- `requirements` 数组必须直接使用 Spec 的验收条目编号（如 `["AC01", "AC02", "AC03"]`）；
- 每个 `case` 必须填写：
  - `id`：`TC-AC01-简短英文标识`
  - `ac`：对应 Spec 中的 `AC01`
  - `title`：**给审批者看的中文业务场景名**（例如：`已登录用户进入首页加载待办列表`）
  - `summary`：**一句话中文业务说明**（例如：`校验首屏拉取列表接口参数、展示工单标题与数量，且无横向溢出`）
- **分批执行联动**：每完成一个 Spec 批次（例如先完成 `AC01,AC02`），只跑增量门禁 `--ac AC01,AC02`（小工程约 3–13 秒；大型 15MB Taro 业务包冷启动约 30–40 秒）；全部批次完成后再跑全量契约 + `policy --mode pr`。

---

## 三、Windows 内网首次试点 4 步 SOP（约 30–60 分钟）

### Step 0｜Windows 机器环境验真（5 分钟）
解压离线包后，在 PowerShell 中执行：
```powershell
powershell -ExecutionPolicy Bypass -File .\verify-windows.ps1 -OpenReport
```
- 验收标准：终端输出 `PLATFORM_ACCEPTANCE_PASS`，且弹出的 `acceptance-report.html` 中 5 项必选检查全绿、实拍截图中文清晰无乱码。

### Step 1｜选 1 个真实任务并冻结评测契约（15 分钟）
选取你们业务小程序的 **1 个真实 Feature 任务或 1 条核心主干流程**（建议 3–5 个关键场景：首屏加载、核心交互/跳转、空态或异常态、基础排版防溢出）：
- **方式 A（交互录制，推荐 QA/人工）**：
  ```powershell
  node src/cli.mjs record --artifact "D:\path\to\dist\weapp" --out pilot-contract.json --spec pilot-spec.mjs --title "本次任务中文名"
  ```
- **方式 B（AI 编码 Agent 结合 Spec 自动生成）**：
  先执行 `node src/cli.mjs inspect --artifact "D:\path\to\dist\weapp" --generate-contract pilot-contract.json`，再按 Spec AC 补齐中文 `title`/`summary`、Mock 与业务断言。
- **方式 C（联调 UAT 自动录制脱敏 Mock）**：
  ```powershell
  node src/cli.mjs run --artifact "D:\path\to\dist\weapp" --contract pilot-contract.json --network passthrough --allow-hosts uat-api.internal --record-mocks uat-mocks.json --out pilot-runs
  ```
  录制完成后自动脱敏 `token`/`Authorization`/`cookie`，后续门禁全程使用 `--replay-mocks uat-mocks.json` 0 网络稳定复跑。

### Step 2｜正式门禁执行 + 反向抓 Bug 演练（10 分钟）
1. **正常基线运行**：
   ```powershell
   node src/cli.mjs run --artifact "D:\path\to\dist\weapp" --contract pilot-contract.json --provider browser-visual --strict-mocks --out pilot-runs
   ```
2. **只读门禁与策略复核**：
   ```powershell
   node src/cli.mjs gate --run "pilot-runs\<clean-run-id>" --strict-mocks
   node src/cli.mjs policy --run "pilot-runs\<clean-run-id>" --mode pr
   ```
3. **Mutation 反向抓 Bug 演练**：
   - 临时故意破坏 1 处真实业务行为（例如改错关键展示文案、改错接口查询参数、或注入一个溢出样式）；
   - 重新编译（如为 Taro 项目）并复跑同一条 `run` 命令 → 确认门禁退出码为 `1`（准确报红）；
   - **立即还原业务改动** → 重新编译并复跑确认回到退出码 `0`。
4. **（可选）微信开发者工具差分对照**：
   若该 Windows 机器已登录微信开发者工具并开启服务端口，可执行：
   ```powershell
   node src/cli.mjs diff --artifact "D:\path\to\dist\weapp" --contract pilot-contract.json --left browser-visual --right official-ide --out pilot-runs --out-file pilot-diff-official.json
   ```

### Step 3｜审批者审阅与回传评测包（5 分钟）
让 **审批者（TL/产品/QA 负责人）** 打开基线运行的 `report.html`（默认即为「审批与业务总览」视图），填写 `PILOT-SCORECARD.md`，并整理以下 4 份产物作为本次试点结论：
1. `acceptance-win32-x64/acceptance-report.html`（本机环境验真）
2. `pilot-runs/<clean-run-id>/report.html` + `pr-summary.md`（任务验收报告）
3. `pilot-runs/<mutation-run-id>/report.html` 或 `gate.json`（反向抓 Bug 证据）
4. 已填写的 `PILOT-SCORECARD.md`

---

## 四、演进路线：从「强门禁人审」到「逐步放权自动发布」的晋级门槛

| 阶段 | 发布权限 | 门禁定位 | 晋级到下一阶段的量化条件 |
|---|---|---|---|
| **Phase 1（当前）** | 全人工审批发布 | 强质量门禁 + 审批单辅助人审 | ① 连续 ≥ 10 个真实 Feature 任务跑通<br/>② Mutation 抓 Bug 拦截率 = 100%<br/>③ 误报率 < 5%（且已知误报归因明确）<br/>④ 审批者对 `report.html` 认可度 ≥ 4/5 |
| **Phase 2（影子→硬门禁）** | 低风险变更免手工点测，高风险仍人工+官方复验 | CI 硬门禁（`policy --mode pr/release`） | ① 连续 30 天内零“门禁放行但线上 P0/P1 漏逃”<br/>② `official-ide` 差分一致性 ≥ 95%<br/>③ 具备自动回滚与线上异常告警联动 |
| **Phase 3（受控自治）** | 低风险改动灰度自动发布 + 监测自动回滚 + 自迭代 | 全自动发布守门员 | 线上指标（白屏率/JS 报错率/接口成功率）闭环接入，异常自动触发回滚并自动生成回归用例 |
