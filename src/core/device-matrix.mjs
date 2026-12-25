import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveDeviceProfile } from './devices.mjs';
import { createBrowserVisualProvider } from '../providers/browser-visual.mjs';
import { runContract } from './runner.mjs';
import { runProgrammaticTests } from './test-runner.mjs';
import { evaluateGate } from './gate.mjs';
import { stableJson } from './evidence.mjs';

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function readBase64Png(absPath) {
  try {
    const buf = await fs.readFile(absPath);
    return `data:image/png;base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

/**
 * Generates a standalone offline HTML side-by-side multi-device comparison report
 * (iPhone SE vs iPhone 15 Pro vs Android 360 vs Dark Mode vs Large Font).
 */
export async function generateDeviceMatrixHtml(matrixDir, matrixSummary) {
  const caseIds = [];
  const seen = new Set();
  for (const devRun of matrixSummary.devices) {
    for (const c of devRun.cases) {
      if (!seen.has(c.caseId)) {
        seen.add(c.caseId);
        caseIds.push(c.caseId);
      }
    }
  }

  const rowsHtml = [];
  for (const caseId of caseIds) {
    const cells = [];
    for (const devRun of matrixSummary.devices) {
      const c = devRun.cases.find((x) => x.caseId === caseId);
      if (!c) {
        cells.push('<td class="cell-empty">未执行</td>');
        continue;
      }
      const shotAbs = c.heroScreenshot
        ? path.isAbsolute(c.heroScreenshot)
          ? c.heroScreenshot
          : path.join(devRun.dir, c.heroScreenshot)
        : null;
      const shotUri = shotAbs ? await readBase64Png(shotAbs) : null;
      const cls = c.status === 'PASS' ? 'pill-pass' : c.status === 'FLAKY' ? 'pill-warn' : 'pill-fail';
      const uxBadge =
        c.uxScore !== null && c.uxScore !== undefined
          ? `<span class="pill ${c.uxScore >= 85 ? 'pill-pass' : c.uxScore >= 65 ? 'pill-warn' : 'pill-fail'}" title="UX Errors: ${c.uxErrors ?? 0}, Warnings: ${c.uxWarnings ?? 0}">UX ${c.uxScore}</span>`
          : '<span class="pill pill-muted">UX N/A</span>';
      cells.push(`<td class="dev-cell">
        <div class="cell-head">
          <span class="pill ${cls}">${esc(c.status)}</span>
          ${uxBadge}
          <span class="cell-ms">${c.durationMs}ms</span>
        </div>
        ${shotUri ? `<img class="cell-shot" src="${shotUri}" alt="${esc(caseId)} @ ${esc(devRun.device.label)}" onclick="openZoom(this.src, '${esc(caseId)} · ${esc(devRun.device.label)}')" />` : '<div class="no-shot">无截图</div>'}
        ${c.errorMessage ? `<div class="cell-err">${esc(c.errorMessage.slice(0, 140))}</div>` : ''}
      </td>`);
    }
    rowsHtml.push(`<tr><td class="case-col"><strong>${esc(caseId)}</strong></td>${cells.join('')}</tr>`);
  }

  const headerCells = matrixSummary.devices
    .map(
      (d) =>
        `<th>
          <div class="th-name">${esc(d.device.label)}</div>
          <div class="th-meta">${d.device.viewport.width}×${d.device.viewport.height} · ${d.device.colorScheme} · ${d.device.fontSizeSetting}px</div>
          <div class="th-stat">通过 ${d.passedCases}/${d.totalCases} · ${d.gateOk ? '✅ PASS' : '❌ FAIL'}</div>
        </th>`
    )
    .join('');

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>多机型响应式视觉矩阵对比报告 · ${esc(matrixSummary.matrixId)}</title>
<style>
  body { margin: 0; background: #f6f8fb; color: #0f172a; font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif; font-size: 13px; }
  .wrap { max-width: 1440px; margin: 0 auto; padding: 24px 20px 60px; }
  .hero { background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; padding: 20px 24px; margin-bottom: 18px; border-left: 5px solid ${matrixSummary.ok ? '#15803d' : '#b91c1c'}; }
  .hero h1 { margin: 0 0 6px; font-size: 20px; }
  .hero-sub { color: #64748b; font-size: 13px; }
  .tbl-wrap { overflow-x: auto; background: #fff; border: 1px solid #e2e8f0; border-radius: 14px; }
  table { width: 100%; border-collapse: collapse; }
  th, td { border: 1px solid #e2e8f0; padding: 12px; vertical-align: top; }
  th { background: #f8fafc; text-align: left; min-width: 220px; }
  .case-col { width: 170px; background: #fcfdff; font-size: 13px; }
  .th-name { font-weight: 700; font-size: 14px; }
  .th-meta { color: #64748b; font-size: 11px; margin-top: 2px; }
  .th-stat { margin-top: 6px; font-size: 12px; font-weight: 600; }
  .cell-head { display: flex; align-items: center; gap: 6px; margin-bottom: 8px; }
  .cell-ms { margin-left: auto; color: #64748b; font-size: 11px; }
  .cell-shot { width: 100%; max-width: 240px; border-radius: 8px; border: 1px solid #cbd5e1; cursor: zoom-in; display: block; }
  .no-shot { color: #94a3b8; font-size: 12px; padding: 24px 8px; text-align: center; background: #f8fafc; border-radius: 8px; }
  .cell-err { margin-top: 8px; color: #b91c1c; background: #fef2f2; border: 1px solid #fecaca; border-radius: 6px; padding: 6px 8px; font-size: 11px; }
  .pill { display: inline-block; padding: 2px 8px; border-radius: 999px; font-size: 11px; font-weight: 700; }
  .pill-pass { background: #dcfce7; color: #15803d; }
  .pill-warn { background: #fef3c7; color: #b45309; }
  .pill-fail { background: #fee2e2; color: #b91c1c; }
  .pill-muted { background: #e2e8f0; color: #475569; }
  .lb { position: fixed; inset: 0; background: rgba(15,23,42,0.82); display: none; align-items: center; justify-content: center; flex-direction: column; z-index: 99; padding: 24px; }
  .lb.open { display: flex; }
  .lb img { max-width: 92vw; max-height: 82vh; border-radius: 10px; background: #fff; }
  .lb-cap { color: #f8fafc; margin-top: 10px; font-size: 13px; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="hero">
      <h1>多机型响应式视觉矩阵对比报告</h1>
      <div class="hero-sub">矩阵 ID: <code>${esc(matrixSummary.matrixId)}</code> · 覆盖机型: ${matrixSummary.devices.length} 款 · 整体结论: <strong>${matrixSummary.ok ? '全部机型通过' : '存在机型回归或失败'}</strong></div>
    </div>
    <div class="tbl-wrap">
      <table>
        <thead><tr><th class="case-col">业务场景 / Case</th>${headerCells}</tr></thead>
        <tbody>${rowsHtml.join('')}</tbody>
      </table>
    </div>
  </div>
  <div class="lb" id="lb" onclick="this.classList.remove('open')">
    <img id="lb-img" src="" alt="" />
    <div class="lb-cap" id="lb-cap"></div>
  </div>
  <script>
    function openZoom(src, cap) {
      document.getElementById('lb-img').src = src;
      document.getElementById('lb-cap').textContent = cap || '';
      document.getElementById('lb').classList.add('open');
    }
  </script>
</body>
</html>`;
}

/**
 * Executes a contract OR programmatic test suite across multiple Playwright/WeChat device presets
 * (e.g. `['iphone-se', 'iphone-15-pro', 'android-360', 'wechat-dark', 'wechat-large-font']`),
 * producing sealed per-device runs plus a unified side-by-side comparison matrix (`matrix-report.html`).
 */
export async function runDeviceMatrix({
  artifact,
  devices = ['iphone-se', 'iphone-15-pro', 'wechat-dark'],
  outDir = 'runs',
  contract = null,
  files = null,
  defineSuite = null,
  suiteName = 'device-matrix',
  trace = 'on',
  uxAudit = false,
  playwrightTrace = false,
  noReport = false,
  gateOptions = {},
  ...restOpts
}) {
  const deviceList = Array.isArray(devices) && devices.length > 0 ? devices : ['iphone-se', 'iphone-15-pro'];
  const matrixId = `matrix-${Date.now()}`;
  const matrixDir = path.resolve(outDir, matrixId);
  await fs.mkdir(matrixDir, { recursive: true });

  const deviceResults = [];
  for (const rawDev of deviceList) {
    const profile = resolveDeviceProfile(rawDev);
    const devOutDir = path.join(matrixDir, profile.id);
    const provider = createBrowserVisualProvider({
      device: profile,
      playwrightTrace
    });
    const runRes = contract
      ? await runContract({
          artifact,
          contract,
          outDir: devOutDir,
          provider,
          trace,
          uxAudit,
          ...restOpts
        })
      : await runProgrammaticTests({
          artifact,
          files: files || [],
          defineSuite,
          suiteName: `${suiteName}@${profile.id}`,
          outDir: devOutDir,
          provider,
          trace,
          uxAudit,
          ...restOpts
        });

    const gate = await evaluateGate(runRes.dir, gateOptions);
    const results = JSON.parse(await fs.readFile(path.join(runRes.dir, 'results.json'), 'utf8'));
    const cases = results.map((r) => {
      const explicitShot = (r.screenshots || []).find((s) => s.path)?.path || null;
      const stepShot = (r.steps || []).slice().reverse().find((s) => s.screenshot?.path)?.screenshot?.path || null;
      return {
        caseId: r.caseId,
        ac: r.ac,
        route: r.route,
        status: r.status,
        durationMs: r.durationMs,
        errorMessage: r.errorMessage || null,
        heroScreenshot: explicitShot || stepShot,
        uxScore: r.uxAudit?.score ?? null,
        uxErrors: r.uxAudit?.errorCount ?? null,
        uxWarnings: r.uxAudit?.warningCount ?? null
      };
    });
    deviceResults.push({
      device: {
        id: profile.id,
        label: profile.label,
        viewport: profile.viewport,
        deviceScaleFactor: profile.deviceScaleFactor,
        colorScheme: profile.colorScheme,
        fontSizeSetting: profile.fontSizeSetting
      },
      dir: runRes.dir,
      gateOk: gate.ok,
      layerVerdict: gate.layerVerdict,
      totalCases: cases.length,
      passedCases: cases.filter((c) => c.status === 'PASS' || c.status === 'FLAKY').length,
      cases
    });
  }

  const summary = {
    schemaVersion: 1,
    matrixId,
    createdAt: new Date().toISOString(),
    ok: deviceResults.every((d) => d.gateOk),
    devices: deviceResults
  };

  await fs.writeFile(path.join(matrixDir, 'matrix-summary.json'), stableJson(summary));
  let htmlPath = null;
  if (!noReport) {
    const html = await generateDeviceMatrixHtml(matrixDir, summary);
    htmlPath = path.join(matrixDir, 'matrix-report.html');
    await fs.writeFile(htmlPath, html);
  }

  return {
    dir: matrixDir,
    htmlReport: htmlPath,
    summary
  };
}
