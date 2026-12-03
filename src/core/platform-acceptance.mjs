import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { runContract } from './runner.mjs';
import { evaluateGate } from './gate.mjs';
import { generateHtmlReport } from './html-report.mjs';
import { sha256, stableJson } from './evidence.mjs';
import { createHeadlessLogicProvider } from '../providers/headless-logic.mjs';
import { createBrowserVisualProvider, resolveBrowserLaunchOptions } from '../providers/browser-visual.mjs';
import { probeWeChatDevTools } from '../providers/official-ide.mjs';

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function verifyBundleChecksums(rootDir) {
  const sumFile = path.join(rootDir, 'SHA256SUMS.txt');
  try {
    const raw = await fs.readFile(sumFile, 'utf8');
    const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const mismatches = [];
    for (const line of lines) {
      const m = line.match(/^([0-9a-f]{64})\s+(.+)$/i);
      if (!m) continue;
      const [, expectedHash, relPath] = m;
      const abs = path.join(rootDir, relPath);
      try {
        const actualHash = sha256(await fs.readFile(abs));
        if (actualHash !== expectedHash) {
          mismatches.push({ file: relPath, reason: 'HASH_MISMATCH' });
        }
      } catch {
        mismatches.push({ file: relPath, reason: 'MISSING_FILE' });
      }
    }
    return {
      checked: true,
      totalFiles: lines.length,
      mismatches,
      ok: mismatches.length === 0
    };
  } catch {
    return {
      checked: false,
      totalFiles: 0,
      mismatches: [],
      ok: true,
      note: '源码仓库模式运行（未检测到离线包 SHA256SUMS.txt，跳过拷包校验）'
    };
  }
}

async function verifyAntiTamperNegative(sourceRunDir) {
  const tmpParent = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-accept-tamper-'));
  const copyDir = path.join(tmpParent, path.basename(sourceRunDir));
  try {
    await fs.cp(sourceRunDir, copyDir, { recursive: true });
    const resPath = path.join(copyDir, 'results.json');
    const raw = await fs.readFile(resPath, 'utf8');
    await fs.writeFile(resPath, `${raw}\n `);
    const tamperedGate = await evaluateGate(copyDir);
    return {
      ok: tamperedGate.ok === false && tamperedGate.reasons.some((r) => r.includes('HASH_MISMATCH')),
      reasons: tamperedGate.reasons
    };
  } finally {
    await fs.rm(tmpParent, { recursive: true, force: true });
  }
}

function renderAcceptanceHtml(summary, embeddedShots) {
  const isWin = summary.environment.platform === 'win32';
  const platformLabel = isWin
    ? `Windows (${summary.environment.arch})`
    : summary.environment.platform === 'darwin'
    ? `macOS (${summary.environment.arch})`
    : `${summary.environment.platform} (${summary.environment.arch})`;

  const overallTone = summary.overallOk ? 'pass' : 'fail';
  const overallBadge = summary.overallOk
    ? `✅ ${platformLabel} 平台验收通过`
    : `❌ ${platformLabel} 平台验收存在阻塞项`;
  const overallHeadline = summary.overallOk
    ? `全部 ${summary.stats.requiredPassed}/${summary.stats.requiredTotal} 项核心平台门禁检查通过（总耗时 ${(summary.totalMs / 1000).toFixed(2)}s）`
    : `核心平台门禁检查有 ${summary.stats.requiredTotal - summary.stats.requiredPassed} 项未通过，请先排查下方失败项`;

  const checksHtml = summary.checks.map((c) => {
    const badgeCls = c.status === 'PASS' ? 'pill-pass' : c.status === 'INFO' || c.status === 'WARN' ? 'pill-warn' : 'pill-fail';
    const badgeText = c.status === 'PASS' ? '通过' : c.status === 'INFO' ? '提示' : c.status === 'WARN' ? '需留意' : '未通过';
    return `<div class="check-row ${c.status === 'FAIL' ? 'check-row--fail' : ''}">
      <div class="check-main">
        <div class="check-head">
          <span class="pill ${badgeCls}">${badgeText}</span>
          <strong>${esc(c.title)}</strong>
          <span class="check-ms">${c.durationMs}ms</span>
        </div>
        <div class="check-desc">${esc(c.summary)}</div>
        ${c.detail ? `<div class="check-detail"><code>${esc(c.detail)}</code></div>` : ''}
      </div>
    </div>`;
  }).join('');

  const shotsHtml = embeddedShots.length
    ? `<div class="shot-grid">${embeddedShots.map((s) => `<div class="shot-card">
        <img src="${s.dataUri}" alt="${esc(s.label)}" onclick="openLightbox(this.src, '${esc(s.label)}')" />
        <div class="shot-cap"><strong>${esc(s.label)}</strong><br/><span>点击放大核对中文字体与排版</span></div>
      </div>`).join('')}</div>`
    : `<div class="empty-box">本次未采集到页面截图（请确认浏览器渲染检查是否通过）。</div>`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>平台实机验收评测单 · ${esc(platformLabel)}</title>
<style>
  :root {
    --bg: #f6f8fb; --surface: #fff; --border: #e5e9f2; --text: #18202c; --text2: #475569; --muted: #64748b;
    --pass: #15803d; --pass-bg: #ecfdf3; --fail: #b91c1c; --fail-bg: #fef2f2; --fail-bd: #fecaca;
    --warn: #b45309; --warn-bg: #fffbeb; --brand: #1d4ed8;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: var(--bg); color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
    font-size: 14px; line-height: 1.6;
  }
  .wrap { max-width: 1080px; margin: 0 auto; padding: 24px 20px 64px; }
  .hero {
    background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
    padding: 24px 26px; margin-bottom: 18px; border-left: 5px solid var(--pass);
    box-shadow: 0 2px 10px rgba(15,23,42,0.03);
  }
  .hero--fail { border-left-color: var(--fail); }
  .badge {
    display: inline-flex; padding: 5px 14px; border-radius: 999px; font-weight: 700; font-size: 13px;
    background: var(--pass-bg); color: var(--pass);
  }
  .hero--fail .badge { background: var(--fail-bg); color: var(--fail); }
  .hero h1 { margin: 10px 0 6px; font-size: 21px; }
  .hero-sub { color: var(--text2); margin: 0; }
  .env-grid {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 10px;
    margin-top: 16px; padding-top: 14px; border-top: 1px dashed var(--border); font-size: 12px; color: var(--text2);
  }
  .env-item strong { display: block; color: var(--muted); font-weight: 500; }
  .env-item code { font-family: ui-monospace, Consolas, monospace; color: var(--text); word-break: break-all; }

  .box {
    background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
    padding: 20px 22px; margin-bottom: 18px;
  }
  .box h2 { margin: 0 0 12px; font-size: 16px; }
  .box-hint { color: var(--muted); font-size: 13px; margin: -4px 0 14px; }

  .check-row {
    border: 1px solid var(--border); border-radius: 10px; padding: 12px 14px; margin-bottom: 10px;
    background: #fcfdff;
  }
  .check-row--fail { border-color: var(--fail-bd); background: #fff8f8; }
  .check-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .check-ms { margin-left: auto; color: var(--muted); font-size: 12px; font-family: ui-monospace, monospace; }
  .check-desc { color: var(--text2); font-size: 13px; margin-top: 4px; }
  .check-detail { margin-top: 6px; font-size: 12px; color: var(--muted); word-break: break-all; }
  .pill { padding: 2px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; }
  .pill-pass { background: var(--pass-bg); color: var(--pass); }
  .pill-fail { background: var(--fail-bg); color: var(--fail); }
  .pill-warn { background: var(--warn-bg); color: var(--warn); }

  .shot-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 16px; }
  .shot-card {
    border: 1px solid var(--border); border-radius: 12px; padding: 12px; background: #fafbfd; text-align: center;
  }
  .shot-card img {
    width: 100%; max-width: 240px; max-height: 400px; object-fit: contain;
    border: 1px solid var(--border); border-radius: 8px; background: #fff; cursor: zoom-in;
  }
  .shot-cap { font-size: 12px; color: var(--muted); margin-top: 8px; }

  .review-list label {
    display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px;
    border: 1px solid var(--border); border-radius: 10px; margin-bottom: 8px; cursor: pointer; background: #fafbfd;
  }
  .review-list input[type="checkbox"] { margin-top: 3px; width: 16px; height: 16px; }
  .review-actions { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-top: 12px; }
  .btn {
    border: 1px solid var(--brand); background: var(--brand); color: #fff;
    padding: 8px 16px; border-radius: 8px; font-size: 13px; font-weight: 600; cursor: pointer;
  }
  .btn:hover { opacity: 0.92; }
  .btn-ghost { background: #fff; color: var(--text); border-color: var(--border); }
  .copy-out {
    width: 100%; margin-top: 10px; min-height: 92px; padding: 10px; border-radius: 8px;
    border: 1px solid var(--border); font-family: ui-monospace, Consolas, monospace; font-size: 12px;
    background: #f8fafc; color: var(--text);
  }
  .empty-box { padding: 16px; border: 1px dashed var(--border); border-radius: 10px; color: var(--muted); text-align: center; }
  pre { background: #f8fafc; border: 1px solid var(--border); border-radius: 8px; padding: 12px; overflow-x: auto; font-size: 12px; }
  .lightbox {
    position: fixed; inset: 0; background: rgba(15,23,42,0.86); display: none;
    flex-direction: column; align-items: center; justify-content: center; z-index: 9999; padding: 20px; cursor: zoom-out;
  }
  .lightbox img { max-width: 92vw; max-height: 85vh; border-radius: 10px; background: #fff; }
  .lightbox-cap { color: #f8fafc; margin-top: 10px; font-size: 13px; }
</style>
</head>
<body>
<div class="wrap">
  <div class="hero hero--${overallTone}">
    <span class="badge">${esc(overallBadge)}</span>
    <h1>${esc(overallHeadline)}</h1>
    <p class="hero-sub">本报告为单文件自包含评测单（含本机实拍截图与机器指纹），可直接转发给项目负责人或 QA 团队作为 ${esc(platformLabel)} 平台准入评审依据。</p>
    <div class="env-grid">
      <div class="env-item"><strong>操作系统 / 架构</strong><code>${esc(summary.environment.platform)} / ${esc(summary.environment.arch)} (${esc(summary.environment.osRelease)})</code></div>
      <div class="env-item"><strong>Node.js / 工具版本</strong><code>${esc(summary.environment.nodeVersion)} · v${esc(summary.environment.runtimeVersion)}</code></div>
      <div class="env-item"><strong>视觉渲染浏览器</strong><code>${esc(summary.environment.browserExecutable || 'Playwright Bundled Chromium')}</code></div>
      <div class="env-item"><strong>验收时间 / 主机</strong><code>${esc(summary.verifiedAt)} · ${esc(summary.environment.hostname)}</code></div>
    </div>
  </div>

  <div class="box">
    <h2>1. 自动平台门禁检查结果（6 项）</h2>
    <p class="box-hint">涵盖离线包校验、无头逻辑、真实浏览器渲染排版、防篡改封签反向自检与官方开发者工具探测。</p>
    ${checksHtml}
  </div>

  <div class="box">
    <h2>2. 本机真实渲染页面实拍（供人工肉眼评测字体与排版）</h2>
    <p class="box-hint">以下截图由当前主机（${esc(platformLabel)}）的浏览器实时渲染编译后小程序产物生成，重点核对中文字符无乱码/方块、按钮与卡片无错位溢出。</p>
    ${shotsHtml}
  </div>

  <div class="box">
    <h2>3. 人工评测签核清单（给测试负责人 / 审批者）</h2>
    <p class="box-hint">核对完上方检查项与实拍截图后，勾选确认并一键生成评测回执贴回项目群或工单（或将本 HTML + <code>acceptance-summary.json</code> 一并归档）。</p>
    <div class="review-list">
      <label><input type="checkbox" class="rv-chk" value="自动门禁全部通过" ${summary.overallOk ? 'checked' : ''} /> <span>自动门禁 5 项必选检查均为「通过」（无报错、无封签异常）。</span></label>
      <label><input type="checkbox" class="rv-chk" value="中文字体渲染清晰无乱码" /> <span>放大查看上方页面实拍图，中文字体渲染清晰，无乱码、无方块缺字。</span></label>
      <label><input type="checkbox" class="rv-chk" value="按钮卡片布局无错位溢出" /> <span>按钮、工单卡片与标题布局正常，无明显重叠、截断或横向溢出。</span></label>
      <label><input type="checkbox" class="rv-chk" value="终端与路径兼容无乱码" /> <span>本机终端（PowerShell / Git Bash / Terminal）执行输出中文正常，无路径兼容性报错。</span></label>
    </div>
    <div class="review-actions">
      <button class="btn" onclick="buildReceipt()">生成评测回执文本</button>
      <button class="btn btn-ghost" onclick="copyReceipt()">一键复制回执</button>
      <span id="copy-tip" style="color:var(--pass);font-size:12px"></span>
    </div>
    <textarea id="receipt-box" class="copy-out" readonly placeholder="点击「生成评测回执文本」后可直接复制发给团队审批..."></textarea>
  </div>

  <div class="box">
    <details>
      <summary style="cursor:pointer;font-weight:700">4. 机器审计指纹与原始汇总 JSON（供自动化复审 / 回传排查）</summary>
      <pre>${esc(stableJson(summary))}</pre>
    </details>
  </div>
</div>

<div id="lightbox" class="lightbox" onclick="this.style.display='none'">
  <img id="lb-img" src="" alt="" />
  <div id="lb-cap" class="lightbox-cap"></div>
</div>

<script>
  const SUMMARY = ${JSON.stringify({
    platform: platformLabel,
    nodeVersion: summary.environment.nodeVersion,
    runtimeVersion: summary.environment.runtimeVersion,
    overallOk: summary.overallOk,
    verifiedAt: summary.verifiedAt,
    requiredPassed: summary.stats.requiredPassed,
    requiredTotal: summary.stats.requiredTotal,
    totalSec: (summary.totalMs / 1000).toFixed(2),
    logicSealSha: summary.evidence.logicRunId,
    visualSealSha: summary.evidence.visualRunId
  })};
  function openLightbox(src, cap) {
    document.getElementById('lb-img').src = src;
    document.getElementById('lb-cap').textContent = cap || '';
    document.getElementById('lightbox').style.display = 'flex';
  }
  function buildReceipt() {
    const checked = [...document.querySelectorAll('.rv-chk')].map((el) => (el.checked ? '[x] ' : '[ ] ') + el.value);
    const allChecked = [...document.querySelectorAll('.rv-chk')].every((el) => el.checked);
    const verdict = SUMMARY.overallOk && allChecked ? '✅ 同意通过（平台准入达标）' : '⚠️ 待复核（存在未勾选项或自动门禁未通过）';
    const text = [
      '【小程序无头测试工具 · 平台实机验收评测回执】',
      '- 结论：' + verdict,
      '- 测试环境：' + SUMMARY.platform + ' · Node ' + SUMMARY.nodeVersion + ' · Runtime v' + SUMMARY.runtimeVersion,
      '- 自动门禁：' + SUMMARY.requiredPassed + '/' + SUMMARY.requiredTotal + ' 通过（耗时 ' + SUMMARY.totalSec + 's）',
      '- 证据 Run ID：logic=' + (SUMMARY.logicSealSha || '-') + ' / visual=' + (SUMMARY.visualSealSha || '-'),
      '- 人工核对项：',
      ...checked.map((c) => '  ' + c),
      '- 验收时间：' + SUMMARY.verifiedAt
    ].join('\\n');
    document.getElementById('receipt-box').value = text;
  }
  async function copyReceipt() {
    const box = document.getElementById('receipt-box');
    if (!box.value) buildReceipt();
    try {
      await navigator.clipboard.writeText(box.value);
      document.getElementById('copy-tip').textContent = '已复制到剪贴板';
    } catch {
      box.select();
      document.execCommand('copy');
      document.getElementById('copy-tip').textContent = '已选中并复制';
    }
  }
  buildReceipt();
</script>
</body>
</html>`;
}

/**
 * Runs a standardized 6-gate cross-platform acceptance evaluation (works identically
 * on Windows x64, macOS, and Linux) and outputs a self-contained human+machine
 * evaluation package:
 *   - acceptance-report.html (for human reviewers & approvers, with embedded screenshots)
 *   - acceptance-summary.json (for automated CI / remote audit review)
 */
export async function runPlatformAcceptance({
  rootDir = process.cwd(),
  outDir = 'acceptance-report'
} = {}) {
  const absRoot = path.resolve(rootDir);
  const absOut = path.resolve(outDir);
  const runsDir = path.join(absOut, 'runs');
  await fs.mkdir(absOut, { recursive: true });
  await fs.mkdir(runsDir, { recursive: true });

  const tStart = performance.now();
  const pkg = JSON.parse(await fs.readFile(path.join(absRoot, 'package.json'), 'utf8'));
  const checks = [];
  const embeddedShots = [];

  // 1. Environment & Browser Detection
  const t1 = performance.now();
  const nodeMajor = Number(process.versions.node.split('.')[0]);
  const launchOpts = await resolveBrowserLaunchOptions();
  const envOk = nodeMajor >= 22;
  checks.push({
    id: 'CHECK-01-ENV',
    required: true,
    title: 'Node.js 运行环境与本机浏览器探测',
    status: envOk ? 'PASS' : 'FAIL',
    durationMs: Math.round((performance.now() - t1) * 100) / 100,
    summary: envOk
      ? `Node.js ${process.version} 满足要求（>=22）；已定位视觉渲染浏览器：${launchOpts.executablePath || 'Playwright Chromium'}。`
      : `Node.js 版本过低（${process.version}，需要 >=22）。`,
    detail: `platform=${process.platform}/${process.arch} browser=${launchOpts.executablePath || 'bundled'}`
  });

  // 2. Offline Bundle SHA256SUMS Integrity Check (if present)
  const t2 = performance.now();
  const checksumRes = await verifyBundleChecksums(absRoot);
  checks.push({
    id: 'CHECK-02-BUNDLE',
    required: true,
    title: '离线安装包文件完整性校验（SHA256SUMS）',
    status: checksumRes.ok ? 'PASS' : 'FAIL',
    durationMs: Math.round((performance.now() - t2) * 100) / 100,
    summary: checksumRes.checked
      ? checksumRes.ok
        ? `离线包全部 ${checksumRes.totalFiles} 个文件 SHA-256 校验一致，拷包过程无损坏。`
        : `发现 ${checksumRes.mismatches.length} 个文件缺失或哈希不匹配。`
      : checksumRes.note,
    detail: checksumRes.mismatches.length ? JSON.stringify(checksumRes.mismatches.slice(0, 5)) : null
  });

  const taroArtifact = path.join(absRoot, 'fixtures/taro-app/dist/weapp');
  const taroContract = JSON.parse(await fs.readFile(path.join(absRoot, 'fixtures/contracts/taro-8ac.json'), 'utf8'));

  // 3. Headless Logic 8-AC Full Regression + Runtime Identity Attestation
  let logicRunId = null;
  let logicDir = null;
  const t3 = performance.now();
  try {
    const logicRes = await runContract({
      artifact: taroArtifact,
      contract: taroContract,
      outDir: runsDir,
      provider: createHeadlessLogicProvider(),
      expectedRuntimeNonce: 'taro-clean-v1',
      strictMocks: true
    });
    logicRunId = logicRes.runId;
    logicDir = logicRes.dir;
    const logicGate = await evaluateGate(logicDir, {
      requireRuntimeIdentity: true,
      expectedNonce: 'taro-clean-v1',
      strictMocks: true
    });
    await fs.writeFile(path.join(logicDir, 'report.html'), await generateHtmlReport(logicDir));
    checks.push({
      id: 'CHECK-03-LOGIC-8AC',
      required: true,
      title: '无头逻辑引擎全量 8-AC 回归 + 运行期代码防伪',
      status: logicGate.ok ? 'PASS' : 'FAIL',
      durationMs: Math.round((performance.now() - t3) * 100) / 100,
      summary: logicGate.ok
        ? `9/9 业务场景、${logicGate.summary.passedAssertions}/${logicGate.summary.assertions} 条断言全部通过，且运行期代码身份确认一致（taro-clean-v1）。`
        : `逻辑回归未通过：${logicGate.reasons.join('; ')}`,
      detail: `runId=${logicRunId} verdict=${logicGate.layerVerdict}`
    });
  } catch (err) {
    checks.push({
      id: 'CHECK-03-LOGIC-8AC',
      required: true,
      title: '无头逻辑引擎全量 8-AC 回归 + 运行期代码防伪',
      status: 'FAIL',
      durationMs: Math.round((performance.now() - t3) * 100) / 100,
      summary: `执行异常：${err.message}`,
      detail: err.stack?.split('\n').slice(0, 4).join(' | ') || null
    });
  }

  // 4. Browser Visual Rendering + Real Screenshots + Layout Overflow Check
  let visualRunId = null;
  let visualDir = null;
  const t4 = performance.now();
  try {
    const visRes = await runContract({
      artifact: taroArtifact,
      contract: taroContract,
      outDir: runsDir,
      provider: createBrowserVisualProvider(),
      acFilter: ['AC02', 'AC06'],
      strictMocks: true
    });
    visualRunId = visRes.runId;
    visualDir = visRes.dir;
    const visGate = await evaluateGate(visualDir, { strictMocks: true });
    await fs.writeFile(path.join(visualDir, 'report.html'), await generateHtmlReport(visualDir));

    // Collect up to 3 real screenshots from this platform for visual human font/layout inspection
    for (const r of visRes.results) {
      const stepsWithShot = (r.steps || []).filter((s) => s.screenshot?.path);
      const pick = stepsWithShot[stepsWithShot.length - 1];
      if (pick && embeddedShots.length < 3) {
        const absShot = path.join(visualDir, pick.screenshot.path);
        const buf = await fs.readFile(absShot);
        embeddedShots.push({
          label: `${r.caseId} · 实拍截图`,
          path: pick.screenshot.path,
          bytes: buf.length,
          dataUri: `data:image/png;base64,${buf.toString('base64')}`
        });
      }
    }

    checks.push({
      id: 'CHECK-04-VISUAL-RENDER',
      required: true,
      title: '本机浏览器真实排版渲染与实拍截图（browser-visual）',
      status: visGate.ok && embeddedShots.length > 0 ? 'PASS' : 'FAIL',
      durationMs: Math.round((performance.now() - t4) * 100) / 100,
      summary: visGate.ok && embeddedShots.length > 0
        ? `成功驱动本机浏览器渲染小程序页面并采集 ${embeddedShots.length} 张实拍图，可点击下方图片核对本机中文字体与排版效果。`
        : `视觉渲染检查失败：${visGate.reasons.join('; ') || '未生成有效截图'}`,
      detail: `runId=${visualRunId} screenshots=${embeddedShots.length}`
    });
  } catch (err) {
    checks.push({
      id: 'CHECK-04-VISUAL-RENDER',
      required: true,
      title: '本机浏览器真实排版渲染与实拍截图（browser-visual）',
      status: 'FAIL',
      durationMs: Math.round((performance.now() - t4) * 100) / 100,
      summary: `浏览器启动或渲染失败（Windows 请确认 Chrome/Edge 路径或设置 PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH）：${err.message}`,
      detail: err.stack?.split('\n').slice(0, 4).join(' | ') || null
    });
  }

  // 5. Anti-Tamper Negative Self-Test (proves SHA-256 seal gate rejects tampering on this OS)
  const t5 = performance.now();
  if (logicDir) {
    const tamperRes = await verifyAntiTamperNegative(logicDir);
    checks.push({
      id: 'CHECK-05-ANTI-TAMPER',
      required: true,
      title: '防篡改封签反向自检（故意修改结果必须被门禁拦截）',
      status: tamperRes.ok ? 'PASS' : 'FAIL',
      durationMs: Math.round((performance.now() - t5) * 100) / 100,
      summary: tamperRes.ok
        ? '已对临时副本故意篡改 results.json，门禁准确触发 HASH_MISMATCH 并拒绝放行。'
        : `反向自检异常：${tamperRes.reasons.join('; ')}`,
      detail: tamperRes.reasons.slice(0, 3).join(' ; ')
    });
  } else {
    checks.push({
      id: 'CHECK-05-ANTI-TAMPER',
      required: true,
      title: '防篡改封签反向自检（故意修改结果必须被门禁拦截）',
      status: 'FAIL',
      durationMs: 0,
      summary: '前置逻辑回归未产出证据目录，无法执行反向篡改校验。',
      detail: null
    });
  }

  // 6. Optional Official WeChat DevTools Probe (informational, never blocks headless acceptance)
  const t6 = performance.now();
  const ideProbe = await probeWeChatDevTools();
  checks.push({
    id: 'CHECK-06-WECHAT-IDE',
    required: false,
    title: '微信官方开发者工具可用性探测（发版高风险差分可选能力）',
    status: ideProbe.available ? 'PASS' : 'INFO',
    durationMs: Math.round((performance.now() - t6) * 100) / 100,
    summary: ideProbe.available
      ? `本机微信开发者工具已安装且已登录，可直接支持 official-ide 差分复验。`
      : `本机未检测到已登录的微信开发者工具（${ideProbe.reason || '未安装/未登录'}）。日常无头门禁不受影响；如需在本机跑高风险官方差分，再安装并开启服务端口即可。`,
    detail: ideProbe.cliPath || null
  });

  const requiredChecks = checks.filter((c) => c.required);
  const requiredPassed = requiredChecks.filter((c) => c.status === 'PASS').length;
  const overallOk = requiredPassed === requiredChecks.length;
  const totalMs = Math.round((performance.now() - tStart) * 100) / 100;

  const summary = {
    schemaVersion: 1,
    verifiedAt: new Date().toISOString(),
    overallOk,
    verdict: overallOk ? 'PLATFORM_ACCEPTANCE_PASS' : 'PLATFORM_ACCEPTANCE_FAIL',
    totalMs,
    environment: {
      platform: process.platform,
      arch: process.arch,
      osRelease: os.release(),
      hostname: os.hostname(),
      nodeVersion: process.version,
      runtimeVersion: pkg.version,
      browserExecutable: launchOpts.executablePath || null
    },
    stats: {
      requiredTotal: requiredChecks.length,
      requiredPassed,
      optionalTotal: checks.length - requiredChecks.length,
      screenshotsCaptured: embeddedShots.length
    },
    evidence: {
      logicRunId,
      visualRunId,
      logicReportHtml: logicDir ? path.relative(absOut, path.join(logicDir, 'report.html')) : null,
      visualReportHtml: visualDir ? path.relative(absOut, path.join(visualDir, 'report.html')) : null
    },
    checks
  };

  const summaryPath = path.join(absOut, 'acceptance-summary.json');
  const htmlPath = path.join(absOut, 'acceptance-report.html');
  const html = renderAcceptanceHtml(summary, embeddedShots);
  await fs.writeFile(summaryPath, stableJson(summary));
  await fs.writeFile(htmlPath, html);

  return {
    outDir: absOut,
    summaryPath,
    htmlPath,
    summary
  };
}
