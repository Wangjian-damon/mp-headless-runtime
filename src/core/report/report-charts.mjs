/**
 * Zero-dependency inline SVG & HTML visualizers for Report 3.0 (v0.19.0):
 *  - Route Coverage Panel (main + subPackages progress & uncovered gaps)
 *  - Page Interaction Flow Graph (directed SVG flowchart of routes & triggers)
 *  - Joint Steps + Network + setData Millisecond Timeline Waterfall
 *  - Opt-in V8 CPU Hot-Function Flame Bar Chart
 *
 * All dynamic strings are strictly HTML/SVG escaped (zero innerHTML / XSS-safe).
 */

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function shortRouteLabel(route, maxLen = 28) {
  const s = String(route || '').replace(/^\//, '');
  if (s.length <= maxLen) return s;
  const parts = s.split('/');
  if (parts.length >= 2) {
    const tail = parts.slice(-2).join('/');
    if (tail.length <= maxLen - 2) return `…/${tail}`;
  }
  return `…${s.slice(-(maxLen - 1))}`;
}

/**
 * Renders the Page Route Coverage card (`app.json` pages + subPackages vs executed routes).
 */
export function renderRouteCoverageCard(routeCoverage) {
  if (!routeCoverage || !routeCoverage.totalDeclaredRoutes) return '';
  const pct = Number(routeCoverage.coveragePct) || 0;
  const toneColor = pct >= 80 ? 'var(--pass)' : pct >= 50 ? 'var(--warn)' : 'var(--fail)';
  const pkgPills = (routeCoverage.byPackage || [])
    .map(
      (p) =>
        `<span class="rc-pkg-pill"><strong>${esc(p.package)}</strong> ${p.covered}/${p.total} (${p.coveragePct}%)</span>`
    )
    .join('');

  const coveredTags = (routeCoverage.coveredRoutes || [])
    .map((r) => `<span class="rc-tag rc-tag--hit">✓ ${esc(r)}</span>`)
    .join('');
  const uncoveredTags = (routeCoverage.uncoveredRoutes || [])
    .map((r) => `<span class="rc-tag rc-tag--miss">○ ${esc(r)}</span>`)
    .join('');

  return `<div class="section-box obs-card">
    <div class="obs-head">
      <div>
        <h2>🧭 页面路由覆盖率（Route Coverage）</h2>
        <div class="obs-sub">对比 <code>app.json</code> 主包与分包声明页面 vs 本次实际访问路由</div>
      </div>
      <div class="rc-score" style="color:${toneColor}">${pct}% <span>(${routeCoverage.coveredCount}/${routeCoverage.totalDeclaredRoutes})</span></div>
    </div>
    <div class="rc-bar-track"><div class="rc-bar-fill" style="width:${Math.max(0, Math.min(100, pct))}%;background:${toneColor}"></div></div>
    ${pkgPills ? `<div class="rc-pkg-row">${pkgPills}</div>` : ''}
    <div class="rc-lists">
      <div>
        <div class="rc-list-title">已覆盖路由 (${routeCoverage.coveredCount})</div>
        <div class="rc-tags">${coveredTags || '<span class="empty-note">暂无</span>'}</div>
      </div>
      <div>
        <div class="rc-list-title">未覆盖路由 (${routeCoverage.uncoveredCount})</div>
        <div class="rc-tags">${uncoveredTags || '<span class="rc-tag rc-tag--hit">🎉 全量页面已覆盖</span>'}</div>
      </div>
    </div>
  </div>`;
}

/**
 * Renders a zero-dependency layered inline SVG directed Page Interaction Flow Graph.
 */
export function renderFlowGraphSvg(flowGraph) {
  if (!flowGraph || !Array.isArray(flowGraph.nodes) || flowGraph.nodes.length === 0) return '';

  const nodes = flowGraph.nodes.slice(0, 24);
  const nodeIdSet = new Set(nodes.map((n) => n.id));
  const edges = (flowGraph.edges || []).filter((e) => nodeIdSet.has(e.from) && nodeIdSet.has(e.to));

  // Compute BFS depth layers starting from zero-indegree (or highest-visit) entry nodes
  const inDeg = new Map(nodes.map((n) => [n.id, 0]));
  const adj = new Map(nodes.map((n) => [n.id, []]));
  for (const e of edges) {
    inDeg.set(e.to, (inDeg.get(e.to) || 0) + 1);
    adj.get(e.from).push(e.to);
  }
  const layerById = new Map();
  const queue = [];
  for (const n of nodes) {
    if ((inDeg.get(n.id) || 0) === 0) {
      layerById.set(n.id, 0);
      queue.push(n.id);
    }
  }
  if (queue.length === 0 && nodes.length > 0) {
    layerById.set(nodes[0].id, 0);
    queue.push(nodes[0].id);
  }
  while (queue.length > 0) {
    const cur = queue.shift();
    const curL = layerById.get(cur) || 0;
    for (const nxt of adj.get(cur) || []) {
      if (!layerById.has(nxt)) {
        layerById.set(nxt, Math.min(curL + 1, 5));
        queue.push(nxt);
      }
    }
  }
  for (const n of nodes) {
    if (!layerById.has(n.id)) layerById.set(n.id, 0);
  }

  // Group nodes by layer (wrap any wide layer into rows of at most 3 columns)
  const rawLayers = new Map();
  for (const n of nodes) {
    const l = layerById.get(n.id) || 0;
    if (!rawLayers.has(l)) rawLayers.set(l, []);
    rawLayers.get(l).push(n);
  }
  const sortedLayerKeys = [...rawLayers.keys()].sort((a, b) => a - b);
  const cols = [];
  for (const lk of sortedLayerKeys) {
    const list = rawLayers.get(lk);
    for (let i = 0; i < list.length; i += 4) {
      cols.push(list.slice(i, i + 4));
    }
  }

  const nodeW = 208;
  const nodeH = 62;
  const gapX = 88;
  const gapY = 30;
  const padX = 24;
  const padY = 24;
  const maxRows = Math.max(1, ...cols.map((c) => c.length));
  const colIndexById = new Map();
  cols.forEach((colNodes, ci) => colNodes.forEach((n) => colIndexById.set(n.id, ci)));
  const hasBackEdge = edges.some((e) => (colIndexById.get(e.to) ?? 0) < (colIndexById.get(e.from) ?? 0));
  const extraBottom = hasBackEdge ? 42 : 0;
  const svgW = Math.max(540, padX * 2 + cols.length * nodeW + Math.max(0, cols.length - 1) * gapX);
  const svgH = Math.max(128, padY * 2 + maxRows * nodeH + Math.max(0, maxRows - 1) * gapY) + extraBottom;

  const posMap = new Map();
  cols.forEach((colNodes, ci) => {
    const colHeight = colNodes.length * nodeH + (colNodes.length - 1) * gapY;
    const startY = Math.round((svgH - extraBottom - colHeight) / 2);
    colNodes.forEach((n, ri) => {
      const x = padX + ci * (nodeW + gapX);
      const y = startY + ri * (nodeH + gapY);
      posMap.set(n.id, { x, y, cx: x + nodeW / 2, cy: y + nodeH / 2, col: ci, row: ri });
    });
  });

  const edgesSvg = edges
    .map((e, ei) => {
      const p1 = posMap.get(e.from);
      const p2 = posMap.get(e.to);
      if (!p1 || !p2) return '';
      const isFailEdge = e.failCount > 0;
      const stroke = isFailEdge ? '#dc2626' : '#3b82f6';
      const markerId = isFailEdge ? 'fg-arrow-fail' : 'fg-arrow-ok';

      let d;
      let labelX;
      let labelY;
      if (p2.col > p1.col) {
        const sx = p1.x + nodeW;
        const sy = p1.cy;
        const tx = p2.x - 4;
        const ty = p2.cy;
        const midX = (sx + tx) / 2;
        d = `M ${sx} ${sy} C ${midX} ${sy}, ${midX} ${ty}, ${tx} ${ty}`;
        labelX = midX;
        labelY = (sy + ty) / 2 - 8;
      } else if (p2.col < p1.col) {
        // Back edge curves cleanly below
        const sx = p1.cx;
        const sy = p1.y + nodeH;
        const tx = p2.cx;
        const ty = p2.y + nodeH + 4;
        const bendY = Math.max(sy, ty) + 26 + (ei % 2) * 14;
        d = `M ${sx} ${sy} C ${sx} ${bendY}, ${tx} ${bendY}, ${tx} ${ty}`;
        labelX = (sx + tx) / 2;
        labelY = bendY - 4;
      } else {
        // Same column vertical transition
        const goingDown = p2.y > p1.y;
        const sx = p1.cx;
        const sy = goingDown ? p1.y + nodeH : p1.y;
        const tx = p2.cx;
        const ty = goingDown ? p2.y - 4 : p2.y + nodeH + 4;
        const ctrlX = sx + (goingDown ? 36 : -36);
        d = `M ${sx} ${sy} Q ${ctrlX} ${(sy + ty) / 2} ${tx} ${ty}`;
        labelX = ctrlX;
        labelY = (sy + ty) / 2;
      }

      const tag = `${e.trigger}${e.count > 1 ? ` ×${e.count}` : ''}`;
      const pillW = Math.max(46, Math.min(126, tag.length * 6.8 + 14));
      return `<g class="fg-edge">
        <path d="${d}" fill="none" stroke="${stroke}" stroke-width="1.8" marker-end="url(#${markerId})" opacity="0.88" />
        <rect x="${(labelX - pillW / 2).toFixed(1)}" y="${(labelY - 10).toFixed(1)}" width="${pillW.toFixed(1)}" height="18" rx="9" fill="#ffffff" stroke="${stroke}" stroke-width="1" />
        <text x="${labelX.toFixed(1)}" y="${(labelY + 2).toFixed(1)}" text-anchor="middle" font-size="10.5" font-weight="600" fill="${stroke}">${esc(tag)}</text>
      </g>`;
    })
    .join('');

  const nodesSvg = nodes
    .map((n) => {
      const p = posMap.get(n.id);
      const isFail = n.status === 'fail';
      const border = isFail ? '#dc2626' : '#16a34a';
      const bg = isFail ? '#fef2f2' : '#f0fdf4';
      const titleColor = isFail ? '#991b1b' : '#0f172a';
      const sub = `访问 ${n.visits} 次 · ${n.failCount > 0 ? `失败 ${n.failCount}` : '全部通过'}${n.avgDurationMs ? ` · 均 ${n.avgDurationMs}ms` : ''}`;
      return `<g class="fg-node">
        <title>${esc(`${n.id} (${sub})`)}</title>
        <rect x="${p.x}" y="${p.y}" width="${nodeW}" height="${nodeH}" rx="10" fill="${bg}" stroke="${border}" stroke-width="1.6" />
        <circle cx="${p.x + 14}" cy="${p.y + 22}" r="4.5" fill="${border}" />
        <text x="${p.x + 25}" y="${p.y + 26}" font-size="12" font-weight="700" fill="${titleColor}" font-family="ui-monospace,SFMono-Regular,Menlo,monospace">${esc(shortRouteLabel(n.id, 24))}</text>
        <text x="${p.x + 14}" y="${p.y + 46}" font-size="10.5" fill="#475569">${esc(sub)}</text>
      </g>`;
    })
    .join('');

  return `<div class="section-box obs-card">
    <div class="obs-head">
      <div>
        <h2>🗺️ 页面交互流转图（Page Flow Graph）</h2>
        <div class="obs-sub">自动聚合所有用例经过的页面节点（${flowGraph.nodeCount} 个路由）与真实跳转链路（${flowGraph.totalTransitions} 次跳转）</div>
      </div>
      <div class="fg-legend">
        <span><i style="background:#16a34a"></i>通过节点</span>
        <span><i style="background:#dc2626"></i>异常节点</span>
        <span><i style="background:#3b82f6"></i>跳转边</span>
      </div>
    </div>
    <div class="fg-svg-wrap">
      <svg viewBox="0 0 ${svgW} ${svgH}" width="100%" style="max-width:${svgW}px;height:auto;display:block" role="img" aria-label="Page Interaction Flow Graph">
        <defs>
          <marker id="fg-arrow-ok" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#3b82f6" />
          </marker>
          <marker id="fg-arrow-fail" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="#dc2626" />
          </marker>
        </defs>
        ${edgesSvg}
        ${nodesSvg}
      </svg>
    </div>
  </div>`;
}

/**
 * Renders the 3-lane joint millisecond Timeline Waterfall (Steps + wx.request + setData).
 */
export function renderTimelineWaterfallHtml(timeline) {
  if (!timeline || typeof timeline !== 'object') return '';
  const totalMs = Math.max(1, Number(timeline.totalMs) || 1);
  const steps = Array.isArray(timeline.steps) ? timeline.steps : [];
  const reqs = Array.isArray(timeline.requests) ? timeline.requests : [];
  const sds = Array.isArray(timeline.setData) ? timeline.setData : [];
  if (steps.length === 0 && reqs.length === 0 && sds.length === 0) return '';

  const toPct = (ms) => Math.max(0, Math.min(100, (Number(ms) / totalMs) * 100));

  const ticks = [0, 0.25, 0.5, 0.75, 1]
    .map((f) => `<span>${Math.round(totalMs * f)}ms</span>`)
    .join('');

  const stepRows = steps
    .slice(0, 40)
    .map((st) => {
      const left = toPct(st.startOffsetMs);
      const width = Math.max(1.2, Math.min(100 - left, toPct(st.durationMs || 1)));
      const cls = st.status === 'PASS' ? (st.durationMs > 500 ? 'wf-warn' : 'wf-pass') : 'wf-fail';
      return `<div class="tl-row">
        <div class="tl-label" title="${esc(`#${st.index} ${st.op} ${st.target}`)}"><span class="tl-badge tl-b-step">STEP</span> #${st.index} <code>${esc(st.op)}</code> ${esc(String(st.target || '').slice(0, 22))}</div>
        <div class="tl-track"><div class="tl-bar ${cls}" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%"></div></div>
        <div class="tl-ms">${st.durationMs}ms</div>
      </div>`;
    })
    .join('');

  const reqRows = reqs
    .slice(0, 40)
    .map((rq) => {
      const left = toPct(rq.startOffsetMs);
      const width = Math.max(1.2, Math.min(100 - left, toPct(rq.durationMs || 1)));
      const cls = !rq.matched || (rq.statusCode && rq.statusCode >= 400) ? 'wf-fail' : rq.passthrough ? 'wf-pass-net' : 'wf-net';
      return `<div class="tl-row">
        <div class="tl-label" title="${esc(`${rq.method} ${rq.url}`)}"><span class="tl-badge tl-b-net">${esc(rq.method)}</span> <code>${esc(rq.url.slice(0, 28))}</code>${rq.statusCode ? ` <small>${rq.statusCode}</small>` : ''}</div>
        <div class="tl-track"><div class="tl-bar ${cls}" style="left:${left.toFixed(2)}%;width:${width.toFixed(2)}%"></div></div>
        <div class="tl-ms">${rq.durationMs}ms</div>
      </div>`;
    })
    .join('');

  const sdRows = sds
    .slice(0, 30)
    .map((sd) => {
      const left = toPct(sd.startOffsetMs);
      const kb = (Number(sd.bytes) || 0) / 1024;
      const cls = kb >= 256 ? 'wf-fail' : kb >= 64 ? 'wf-warn' : 'wf-sd';
      const keyPreview = (sd.keys || []).slice(0, 3).join(', ') || 'setData';
      return `<div class="tl-row">
        <div class="tl-label" title="${esc(`${sd.route}: ${(sd.keys || []).join(', ')}`)}"><span class="tl-badge tl-b-sd">DATA</span> <code>${esc(keyPreview.slice(0, 26))}</code></div>
        <div class="tl-track"><div class="tl-pulse ${cls}" style="left:${Math.min(98, left).toFixed(2)}%"></div></div>
        <div class="tl-ms">${kb >= 1 ? `${kb.toFixed(1)}KB` : `${sd.bytes}B`}</div>
      </div>`;
    })
    .join('');

  return `<div class="tl-waterfall">
    <div class="tl-header">
      <div class="tl-legend">
        <span><i class="tl-swatch wf-pass"></i>步骤 (${steps.length})</span>
        <span><i class="tl-swatch wf-net"></i>网络请求 (${reqs.length})</span>
        <span><i class="tl-swatch wf-sd"></i>setData (${sds.length})</span>
      </div>
      <div class="tl-ruler">${ticks}</div>
    </div>
    ${stepRows ? `<div class="tl-group-title">执行步骤泳道</div>${stepRows}` : ''}
    ${reqRows ? `<div class="tl-group-title">wx.request 网络泳道</div>${reqRows}` : ''}
    ${sdRows ? `<div class="tl-group-title">setData 桥接通信脉冲</div>${sdRows}` : ''}
  </div>`;
}

/**
 * Renders the opt-in V8 CPU Hot-Function Flame Summary panel (`--cpu-profile`).
 */
export function renderCpuFlameSummaryHtml(cpuProfileSummary) {
  if (!cpuProfileSummary) return '';
  if (cpuProfileSummary.error) {
    return `<div class="section-box obs-card">
      <h2>🔥 V8 CPU 热点剖析（--cpu-profile）</h2>
      <div class="empty-note">当前环境未能启动 V8 Inspector Profiler：<code>${esc(cpuProfileSummary.error)}</code></div>
    </div>`;
  }
  const fns = Array.isArray(cpuProfileSummary.topFunctions) ? cpuProfileSummary.topFunctions : [];
  const maxPct = Math.max(1, ...fns.map((f) => Number(f.selfPct) || 0));

  const barsHtml = fns.length
    ? fns
        .map((f, idx) => {
          const width = Math.max(3, Math.min(100, Math.round(((Number(f.selfPct) || 0) / maxPct) * 100)));
          const loc = f.lineNumber ? `${f.url}:${f.lineNumber}` : f.url;
          const barBg =
            idx === 0
              ? 'linear-gradient(90deg,#ef4444,#f97316)'
              : idx <= 2
              ? 'linear-gradient(90deg,#f97316,#f59e0b)'
              : 'linear-gradient(90deg,#fb923c,#fbbf24)';
          return `<div class="cpu-row">
            <div class="cpu-fn" title="${esc(`${f.functionName} (${loc})`)}"><code>${esc(f.functionName)}</code> <span class="cpu-loc">${esc(loc)}</span></div>
            <div class="cpu-track"><div class="cpu-bar" style="width:${width}%;background:${barBg}"></div></div>
            <div class="cpu-stat">${f.selfTimeMs}ms (${f.selfPct}%)</div>
          </div>`;
        })
        .join('')
    : '<div class="empty-note">采样期间未捕获到显著 JS CPU 热点函数（测试执行过快或以 I/O 等待为主）。</div>';

  return `<div class="section-box obs-card">
    <div class="obs-head">
      <div>
        <h2>🔥 V8 CPU 热点函数剖析（CPU Flame Summary）</h2>
        <div class="obs-sub">采样总时长 <strong>${cpuProfileSummary.totalDurationMs}ms</strong> · 活跃 JS CPU <strong>${cpuProfileSummary.activeCpuMs}ms</strong> · 空闲 ${cpuProfileSummary.idleCpuMs}ms · 采样点 ${cpuProfileSummary.totalSamples} 个</div>
      </div>
      ${cpuProfileSummary.profilePath ? `<span class="machine-pill">📎 ${esc(cpuProfileSummary.profilePath)}</span>` : ''}
    </div>
    <div class="cpu-flame-list">${barsHtml}</div>
    ${cpuProfileSummary.profilePath ? `<div class="obs-sub" style="margin-top:8px">提示：可将运行目录下的 <code>${esc(cpuProfileSummary.profilePath)}</code> 直接拖入 Chrome DevTools Performance 面板或 Speedscope 查看完整交互式火焰图。</div>` : ''}
  </div>`;
}
