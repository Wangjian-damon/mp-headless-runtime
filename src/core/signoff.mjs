import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateGate } from './gate.mjs';
import { computeStructuredDiff } from './diff.mjs';
import { sha256, stableJson } from './evidence.mjs';

const INTEGRITY_REASON_RE =
  /HASH_MISMATCH|MISSING_SEAL|SEAL_INVALID|SEAL_MISMATCH|INVALID_OR_MISSING_EVIDENCE|ASSET_PATH_TRAVERSAL|ARTIFACT_MUTATED_DURING_RUN|CONTRACT_HASH_MISMATCH|RUN_ID_MISMATCH/i;

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function resolveContainedPath(baseDir, relOrAbs) {
  if (!relOrAbs || typeof relOrAbs !== 'string') return null;
  const root = path.resolve(baseDir);
  const candidate = path.isAbsolute(relOrAbs) ? path.resolve(relOrAbs) : path.resolve(root, relOrAbs);
  if (candidate !== root && !candidate.startsWith(`${root}${path.sep}`)) return null;
  try {
    const [realRoot, realTarget] = await Promise.all([fs.realpath(root), fs.realpath(candidate)]);
    if (realTarget !== realRoot && !realTarget.startsWith(`${realRoot}${path.sep}`)) return null;
    return realTarget;
  } catch {
    return null;
  }
}

async function readImageDataUri(baseDir, relOrAbs) {
  const safePath = await resolveContainedPath(baseDir, relOrAbs);
  if (!safePath) return null;
  try {
    const buf = await fs.readFile(safePath);
    return {
      dataUri: `data:image/png;base64,${buf.toString('base64')}`,
      bytes: buf.length,
      relPath: path.relative(baseDir, safePath)
    };
  } catch {
    return null;
  }
}

async function verifyRunSeal(absDir, gate) {
  const sealRaw = await fs.readFile(path.join(absDir, 'seal.json'), 'utf8').catch(() => '');
  let parsedSeal = null;
  if (sealRaw.trim()) {
    try {
      parsedSeal = JSON.parse(sealRaw);
    } catch {
      parsedSeal = null;
    }
  }
  const sealDigest = sealRaw.trim() ? sha256(sealRaw) : 'UNSEALED';
  const hasIntegrityFailure = (gate?.reasons || []).some((r) => INTEGRITY_REASON_RE.test(String(r)));
  const sealVerified = Boolean(
    parsedSeal &&
      typeof parsedSeal === 'object' &&
      typeof parsedSeal['results.json'] === 'string' &&
      typeof parsedSeal['manifest.json'] === 'string' &&
      !hasIntegrityFailure
  );
  return { sealDigest, sealVerified };
}

function pickHeroScreenshotPath(caseRec) {
  const explicit = Array.isArray(caseRec?.screenshots)
    ? caseRec.screenshots.filter((s) => s && typeof s.path === 'string' && s.path.trim())
    : [];
  if (explicit.length > 0) return explicit[explicit.length - 1].path;
  const steps = Array.isArray(caseRec?.steps) ? caseRec.steps : [];
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const sp = steps[i]?.screenshot?.path;
    if (typeof sp === 'string' && sp.trim()) return sp;
  }
  return null;
}

function summarizeConsoleAndDiagnostics(results = []) {
  let warnErrLogs = 0;
  let totalLogs = 0;
  let diagnosticsCount = 0;
  for (const r of results) {
    const logs = Array.isArray(r?.consoleLogs) ? r.consoleLogs : [];
    totalLogs += logs.length;
    for (const l of logs) {
      const lvl = String(l?.level || '').toLowerCase();
      if (lvl === 'warn' || lvl === 'warning' || lvl === 'error') warnErrLogs += 1;
    }
    const diags = Array.isArray(r?.diagnostics) ? r.diagnostics : [];
    diagnosticsCount += diags.length;
  }
  return { totalLogs, warnErrLogs, diagnosticsCount };
}

function summarizeUx(results = []) {
  const scored = results.filter((r) => typeof r?.uxAudit?.score === 'number');
  if (scored.length === 0) return { audited: 0, avgScore: null, totalErrors: 0, totalWarnings: 0 };
  const sum = scored.reduce((acc, r) => acc + r.uxAudit.score, 0);
  const totalErrors = scored.reduce((acc, r) => acc + (Number(r.uxAudit?.errorCount) || 0), 0);
  const totalWarnings = scored.reduce((acc, r) => acc + (Number(r.uxAudit?.warningCount) || 0), 0);
  return {
    audited: scored.length,
    avgScore: Math.round(sum / scored.length),
    totalErrors,
    totalWarnings
  };
}

function formatParityPct(parity) {
  return typeof parity?.logicParityPct === 'number' ? `${parity.logicParityPct}%` : 'N/A';
}

function formatParityGrade(parity) {
  return parity?.grade ? String(parity.grade) : 'N/A';
}

function buildSignoffPrMarkdown(meta) {
  const verdictLabel = meta.readyForSignoff ? 'PASS (Ready for Sign-Off)' : 'BLOCKED (Action Required)';
  const lines = [
    `## Miniapp Sign-Off Summary · ${verdictLabel}`,
    '',
    `| 维度 | 实测结论 |`,
    `|---|---|`,
    `| 主检引擎（\`${meta.primary.provider}\`） | **${meta.primary.passedCases}/${meta.primary.totalCases} PASS** · 断言 ${meta.primary.passedAssertions}/${meta.primary.totalAssertions} · 耗时 ${(meta.primary.totalMs / 1000).toFixed(2)}s |`,
    `| 移动端 UX 审计 | 均分 **${meta.primary.ux.avgScore ?? 'N/A'}** · Error **${meta.primary.ux.totalErrors}** · Warning ${meta.primary.ux.totalWarnings} |`,
    `| 运行时 Console / 异常 | \`warn/error\` **${meta.primary.telemetry.warnErrLogs}** · 异常/诊断 **${meta.primary.telemetry.diagnosticsCount}** |`
  ];
  if (meta.official) {
    const visualTag = meta.parity?.visualGrade ? ` · 视觉 \`${meta.parity.visualGrade}\`` : '';
    const metricsBits = [
      typeof meta.parity?.avgPixelSimilarityPct === 'number' ? `raw ${meta.parity.avgPixelSimilarityPct}%` : null,
      typeof meta.parity?.avgContentAaSimilarityPct === 'number' ? `AA ${meta.parity.avgContentAaSimilarityPct}%` : null,
      typeof meta.parity?.avgStructuralSsimPct === 'number' ? `SSIM ${meta.parity.avgStructuralSsimPct}%` : null
    ].filter(Boolean);
    const visualMetricsTag = metricsBits.length > 0 ? ` (${metricsBits.join(' / ')})` : '';
    const uxTag = meta.parity?.uxGrade ? ` · UX \`${meta.parity.uxGrade}\`` : '';
    lines.push(
      `| 官方微信 IDE 复核（\`official-ide\`） | **${meta.official.passedCases}/${meta.official.totalCases} PASS** · 逻辑一致率 **${formatParityPct(meta.parity)}**（综合 \`${formatParityGrade(meta.parity)}\`${visualTag}${visualMetricsTag}${uxTag}）· \`warn/error\` **${meta.official.telemetry.warnErrLogs}** · 诊断 **${meta.official.telemetry.diagnosticsCount}** |`
    );
  }
  if (meta.matrix) {
    lines.push(
      `| 多机型视觉矩阵 | **${meta.matrix.passedCells}/${meta.matrix.totalCells} PASS**（${meta.matrix.deviceLabels.join(' / ')}）· UX Error **${meta.matrix.totalUxErrors}** |`
    );
  }
  lines.push(`| 防篡改证据指纹（\`seal.json\`） | \`${meta.sealDigestShort}\`（${meta.sealVerified ? '完整性通过' : '完整性异常'}） |`, '');

  if (meta.blockReasons.length > 0 || meta.failures.length > 0) {
    lines.push('### 阻塞项（需先修复）', '');
    for (const reason of meta.blockReasons) {
      lines.push(`- ${reason}`);
    }
    for (const f of meta.failures) {
      lines.push(`- **${f.caseId}** (${f.status}): ${f.errorMessage || 'assertion failed'}`);
    }
    lines.push('');
  }

  lines.push('### 人工 / 真机剩余核验清单（仅机器无法替代项）', '');
  if (meta.checklist.length === 0) {
    lines.push('- [x] 无需额外人工真机补测（无高风险原生 API / 组件缺口）');
  } else {
    for (const item of meta.checklist) {
      const badge = item.severity === 'required' ? '[必测]' : '[建议]';
      lines.push(`- [ ] ${badge} **${item.route}**（${item.target}）：${item.summary}`);
    }
  }
  lines.push('', `> 离线一屏签收页：\`${meta.htmlFilename}\``);
  return `${lines.join('\n')}\n`;
}

function renderSignoffHtml({ meta, keyframes, matrixRows }) {
  const verdictTone = meta.readyForSignoff ? 'pass' : 'fail';
  const verdictText = meta.readyForSignoff ? '可签收放行' : '存在阻塞项';
  const hasOfficialToggle = keyframes.some((k) => Boolean(k.officialShot));

  const blockReasonsHtml =
    meta.blockReasons.length > 0
      ? `<section class="block-banner">
          <div class="block-title">门禁 / 完整性阻塞原因（放行前必须先修复）</div>
          <ul class="block-list">${meta.blockReasons.map((r) => `<li>${esc(r)}</li>`).join('')}</ul>
        </section>`
      : '';

  const keyframeCardsHtml = keyframes
    .map((k, idx) => {
      const pillCls = k.status === 'PASS' || k.status === 'FLAKY' || k.status === 'SKIPPED' ? 'pill-pass' : 'pill-fail';
      const primaryImg = k.primaryShot
        ? `<img class="kf-img active" data-view="primary" src="${k.primaryShot.dataUri}" alt="${esc(k.title)}" onclick="openZoom(this.src, ${esc(JSON.stringify(`${k.title} (${meta.primary.provider})`))})" />`
        : `<div class="kf-empty">无主引擎截图</div>`;
      const officialImg = k.officialShot
        ? `<img class="kf-img" data-view="official" src="${k.officialShot.dataUri}" alt="${esc(k.title)} official" onclick="openZoom(this.src, ${esc(JSON.stringify(`${k.title} (official-ide)`))})" />`
        : '';
      const toggleHtml = k.officialShot
        ? `<div class="kf-tabs"><button type="button" class="kf-tab active" onclick="switchView(${idx}, 'primary', this)">无头视觉</button><button type="button" class="kf-tab" onclick="switchView(${idx}, 'official', this)">真微信 IDE</button></div>`
        : '';
      const uxBadge =
        typeof k.uxScore === 'number'
          ? `<span class="meta-chip">UX ${esc(k.uxScore)} · Err ${esc(k.uxErrors)}</span>`
          : '';
      const errBlock = k.errorMessage
        ? `<div class="kf-err">${esc(k.errorMessage)}</div>`
        : '';
      return `<article class="kf-card" data-card-idx="${idx}">
        <div class="kf-head">
          <div>
            <div class="kf-title">${esc(k.title)}</div>
            <div class="kf-route">${esc(k.route)}</div>
          </div>
          <span class="pill ${pillCls}">${esc(k.status)}</span>
        </div>
        <div class="kf-meta">
          <span class="meta-chip">${Math.round(Number(k.durationMs) || 0)} ms</span>
          ${uxBadge}
          ${toggleHtml}
        </div>
        <div class="kf-stage">${primaryImg}${officialImg}</div>
        ${errBlock}
      </article>`;
    })
    .join('\n');

  const matrixSectionHtml =
    matrixRows.length > 0
      ? `<section class="panel">
          <div class="panel-head">
            <h2>多机型视觉横排对照</h2>
            <span class="panel-sub">${esc(meta.matrix.passedCells)}/${esc(meta.matrix.totalCells)} 通过 · UX Error ${esc(meta.matrix.totalUxErrors)}</span>
          </div>
          <div class="matrix-grid">
            ${matrixRows
              .map(
                (row) => `<div class="mx-col">
                  <div class="mx-head">
                    <strong>${esc(row.label)}</strong>
                    <span class="pill ${row.gateOk ? 'pill-pass' : 'pill-fail'}">${esc(row.passed)}/${esc(row.total)}</span>
                  </div>
                  <div class="mx-shots">
                    ${row.shots
                      .map((s) =>
                        s.dataUri
                          ? `<figure class="mx-fig"><img src="${s.dataUri}" alt="${esc(s.label)}" onclick="openZoom(this.src, ${esc(JSON.stringify(`${row.label} · ${s.label}`))})" /><figcaption>${esc(s.label)} · UX ${esc(s.uxScore ?? '-')}</figcaption></figure>`
                          : ''
                      )
                      .join('')}
                  </div>
                </div>`
              )
              .join('')}
          </div>
        </section>`
      : '';

  const checklistHtml =
    meta.checklist.length === 0
      ? `<div class="empty-check">所有路由均无高风险原生硬件/权限缺口，可直接根据上方门禁与画面拍板。</div>`
      : meta.checklist
          .map(
            (item, idx) => `<label class="chk-row" for="chk-${idx}">
              <input type="checkbox" id="chk-${idx}" data-check-id="${esc(item.id)}" />
              <div class="chk-body">
                <div class="chk-top">
                  <span class="sev sev-${item.severity === 'required' ? 'req' : 'adv'}">${item.severity === 'required' ? '真机必测' : '抽检建议'}</span>
                  <code class="chk-route">${esc(item.route)}</code>
                  <span class="chk-target">${esc(item.target)}</span>
                </div>
                <div class="chk-text">${esc(item.summary)}</div>
                ${item.steps.length > 0 ? `<ul class="chk-steps">${item.steps.map((s) => `<li>${esc(s)}</li>`).join('')}</ul>` : ''}
              </div>
            </label>`
          )
          .join('\n');

  const clientMeta = safeJsonForScript({
    runId: meta.primary.runId,
    officialRunId: meta.official?.runId || null,
    sealDigest: meta.sealDigest,
    sealVerified: meta.sealVerified,
    readyForSignoff: meta.readyForSignoff,
    checklistIds: meta.checklist.map((c) => c.id)
  });

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${esc(meta.title)} · 人类签收单</title>
<style>
  :root {
    --bg: #f8fafc;
    --surface: #ffffff;
    --border: #e2e8f0;
    --text: #0f172a;
    --muted: #475569;
    --pass-bg: #dcfce7;
    --pass-fg: #166534;
    --fail-bg: #fee2e2;
    --fail-fg: #991b1b;
    --accent: #0f4c81;
  }
  * { box-sizing: border-box; }
  body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", Arial, sans-serif; background: var(--bg); color: var(--text); line-height: 1.5; }
  .wrap { max-width: 1320px; margin: 0 auto; padding: 24px 20px 72px; }
  .hero { background: var(--surface); border: 1px solid var(--border); border-left: 5px solid ${verdictTone === 'pass' ? '#15803d' : '#b91c1c'}; border-radius: 12px; padding: 20px 24px; margin-bottom: 16px; display: flex; flex-wrap: wrap; gap: 16px; align-items: center; justify-content: space-between; }
  .hero h1 { margin: 0 0 4px; font-size: 20px; font-weight: 700; letter-spacing: -0.01em; }
  .hero-sub { font-size: 13px; color: var(--muted); }
  .verdict-badge { padding: 8px 16px; border-radius: 999px; font-weight: 700; font-size: 14px; background: ${verdictTone === 'pass' ? 'var(--pass-bg)' : 'var(--fail-bg)'}; color: ${verdictTone === 'pass' ? 'var(--pass-fg)' : 'var(--fail-fg)'}; }
  .block-banner { background: var(--fail-bg); border: 1px solid #fca5a5; border-radius: 10px; padding: 14px 18px; margin-bottom: 18px; color: var(--fail-fg); }
  .block-title { font-size: 14px; font-weight: 700; margin-bottom: 6px; }
  .block-list { margin: 0 0 0 18px; padding: 0; font-size: 13px; }
  .kpi-row { display: grid; grid-template-columns: repeat(auto-fit, minmax(190px, 1fr)); gap: 12px; margin-bottom: 20px; }
  .kpi { background: var(--surface); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
  .kpi-label { font-size: 12px; color: var(--muted); margin-bottom: 4px; }
  .kpi-val { font-size: 20px; font-weight: 700; color: var(--text); }
  .kpi-note { font-size: 12px; color: var(--muted); margin-top: 2px; }
  .panel { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 18px 20px; margin-bottom: 20px; }
  .panel-head { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 10px; margin-bottom: 14px; padding-bottom: 10px; border-bottom: 1px solid var(--border); }
  .panel-head h2 { margin: 0; font-size: 16px; font-weight: 700; }
  .panel-sub { font-size: 12px; color: var(--muted); }
  .global-tabs { display: inline-flex; gap: 6px; }
  .kf-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(290px, 1fr)); gap: 16px; }
  .kf-card { border: 1px solid var(--border); border-radius: 10px; padding: 12px; background: #fcfdff; display: flex; flex-direction: column; gap: 8px; }
  .kf-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 8px; }
  .kf-title { font-size: 14px; font-weight: 600; color: var(--text); }
  .kf-route { font-size: 11px; color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
  .kf-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .meta-chip { font-size: 11px; padding: 2px 7px; border-radius: 6px; background: #eef2f6; color: #334155; }
  .kf-tabs { margin-left: auto; display: inline-flex; border: 1px solid var(--border); border-radius: 6px; overflow: hidden; }
  .kf-tab { border: 0; background: #fff; color: var(--muted); font-size: 11px; padding: 3px 8px; cursor: pointer; }
  .kf-tab.active { background: var(--accent); color: #fff; font-weight: 600; }
  .kf-stage { background: #f1f5f9; border-radius: 8px; padding: 8px; min-height: 220px; max-height: 440px; overflow: hidden; display: flex; align-items: flex-start; justify-content: center; }
  .kf-img { display: none; width: 100%; height: auto; max-height: 424px; object-fit: contain; object-position: top; border-radius: 6px; border: 1px solid #cbd5e1; cursor: zoom-in; background: #fff; }
  .kf-img.active { display: block; }
  .kf-empty { color: var(--muted); font-size: 12px; padding: 40px 8px; }
  .kf-err { font-size: 12px; color: var(--fail-fg); background: var(--fail-bg); border-radius: 6px; padding: 8px; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; white-space: nowrap; }
  .pill-pass { background: var(--pass-bg); color: var(--pass-fg); }
  .pill-fail { background: var(--fail-bg); color: var(--fail-fg); }
  .matrix-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 12px; }
  .mx-col { border: 1px solid var(--border); border-radius: 10px; padding: 10px; background: #fcfdff; }
  .mx-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; font-size: 13px; min-height: 36px; gap: 6px; }
  .mx-shots { display: grid; grid-template-columns: repeat(3, 1fr); gap: 6px; }
  .mx-fig { margin: 0; }
  .mx-fig img { width: 100%; height: 110px; object-fit: cover; object-position: top; border-radius: 6px; border: 1px solid #cbd5e1; cursor: zoom-in; display: block; }
  .mx-fig figcaption { font-size: 10px; color: var(--muted); margin-top: 3px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .signoff-layout { display: grid; grid-template-columns: minmax(0, 1.5fr) minmax(280px, 1fr); gap: 18px; }
  @media (max-width: 860px) { .signoff-layout { grid-template-columns: 1fr; } }
  .chk-row { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; margin-bottom: 8px; cursor: pointer; background: #fff; }
  .chk-row input { margin-top: 3px; width: 16px; height: 16px; accent-color: var(--accent); }
  .chk-top { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; margin-bottom: 4px; }
  .sev { font-size: 11px; font-weight: 700; padding: 1px 6px; border-radius: 4px; }
  .sev-req { background: #fef3c7; color: #92400e; }
  .sev-adv { background: #e0f2fe; color: #075985; }
  .chk-route { font-size: 12px; color: var(--text); }
  .chk-target { font-size: 11px; color: var(--muted); margin-left: auto; }
  .chk-text { font-size: 13px; color: var(--text); }
  .chk-steps { margin: 4px 0 0 18px; padding: 0; font-size: 12px; color: var(--muted); }
  .empty-check { font-size: 13px; color: var(--pass-fg); background: var(--pass-bg); padding: 12px; border-radius: 8px; }
  .decision-box { border: 1px solid var(--border); border-radius: 10px; padding: 14px; background: #f8fafc; display: flex; flex-direction: column; gap: 10px; }
  .decision-box label { font-size: 12px; font-weight: 600; color: var(--muted); display: block; margin-bottom: 4px; }
  .decision-box input[type="text"], .decision-box textarea { width: 100%; border: 1px solid #cbd5e1; border-radius: 8px; padding: 8px 10px; font-size: 13px; font-family: inherit; background: #fff; color: var(--text); }
  .decision-actions { display: flex; gap: 8px; }
  .btn { flex: 1; border: 0; border-radius: 8px; padding: 10px 12px; font-size: 13px; font-weight: 700; cursor: pointer; }
  .btn-approve { background: #15803d; color: #fff; }
  .btn-reject { background: #b91c1c; color: #fff; }
  .decision-status { font-size: 12px; color: var(--muted); min-height: 18px; }
  .lb { position: fixed; inset: 0; background: rgba(15, 23, 42, 0.86); display: none; align-items: center; justify-content: center; flex-direction: column; z-index: 99; padding: 24px; }
  .lb.open { display: flex; }
  .lb img { max-width: 92vw; max-height: 82vh; border-radius: 10px; background: #fff; }
  .lb-cap { color: #f8fafc; margin-top: 10px; font-size: 13px; }
</style>
</head>
<body>
  <div class="wrap">
    <header class="hero">
      <div>
        <h1>${esc(meta.title)} · 人类签收单</h1>
        <div class="hero-sub">Run ID: <code>${esc(meta.primary.runId)}</code> · 防篡改指纹: <code title="${esc(meta.sealDigest)}">${esc(meta.sealDigestShort)}</code> · 生成时间: ${esc(meta.createdAt)}</div>
      </div>
      <div class="verdict-badge">${verdictText}</div>
    </header>

    ${blockReasonsHtml}

    <section class="kpi-row">
      <div class="kpi">
        <div class="kpi-label">主检逻辑与断言（${esc(meta.primary.provider)}）</div>
        <div class="kpi-val">${esc(meta.primary.passedCases)}/${esc(meta.primary.totalCases)} PASS</div>
        <div class="kpi-note">断言 ${esc(meta.primary.passedAssertions)}/${esc(meta.primary.totalAssertions)} · ${(meta.primary.totalMs / 1000).toFixed(2)}s</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">移动端 UX 审计</div>
        <div class="kpi-val">${esc(meta.primary.ux.avgScore ?? 'N/A')} 分 · ${esc(meta.primary.ux.totalErrors)} Err</div>
        <div class="kpi-note">Warning ${esc(meta.primary.ux.totalWarnings)} · 已审 ${esc(meta.primary.ux.audited)} 页</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">运行时 Console / 异常</div>
        <div class="kpi-val">${esc(meta.primary.telemetry.warnErrLogs)} 告警 · ${esc(meta.primary.telemetry.diagnosticsCount)} 异常</div>
        <div class="kpi-note">${meta.official ? `官方 IDE: ${esc(meta.official.telemetry.warnErrLogs)} 告警 · ${esc(meta.official.telemetry.diagnosticsCount)} 异常` : '未附加官方 IDE 运行'}</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">${meta.official ? '双引擎一致率（真微信 IDE）' : '真机剩余必测项'}</div>
        <div class="kpi-val">${meta.official ? `${esc(formatParityPct(meta.parity))} · ${esc(formatParityGrade(meta.parity))}` : `${esc(meta.checklist.filter((c) => c.severity === 'required').length)} 项必测`}</div>
        <div class="kpi-note">${meta.official ? `官方 ${esc(meta.official.passedCases)}/${esc(meta.official.totalCases)} PASS · ${(meta.official.totalMs / 1000).toFixed(2)}s${meta.parity?.visualGrade ? ` · 视觉 ${esc(meta.parity.visualGrade)}${typeof meta.parity?.avgPixelSimilarityPct === 'number' ? ` (raw ${esc(meta.parity.avgPixelSimilarityPct)}%${typeof meta.parity?.avgContentAaSimilarityPct === 'number' ? ` / AA ${esc(meta.parity.avgContentAaSimilarityPct)}%` : ''}${typeof meta.parity?.avgStructuralSsimPct === 'number' ? ` / SSIM ${esc(meta.parity.avgStructuralSsimPct)}%` : ''})` : ''}` : ''}` : `总交接项 ${esc(meta.checklist.length)} 项`}</div>
      </div>
    </section>

    <section class="panel">
      <div class="panel-head">
        <h2>关键画面墙（每场景仅 1 张终态帧 · 点击放大）</h2>
        ${hasOfficialToggle ? `<div class="global-tabs"><button type="button" class="kf-tab active" onclick="switchAllViews('primary', this)">全部看无头</button><button type="button" class="kf-tab" onclick="switchAllViews('official', this)">全部看真微信 IDE</button></div>` : `<span class="panel-sub">共 ${keyframes.length} 个核心场景</span>`}
      </div>
      <div class="kf-grid">${keyframeCardsHtml}</div>
    </section>

    ${matrixSectionHtml}

    <section class="panel">
      <div class="panel-head">
        <h2>人工 / 真机剩余核验与签收拍板</h2>
        <span class="panel-sub">机器已覆盖逻辑/布局/暗黑/大字/IDE 渲染，仅以下真机硬件项需人工抽检</span>
      </div>
      <div class="signoff-layout">
        <div>${checklistHtml}</div>
        <div class="decision-box">
          <div>
            <label for="reviewer-name">验收人</label>
            <input id="reviewer-name" type="text" placeholder="输入姓名或花名" />
          </div>
          <div>
            <label for="reviewer-note">签收备注 / 打回原因</label>
            <textarea id="reviewer-note" rows="4" placeholder="记录真机抽检结果或需修改点"></textarea>
          </div>
          <div class="decision-actions">
            <button type="button" class="btn btn-approve" onclick="exportDecision('APPROVED')">确认放行（导出签收 JSON）</button>
            <button type="button" class="btn btn-reject" onclick="exportDecision('REJECTED')">打回修改</button>
          </div>
          <div class="decision-status" id="decision-status"></div>
        </div>
      </div>
    </section>
  </div>

  <div class="lb" id="lb" onclick="this.classList.remove('open')">
    <img id="lb-img" src="" alt="" />
    <div class="lb-cap" id="lb-cap"></div>
  </div>

  <script>
    const SIGNOFF_META = ${clientMeta};
    const STORAGE_KEY = 'mp-signoff-draft:' + SIGNOFF_META.runId;

    function openZoom(src, cap) {
      document.getElementById('lb-img').src = src;
      document.getElementById('lb-cap').textContent = cap || '';
      document.getElementById('lb').classList.add('open');
    }
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') document.getElementById('lb').classList.remove('open');
    });

    function switchView(cardIdx, view, btn) {
      const card = document.querySelector('[data-card-idx="' + cardIdx + '"]');
      if (!card) return;
      card.querySelectorAll('.kf-img').forEach((img) => img.classList.toggle('active', img.dataset.view === view));
      card.querySelectorAll('.kf-tab').forEach((t) => t.classList.remove('active'));
      if (btn) btn.classList.add('active');
    }

    function switchAllViews(view, btn) {
      document.querySelectorAll('.global-tabs .kf-tab').forEach((t) => t.classList.remove('active'));
      if (btn) btn.classList.add('active');
      document.querySelectorAll('.kf-card').forEach((card) => {
        const hasTarget = card.querySelector('.kf-img[data-view="' + view + '"]');
        const effView = hasTarget ? view : 'primary';
        card.querySelectorAll('.kf-img').forEach((img) => img.classList.toggle('active', img.dataset.view === effView));
        const tabs = card.querySelectorAll('.kf-tab');
        if (tabs.length === 2) {
          tabs[0].classList.toggle('active', effView === 'primary');
          tabs[1].classList.toggle('active', effView === 'official');
        }
      });
    }

    function saveDraft() {
      try {
        const checked = {};
        document.querySelectorAll('input[data-check-id]').forEach((cb) => { checked[cb.dataset.checkId] = cb.checked; });
        localStorage.setItem(STORAGE_KEY, JSON.stringify({
          reviewer: document.getElementById('reviewer-name').value,
          note: document.getElementById('reviewer-note').value,
          checked
        }));
      } catch {}
    }

    (function restoreDraft() {
      try {
        const raw = localStorage.getItem(STORAGE_KEY);
        if (!raw) return;
        const d = JSON.parse(raw);
        if (d.reviewer) document.getElementById('reviewer-name').value = d.reviewer;
        if (d.note) document.getElementById('reviewer-note').value = d.note;
        document.querySelectorAll('input[data-check-id]').forEach((cb) => {
          if (d.checked && typeof d.checked[cb.dataset.checkId] === 'boolean') cb.checked = d.checked[cb.dataset.checkId];
        });
      } catch {}
    })();

    document.addEventListener('change', saveDraft);
    document.addEventListener('input', saveDraft);

    function exportDecision(decision) {
      const checked = {};
      document.querySelectorAll('input[data-check-id]').forEach((cb) => { checked[cb.dataset.checkId] = cb.checked; });
      const payload = {
        schemaVersion: 1,
        decision,
        decidedAt: new Date().toISOString(),
        reviewer: document.getElementById('reviewer-name').value.trim() || 'anonymous',
        note: document.getElementById('reviewer-note').value.trim(),
        runId: SIGNOFF_META.runId,
        officialRunId: SIGNOFF_META.officialRunId,
        sealDigest: SIGNOFF_META.sealDigest,
        sealVerified: SIGNOFF_META.sealVerified,
        checklist: checked
      };
      const blob = new Blob([JSON.stringify(payload, null, 2) + '\\n'], { type: 'application/json' });
      const a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'signoff-decision-' + SIGNOFF_META.runId.slice(0, 8) + '.json';
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 1000);
      document.getElementById('decision-status').textContent = '已导出签收记录（' + decision + '），可附入 PR 或发版单。';
    }
  </script>
</body>
</html>`;
}

export async function generateSignoffPack({
  runDir,
  officialRunDir = null,
  matrixDir = null,
  outDir = null,
  title = null
}) {
  if (!runDir || typeof runDir !== 'string') throw new Error('generateSignoffPack requires runDir');
  const absRunDir = path.resolve(runDir);
  const gate = await evaluateGate(absRunDir);
  const rawResults = await readJsonSafe(path.join(absRunDir, 'results.json'));
  const results = Array.isArray(rawResults) ? rawResults : [];
  const manifest = await readJsonSafe(path.join(absRunDir, 'manifest.json'));
  const aiSummary = await readJsonSafe(path.join(absRunDir, 'ai-summary.json'));
  const { sealDigest, sealVerified } = await verifyRunSeal(absRunDir, gate);
  const primaryArtifactSha = manifest?.artifactBefore?.sha256 || null;

  const blockReasons = [];
  if (!sealVerified) {
    blockReasons.push('PRIMARY_SEAL_INVALID: 主运行 seal.json 缺失、损坏或校验未通过');
  }
  for (const r of gate.reasons || []) {
    blockReasons.push(`PRIMARY_GATE: ${String(r)}`);
  }

  let officialInfo = null;
  let officialResults = [];
  let parityInfo = null;
  if (officialRunDir) {
    const absOff = path.resolve(officialRunDir);
    const offGate = await evaluateGate(absOff);
    const { sealVerified: offSealVerified } = await verifyRunSeal(absOff, offGate);
    const offManifest = await readJsonSafe(path.join(absOff, 'manifest.json'));
    const rawOffResults = await readJsonSafe(path.join(absOff, 'results.json'));
    officialResults = Array.isArray(rawOffResults) ? rawOffResults : [];
    const diffRes = await computeStructuredDiff(absRunDir, absOff).catch(() => null);
    const offArtifactSha = offManifest?.artifactBefore?.sha256 || null;
    const artifactMismatch = Boolean(primaryArtifactSha && offArtifactSha && primaryArtifactSha !== offArtifactSha);

    if (!offSealVerified) {
      blockReasons.push('OFFICIAL_SEAL_INVALID: 官方微信 IDE 运行 seal.json 缺失、损坏或校验未通过');
    }
    for (const r of offGate.reasons || []) {
      blockReasons.push(`OFFICIAL_GATE: ${String(r)}`);
    }
    if (artifactMismatch) {
      blockReasons.push('OFFICIAL_ARTIFACT_MISMATCH: 官方微信 IDE 运行与主运行对应的产物哈希不一致（可能混入了旧构建结果）');
    }

    const officialOk = Boolean(offGate.ok && offSealVerified && !artifactMismatch);
    officialInfo = {
      dir: absOff,
      ok: officialOk,
      sealVerified: offSealVerified,
      runId: offGate.summary?.runId || path.basename(absOff),
      provider: offGate.summary?.provider || 'official-ide',
      totalCases: Number(offGate.summary?.cases ?? officialResults.length) || 0,
      passedCases:
        Number(
          offGate.summary?.passedCases ??
            officialResults.filter((r) => r?.status === 'PASS' || r?.status === 'FLAKY').length
        ) || 0,
      totalMs: Number(offGate.summary?.timings?.totalMs) || 0,
      telemetry: summarizeConsoleAndDiagnostics(officialResults)
    };
    if (diffRes && offSealVerified && !artifactMismatch) {
      const sp = diffRes.parityScorecard?.screenshotParity || {};
      parityInfo = {
        status: diffRes.status,
        grade: diffRes.parityScorecard?.grade || null,
        logicGrade: diffRes.parityScorecard?.logicGrade || null,
        visualGrade: diffRes.parityScorecard?.visualGrade || null,
        visualMode: sp.visualMode || null,
        rawVisualParityPct: typeof diffRes.parityScorecard?.rawVisualParityPct === 'number' ? diffRes.parityScorecard.rawVisualParityPct : null,
        avgPixelSimilarityPct: typeof sp.avgPixelSimilarityPct === 'number' ? sp.avgPixelSimilarityPct : null,
        avgContentAaSimilarityPct: typeof sp.avgContentAaSimilarityPct === 'number' ? sp.avgContentAaSimilarityPct : null,
        avgStructuralSsimPct: typeof sp.avgStructuralSsimPct === 'number' ? sp.avgStructuralSsimPct : null,
        uxGrade: diffRes.parityScorecard?.uxGrade || null,
        parityWarnings: Array.isArray(diffRes.parityScorecard?.parityWarnings)
          ? diffRes.parityScorecard.parityWarnings
          : [],
        logicParityPct: typeof diffRes.parityScorecard?.logicParityPct === 'number' ? diffRes.parityScorecard.logicParityPct : null,
        speedupRatio: diffRes.summary?.speedupRatio ?? null
      };
    }
  }

  const officialByCase = new Map();
  for (const r of officialResults) {
    if (r && typeof r === 'object') {
      officialByCase.set(r.caseId || r.id, r);
    }
  }

  const keyframes = [];
  for (const r of results) {
    if (!r || typeof r !== 'object') continue;
    const cid = r.caseId || r.id || 'case';
    const primaryPath = pickHeroScreenshotPath(r);
    const primaryShot = primaryPath ? await readImageDataUri(absRunDir, primaryPath) : null;
    const offRec = officialByCase.get(cid);
    const offPath = offRec ? pickHeroScreenshotPath(offRec) : null;
    const officialShot = offPath && officialRunDir ? await readImageDataUri(path.resolve(officialRunDir), offPath) : null;
    keyframes.push({
      caseId: cid,
      title: r.title || cid,
      route: r.route || '',
      status: r.status || 'UNKNOWN',
      durationMs: Number(r.durationMs) || 0,
      uxScore: typeof r.uxAudit?.score === 'number' ? r.uxAudit.score : null,
      uxErrors: Number(r.uxAudit?.errorCount) || 0,
      errorMessage: r.errorMessage || null,
      primaryShot,
      officialShot
    });
  }

  let matrixInfo = null;
  const matrixRows = [];
  if (matrixDir) {
    const absMatrix = path.resolve(matrixDir);
    const ms = await readJsonSafe(path.join(absMatrix, 'matrix-summary.json'));
    if (!ms || !Array.isArray(ms.devices) || ms.devices.length === 0) {
      blockReasons.push(`MATRIX_INVALID: --matrix-dir (${path.basename(absMatrix)}) 缺少有效的 matrix-summary.json`);
      matrixInfo = {
        dir: absMatrix,
        ok: false,
        totalCells: 0,
        passedCells: 0,
        totalUxErrors: 0,
        deviceLabels: []
      };
    } else {
      let totalCells = 0;
      let passedCells = 0;
      let totalUxErrors = 0;
      let allDevicesVerifiedOk = Boolean(ms.ok);
      const deviceLabels = [];

      for (const dev of ms.devices) {
        const devLabel = String(dev?.device?.label || dev?.device?.id || 'device');
        const devId = String(dev?.device?.id || devLabel);
        deviceLabels.push(devId);

        const safeDevDir = dev?.dir ? await resolveContainedPath(absMatrix, dev.dir) : null;
        if (!safeDevDir) {
          allDevicesVerifiedOk = false;
          blockReasons.push(`MATRIX_PATH_ESCAPE: 机型 "${devId}" 的目录路径无效或越出 matrix 目录边界`);
          matrixRows.push({ id: devId, label: devLabel, gateOk: false, passed: 0, total: 0, shots: [] });
          continue;
        }

        const devGate = await evaluateGate(safeDevDir);
        const { sealVerified: devSealOk } = await verifyRunSeal(safeDevDir, devGate);
        const devManifest = await readJsonSafe(path.join(safeDevDir, 'manifest.json'));
        const devArtifactSha = devManifest?.artifactBefore?.sha256 || null;
        const devArtifactMismatch = Boolean(primaryArtifactSha && devArtifactSha && primaryArtifactSha !== devArtifactSha);
        const rawDevResults = await readJsonSafe(path.join(safeDevDir, 'results.json'));
        const devResults = Array.isArray(rawDevResults) ? rawDevResults : [];

        if (!devSealOk || !devGate.ok) {
          allDevicesVerifiedOk = false;
          blockReasons.push(
            `MATRIX_DEVICE_GATE_FAIL (${devId}): ${!devSealOk ? 'seal 校验失败' : (devGate.reasons || []).join('; ') || 'gate failed'}`
          );
        }
        if (devArtifactMismatch) {
          allDevicesVerifiedOk = false;
          blockReasons.push(`MATRIX_ARTIFACT_MISMATCH (${devId}): 机型矩阵产物哈希与主运行不一致`);
        }

        const shots = [];
        let devPassed = 0;
        for (const r of devResults) {
          if (!r || typeof r !== 'object') continue;
          totalCells += 1;
          if (r.status === 'PASS' || r.status === 'FLAKY') {
            passedCells += 1;
            devPassed += 1;
          }
          totalUxErrors += Number(r.uxAudit?.errorCount) || 0;
          const heroPath = pickHeroScreenshotPath(r);
          const img = heroPath ? await readImageDataUri(safeDevDir, heroPath) : null;
          shots.push({
            label: r.route ? String(r.route).replace(/^\/pages\//, '').replace(/\/index$/, '') : String(r.caseId || 'case'),
            uxScore: typeof r.uxAudit?.score === 'number' ? r.uxAudit.score : null,
            dataUri: img?.dataUri || null
          });
        }

        matrixRows.push({
          id: devId,
          label: devLabel,
          gateOk: Boolean(devGate.ok && devSealOk && !devArtifactMismatch),
          passed: devPassed,
          total: devResults.length,
          shots
        });
      }

      matrixInfo = {
        dir: absMatrix,
        ok: allDevicesVerifiedOk,
        totalCells,
        passedCells,
        totalUxErrors,
        deviceLabels
      };
    }
  }

  // Prefer sealed manifest.json handoffRequired over unsealed ai-summary.json so deleting/editing ai-summary.json cannot drop required items
  const sealedHandoff = Array.isArray(manifest?.handoff?.handoffRequired) ? manifest.handoff.handoffRequired : null;
  const fallbackHandoff = Array.isArray(aiSummary?.handoff?.handoffRequired) ? aiSummary.handoff.handoffRequired : [];
  const rawHandoff = sealedHandoff ?? fallbackHandoff;
  const checklist = rawHandoff
    .filter((item) => {
      if (officialInfo?.ok && item?.target === 'official-ide') return false;
      return true;
    })
    .map((item) => ({
      id: item?.id || `${item?.route || '/'}-${item?.category || 'manual'}`,
      route: item?.route || '/',
      category: item?.category || 'manual',
      severity: item?.severity === 'required' ? 'required' : 'advisory',
      target: item?.target || 'real-device',
      summary: Array.isArray(item?.reasons) && item.reasons.length > 0 ? item.reasons.join('；') : item?.category || '人工核验',
      steps: Array.isArray(item?.manualChecklist) ? item.manualChecklist.slice(0, 3) : []
    }))
    .sort((a, b) => (a.severity === 'required' ? 0 : 1) - (b.severity === 'required' ? 0 : 1));

  const failures = results
    .filter(
      (r) =>
        r &&
        typeof r === 'object' &&
        r.status !== 'PASS' &&
        r.status !== 'FLAKY' &&
        r.status !== 'EXPECTED_FAIL' &&
        r.status !== 'SKIPPED'
    )
    .map((r) => ({
      caseId: r.caseId || r.id,
      route: r.route || '',
      status: r.status,
      errorMessage: r.errorMessage || null
    }));

  const primarySummary = {
    dir: absRunDir,
    ok: Boolean(gate.ok && sealVerified),
    runId: gate.summary?.runId || path.basename(absRunDir),
    provider: gate.summary?.provider || 'browser-visual',
    totalCases: Number(gate.summary?.cases ?? results.length) || 0,
    passedCases:
      Number(gate.summary?.passedCases ?? results.filter((r) => r?.status === 'PASS' || r?.status === 'FLAKY').length) || 0,
    totalAssertions: Number(gate.summary?.assertions) || 0,
    passedAssertions: Number(gate.summary?.passedAssertions) || 0,
    totalMs: Number(gate.summary?.timings?.totalMs) || 0,
    ux: summarizeUx(results),
    telemetry: summarizeConsoleAndDiagnostics(results)
  };

  const readyForSignoff = Boolean(
    gate.ok &&
      sealVerified &&
      (!officialInfo || officialInfo.ok) &&
      (!matrixInfo || matrixInfo.ok) &&
      blockReasons.length === 0
  );

  const targetOutDir = path.resolve(outDir || path.join(absRunDir, 'signoff'));
  await fs.mkdir(targetOutDir, { recursive: true });
  const htmlFilename = 'signoff.html';
  const prFilename = 'signoff-pr.md';
  const metaFilename = 'signoff-meta.json';

  const meta = {
    schemaVersion: 1,
    title: title || `Miniapp Release Sign-Off (${primarySummary.runId.slice(0, 8)})`,
    createdAt: new Date().toISOString(),
    readyForSignoff,
    sealDigest,
    sealDigestShort: sealDigest.slice(0, 16),
    sealVerified,
    gateReasons: gate.reasons || [],
    blockReasons,
    primary: primarySummary,
    official: officialInfo,
    parity: parityInfo,
    matrix: matrixInfo,
    failures,
    checklist,
    htmlFilename
  };

  const html = renderSignoffHtml({ meta, keyframes, matrixRows });
  const prMd = buildSignoffPrMarkdown(meta);

  const htmlPath = path.join(targetOutDir, htmlFilename);
  const prMarkdownPath = path.join(targetOutDir, prFilename);
  const metaPath = path.join(targetOutDir, metaFilename);

  await Promise.all([
    fs.writeFile(htmlPath, html, 'utf8'),
    fs.writeFile(prMarkdownPath, prMd, 'utf8'),
    fs.writeFile(metaPath, stableJson(meta), 'utf8')
  ]);

  const htmlStat = await fs.stat(htmlPath);
  return {
    ok: readyForSignoff,
    outDir: targetOutDir,
    htmlPath,
    htmlBytes: htmlStat.size,
    prMarkdownPath,
    metaPath,
    summary: {
      readyForSignoff,
      sealVerified,
      sealDigestShort: meta.sealDigestShort,
      blockReasonsCount: blockReasons.length,
      primaryPassed: `${primarySummary.passedCases}/${primarySummary.totalCases}`,
      officialPassed: officialInfo ? `${officialInfo.passedCases}/${officialInfo.totalCases}` : null,
      matrixPassed: matrixInfo ? `${matrixInfo.passedCells}/${matrixInfo.totalCells}` : null,
      checklistRequired: checklist.filter((c) => c.severity === 'required').length,
      checklistTotal: checklist.length
    }
  };
}
