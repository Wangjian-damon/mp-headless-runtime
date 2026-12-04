import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from './evidence.mjs';

export const UPDATE_SNAPSHOTS_MODES = new Set(['none', 'missing', 'changed', 'all']);

/**
 * Normalizes Playwright-style `--update-snapshots [all|changed|missing|none]`
 * together with backwards-compatible `--update-baselines` boolean flag.
 */
export function normalizeUpdateSnapshotsMode({ updateSnapshots, updateBaselines } = {}) {
  if (updateSnapshots !== undefined && updateSnapshots !== null && updateSnapshots !== false && updateSnapshots !== '') {
    if (updateSnapshots === true) return 'all';
    const norm = String(updateSnapshots).trim().toLowerCase();
    if (!UPDATE_SNAPSHOTS_MODES.has(norm)) {
      throw new Error(
        `invalid updateSnapshots mode "${updateSnapshots}" (expected "none" | "missing" | "changed" | "all")`
      );
    }
    return norm;
  }
  if (updateBaselines) return 'all';
  return 'none';
}

/**
 * Determines whether a visual baseline should be created/overwritten BEFORE comparing pixels.
 */
export function shouldWriteBaselineBeforeCompare({
  mode = 'none',
  baselineExists = false,
  createBaselineIfMissing = false,
  updateBaseline = false
} = {}) {
  if (updateBaseline) return true;
  if (mode === 'all') return true;
  if (!baselineExists && (mode === 'missing' || mode === 'changed' || createBaselineIfMissing)) {
    return true;
  }
  return false;
}

/**
 * Determines whether a visual baseline should be updated AFTER comparing pixels
 * (Playwright `changed` mode: only overwrites baselines whose diff actually failed).
 */
export function shouldWriteBaselineAfterCompare({ mode = 'none', diffPassed = true } = {}) {
  return mode === 'changed' && !diffPassed;
}

function escHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function classifySnapshotStatus({ passed, metrics, baselineCopyPath }) {
  if (metrics?.baselineCreated) return 'CREATED';
  if (metrics?.baselineUpdated) return 'UPDATED';
  if (!passed) {
    if (!baselineCopyPath && typeof metrics?.error === 'string' && /baseline not found/i.test(metrics.error)) {
      return 'MISSING';
    }
    return 'CHANGED';
  }
  return 'MATCH';
}

/**
 * Extracts all visual snapshot comparisons recorded inside a run directory's `results.json`.
 */
export async function collectVisualSnapshotsFromRun(runDir) {
  const absDir = path.resolve(runDir);
  const manifest = JSON.parse(await fs.readFile(path.join(absDir, 'manifest.json'), 'utf8'));
  const results = JSON.parse(await fs.readFile(path.join(absDir, 'results.json'), 'utf8'));

  const items = [];
  for (const r of results || []) {
    const steps = Array.isArray(r.steps) ? r.steps : [];
    for (const st of steps) {
      if (st.op !== 'visualDiff') continue;
      const meta = st.visualDiff || st.detail || {};
      const metrics = meta.metrics || meta || {};
      const passed = st.status === 'PASS';
      const currentRelPath = meta.currentPath || st.screenshot?.path || null;
      const baselineCopyRelPath = meta.baselinePath || null;
      const diffRelPath = meta.diffPath || null;
      const rawTarget = String(st.target || meta.baselineTargetPath || '').trim();
      // Element toMatchScreenshot sets target like `locator :: /path/to/baseline.png`
      const extractedBaseline = rawTarget.includes(' :: ') ? rawTarget.split(' :: ').pop().trim() : rawTarget;
      const baselineTargetPath = meta.baselineTargetPath
        ? path.resolve(meta.baselineTargetPath)
        : extractedBaseline
        ? path.resolve(extractedBaseline)
        : null;
      const status = classifySnapshotStatus({
        passed,
        metrics,
        baselineCopyPath: baselineCopyRelPath
      });
      const id = `${r.caseId}#iter${r.iteration ?? 1}-step${st.index}`;
      items.push({
        id,
        caseId: r.caseId,
        ac: r.ac || '',
        iteration: r.iteration ?? 1,
        stepIndex: st.index,
        target: rawTarget,
        baselineTargetPath,
        currentRelPath,
        baselineCopyRelPath,
        diffRelPath,
        status,
        passed,
        needsReview: status === 'CHANGED' || status === 'MISSING',
        diffRatio: typeof metrics.diffRatio === 'number' ? metrics.diffRatio : null,
        diffPixels: typeof metrics.diffPixels === 'number' ? metrics.diffPixels : null,
        totalPixels: typeof metrics.totalPixels === 'number' ? metrics.totalPixels : null,
        maxDiffRatio: typeof metrics.maxDiffRatio === 'number' ? metrics.maxDiffRatio : 0.01,
        maskedRegions: typeof metrics.maskedRegions === 'number' ? metrics.maskedRegions : 0,
        sizeMismatch: Boolean(metrics.sizeMismatch),
        dimensions: metrics.dimensions || null,
        error: metrics.error || null
      });
    }
  }

  const counts = {
    total: items.length,
    matched: items.filter((i) => i.status === 'MATCH').length,
    changed: items.filter((i) => i.status === 'CHANGED').length,
    missing: items.filter((i) => i.status === 'MISSING').length,
    updated: items.filter((i) => i.status === 'UPDATED').length,
    created: items.filter((i) => i.status === 'CREATED').length,
    needsReview: items.filter((i) => i.needsReview).length
  };

  return {
    runId: manifest.runId || path.basename(absDir),
    runDir: absDir,
    device: manifest.device?.label || null,
    ...counts,
    items
  };
}

async function readPngDataUriSafe(absDir, relPath) {
  if (!relPath) return null;
  try {
    const buf = await fs.readFile(path.join(absDir, relPath));
    return `data:image/png;base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

/**
 * Generates a self-contained offline interactive HTML workbench (`snapshots-review.html`)
 * for inspecting visual regressions with 3-Up Diff, Curtain Slider, Blink Toggle, and copyable approve CLI commands.
 */
export async function generateSnapshotsReviewHtml(runDir, { title = null } = {}) {
  const summary = await collectVisualSnapshotsFromRun(runDir);
  const absDir = summary.runDir;

  const cardsHtml = [];
  for (let idx = 0; idx < summary.items.length; idx += 1) {
    const item = summary.items[idx];
    const [baseUri, curUri, diffUri] = await Promise.all([
      readPngDataUriSafe(absDir, item.baselineCopyRelPath),
      readPngDataUriSafe(absDir, item.currentRelPath),
      readPngDataUriSafe(absDir, item.diffRelPath)
    ]);
    const ratioPct = item.diffRatio !== null ? `${(item.diffRatio * 100).toFixed(3)}%` : 'N/A';
    const maxPct = `${(item.maxDiffRatio * 100).toFixed(2)}%`;
    const badgeCls =
      item.status === 'MATCH' || item.status === 'UPDATED' || item.status === 'CREATED'
        ? 'badge-ok'
        : item.status === 'MISSING'
        ? 'badge-warn'
        : 'badge-fail';
    const approveCmd = `npx mp-headless-runtime snapshots approve --run "${absDir}" --id "${item.id}"`;

    const hasSlider = Boolean(baseUri && curUri);
    cardsHtml.push(`
      <article class="snap-card" data-status="${escHtml(item.status)}" data-needs-review="${item.needsReview ? '1' : '0'}">
        <div class="snap-hdr">
          <div>
            <span class="badge ${badgeCls}">${escHtml(item.status)}</span>
            <strong>${escHtml(item.id)}</strong>
            <span class="muted">(${escHtml(item.ac || 'visualDiff')})</span>
          </div>
          <div class="snap-meta">
            <span>Diff: <strong>${escHtml(ratioPct)}</strong> (max ${escHtml(maxPct)})</span>
            ${item.diffPixels !== null ? `<span>Pixels: <strong>${item.diffPixels}</strong></span>` : ''}
            ${item.maskedRegions > 0 ? `<span>Masked: <strong>${item.maskedRegions}</strong></span>` : ''}
            ${item.dimensions ? `<span>Size: <code>${escHtml(item.dimensions.current || '')}</code></span>` : ''}
          </div>
        </div>
        <div class="snap-path">Baseline: <code>${escHtml(item.baselineTargetPath || item.target)}</code></div>
        <div class="mode-bar">
          <button type="button" class="mode-btn active" data-mode="trio" onclick="setCardMode(${idx}, 'trio', this)">3-Up Trio</button>
          ${hasSlider ? `<button type="button" class="mode-btn" data-mode="slider" onclick="setCardMode(${idx}, 'slider', this)">Curtain Slider</button>` : ''}
          ${hasSlider ? `<button type="button" class="mode-btn" data-mode="blink" onclick="setCardMode(${idx}, 'blink', this)">Blink Toggle</button>` : ''}
          ${diffUri ? `<button type="button" class="mode-btn" data-mode="diff" onclick="setCardMode(${idx}, 'diff', this)">Diff Heatmap</button>` : ''}
        </div>
        <div class="panel-trio" id="card-${idx}-trio">
          <div class="pane"><div class="pane-lbl">Expected Baseline</div>${baseUri ? `<img src="${baseUri}" alt="Expected Baseline" />` : '<div class="empty-img">No baseline on disk</div>'}</div>
          <div class="pane"><div class="pane-lbl">Pixel Diff Heatmap</div>${diffUri ? `<img src="${diffUri}" alt="Diff Heatmap" />` : '<div class="empty-img">No diff generated</div>'}</div>
          <div class="pane"><div class="pane-lbl">Actual Current</div>${curUri ? `<img src="${curUri}" alt="Actual Current" />` : '<div class="empty-img">No capture</div>'}</div>
        </div>
        ${
          hasSlider
            ? `<div class="panel-slider hidden" id="card-${idx}-slider">
                <div class="slider-ctrl">
                  <span>Expected</span>
                  <input type="range" min="0" max="100" value="50" oninput="updateCurtain(${idx}, this.value)" />
                  <span>Actual</span>
                </div>
                <div class="curtain-stage">
                  <img class="curtain-base" src="${baseUri}" alt="Expected" />
                  <img class="curtain-top" id="curtain-top-${idx}" src="${curUri}" alt="Actual" style="clip-path: inset(0 0 0 50%);" />
                </div>
              </div>
              <div class="panel-blink hidden" id="card-${idx}-blink">
                <div class="slider-ctrl">
                  <button type="button" class="mode-btn" onclick="toggleBlink(${idx})">Switch Expected / Actual</button>
                  <span id="blink-lbl-${idx}" class="muted">Showing: Actual</span>
                </div>
                <div class="blink-stage">
                  <img id="blink-img-${idx}" src="${curUri}" data-base="${baseUri}" data-cur="${curUri}" data-showing="cur" alt="Blink View" />
                </div>
              </div>`
            : ''
        }
        ${
          diffUri
            ? `<div class="panel-diff hidden" id="card-${idx}-diff">
                <img class="diff-full" src="${diffUri}" alt="Pixel Diff Heatmap Full" />
              </div>`
            : ''
        }
        ${
          item.needsReview
            ? `<div class="approve-box">
                <span>Approve baseline update:</span>
                <code>${escHtml(approveCmd)}</code>
              </div>`
            : ''
        }
      </article>
    `);
  }

  const bulkCmd = `npx mp-headless-runtime snapshots approve --run "${absDir}" --all`;
  const pageTitle = title || `Visual Snapshot Review · ${summary.runId}`;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>${escHtml(pageTitle)}</title>
  <style>
    :root { --bg:#0b1220; --panel:#111a2e; --border:rgba(148,163,184,.24); --text:#f1f5f9; --muted:#94a3b8; --ok:#10b981; --warn:#f59e0b; --fail:#f43f5e; --sky:#38bdf8; }
    * { box-sizing:border-box; }
    body { margin:0; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC",sans-serif; background:var(--bg); color:var(--text); }
    .wrap { max-width:1280px; margin:0 auto; padding:28px 20px 64px; }
    h1 { margin:0 0 6px; font-size:24px; }
    .sub { color:var(--muted); font-size:13px; margin-bottom:20px; }
    .kpi-grid { display:grid; grid-template-columns:repeat(auto-fit,minmax(140px,1fr)); gap:12px; margin-bottom:20px; }
    .kpi { background:var(--panel); border:1px solid var(--border); border-radius:12px; padding:14px; }
    .kpi-v { font-size:26px; font-weight:800; }
    .kpi-l { font-size:12px; color:var(--muted); }
    .toolbar { display:flex; flex-wrap:wrap; gap:10px; align-items:center; justify-content:space-between; margin-bottom:20px; }
    .filter-group { display:flex; gap:8px; flex-wrap:wrap; }
    .mode-btn { background:#18243d; color:var(--text); border:1px solid var(--border); border-radius:8px; padding:6px 12px; font-size:12px; font-weight:600; cursor:pointer; }
    .mode-btn.active { background:var(--sky); color:#041019; border-color:var(--sky); }
    .bulk-cmd { background:#020617; border:1px solid var(--border); border-radius:8px; padding:8px 12px; font-size:12px; color:#bae6fd; }
    .snap-card { background:var(--panel); border:1px solid var(--border); border-radius:14px; padding:16px; margin-bottom:18px; }
    .snap-hdr { display:flex; flex-wrap:wrap; justify-content:space-between; gap:10px; align-items:center; margin-bottom:6px; }
    .snap-meta { display:flex; flex-wrap:wrap; gap:12px; font-size:12px; color:var(--muted); }
    .snap-path { font-size:12px; color:var(--muted); margin-bottom:12px; word-break:break-all; }
    .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; font-weight:700; margin-right:6px; }
    .badge-ok { background:rgba(16,185,129,.16); color:#6ee7b7; }
    .badge-warn { background:rgba(245,158,11,.16); color:#fcd34d; }
    .badge-fail { background:rgba(244,63,94,.16); color:#fda4af; }
    .muted { color:var(--muted); }
    .mode-bar { display:flex; gap:8px; margin-bottom:12px; flex-wrap:wrap; }
    .panel-trio { display:grid; grid-template-columns:repeat(3,1fr); gap:12px; }
    .pane { background:#020617; border:1px solid var(--border); border-radius:10px; padding:10px; }
    .pane-lbl { font-size:11px; color:var(--muted); margin-bottom:6px; font-weight:600; }
    .pane img, .diff-full { width:100%; max-height:520px; object-fit:contain; display:block; background:#fff; border-radius:6px; }
    .empty-img { height:180px; display:flex; align-items:center; justify-content:center; color:var(--muted); font-size:12px; border:1px dashed var(--border); border-radius:6px; }
    .slider-ctrl { display:flex; align-items:center; gap:10px; margin-bottom:10px; font-size:12px; }
    .slider-ctrl input[type="range"] { flex:1; max-width:360px; }
    .curtain-stage { position:relative; display:inline-block; max-width:420px; width:100%; border-radius:8px; overflow:hidden; border:1px solid var(--border); background:#fff; }
    .curtain-base { width:100%; display:block; }
    .curtain-top { position:absolute; inset:0; width:100%; height:100%; object-fit:contain; }
    .blink-stage img { max-width:420px; width:100%; display:block; border-radius:8px; border:1px solid var(--border); background:#fff; }
    .approve-box { margin-top:12px; padding:10px 12px; background:#020617; border:1px solid rgba(56,189,248,.35); border-radius:8px; font-size:12px; display:flex; flex-wrap:wrap; gap:8px; align-items:center; }
    .approve-box code { color:#7dd3fc; word-break:break-all; }
    .hidden { display:none !important; }
    code { font-family:"SF Mono",Menlo,Consolas,monospace; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>Visual Snapshot Baseline Review</h1>
    <div class="sub">Run <code>${escHtml(summary.runId)}</code>${summary.device ? ` · Device: ${escHtml(summary.device)}` : ''} · Read-only diff inspection before baseline promotion</div>
    <div class="kpi-grid">
      <div class="kpi"><div class="kpi-v">${summary.total}</div><div class="kpi-l">Total Snapshots</div></div>
      <div class="kpi"><div class="kpi-v" style="color:var(--fail)">${summary.changed}</div><div class="kpi-l">Changed</div></div>
      <div class="kpi"><div class="kpi-v" style="color:var(--warn)">${summary.missing}</div><div class="kpi-l">Missing Baseline</div></div>
      <div class="kpi"><div class="kpi-v" style="color:var(--ok)">${summary.matched}</div><div class="kpi-l">Matched</div></div>
      <div class="kpi"><div class="kpi-v" style="color:var(--sky)">${summary.updated + summary.created}</div><div class="kpi-l">Auto-Updated</div></div>
    </div>
    <div class="toolbar">
      <div class="filter-group">
        <button type="button" class="mode-btn active" onclick="filterCards('all', this)">All (${summary.total})</button>
        <button type="button" class="mode-btn" onclick="filterCards('review', this)">Needs Review (${summary.needsReview})</button>
        <button type="button" class="mode-btn" onclick="filterCards('match', this)">Matched (${summary.matched})</button>
      </div>
      ${summary.needsReview > 0 ? `<div class="bulk-cmd">Approve all: <code>${escHtml(bulkCmd)}</code></div>` : ''}
    </div>
    ${cardsHtml.length > 0 ? cardsHtml.join('\n') : '<p class="muted">No visualDiff snapshots were recorded in this run.</p>'}
  </div>
  <script>
    function setCardMode(idx, mode, btn) {
      const card = btn.closest('.snap-card');
      card.querySelectorAll('.mode-bar .mode-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      ['trio', 'slider', 'blink', 'diff'].forEach((m) => {
        const el = document.getElementById('card-' + idx + '-' + m);
        if (el) el.classList.toggle('hidden', m !== mode);
      });
    }
    function updateCurtain(idx, val) {
      const top = document.getElementById('curtain-top-' + idx);
      if (top) top.style.clipPath = 'inset(0 0 0 ' + Number(val) + '%)';
    }
    function toggleBlink(idx) {
      const img = document.getElementById('blink-img-' + idx);
      const lbl = document.getElementById('blink-lbl-' + idx);
      if (!img) return;
      const next = img.dataset.showing === 'cur' ? 'base' : 'cur';
      img.dataset.showing = next;
      img.src = next === 'cur' ? img.dataset.cur : img.dataset.base;
      if (lbl) lbl.textContent = next === 'cur' ? 'Showing: Actual' : 'Showing: Expected Baseline';
    }
    function filterCards(mode, btn) {
      document.querySelectorAll('.filter-group .mode-btn').forEach((b) => b.classList.remove('active'));
      btn.classList.add('active');
      document.querySelectorAll('.snap-card').forEach((card) => {
        const needs = card.dataset.needsReview === '1';
        const status = card.dataset.status;
        const show = mode === 'all' || (mode === 'review' && needs) || (mode === 'match' && status === 'MATCH');
        card.classList.toggle('hidden', !show);
      });
    }
  </script>
</body>
</html>
`;
}

/**
 * Promotes verified actual screenshots from a sealed run directory into their tracked baseline PNG files.
 * Never modifies sealed evidence files inside `runDir`.
 */
export async function approveVisualSnapshots(
  runDir,
  { ids = null, all = false, includeMissing = true, dryRun = false } = {}
) {
  const summary = await collectVisualSnapshotsFromRun(runDir);
  const absDir = summary.runDir;
  const idSet = Array.isArray(ids) && ids.length > 0 ? new Set(ids.map((s) => String(s).trim())) : null;

  if (!all && !idSet) {
    throw new Error('approveVisualSnapshots requires either { all: true } or non-empty { ids: [...] }');
  }

  const approved = [];
  const skipped = [];

  for (const item of summary.items) {
    const selected = idSet ? idSet.has(item.id) : item.status === 'CHANGED' || (includeMissing && item.status === 'MISSING');
    if (!selected) {
      skipped.push({ id: item.id, status: item.status, reason: idSet ? 'not-selected' : 'already-up-to-date' });
      continue;
    }
    if (!item.currentRelPath || !item.baselineTargetPath) {
      skipped.push({ id: item.id, status: item.status, reason: 'missing-source-or-target-path' });
      continue;
    }
    const srcAbs = path.join(absDir, item.currentRelPath);
    const srcBuf = await fs.readFile(srcAbs);
    const afterSha256 = sha256(srcBuf);
    let beforeSha256 = null;
    try {
      beforeSha256 = sha256(await fs.readFile(item.baselineTargetPath));
    } catch {
      beforeSha256 = null;
    }
    if (!dryRun) {
      await fs.mkdir(path.dirname(item.baselineTargetPath), { recursive: true });
      await fs.writeFile(item.baselineTargetPath, srcBuf);
    }
    approved.push({
      id: item.id,
      previousStatus: item.status,
      baselinePath: item.baselineTargetPath,
      sourcePath: srcAbs,
      beforeSha256,
      afterSha256,
      written: !dryRun
    });
  }

  if (idSet) {
    const known = new Set(summary.items.map((i) => i.id));
    for (const reqId of idSet) {
      if (!known.has(reqId)) {
        skipped.push({ id: reqId, status: 'UNKNOWN', reason: 'snapshot-id-not-found' });
      }
    }
  }

  return {
    ok: true,
    runId: summary.runId,
    runDir: absDir,
    dryRun: Boolean(dryRun),
    approvedCount: approved.length,
    skippedCount: skipped.length,
    approved,
    skipped
  };
}
