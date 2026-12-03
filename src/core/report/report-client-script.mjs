/**
 * XSS-hardened client-side interactive script for HTML Report 2.0
 * (Trace Viewer filmstrip, Before/Action/After toggle, setData diff, filters, lightbox).
 */

export function serializeJsonForScriptTag(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

export function renderReportClientScript(embeddedTraces) {
  const safeTracesJson = serializeJsonForScriptTag(embeddedTraces);
  return `
  const EMBEDDED_TRACES = ${safeTracesJson};
  function escHtml(s) {
    return String(s ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }
  function safeImgSrc(src) {
    const s = String(src ?? '').trim();
    if (!s) return '';
    if (s.startsWith('data:image/')) return escHtml(s);
    if (/^(?:https?:|javascript:|vbscript:|data:)/i.test(s)) return '';
    return escHtml(s);
  }
  const activeFrameMode = {};
  function renderTraceInspector(caseIdx, frameIdx, mode) {
    const frames = EMBEDDED_TRACES[caseIdx];
    const box = document.getElementById('trace-inspector-' + caseIdx);
    if (!frames || !frames[frameIdx] || !box) return;
    const f = frames[frameIdx];
    const key = caseIdx + ':' + frameIdx;
    const defaultMode = f.actionPoint && f.beforeScreenshot ? 'action' : 'after';
    const curMode = mode || activeFrameMode[key] || defaultMode;
    activeFrameMode[key] = curMode;

    const safeCaseIdx = Number(caseIdx) || 0;
    const safeFrameIdx = Number(frameIdx) || 0;
    const safeStep = Number(f.step) || 0;
    const safeDuration = Number(f.durationMs) || 0;

    const hasBefore = Boolean(f.beforeScreenshot);
    const hasAfter = Boolean(f.screenshot);
    const hasAction = Boolean(f.actionPoint && (f.beforeScreenshot || f.screenshot));
    const modeBar = (hasBefore || hasAction)
      ? '<div class="frame-mode-bar">' +
        (hasBefore ? '<button class="frame-mode-btn ' + (curMode === 'before' ? 'active' : '') + '" onclick="renderTraceInspector(' + safeCaseIdx + ',' + safeFrameIdx + ',\\'before\\')">Before 点击前</button>' : '') +
        (hasAction ? '<button class="frame-mode-btn ' + (curMode === 'action' ? 'active' : '') + '" onclick="renderTraceInspector(' + safeCaseIdx + ',' + safeFrameIdx + ',\\'action\\')">Action 落点</button>' : '') +
        (hasAfter ? '<button class="frame-mode-btn ' + (curMode === 'after' ? 'active' : '') + '" onclick="renderTraceInspector(' + safeCaseIdx + ',' + safeFrameIdx + ',\\'after\\')">After 点击后</button>' : '') +
        '</div>'
      : '';

    const activeSrcRaw =
      curMode === 'before'
        ? (f.beforeScreenshot || f.screenshot)
        : curMode === 'action'
        ? (f.beforeScreenshot || f.screenshot)
        : (f.screenshot || f.beforeScreenshot);
    const activeSrc = safeImgSrc(activeSrcRaw);
    let dotHtml = '';
    if (curMode === 'action' && f.actionPoint && f.viewportW && f.viewportH) {
      const px = Number(f.actionPoint.x) || 0;
      const py = Number(f.actionPoint.y) || 0;
      const lx = Math.max(0, Math.min(100, (px / Number(f.viewportW)) * 100));
      const ty = Math.max(0, Math.min(100, (py / Number(f.viewportH)) * 100));
      dotHtml = '<div class="action-dot" title="Tap (' + px + ',' + py + ')" style="left:' + lx.toFixed(2) + '%;top:' + ty.toFixed(2) + '%;"></div>';
    }
    const imgCaption = 'Step #' + safeStep + ' ' + String(f.op || '');
    const shotHtml = activeSrc
      ? '<div>' + modeBar + '<div class="action-shot-stage"><img src="' + activeSrc + '" data-caption="' + escHtml(imgCaption) + '" onclick="openLightbox(this.src, this.dataset.caption)" />' + dotHtml + '</div><div class="shot-cap">Step #' + safeStep + ' (' + escHtml(curMode) + ')' + (f.actionPoint ? ' · 点击坐标(' + (Number(f.actionPoint.x) || 0) + ',' + (Number(f.actionPoint.y) || 0) + ')' : '') + '</div></div>'
      : '<div class="empty-note">该步无截图</div>';

    const diffHtml = (f.stateDiff && f.stateDiff.length)
      ? '<div><h4>本步 setData 状态变更 Diff (' + f.stateDiff.length + ')</h4><div class="state-diff-list">' +
        f.stateDiff.map(function(d) {
          const cls = d.kind === 'added' ? 'diff-added' : d.kind === 'removed' ? 'diff-removed' : '';
          const txt = d.kind === 'added'
            ? '+ ' + d.key + ': ' + JSON.stringify(d.after)
            : d.kind === 'removed'
            ? '- ' + d.key + ': ' + JSON.stringify(d.before)
            : '~ ' + d.key + ': ' + JSON.stringify(d.before) + ' → ' + JSON.stringify(d.after);
          return '<div class="diff-line ' + cls + '">' + escHtml(txt.slice(0, 260)) + '</div>';
        }).join('') +
        '</div></div>'
      : '';
    const dataHtml = f.pageData
      ? '<div><h4>Page Data (脱敏)</h4><pre class="json-block">' + escHtml(JSON.stringify(f.pageData, null, 2)) + '</pre></div>'
      : '';
    const netHtml = (f.networkDelta && f.networkDelta.length)
      ? '<div><h4>本步触发网络请求 (脱敏 · ' + f.networkDelta.length + ')</h4><pre class="json-block">' + escHtml(JSON.stringify(f.networkDelta, null, 2)) + '</pre></div>'
      : '';
    const wxmlHtml = f.wxml
      ? '<div><h4>WXML 快照</h4><pre class="json-block">' + escHtml(f.wxml) + '</pre></div>'
      : '';
    // All interpolated values above pass through escHtml / safeImgSrc / Number()
    box.innerHTML =
      '<div style="margin-bottom:8px"><strong>#' + safeStep + ' ' + escHtml(f.op) + '</strong> · ' + escHtml(f.target || '-') + ' · <code>' + escHtml(f.status) + '</code> (' + safeDuration + 'ms)</div>' +
      '<div class="trace-inspector-grid">' + shotHtml + '<div style="display:flex;flex-direction:column;gap:10px">' + diffHtml + netHtml + dataHtml + wxmlHtml + '</div></div>';
  }
  function selectTraceFrame(caseIdx, frameIdx) {
    const panel = document.getElementById('panel-' + caseIdx + '-trace');
    if (panel) {
      const railBtns = panel.querySelectorAll('.trace-step-btn');
      railBtns.forEach(function(b, i) { b.classList.toggle('active', i === frameIdx); });
      const filmBtns = panel.querySelectorAll('.film-card');
      filmBtns.forEach(function(b, i) { b.classList.toggle('active', i === frameIdx); });
    }
    renderTraceInspector(caseIdx, frameIdx);
  }
  function updateDiffSlider(sliderId, pct) {
    const stage = document.getElementById(sliderId);
    if (!stage) return;
    const clip = stage.querySelector('.diff-slider-clip');
    const clipImg = clip && clip.querySelector('img');
    const baseImg = stage.querySelector('.diff-slider-base');
    if (clip) clip.style.width = pct + '%';
    if (clipImg && baseImg) clipImg.style.width = baseImg.clientWidth + 'px';
  }
  function setViewMode(mode) {
    document.getElementById('view-human').classList.toggle('hidden', mode !== 'human');
    document.getElementById('view-dev').classList.toggle('hidden', mode !== 'dev');
    document.getElementById('btn-mode-human').classList.toggle('active', mode === 'human');
    document.getElementById('btn-mode-dev').classList.toggle('active', mode === 'dev');
  }
  function openDevCase(idx) {
    setViewMode('dev');
    const el = document.getElementById('dev-case-' + idx);
    if (el) {
      el.open = true;
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  }
  let activeStatus = 'ALL';
  let activeQuery = '';
  function applyFilters() {
    for (const el of document.querySelectorAll('.case-card')) {
      const st = el.dataset.status;
      const text = el.dataset.search || '';
      const statusOk =
        activeStatus === 'ALL' ||
        (activeStatus === 'PASS' ? (st === 'PASS' || st === 'FLAKY') :
         activeStatus === 'FAIL' ? (st === 'FAIL' || st === 'ERROR' || st === 'UNEXPECTED_PASS') :
         activeStatus === 'UNSUPPORTED' ? (st === 'UNSUPPORTED' || st === 'BLOCKED' || st === 'SKIPPED') : st === activeStatus);
      const queryOk = !activeQuery || text.includes(activeQuery);
      el.classList.toggle('hidden', !(statusOk && queryOk));
    }
  }
  function filterCases(st, btn) {
    activeStatus = st;
    for (const b of document.querySelectorAll('.filter-btn')) b.classList.remove('active');
    btn.classList.add('active');
    applyFilters();
  }
  function searchCases(val) {
    activeQuery = (val || '').trim().toLowerCase();
    applyFilters();
  }
  function switchTab(caseIdx, tabName, btn) {
    const parent = btn.parentElement;
    for (const b of parent.querySelectorAll('.subtab')) b.classList.remove('active');
    btn.classList.add('active');
    for (const name of ['steps', 'trace', 'ux', 'network', 'diag']) {
      const panel = document.getElementById('panel-' + caseIdx + '-' + name);
      if (panel) panel.classList.toggle('hidden', name !== tabName);
    }
    if (tabName === 'trace') {
      renderTraceInspector(caseIdx, 0);
    }
  }
  function openLightbox(src, caption) {
    document.getElementById('lightbox-img').src = src;
    document.getElementById('lightbox-cap').textContent = caption || '';
    document.getElementById('lightbox').classList.remove('hidden');
  }
`;
}
