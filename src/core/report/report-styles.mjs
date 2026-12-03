/**
 * Self-contained CSS styles for HTML Report 2.0.
 */

export const REPORT_CSS = `
  :root {
    --bg: #f6f8fb;
    --surface: #ffffff;
    --surface-2: #f8fafc;
    --border: #e2e8f0;
    --text: #0f172a;
    --text-2: #475569;
    --muted: #64748b;
    --pass: #15803d;
    --pass-bg: #dcfce7;
    --pass-bd: #86efac;
    --fail: #b91c1c;
    --fail-bg: #fee2e2;
    --fail-bd: #fca5a5;
    --warn: #b45309;
    --warn-bg: #fef3c7;
    --warn-bd: #fcd34d;
    --brand: #2563eb;
    --brand-bg: #eff6ff;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    background: var(--bg);
    color: var(--text);
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", sans-serif;
    font-size: 14px;
    line-height: 1.6;
  }
  .topbar {
    position: sticky; top: 0; z-index: 50;
    background: rgba(255,255,255,0.94); backdrop-filter: blur(8px);
    border-bottom: 1px solid var(--border);
  }
  .topbar-inner {
    max-width: 1120px; margin: 0 auto; padding: 12px 20px;
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 12px;
  }
  .brand-area { display: flex; align-items: center; gap: 10px; flex: 1; min-width: 260px; }
  .brand-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--brand); flex-shrink: 0; }
  .brand-title { font-weight: 700; font-size: 15px; }
  .brand-sub { color: var(--muted); font-size: 12px; }
  .mode-switch {
    display: inline-flex; background: #eef2f7; padding: 3px; border-radius: 10px; gap: 4px; flex-shrink: 0;
  }
  .mode-btn {
    border: none; background: transparent; color: var(--text-2); font-size: 13px; font-weight: 600;
    padding: 7px 14px; border-radius: 8px; cursor: pointer; transition: all 0.15s;
  }
  .mode-btn.active { background: #ffffff; color: var(--brand); box-shadow: 0 1px 4px rgba(15,23,42,0.08); }

  .wrap { max-width: 1120px; margin: 0 auto; padding: 24px 20px 64px; }
  .hidden { display: none !important; }

  /* Decision Hero Card */
  .hero {
    background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
    padding: 24px 26px; margin-bottom: 18px; box-shadow: 0 2px 10px rgba(15,23,42,0.03);
    border-left: 5px solid var(--brand);
  }
  .hero--pass { border-left-color: var(--pass); }
  .hero--fail { border-left-color: var(--fail); }
  .hero--warn { border-left-color: var(--warn); }
  .hero-top { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; }
  .decision-badge {
    display: inline-flex; align-items: center; padding: 5px 14px; border-radius: 999px;
    font-weight: 700; font-size: 13px;
  }
  .hero--pass .decision-badge { background: var(--pass-bg); color: var(--pass); }
  .hero--fail .decision-badge { background: var(--fail-bg); color: var(--fail); }
  .hero--warn .decision-badge { background: var(--warn-bg); color: var(--warn); }
  .hero h1 { margin: 10px 0 6px; font-size: 21px; line-height: 1.35; }
  .hero-advice { margin: 0; color: var(--text-2); font-size: 14px; }
  .hero-meta { margin-top: 14px; padding-top: 12px; border-top: 1px dashed var(--border); display: flex; flex-wrap: wrap; gap: 16px; color: var(--muted); font-size: 12px; }

  .kpi-grid {
    display: grid; grid-template-columns: repeat(auto-fit, minmax(155px, 1fr));
    gap: 12px; margin-bottom: 20px;
  }
  .kpi {
    background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 14px 18px;
  }
  .kpi-label { color: var(--muted); font-size: 12px; }
  .kpi-val { font-size: 24px; font-weight: 700; margin-top: 4px; color: var(--text); }
  .kpi-sub { color: var(--muted); font-size: 12px; margin-top: 2px; }

  .section-box {
    background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
    padding: 20px 22px; margin-bottom: 18px;
  }
  .section-box h2 { margin: 0 0 12px; font-size: 16px; display: flex; align-items: center; gap: 8px; }
  .issue-item {
    background: #fff5f5; border: 1px solid var(--fail-bd); border-radius: 10px;
    padding: 12px 14px; margin-bottom: 10px;
  }
  .issue-item:last-child { margin-bottom: 0; }
  .issue-title { font-weight: 700; color: var(--fail); margin-bottom: 4px; }
  .issue-reason { color: #7f1d1d; font-size: 13px; }
  .risk-callout {
    background: #fffbeb; border: 1px solid var(--warn-bd); border-radius: 10px;
    padding: 12px 14px; color: #92400e; font-size: 13px;
  }

  /* Approver Scenario Cards */
  .scenario-card {
    display: flex; flex-wrap: wrap; gap: 20px; justify-content: space-between;
    background: var(--surface); border: 1px solid var(--border); border-radius: 14px;
    padding: 18px 20px; margin-bottom: 14px; box-shadow: 0 1px 4px rgba(15,23,42,0.02);
  }
  .scenario-card--fail { border-color: var(--fail-bd); background: #fffcfc; }
  .scenario-main { flex: 1; min-width: 280px; }
  .scenario-head { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .scenario-title { margin: 0; font-size: 16px; font-weight: 700; }
  .scenario-time { margin-left: auto; color: var(--muted); font-size: 12px; }
  .scenario-desc { margin: 8px 0 10px; color: var(--text-2); font-size: 13.5px; }
  .scenario-tags { display: flex; flex-wrap: wrap; gap: 12px; align-items: center; font-size: 12px; color: var(--muted); margin-bottom: 10px; }
  .scenario-tags code { background: #f1f5f9; color: #334155; padding: 1px 6px; border-radius: 5px; }
  .jump-dev { color: var(--brand); text-decoration: none; font-weight: 600; }
  .jump-dev:hover { text-decoration: underline; }
  .human-fail-note {
    background: var(--fail-bg); color: #991b1b; padding: 9px 12px; border-radius: 8px;
    font-size: 13px; margin-bottom: 10px;
  }
  .journey-list {
    margin: 0; padding-left: 18px; color: var(--text-2); font-size: 13px;
    display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 4px 18px;
  }
  .journey-list li.j-bad { color: var(--fail); font-weight: 600; }
  .scenario-thumb { width: 170px; flex-shrink: 0; text-align: center; }
  .scenario-thumb img {
    width: 170px; max-height: 280px; object-fit: cover; object-position: top;
    border-radius: 10px; border: 1px solid var(--border); cursor: zoom-in;
    box-shadow: 0 4px 12px rgba(15,23,42,0.08);
  }
  .scenario-thumb--empty {
    display: flex; align-items: center; justify-content: center; min-height: 140px;
    background: #f8fafc; border: 1px dashed var(--border); border-radius: 10px;
    color: var(--muted); font-size: 12px; padding: 12px;
  }
  .thumb-cap { font-size: 11px; color: var(--muted); margin-top: 5px; }

  .pill { padding: 2px 10px; border-radius: 999px; font-size: 12px; font-weight: 700; }
  .pill-pass { background: var(--pass-bg); color: var(--pass); }
  .pill-fail { background: var(--fail-bg); color: var(--fail); }
  .pill-warn { background: var(--warn-bg); color: var(--warn); }

  .scope-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 14px; }
  .scope-col { background: var(--surface-2); border: 1px solid var(--border); border-radius: 10px; padding: 14px 16px; }
  .scope-col h3 { margin: 0 0 8px; font-size: 13.5px; }
  .scope-col ul { margin: 0; padding-left: 18px; color: var(--text-2); font-size: 13px; }
  .scope-col li { margin-bottom: 4px; }

  /* Developer & Machine Audit View */
  .toolbar { display: flex; flex-wrap: wrap; gap: 10px; align-items: center; margin-bottom: 14px; }
  .filter-btn {
    background: var(--surface); color: var(--text); border: 1px solid var(--border);
    padding: 6px 14px; border-radius: 8px; cursor: pointer; font-size: 13px;
  }
  .filter-btn.active { border-color: var(--brand); color: var(--brand); background: var(--brand-bg); font-weight: 600; }
  .search-box {
    flex: 1; min-width: 220px; background: var(--surface); color: var(--text);
    border: 1px solid var(--border); border-radius: 8px; padding: 7px 12px; font-size: 13px;
  }
  .case-card {
    background: var(--surface); border: 1px solid var(--border); border-radius: 10px;
    margin-bottom: 12px; overflow: hidden;
  }
  .case-summary {
    display: flex; flex-wrap: wrap; align-items: center; gap: 10px;
    padding: 13px 16px; cursor: pointer; list-style: none;
  }
  .case-summary:hover { background: #f8fafc; }
  .badge { padding: 2px 9px; border-radius: 999px; font-size: 11px; font-weight: 700; }
  .badge-pass { background: var(--pass-bg); color: var(--pass); }
  .badge-fail { background: var(--fail-bg); color: var(--fail); }
  .badge-warn { background: var(--warn-bg); color: var(--warn); }
  .case-id { font-weight: 600; font-family: ui-monospace, monospace; font-size: 12.5px; }
  .case-human-name { font-weight: 600; color: var(--text); }
  .case-ac { color: var(--brand); font-size: 12px; background: var(--brand-bg); padding: 1px 7px; border-radius: 6px; }
  .case-route { color: var(--muted); font-family: ui-monospace, monospace; font-size: 12px; }
  .case-meta { margin-left: auto; color: var(--muted); font-size: 12px; }
  .case-body { border-top: 1px solid var(--border); padding: 14px 16px; background: var(--surface-2); }
  .dev-error-banner {
    background: #fef2f2; border: 1px solid var(--fail-bd); color: #991b1b;
    padding: 10px 12px; border-radius: 8px; margin-bottom: 12px;
    font-family: ui-monospace, monospace; font-size: 12px;
  }
  .fail-triage-card {
    display: flex; flex-wrap: wrap; gap: 16px; justify-content: space-between;
    background: #fff5f5; border: 1px solid var(--fail-bd); border-left: 4px solid var(--fail);
    border-radius: 10px; padding: 12px 14px; margin-bottom: 12px; font-size: 12.5px; color: #7f1d1d;
  }
  .fail-triage-main { flex: 1; min-width: 260px; display: flex; flex-direction: column; gap: 6px; }
  .fail-triage-title { font-weight: 700; font-size: 13px; color: var(--fail); }
  .fail-triage-row code { background: rgba(185,28,28,0.08); color: #7f1d1d; padding: 1px 5px; border-radius: 4px; word-break: break-all; }
  .fail-triage-shot { width: 118px; flex-shrink: 0; text-align: center; }
  .fail-triage-shot img { width: 118px; max-height: 190px; object-fit: cover; object-position: top; border-radius: 8px; border: 1px solid var(--fail-bd); cursor: zoom-in; background: #fff; }
  .subtabs { display: flex; gap: 8px; margin-bottom: 12px; border-bottom: 1px solid var(--border); padding-bottom: 8px; }
  .subtab {
    background: transparent; border: none; color: var(--muted); cursor: pointer;
    padding: 5px 10px; border-radius: 6px; font-size: 12px; font-weight: 600;
  }
  .subtab.active { background: var(--brand-bg); color: var(--brand); }
  .step-row {
    border-left: 3px solid var(--border); padding: 8px 12px; margin-bottom: 8px;
    background: var(--surface); border-radius: 0 8px 8px 0; border-top: 1px solid #f1f5f9; border-right: 1px solid #f1f5f9; border-bottom: 1px solid #f1f5f9;
  }
  .step-row.st-pass { border-left-color: var(--pass); }
  .step-row.st-fail { border-left-color: var(--fail); background: #fff5f5; }
  .step-row.st-warn { border-left-color: var(--warn); }
  .step-main { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .step-idx { color: var(--muted); font-size: 11px; min-width: 24px; }
  .step-op { font-family: ui-monospace, monospace; font-weight: 700; color: var(--brand); font-size: 12px; }
  .step-target { color: var(--text); font-size: 13px; }
  .step-status { margin-left: auto; font-size: 11px; font-weight: 700; }
  .step-status.st-pass { color: var(--pass); }
  .step-status.st-fail { color: var(--fail); }
  .step-status.st-warn { color: var(--warn); }
  .step-ms { color: var(--muted); font-size: 11px; min-width: 52px; text-align: right; }
  .step-io { margin-top: 6px; padding-left: 34px; font-size: 12px; color: var(--text-2); }
  .step-io code { color: #1e293b; background: #f1f5f9; padding: 1px 5px; border-radius: 4px; word-break: break-all; }
  .io-label { font-weight: 600; color: var(--muted); }
  .step-shot { margin-top: 8px; padding-left: 34px; }
  .step-shot img { max-height: 220px; border-radius: 8px; border: 1px solid var(--border); cursor: zoom-in; }
  .diff-trio { display: flex; flex-wrap: wrap; gap: 12px; margin-top: 8px; padding-left: 34px; }
  .diff-col img { max-height: 210px; border-radius: 8px; border: 1px solid var(--border); cursor: zoom-in; }
  .shot-cap { font-size: 11px; color: var(--muted); margin-top: 3px; }
  .net-table { width: 100%; border-collapse: collapse; font-size: 12px; background: var(--surface); }
  .net-table th, .net-table td { border-bottom: 1px solid var(--border); padding: 8px; text-align: left; vertical-align: top; }
  .net-table th { color: var(--muted); font-weight: 600; background: #f8fafc; }
  .url-cell { word-break: break-all; max-width: 320px; }
  .json-mini, .json-block {
    margin: 0; font-family: ui-monospace, monospace; font-size: 11.5px;
    background: #f1f5f9; padding: 8px 10px; border-radius: 6px; overflow-x: auto; color: #1e293b;
  }
  .diag-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 12px; }
  .diag-grid h4 { margin: 0 0 6px; font-size: 12px; color: var(--muted); }
  .empty-note { color: var(--muted); font-size: 12px; padding: 8px 0; }

  .audit-card {
    margin-top: 20px; padding: 16px 18px; background: var(--surface); border: 1px solid var(--border);
    border-radius: 12px; font-size: 12px; color: var(--text-2);
  }
  .audit-card code { background: #f1f5f9; padding: 1px 5px; border-radius: 4px; color: #0f172a; }
  .machine-links { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 10px; }
  .machine-pill { background: #f1f5f9; border: 1px solid var(--border); border-radius: 6px; padding: 3px 9px; font-family: ui-monospace, monospace; font-size: 11.5px; color: #334155; }

  .lightbox {
    position: fixed; inset: 0; background: rgba(15,23,42,0.86); display: flex; flex-direction: column;
    align-items: center; justify-content: center; z-index: 9999; padding: 24px; cursor: zoom-out;
  }
  .lightbox img { max-width: 92vw; max-height: 85vh; border-radius: 10px; background: #fff; }
  .lightbox-cap { color: #f8fafc; margin-top: 10px; font-size: 13px; }

  /* Interactive Trace Viewer */
  .trace-viewer { display: grid; grid-template-columns: 270px 1fr; gap: 14px; align-items: start; }
  @media (max-width: 760px) { .trace-viewer { grid-template-columns: 1fr; } }
  .trace-rail { display: flex; flex-direction: column; gap: 6px; max-height: 520px; overflow: auto; padding-right: 4px; }
  .trace-step-btn {
    display: flex; align-items: center; gap: 8px; width: 100%; text-align: left;
    border: 1px solid var(--border); background: var(--surface); border-radius: 8px;
    padding: 8px 10px; cursor: pointer; font-size: 12px; color: var(--text);
  }
  .trace-step-btn:hover { border-color: var(--brand); }
  .trace-step-btn.active { background: var(--brand-bg); border-color: var(--brand); font-weight: 600; }
  .trace-dot { width: 8px; height: 8px; border-radius: 50%; flex-shrink: 0; }
  .dot-pass { background: var(--pass); }
  .dot-fail { background: var(--fail); }
  .dot-warn { background: var(--warn); }
  .trace-step-label { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .trace-step-ms { color: var(--muted); font-size: 11px; flex-shrink: 0; }
  .trace-inspector { border: 1px solid var(--border); border-radius: 10px; padding: 12px; background: var(--surface-2); min-height: 240px; }
  .trace-inspector-grid { display: grid; grid-template-columns: 220px 1fr; gap: 12px; align-items: start; }
  @media (max-width: 760px) { .trace-inspector-grid { grid-template-columns: 1fr; } }
  .trace-inspector img { width: 100%; border-radius: 8px; border: 1px solid var(--border); cursor: zoom-in; background: #fff; }

  /* Visual Diff Interactive Slider */
  .diff-slider-box { margin-top: 10px; max-width: 340px; }
  .diff-slider-stage { position: relative; width: 100%; overflow: hidden; border: 1px solid var(--border); border-radius: 8px; background: #fff; }
  .diff-slider-base { display: block; width: 100%; height: auto; }
  .diff-slider-clip { position: absolute; top: 0; left: 0; bottom: 0; overflow: hidden; border-right: 2px solid var(--brand); }
  .diff-slider-clip img { display: block; width: 340px; max-width: none; height: 100%; object-fit: cover; object-position: left top; }
  .diff-range { width: 100%; margin-top: 6px; cursor: ew-resize; }

  /* Report 2.0: Filmstrip, Action Red Dot, State Diff, UX Overlay & Waterfall */
  .trace-filmstrip { display: flex; gap: 8px; overflow-x: auto; padding: 6px 2px 10px; margin-bottom: 10px; border-bottom: 1px dashed var(--border); }
  .film-card { flex: 0 0 92px; border: 1px solid var(--border); background: var(--surface); border-radius: 8px; padding: 4px; cursor: pointer; text-align: center; }
  .film-card.active { border-color: var(--brand); box-shadow: 0 0 0 2px rgba(37,99,235,0.2); }
  .film-card img { width: 100%; height: 118px; object-fit: cover; object-position: top; border-radius: 4px; display: block; background: #fff; }
  .film-empty { height: 118px; display: flex; align-items: center; justify-content: center; background: #f1f5f9; color: var(--muted); font-size: 11px; border-radius: 4px; }
  .film-cap { font-size: 10px; color: var(--text-2); margin-top: 4px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .frame-mode-bar { display: inline-flex; gap: 4px; background: #e2e8f0; padding: 2px; border-radius: 7px; margin-bottom: 8px; }
  .frame-mode-btn { border: none; background: transparent; padding: 4px 9px; font-size: 11px; font-weight: 600; color: var(--text-2); border-radius: 5px; cursor: pointer; }
  .frame-mode-btn.active { background: #fff; color: var(--brand); }
  .action-shot-stage { position: relative; display: inline-block; width: 100%; }
  .action-dot { position: absolute; width: 18px; height: 18px; margin-left: -9px; margin-top: -9px; border-radius: 50%; background: rgba(239,68,68,0.88); border: 2px solid #fff; box-shadow: 0 0 0 4px rgba(239,68,68,0.32); pointer-events: none; }
  .state-diff-list { display: flex; flex-direction: column; gap: 4px; }
  .diff-line { font-family: ui-monospace, monospace; font-size: 11.5px; padding: 4px 8px; border-radius: 5px; background: #f8fafc; border-left: 3px solid var(--brand); word-break: break-all; }
  .diff-added { border-left-color: var(--pass); background: #f0fdf4; }
  .diff-removed { border-left-color: var(--fail); background: #fef2f2; }
  .ux-score-bar { display: flex; flex-wrap: wrap; align-items: center; gap: 12px; padding: 10px 12px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 10px; margin-bottom: 12px; font-size: 12.5px; }
  .ux-score-badge { padding: 3px 10px; border-radius: 999px; font-weight: 700; }
  .ux-grid { display: grid; grid-template-columns: minmax(220px, 310px) 1fr; gap: 16px; align-items: start; }
  @media (max-width: 780px) { .ux-grid { grid-template-columns: 1fr; } }
  .overlay-stage { position: relative; border: 1px solid var(--border); border-radius: 10px; overflow: hidden; background: #fff; }
  .overlay-stage img { display: block; width: 100%; height: auto; cursor: zoom-in; }
  .ov-box { position: absolute; box-sizing: border-box; pointer-events: auto; cursor: help; }
  .ov-err { border: 2px solid #ef4444; background: rgba(239,68,68,0.16); }
  .ov-warn { border: 2px solid #f59e0b; background: rgba(245,158,11,0.16); }
  .ov-box span { position: absolute; top: -1px; left: -1px; font-size: 9px; font-weight: 700; padding: 0 4px; color: #fff; background: #ef4444; border-radius: 0 0 4px 0; }
  .ov-warn span { background: #d97706; }
  .ux-issue-item { border: 1px solid var(--border); border-left-width: 4px; border-radius: 8px; padding: 8px 10px; margin-bottom: 8px; background: #fff; font-size: 12px; }
  .ux-err { border-left-color: var(--fail); background: #fff5f5; }
  .ux-warn { border-left-color: var(--warn); background: #fffbeb; }
  .ux-idx { display: inline-flex; align-items: center; justify-content: center; width: 17px; height: 17px; border-radius: 999px; background: #0f172a; color: #fff; font-size: 10px; font-weight: 700; margin-right: 4px; }
  .ux-msg { margin-top: 3px; color: var(--text); }
  .ux-tip { margin-top: 3px; color: var(--text-2); font-size: 11.5px; }
  .wf-list { display: flex; flex-direction: column; gap: 6px; }
  .wf-row { display: grid; grid-template-columns: 200px 1fr 56px; gap: 8px; align-items: center; font-size: 11.5px; }
  .wf-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-2); }
  .wf-track { height: 10px; background: #e2e8f0; border-radius: 999px; overflow: hidden; }
  .wf-bar { height: 100%; border-radius: 999px; }
  .wf-pass { background: var(--brand); }
  .wf-warn { background: var(--warn); }
  .wf-fail { background: var(--fail); }
  .wf-ms { text-align: right; font-family: ui-monospace, monospace; color: var(--muted); }
  .trend-card { background: var(--surface); border: 1px solid var(--border); border-left: 5px solid var(--brand); border-radius: 12px; padding: 14px 18px; margin-bottom: 18px; font-size: 13px; }
  .trend-grid { display: flex; flex-wrap: wrap; gap: 16px; margin-top: 6px; }
  /* Report 3.0 Observability: Route Coverage, Page Flow Graph, 3-Lane Waterfall, CPU Flame */
  .obs-card { margin-bottom: 18px; }
  .obs-head { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 10px; margin-bottom: 12px; }
  .obs-head h2 { margin: 0; }
  .obs-sub { font-size: 12px; color: var(--muted); margin-top: 3px; }
  .rc-score { font-size: 24px; font-weight: 800; letter-spacing: -0.02em; }
  .rc-score span { font-size: 13px; font-weight: 600; color: var(--muted); }
  .rc-bar-track { height: 10px; border-radius: 999px; background: #e2e8f0; overflow: hidden; margin-bottom: 12px; }
  .rc-bar-fill { height: 100%; border-radius: 999px; transition: width .25s ease; }
  .rc-pkg-row { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 12px; }
  .rc-pkg-pill { font-size: 11.5px; padding: 3px 10px; border-radius: 999px; background: var(--surface-2); border: 1px solid var(--border); color: var(--text-2); }
  .rc-lists { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 14px; }
  .rc-list-title { font-size: 12px; font-weight: 700; color: var(--text-2); margin-bottom: 6px; }
  .rc-tags { display: flex; flex-wrap: wrap; gap: 6px; }
  .rc-tag { font-family: ui-monospace, monospace; font-size: 11px; padding: 3px 8px; border-radius: 6px; border: 1px solid transparent; }
  .rc-tag--hit { background: #f0fdf4; color: #166534; border-color: #bbf7d0; }
  .rc-tag--miss { background: #fff7ed; color: #9a3412; border-color: #fed7aa; }
  .fg-legend { display: flex; flex-wrap: wrap; gap: 12px; font-size: 11.5px; color: var(--text-2); align-items: center; }
  .fg-legend i { display: inline-block; width: 9px; height: 9px; border-radius: 999px; margin-right: 4px; vertical-align: middle; }
  .fg-svg-wrap { overflow-x: auto; padding: 8px; background: var(--surface-2); border: 1px solid var(--border); border-radius: 10px; }
  .tl-waterfall { border: 1px solid var(--border); border-radius: 10px; padding: 10px 12px; background: #fff; }
  .tl-header { display: flex; flex-direction: column; gap: 6px; padding-bottom: 8px; border-bottom: 1px dashed var(--border); margin-bottom: 8px; }
  .tl-legend { display: flex; flex-wrap: wrap; gap: 14px; font-size: 11.5px; color: var(--text-2); }
  .tl-swatch { display: inline-block; width: 10px; height: 10px; border-radius: 3px; margin-right: 4px; vertical-align: middle; }
  .tl-ruler { display: flex; justify-content: space-between; font-family: ui-monospace, monospace; font-size: 10.5px; color: var(--muted); padding-left: 220px; padding-right: 60px; }
  @media (max-width: 780px) { .tl-ruler { padding-left: 0; padding-right: 0; } }
  .tl-group-title { font-size: 11px; font-weight: 700; color: var(--muted); text-transform: uppercase; letter-spacing: 0.03em; margin: 8px 0 4px; }
  .tl-row { display: grid; grid-template-columns: 220px 1fr 60px; gap: 8px; align-items: center; font-size: 11.5px; margin-bottom: 4px; }
  @media (max-width: 780px) { .tl-row { grid-template-columns: 140px 1fr 50px; } }
  .tl-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-2); }
  .tl-badge { display: inline-block; font-size: 9.5px; font-weight: 700; padding: 1px 5px; border-radius: 4px; margin-right: 3px; vertical-align: middle; }
  .tl-b-step { background: #dbeafe; color: #1d4ed8; }
  .tl-b-net { background: #ede9fe; color: #6d28d9; }
  .tl-b-sd { background: #ccfbf1; color: #0f766e; }
  .tl-track { position: relative; height: 12px; background: #f1f5f9; border-radius: 6px; overflow: hidden; }
  .tl-bar { position: absolute; top: 1px; bottom: 1px; border-radius: 4px; min-width: 4px; }
  .tl-pulse { position: absolute; top: 1px; bottom: 1px; width: 6px; border-radius: 999px; }
  .wf-net { background: #7c3aed; }
  .wf-pass-net { background: #4f46e5; }
  .wf-sd { background: #0d9488; }
  .tl-ms { text-align: right; font-family: ui-monospace, monospace; font-size: 11px; color: var(--muted); }
  .cpu-flame-list { display: flex; flex-direction: column; gap: 7px; }
  .cpu-row { display: grid; grid-template-columns: minmax(180px, 300px) 1fr 112px; gap: 10px; align-items: center; font-size: 12px; }
  @media (max-width: 780px) { .cpu-row { grid-template-columns: 140px 1fr 86px; } }
  .cpu-fn { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .cpu-loc { color: var(--muted); font-size: 11px; margin-left: 4px; }
  .cpu-track { height: 14px; background: #f1f5f9; border-radius: 6px; overflow: hidden; }
  .cpu-bar { height: 100%; border-radius: 6px; }
  .cpu-stat { text-align: right; font-family: ui-monospace, monospace; font-size: 11.5px; color: var(--text-2); }
`;
