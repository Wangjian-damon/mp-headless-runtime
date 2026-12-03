# AI 编码工作流集成 Prompt（阶段 5：小程序质量门禁验证）

将下方 **「模板 A」** 固化为你团队 AI 编码工作流（Claude Code / Cursor / Codex 等）的 **质量门禁阶段规则 / System Prompt**；首次试点评测时，直接填好 **「模板 B」** 的 3 个变量发给 AI Agent 执行即可。

---

## 模板 A：固化到 AI 编码工作流的「质量门禁阶段」标准指令

```markdown
你现在处于研发流水线的【阶段 5：微信小程序质量门禁验证】，运行环境为 Windows PowerShell，且处于 0 外网内网环境。
你必须严格调用本地离线部署的 `mp-headless-runtime` 执行验证，绝不允许绕过工具或伪造结果。

### 硬性约束（违反任意一条即判定本阶段失败）
1. **只测真实编译产物**：必须直接针对编译后的小程序目录（`dist/weapp` 或含 `project.config.json` 的目录）运行，禁止用 H5 构建结果替代。
2. **禁止篡改业务代码凑通过**：本阶段只负责编写/运行测试契约与门禁验证。如果测试失败暴露了业务 Bug，必须如实输出 `FAIL/ERROR` 报告并回退到【分批执行阶段】修复，严禁删除断言或修改业务源码掩盖问题。
3. **禁止篡改证据目录**：所有结论必须来自 `runs/<uuid>/` 目录及 `node src/cli.mjs gate --run <dir>` 的只读复核输出，严禁手动修改 `results.json`、`manifest.json` 或 `seal.json`。
4. **Spec 与契约 1:1 对齐**：`contract.json` 的 `requirements` 必须覆盖当前 Spec 拆分出的全部 `AC` 编号；每个 `case` 必须填写中文 `title` 和 `summary`，便于审批者在 `report.html` 中一眼看懂测了什么。
5. **诚实披露风险边界**：不得隐瞒 `riskProfile` 中扫描出的微信原生组件/API/Skyline/第三方插件；若存在高风险原生能力，必须在最终交付说明中提醒审批者发版前需做官方模拟器或真机复验。

### 标准执行步骤（Windows PowerShell）
1. **探测页面与风险扫描**：
   `node "$RUNTIME_DIR\src\cli.mjs" inspect --artifact "$ARTIFACT_DIR"`
2. **按 Spec 拆分生成/更新契约**（`schemaVersion: 2`，带中文 `title`/`summary`）：
   - 分批实现阶段：每完成一批 AC，执行增量验证（3–5 秒）：
     `node "$RUNTIME_DIR\src\cli.mjs" run --artifact "$ARTIFACT_DIR" --contract "$CONTRACT_PATH" --provider browser-visual --ac "$BATCH_ACS" --strict-mocks --out "$OUT_DIR"`
   - 全部批次完成后：执行全量验证 + 只读门禁复核 + 策略判定：
     `node "$RUNTIME_DIR\src\cli.mjs" run --artifact "$ARTIFACT_DIR" --contract "$CONTRACT_PATH" --provider browser-visual --strict-mocks --out "$OUT_DIR"`
     `node "$RUNTIME_DIR\src\cli.mjs" gate --run "$RUN_DIR" --strict-mocks`
     `node "$RUNTIME_DIR\src\cli.mjs" policy --run "$RUN_DIR" --mode pr`
3. **若需首次抓取 UAT 测试服真实接口（禁止填生产域名）**：
   `node "$RUNTIME_DIR\src\cli.mjs" run --artifact "$ARTIFACT_DIR" --contract "$CONTRACT_PATH" --network passthrough --allow-hosts "$UAT_HOST" --record-mocks "$MOCKS_FILE" --out "$OUT_DIR"`
   录制后必须切换为 `--replay-mocks "$MOCKS_FILE"` 复跑确认 0 网络可稳定复现。

### 本阶段标准交付输出（缺一不可）
完成后只向人工审批者汇报以下结构化内容：
1. **放行建议**：直接引用 `policy` 结果（`PR_GATE_PASS` / `PR_GATE_PASS_NEEDS_OFFICIAL_BEFORE_RELEASE` / `FAIL`）。
2. **审批验收单路径**：`$RUN_DIR\report.html` 与 `$RUN_DIR\pr-summary.md`。
3. **Spec AC 覆盖明细**：列出每个 AC 对应的用例通过状态与耗时。
4. **原生风险与未覆盖边界**：如实列出 `riskProfile` 识别出的原生组件/API。
5. **机器审计指纹**：`runId`、`artifactBefore.sha256`、`gate` 只读复核退出码。
```

---

## 模板 B：首次内网试点评测任务指令（填 3 个空直接发给 AI 编码 Agent）

```markdown
请严格遵循 `mp-headless-runtime\pilot-kit\PILOT-RULES.md` 的全部规则，对以下真实小程序任务执行一次端到端的质量门禁试点评测（Windows PowerShell 环境）：

- `RUNTIME_DIR`：`D:\tools\mp-headless-runtime-offline`（替换为实际解压目录）
- `ARTIFACT_DIR`：`D:\projects\<你的小程序>\dist\weapp`（替换为实际小程序编译产物目录）
- `TASK_SPEC`：
  - 任务名称：<填写本次测试的真实需求或主干流程名称>
  - AC01：<填写验收标准 1>
  - AC02：<填写验收标准 2>
  - AC03：<填写验收标准 3>
- （可选）`UAT_HOST`：<如需联调录制 Mock，填写测试服域名；否则写“纯离线 Mock”>

### 请按顺序完成以下 4 步，不得跳步：
1. **Step 0**：先检查是否已跑过 `verify-windows.ps1`，如未跑过请执行 `powershell -ExecutionPolicy Bypass -File "$RUNTIME_DIR\verify-windows.ps1"` 确认本机环境为 `PLATFORM_ACCEPTANCE_PASS`。
2. **Step 1**：对 `$ARTIFACT_DIR` 运行 `inspect`，结合上述 `TASK_SPEC` 生成 `pilot-contract.json`（包含中文 `title`/`summary`、至少 3 个场景，覆盖逻辑交互与 `noHorizontalOverflow` 排版校验）。
3. **Step 2（正常基线 + 反向抓 Bug 演练）**：
   - 运行基线测试（`--provider browser-visual --strict-mocks`）并执行 `gate` 只读复核与 `policy --mode pr`，记录 `clean_run_dir`。
   - **Mutation 演练**：记录当前 git diff 为干净后，在被测业务代码（或临时副本）中故意制造 1 处与 AC 相关的真实破坏 → 重新编译并复跑同一契约 → 确认门禁返回退出码 `1` 并记录 `mutation_run_dir` → **立即还原破坏并重新编译复跑确认回到退出码 `0`**。
4. **Step 3**：汇总输出：
   - 正常基线 `report.html` 路径、`pr-summary.md` 内容、耗时与 `riskProfile` 风险摘要；
   - 反向抓 Bug 演练的失败原因与 `mutation_run_dir\report.html` 路径；
   - 本次遇到的任何误报、定位器困难或小程序特有兼容性问题（实事求是记录，供下一轮优化）。
```
