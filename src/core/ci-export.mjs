import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateGate } from './gate.mjs';

function xmlEsc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Generates standard JUnit XML compatible with GitLab CI, GitHub Actions, Jenkins, and Azure DevOps.
 */
export async function generateJUnitXml(runDir) {
  const absDir = path.resolve(runDir);
  const manifest = JSON.parse(await fs.readFile(path.join(absDir, 'manifest.json'), 'utf8'));
  const results = JSON.parse(await fs.readFile(path.join(absDir, 'results.json'), 'utf8'));
  const contract = JSON.parse(await fs.readFile(path.join(absDir, 'contract.json'), 'utf8'));
  const gate = await evaluateGate(absDir);

  const failures = results.filter(
    (r) => r.status === 'FAIL' || r.status === 'UNSUPPORTED' || r.status === 'UNEXPECTED_PASS'
  ).length;
  const errors = results.filter((r) => r.status === 'ERROR' || r.status === 'BLOCKED').length;
  const skipped = results.filter((r) => r.status === 'EXPECTED_FAIL' || r.status === 'SKIPPED').length;
  const totalSec = ((manifest.timings?.totalMs ?? 0) / 1000).toFixed(3);

  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuite name="${xmlEsc(contract.name || manifest.runId)}" tests="${results.length}" failures="${failures}" errors="${errors}" skipped="${skipped}" time="${totalSec}" timestamp="${xmlEsc(manifest.createdAt)}">`,
    '  <properties>',
    `    <property name="runId" value="${xmlEsc(manifest.runId)}" />`,
    `    <property name="provider" value="${xmlEsc(manifest.provider)}" />`,
    `    <property name="evidenceLevel" value="${xmlEsc(manifest.evidenceLevel)}" />`,
    `    <property name="layerVerdict" value="${xmlEsc(gate.layerVerdict)}" />`,
    `    <property name="flakyCases" value="${xmlEsc(gate.summary?.flakyCases ?? 0)}" />`,
    `    <property name="expectedFailCases" value="${xmlEsc(gate.summary?.expectedFailCases ?? 0)}" />`,
    `    <property name="riskLevel" value="${xmlEsc(manifest.riskProfile?.riskLevel || 'UNKNOWN')}" />`,
    `    <property name="requiresOfficialVerify" value="${xmlEsc(manifest.riskProfile?.requiresOfficialVerify ?? false)}" />`,
    `    <property name="artifactSha256" value="${xmlEsc(manifest.artifactBefore?.sha256 || '')}" />`,
    '  </properties>'
  ];

  for (const r of results) {
    const sec = ((r.durationMs || 0) / 1000).toFixed(3);
    lines.push(`  <testcase classname="${xmlEsc(r.ac)}" name="${xmlEsc(`${r.caseId}#${r.iteration}`)}" time="${sec}">`);
    if (r.status === 'FLAKY') {
      lines.push(`    <system-out>${xmlEsc(`FLAKY: passed after ${r.retryCount ?? 1} retry attempt(s)`)}</system-out>`);
    } else if (r.status === 'EXPECTED_FAIL' || r.status === 'SKIPPED') {
      const reason =
        r.status === 'EXPECTED_FAIL'
          ? `expectedFail${r.expectedFail?.issue ? ` [${r.expectedFail.issue}]` : ''}: ${r.expectedFail?.reason || r.errorMessage || 'known issue'}`
          : r.errorMessage || 'skipped';
      lines.push(`    <skipped message="${xmlEsc(reason)}" />`);
    } else if (r.status === 'FAIL' || r.status === 'UNSUPPORTED' || r.status === 'UNEXPECTED_PASS') {
      const failedAsserts = (r.assertions || []).filter((a) => !a.pass);
      const msg = r.errorMessage || failedAsserts.map((a) => `${a.op}@step${a.step}: expected=${JSON.stringify(a.expected)} actual=${JSON.stringify(a.actual)}`).join('; ');
      lines.push(`    <failure type="${xmlEsc(r.status)}" message="${xmlEsc(msg)}">${xmlEsc(r.errorStack || msg)}</failure>`);
    } else if (r.status === 'ERROR' || r.status === 'BLOCKED') {
      const msg = r.errorMessage || r.status;
      lines.push(`    <error type="${xmlEsc(r.status)}" message="${xmlEsc(msg)}">${xmlEsc(r.errorStack || msg)}</error>`);
    }
    lines.push('  </testcase>');
  }

  lines.push('</testsuite>');
  return `${lines.join('\n')}\n`;
}

/**
 * Generates a concise PR Gate Summary in GitHub-Flavored Markdown for CI comments.
 */
export async function generatePrSummary(runDir, gateOptions = {}) {
  const absDir = path.resolve(runDir);
  const manifest = JSON.parse(await fs.readFile(path.join(absDir, 'manifest.json'), 'utf8'));
  const results = JSON.parse(await fs.readFile(path.join(absDir, 'results.json'), 'utf8'));
  const contract = JSON.parse(await fs.readFile(path.join(absDir, 'contract.json'), 'utf8'));
  const gate = await evaluateGate(absDir, gateOptions);
  const caseMap = new Map((contract.cases || []).map((c) => [c.id, c]));

  const failedCases = results.filter(
    (r) => r.status !== 'PASS' && r.status !== 'FLAKY' && r.status !== 'EXPECTED_FAIL'
  );
  const flakyCases = results.filter((r) => r.status === 'FLAKY');
  const expectedFailCases = results.filter((r) => r.status === 'EXPECTED_FAIL');
  const risk = manifest.riskProfile || {};
  let decisionLine = '✅ **建议放行**：本次验证场景全部通过，未发现逻辑或排版异常。';
  if (gate.layerVerdict === 'BLOCKED') {
    decisionLine = '⚠️ **环境阻塞**：外部条件未就绪，本次结果不可用于放行判定。';
  } else if (!gate.ok || failedCases.length > 0) {
    decisionLine = `❌ **不建议放行**：共验证 ${results.length} 个场景，其中 **${failedCases.length} 个场景未通过或发生异常**，需修复后复测。`;
  } else if (risk.requiresOfficialVerify && manifest.evidenceLevel !== 'OFFICIAL_SIMULATOR') {
    decisionLine = `⚠️ **日常合入通过（发版前需官方复验）**：${results.length} 个场景达到门禁要求，但检测到原生组件/API，正式发版前需经微信官方模拟器/真机复验。`;
  } else if (flakyCases.length > 0 || expectedFailCases.length > 0) {
    decisionLine = `⚠️ **带提示放行**：无新增回归（含 ${flakyCases.length} 个重试抖动、${expectedFailCases.length} 个已知产品缺口）。`;
  }

  const lines = [
    `## 小程序自动化质量验收单 · ${contract.title || contract.name || manifest.runId}`,
    '',
    `> ${decisionLine}`,
    '',
    `- **执行概览**：通过 **${gate.summary?.passedCases ?? 0}/${gate.summary?.cases ?? 0}** 场景${flakyCases.length ? `（含 **${flakyCases.length}** 抖动）` : ''}${expectedFailCases.length ? ` · 已知缺口 **${expectedFailCases.length}**` : ''} · 核验 **${gate.summary?.passedAssertions ?? 0}/${gate.summary?.assertions ?? 0}** 项 · 耗时 **${((manifest.timings?.totalMs ?? 0) / 1000).toFixed(2)}s**`,
    `- **验证层级**：\`${manifest.provider}\`（\`${manifest.evidenceLevel}\`） · **门禁状态**：\`${gate.layerVerdict}\``
  ];

  if (manifest.routeCoverage?.totalDeclaredRoutes > 0) {
    const rc = manifest.routeCoverage;
    const missSample = (rc.uncoveredRoutes || []).slice(0, 4).map((r) => `\`${r}\``).join('、');
    lines.push(
      `- **页面路由覆盖率**：**${rc.coveredCount}/${rc.totalDeclaredRoutes} (${rc.coveragePct}%)**${missSample ? ` · 未覆盖示例：${missSample}${rc.uncoveredCount > 4 ? ` 等 ${rc.uncoveredCount} 页` : ''}` : ' · 全量覆盖'}`
    );
  }
  if (manifest.flowGraph?.nodeCount > 0) {
    lines.push(
      `- **页面交互流转**：覆盖 **${manifest.flowGraph.nodeCount}** 个路由节点 · **${manifest.flowGraph.totalTransitions}** 次跨页跳转`
    );
  }
  if (manifest.cpuProfileSummary?.topFunctions?.length > 0) {
    const top1 = manifest.cpuProfileSummary.topFunctions[0];
    lines.push(
      `- **V8 CPU 热点剖析**：活跃 JS CPU **${manifest.cpuProfileSummary.activeCpuMs}ms** · Top1 \`${top1.functionName}\` (${top1.selfTimeMs}ms / ${top1.selfPct}%) · 火焰图文件 \`${manifest.cpuProfileSummary.profilePath}\``
    );
  }
  if (gate.summary?.qualityThresholds && Object.keys(gate.summary.qualityThresholds).length > 0) {
    const qt = gate.summary.qualityThresholds;
    const parts = [];
    if (qt.minRouteCoverage) {
      parts.push(`路由覆盖率 ${qt.minRouteCoverage.actual ?? 'N/A'}% (阈值 >=${qt.minRouteCoverage.required}%) ${qt.minRouteCoverage.pass ? '✅' : '❌'}`);
    }
    if (qt.minUxScore) {
      parts.push(`UX 评分 ${qt.minUxScore.actual ?? 'N/A'} (阈值 >=${qt.minUxScore.required}) ${qt.minUxScore.pass ? '✅' : '❌'}`);
    }
    if (qt.maxUxErrors) {
      parts.push(`UX 严重问题 ${qt.maxUxErrors.actual ?? 'N/A'} (上限 <=${qt.maxUxErrors.allowed}) ${qt.maxUxErrors.pass ? '✅' : '❌'}`);
    }
    if (qt.failOnPerfWarnings) {
      parts.push(`性能告警 ${qt.failOnPerfWarnings.count} 项 ${qt.failOnPerfWarnings.pass ? '✅' : '❌'}`);
    }
    lines.push(`- **质量门禁阈值**：${parts.join(' · ')}`);
  }

  if (manifest.capabilityPreflight && !manifest.capabilityPreflight.compatible) {
    const cp = manifest.capabilityPreflight;
    lines.push(
      `- **⚠️ Provider 能力不匹配提示**：当前 \`${cp.provider}\` 缺少 \`${(cp.missingCapabilities || []).join(', ')}\` 能力，影响 **${cp.unsupportedCases}/${cp.totalCases}** 个场景（涉及 \`${(cp.unsupportedOps || []).join(', ')}\`）。${cp.recommendation || ''}`
    );
  }

  if (manifest.unmatchedRequestsSummary?.totalUnmatchedEndpoints > 0) {
    const um = manifest.unmatchedRequestsSummary;
    const sample = (um.endpoints || []).slice(0, 5).map((e) => `\`${e.method} ${e.pathname}\` (${e.count}次)`).join('、');
    lines.push(
      `- **⚠️ 发现未匹配网络请求（缺失 Mock）**：共 **${um.totalUnmatchedEndpoints}** 个接口（${um.totalUnmatchedCalls} 次调用）：${sample}（可在 \`manifest.json -> unmatchedRequestsSummary.suggestedMocks\` 复制最小 Mock 模板）`
    );
  }

  if (risk.requiresOfficialVerify) {
    const comps = (risk.nativeComponentsFound || []).map((c) => c.tag).join(', ') || '无';
    const apis = (risk.nativeApisFound || []).map((a) => `wx.${a.api}`).join(', ') || '无';
    lines.push(`- **⚠️ 高风险原生能力提示（${risk.riskLevel}）**：组件 \`${comps}\`；API \`${apis}\`（建议路由至 \`official-ide\` 复验）`);
  }

  lines.push('', '### 验证了哪些业务场景', '| 业务场景 | 页面路由 | 结论 | 核验点 | 耗时 |', '|---|---|---|---|---|');
  for (const r of results) {
    const def = caseMap.get(r.caseId) || {};
    const title = def.title || r.caseId;
    const passed = (r.assertions || []).filter((a) => a.pass).length;
    const total = (r.assertions || []).length;
    const stIcon =
      r.status === 'PASS'
        ? '✅ 通过'
        : r.status === 'FLAKY'
        ? `⚠️ 抖动通过（重试 ${r.retryCount ?? 1} 次）`
        : r.status === 'EXPECTED_FAIL'
        ? `🟡 已知缺口${r.expectedFail?.issue ? ` (${r.expectedFail.issue})` : ''}`
        : r.status === 'UNEXPECTED_PASS'
        ? '❗ 意外通过（请移除 expectedFail）'
        : r.status === 'BLOCKED'
        ? '⚠️ 阻塞'
        : `❌ ${r.status === 'ERROR' ? '异常' : '未通过'}`;
    lines.push(`| ${title} | \`${r.route || '-'}\` | ${stIcon} | ${passed}/${total} | ${r.durationMs}ms |`);
  }

  if (expectedFailCases.length > 0) {
    lines.push('', '### 已知产品缺口（已登记 expectedFail，不阻断本 PR）');
    for (const r of expectedFailCases) {
      const def = caseMap.get(r.caseId) || {};
      lines.push(
        `- **${def.title || r.caseId}**${r.expectedFail?.issue ? ` (\`${r.expectedFail.issue}\`)` : ''}：${r.expectedFail?.reason || '已知缺口'}${r.expectedFail?.expiresAt ? `（截止 ${r.expectedFail.expiresAt}）` : ''}`
      );
    }
  }

  if (failedCases.length > 0) {
    lines.push('', '### 需关注的问题');
    for (const r of failedCases) {
      const def = caseMap.get(r.caseId) || {};
      lines.push(`- **${def.title || r.caseId}**：${r.errorMessage || '断言未通过（详情见 report.html 开发视图）'}`);
    }
  }

  lines.push(
    '',
    '<details><summary>机器审计指纹（供 CI / 审计系统核对）</summary>',
    '',
    `- Run ID: \`${manifest.runId}\``,
    `- Artifact SHA256: \`${manifest.artifactBefore?.sha256 || ''}\``,
    `- Runtime Identity: \`${(manifest.runtimeIdentity?.observedSentinels || [])[0] || (manifest.runtimeIdentity?.observedNonces || [])[0] || 'N/A'}\``,
    ...(gate.reasons?.length ? [`- Gate Reasons: \`${gate.reasons.join(' ; ')}\``] : []),
    '</details>'
  );
  return `${lines.join('\n')}\n`;
}

/**
 * Two-tier Release Policy Gate:
 * Combines a fast headless/browser run with an optional official-ide diff report.
 * - Low-risk artifacts (no native components/APIs): headless+visual PASS -> PR_GATE_PASS.
 * - High/Medium-risk artifacts (native components/APIs): requires official-ide MATCH to achieve RELEASE_GATE_PASS;
 *   without official-ide MATCH, caps verdict at HEADLESS_ONLY_NEEDS_OFFICIAL_DIFF (exit 1 in release mode).
 */
export async function evaluatePolicyGate({
  runDir,
  diffReportPath = null,
  diffReport: inlineDiffReport = null,
  mode = 'pr',
  gateOptions = {}
}) {
  const gate = await evaluateGate(runDir, gateOptions);
  const manifest = JSON.parse(await fs.readFile(path.join(path.resolve(runDir), 'manifest.json'), 'utf8'));
  const risk = manifest.riskProfile || { riskLevel: 'UNKNOWN', requiresOfficialVerify: false };

  let diffReport = inlineDiffReport || null;
  if (diffReportPath) {
    diffReport = JSON.parse(await fs.readFile(path.resolve(diffReportPath), 'utf8'));
  }

  const reasons = [...gate.reasons];
  let policyVerdict = 'REJECTED';
  let ok = false;

  const hasRemainingHandoffRequired = Number(manifest.handoff?.summary?.requiredCount || 0) > 0;
  const hybridSatisfiedOfficial =
    manifest.evidenceLevel === 'HYBRID' &&
    manifest.hybridSummary &&
    manifest.hybridSummary.fallbackCount === 0 &&
    manifest.hybridSummary.blockedCount === 0 &&
    !hasRemainingHandoffRequired &&
    (manifest.hybridSummary.officialCount > 0 ||
      manifest.hybridSummary.routeRiskSummary?.strictOfficialRoutes === 0);

  let diffBindingMismatch = null;
  if (diffReport) {
    const runArtifactSha = manifest.artifactBefore?.sha256 || null;
    const leftSha = diffReport.left?.artifactSha256 || null;
    const rightSha = diffReport.right?.artifactSha256 || null;
    if (runArtifactSha && ((leftSha && leftSha !== runArtifactSha) || (rightSha && rightSha !== runArtifactSha))) {
      diffBindingMismatch = 'POLICY_DIFF_REPORT_ARTIFACT_MISMATCH';
    } else if (
      manifest.runId &&
      diffReport.left?.runId &&
      diffReport.left.runId !== manifest.runId &&
      diffReport.right?.runId !== manifest.runId
    ) {
      diffBindingMismatch = 'POLICY_DIFF_REPORT_RUN_MISMATCH';
    }
  }

  const diffReportValidOfficialMatch =
    Boolean(diffReport) &&
    !diffBindingMismatch &&
    diffReport.status === 'MATCH' &&
    diffReport.right?.evidenceLevel === 'OFFICIAL_SIMULATOR';

  if (!gate.ok) {
    policyVerdict = gate.layerVerdict === 'BLOCKED' ? 'BLOCKED' : 'REJECTED';
    ok = false;
  } else if (!risk.requiresOfficialVerify) {
    policyVerdict = mode === 'release' ? 'RELEASE_GATE_PASS_LOW_RISK' : 'PR_GATE_PASS';
    ok = true;
  } else if (manifest.evidenceLevel === 'OFFICIAL_SIMULATOR') {
    policyVerdict = 'RELEASE_GATE_PASS_OFFICIAL';
    ok = true;
  } else if (hybridSatisfiedOfficial) {
    policyVerdict = 'RELEASE_GATE_PASS_HYBRID';
    ok = true;
  } else if (diffReportValidOfficialMatch) {
    policyVerdict = 'RELEASE_GATE_PASS_WITH_OFFICIAL_DIFF';
    ok = true;
  } else {
    if (diffBindingMismatch) {
      reasons.push(diffBindingMismatch);
    }
    if (mode === 'pr') {
      policyVerdict = 'PR_GATE_PASS_NEEDS_OFFICIAL_BEFORE_RELEASE';
      ok = true;
    } else {
      policyVerdict = diffBindingMismatch
        ? 'RELEASE_GATE_BLOCKED_UNBOUND_OFFICIAL_DIFF'
        : 'RELEASE_GATE_BLOCKED_MISSING_OFFICIAL_DIFF';
      if (!diffBindingMismatch) {
        reasons.push('POLICY_REQUIRES_OFFICIAL_DIFF_FOR_HIGH_RISK_ARTIFACT');
      }
      ok = false;
    }
  }

  return {
    ok,
    mode,
    policyVerdict,
    layerVerdict: gate.layerVerdict,
    evidenceLevel: manifest.evidenceLevel,
    riskProfile: risk,
    officialDiffStatus: diffReport?.status ?? 'NOT_PROVIDED',
    reasons
  };
}
