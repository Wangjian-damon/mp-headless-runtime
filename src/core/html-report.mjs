import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateGate } from './gate.mjs';
import { redactForEvidence, redactNetworkLogs, redactString, sanitizeStateForTrace } from './redaction.mjs';
import { REPORT_CSS } from './report/report-styles.mjs';
import { renderReportClientScript } from './report/report-client-script.mjs';
import {
  renderRouteCoverageCard,
  renderFlowGraphSvg,
  renderTimelineWaterfallHtml,
  renderCpuFlameSummaryHtml
} from './report/report-charts.mjs';

function esc(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtJson(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'string') return val;
  try {
    return JSON.stringify(val, null, 2);
  } catch {
    return String(val);
  }
}

function summarizeTaroPageData(pageData) {
  const data = pageData?.data;
  if (!data || typeof data !== 'object' || !data.root || !Array.isArray(data.root.cn)) {
    return null;
  }
  const businessFields = {};
  for (const [k, v] of Object.entries(data)) {
    if (k === 'root' || k === '__webviewId__') continue;
    businessFields[k] = v;
  }
  const textSnippets = [];
  const seen = new WeakSet();
  const walk = (node, depth = 0) => {
    if (!node || typeof node !== 'object' || depth > 8 || textSnippets.length >= 30 || seen.has(node)) return;
    seen.add(node);
    if (Array.isArray(node)) {
      for (const ch of node) walk(ch, depth + 1);
      return;
    }
    if (typeof node.v === 'string' && node.v.trim()) {
      textSnippets.push(node.v.trim().slice(0, 80));
    }
    if (typeof node.placeholder === 'string' && node.placeholder.trim()) {
      textSnippets.push(`[input placeholder="${node.placeholder.trim().slice(0, 40)}"]`);
    }
    if (Array.isArray(node.cn)) {
      for (const ch of node.cn) walk(ch, depth + 1);
    }
  };
  walk(data.root.cn, 0);
  return {
    isTaroTree: true,
    rootChildrenCount: data.root.cn.length,
    ...(Object.keys(businessFields).length > 0 ? { businessFields } : {}),
    extractedTexts: textSnippets
  };
}

function summarizeUniAppPageData(pageData) {
  if (!pageData || typeof pageData !== 'object') return null;
  if (pageData.uniState && typeof pageData.uniState === 'object' && Object.keys(pageData.uniState).length > 0) {
    return {
      isUniApp: true,
      vmState: pageData.uniState
    };
  }
  const data = pageData.data;
  if (!data || typeof data !== 'object') return null;
  const isCompiledUniV3 = Object.prototype.hasOwnProperty.call(data, '$eS') && Object.prototype.hasOwnProperty.call(data, 'uP');
  if (!isCompiledUniV3) return null;
  const readableFields = {};
  for (const [k, v] of Object.entries(data)) {
    if (k === 'eO' || k === 'uR' || k === 'uRIF' || k === 'uI' || k === 'uT' || k === 'uP' || k === 'uS' || k === '$eS' || k === '$eA' || /^r\d+$/.test(k)) {
      continue;
    }
    if (typeof v === 'string' && /^e\d+_[a-zA-Z0-9_-]+$/.test(v)) continue;
    readableFields[k] = v;
  }
  return Object.keys(readableFields).length > 0
    ? { isUniApp: true, compiledDataFields: readableFields }
    : null;
}

async function embedScreenshot(runDir, relPath) {
  if (!relPath) return null;
  try {
    const abs = path.join(runDir, relPath);
    const buf = await fs.readFile(abs);
    return `data:image/png;base64,${buf.toString('base64')}`;
  } catch {
    return null;
  }
}

function humanizeStep(st) {
  const target = st.target || '';
  switch (st.op) {
    case 'waitText': return `等待页面出现「${target}」`;
    case 'waitForSelector': return `等待元素「${target}」挂载就绪`;
    case 'text': return `确认页面展示「${target}」`;
    case 'absentText': return `确认页面未出现「${target}」`;
    case 'tap': return `点击「${target || '目标元素'}」`;
    case 'longpress': return `长按「${target || '目标元素'}」`;
    case 'switchTab': return `切换底部 Tab 至 ${target}`;
    case 'back': return `返回上一页面（${target || 'delta=1'}）`;
    case 'trigger':
    case 'selectorTrigger': return `触发元素事件「${target}」`;
    case 'extract': return `提取上下文变量「${target}」`;
    case 'timeout': return `用例执行超时熔断`;
    case 'input': return `在输入框填入内容`;
    case 'blur': return `触发输入框失焦校验`;
    case 'change': return `切换控件「${target}」为 ${JSON.stringify(st.expected)}`;
    case 'confirm': return `提交输入确认`;
    case 'scroll':
      if (st.actual === 'reachBottom' || st.actual === 'scrollToLower') return '滚动触底加载更多';
      if (st.actual === 'pullDownRefresh') return '下拉刷新页面数据';
      return '滚动页面';
    case 'routeAssert': return `确认当前位于页面 ${target}`;
    case 'requestAssert': return `核验接口请求（含 ${target}）`;
    case 'storageAssert': return `核验本地缓存「${target}」`;
    case 'toastAssert': return `确认弹出提示「${st.expected ?? target}」`;
    case 'modalAssert': return `确认弹出弹窗「${st.expected ?? target}」`;
    case 'navTitleAssert': return `确认顶部标题为「${target}」`;
    case 'layoutAssert':
      if (target === 'noHorizontalOverflow') return '检查页面排版无横向溢出';
      if (target === 'noOverlap') return '检查卡片/按钮无重叠遮挡';
      if (target === 'noTextTruncation') return '检查关键文案无截断';
      return '检查页面元素尺寸与布局边界';
    case 'visualDiff': return '与视觉基线截图逐像素比对';
    case 'visible': return `确认元素「${target}」可见`;
    case 'hidden': return `确认元素「${target}」已隐藏`;
    case 'elementCount': return `确认列表元素数量符合预期（${st.expected}）`;
    case 'runtimeIdentityAssert': return '核验运行中代码版本身份一致';
    case 'expectAssert': return `编程断言「${target || 'expect'}」`;
    case 'uxAudit': return `执行页面 UX 体验与性能体检（${target || 'UX'}）`;
    case 'screenshot': return '采集页面关键状态截图';
    case 'unhandledRejection': return '捕获未处理异步异常（Promise Rejection）';
    case 'wait': return null;
    default: return null;
  }
}

function humanizeStatus(status) {
  if (status === 'PASS') return { label: '通过', cls: 'pill-pass' };
  if (status === 'FLAKY') return { label: '抖动通过', cls: 'pill-warn' };
  if (status === 'EXPECTED_FAIL') return { label: '已知缺口', cls: 'pill-warn' };
  if (status === 'UNEXPECTED_PASS') return { label: '意外通过', cls: 'pill-fail' };
  if (status === 'SKIPPED') return { label: '已跳过', cls: 'pill-warn' };
  if (status === 'FAIL') return { label: '未通过', cls: 'pill-fail' };
  if (status === 'ERROR') return { label: '运行异常', cls: 'pill-fail' };
  if (status === 'UNSUPPORTED') return { label: '能力不支持', cls: 'pill-warn' };
  if (status === 'BLOCKED') return { label: '环境阻塞', cls: 'pill-warn' };
  return { label: status, cls: 'pill-warn' };
}

function humanizeEvidenceLevel(level) {
  if (level === 'HEADLESS_LOGIC') return '无头逻辑引擎验证（Node 运行时，不含像素排版）';
  if (level === 'BROWSER_VISUAL') return '无头逻辑驱动交互 + Chromium DOM 投影排版与命中校验';
  if (level === 'HYBRID') return '混合双引擎自动分流（无头高速引擎 + 官方模拟器高风险兜底）';
  if (level === 'OFFICIAL_SIMULATOR') return '微信官方开发者工具模拟器验证';
  return level || '未知';
}

function buildApprovalDecision(gate, manifest, results) {
  const failedCases = results.filter(
    (r) => r.status !== 'PASS' && r.status !== 'FLAKY' && r.status !== 'EXPECTED_FAIL'
  );
  const flakyCases = results.filter((r) => r.status === 'FLAKY');
  const expectedFailCases = results.filter((r) => r.status === 'EXPECTED_FAIL');
  const risk = manifest.riskProfile || {};

  if (gate.layerVerdict === 'BLOCKED') {
    return {
      tone: 'warn',
      badge: '环境阻塞 · 暂无法判定',
      headline: '测试环境存在外部依赖阻塞，本次未完成有效验收',
      advice: '请先处理环境或登录授权阻塞项后重新执行验收。'
    };
  }
  if (!gate.ok || failedCases.length > 0) {
    return {
      tone: 'fail',
      badge: '不建议放行 · 发现阻塞问题',
      headline: `本次共验证 ${results.length} 个业务场景，其中 ${failedCases.length} 个场景未通过或发生异常`,
      advice: '请开发先修复下方列出的阻塞项，复测通过后再推进合入或提测。'
    };
  }
  if (risk.requiresOfficialVerify && manifest.evidenceLevel !== 'OFFICIAL_SIMULATOR') {
    return {
      tone: 'warn',
      badge: '常规回归通过 · 发版前需官方复验',
      headline: `本次 ${results.length} 个自动化业务场景达到门禁要求（耗时 ${(manifest.timings?.totalMs / 1000).toFixed(2)}s），可支持日常合入`,
      advice: '检测到工程包含微信原生组件或原生 API，正式发版前请使用官方模拟器或真机复验相关高风险能力。'
    };
  }
  if (flakyCases.length > 0 || expectedFailCases.length > 0) {
    return {
      tone: 'warn',
      badge: '带提示通过 · 含抖动或已知缺口',
      headline: `本次验证 ${results.length} 个场景无新增回归（含 ${flakyCases.length} 个抖动通过、${expectedFailCases.length} 个已登记已知缺口）`,
      advice: '可按策略放行日常合入，建议持续收敛抖动用例并按截止日期修复已登记的产品缺口。'
    };
  }
  if (manifest.filtered) {
    return {
      tone: 'pass',
      badge: '增量回归通过 · 适合日常改动合入',
      headline: `本次定向验证的 ${results.length} 个增量场景全部通过（耗时 ${(manifest.timings?.totalMs / 1000).toFixed(2)}s）`,
      advice: '增量逻辑与页面表现正常；正式发版前建议补跑全量回归契约。'
    };
  }
  return {
    tone: 'pass',
    badge: '验收通过 · 建议放行',
    headline: `全部 ${results.length} 个业务场景、${gate.summary?.passedAssertions ?? 0} 项核验点均已通过（耗时 ${(manifest.timings?.totalMs / 1000).toFixed(2)}s）`,
    advice: '未发现逻辑回归、接口异常或基础排版问题，证据链完整且未被篡改。'
  };
}

async function computeRunOverRunDiff(compareRunDir, curManifest, curResults) {
  if (!compareRunDir) return null;
  try {
    const absPrev = path.resolve(compareRunDir);
    const prevManifest = JSON.parse(await fs.readFile(path.join(absPrev, 'manifest.json'), 'utf8'));
    const prevResults = JSON.parse(await fs.readFile(path.join(absPrev, 'results.json'), 'utf8'));
    const prevByCase = new Map(prevResults.map((r) => [r.caseId, r]));
    const isOk = (st) => st === 'PASS' || st === 'FLAKY';

    const regressions = [];
    const fixed = [];
    const latencyDeltas = [];
    for (const r of curResults) {
      const prev = prevByCase.get(r.caseId);
      if (!prev) continue;
      if (isOk(prev.status) && !isOk(r.status)) {
        regressions.push({ caseId: r.caseId, prevStatus: prev.status, status: r.status });
      } else if (!isOk(prev.status) && isOk(r.status)) {
        fixed.push({ caseId: r.caseId, prevStatus: prev.status, status: r.status });
      }
      const deltaMs = Math.round(((r.durationMs || 0) - (prev.durationMs || 0)) * 10) / 10;
      latencyDeltas.push({ caseId: r.caseId, prevMs: prev.durationMs || 0, curMs: r.durationMs || 0, deltaMs });
    }
    latencyDeltas.sort((a, b) => b.deltaMs - a.deltaMs);
    const prevTotalMs = prevManifest.timings?.totalMs ?? 0;
    const curTotalMs = curManifest.timings?.totalMs ?? 0;
    const totalMsDelta = Math.round((curTotalMs - prevTotalMs) * 10) / 10;
    const uxDelta =
      curManifest.uxSummary && prevManifest.uxSummary
        ? Math.round((curManifest.uxSummary.avgScore - prevManifest.uxSummary.avgScore) * 10) / 10
        : null;
    return {
      prevRunId: prevManifest.runId,
      prevCreatedAt: prevManifest.createdAt,
      regressions,
      fixed,
      totalMsDelta,
      totalPctDelta: prevTotalMs > 0 ? Math.round((totalMsDelta / prevTotalMs) * 1000) / 10 : 0,
      uxDelta,
      slowestRegressions: latencyDeltas.filter((d) => d.deltaMs > 0).slice(0, 3)
    };
  } catch {
    return null;
  }
}

export async function generateHtmlReport(runDir, options = {}) {
  const absDir = path.resolve(runDir);
  const manifest = JSON.parse(await fs.readFile(path.join(absDir, 'manifest.json'), 'utf8'));
  const results = redactForEvidence(JSON.parse(await fs.readFile(path.join(absDir, 'results.json'), 'utf8')));
  const contract = redactForEvidence(JSON.parse(await fs.readFile(path.join(absDir, 'contract.json'), 'utf8')));
  const seal = JSON.parse(await fs.readFile(path.join(absDir, 'seal.json'), 'utf8'));
  const gate = await evaluateGate(absDir);
  const runDiff = await computeRunOverRunDiff(options.compareRunDir || null, manifest, results);

  const contractCaseMap = new Map((contract.cases || []).map((c) => [c.id, c]));

  // Pre-embed all screenshots and load sealed trace bundles for single-file offline Trace Viewer
  const shotMap = new Map();
  const traceMap = new Map();
  for (const r of results) {
    if (r.tracePath) {
      try {
        const traceRaw = await fs.readFile(path.join(absDir, r.tracePath), 'utf8');
        const parsedTrace = redactForEvidence(JSON.parse(traceRaw));
        traceMap.set(r.tracePath, parsedTrace);
        for (const f of parsedTrace.steps || []) {
          for (const p of [f.screenshot, f.beforeScreenshot]) {
            if (p && !shotMap.has(p)) {
              shotMap.set(p, await embedScreenshot(absDir, p));
            }
          }
        }
      } catch {
        // ignore missing trace file
      }
    }
    for (const s of r.steps || []) {
      if (s.screenshot?.path && !shotMap.has(s.screenshot.path)) {
        shotMap.set(s.screenshot.path, await embedScreenshot(absDir, s.screenshot.path));
      }
      if (s.visualDiff) {
        for (const key of ['baselinePath', 'currentPath', 'diffPath']) {
          const p = s.visualDiff[key];
          if (p && !shotMap.has(p)) {
            shotMap.set(p, await embedScreenshot(absDir, p));
          }
        }
      }
    }
    for (const sc of r.screenshots || []) {
      if (sc.path && !shotMap.has(sc.path)) {
        shotMap.set(sc.path, await embedScreenshot(absDir, sc.path));
      }
    }
  }

  const passedCount = results.filter((r) => r.status === 'PASS' || r.status === 'FLAKY').length;
  const flakyCount = results.filter((r) => r.status === 'FLAKY').length;
  const expectedFailCount = results.filter((r) => r.status === 'EXPECTED_FAIL').length;
  const failedCount = results.filter(
    (r) => r.status === 'FAIL' || r.status === 'ERROR' || r.status === 'UNEXPECTED_PASS'
  ).length;
  const unsupportedCount = results.filter(
    (r) => r.status === 'UNSUPPORTED' || r.status === 'BLOCKED' || r.status === 'SKIPPED'
  ).length;
  const passRate = results.length ? Math.round((passedCount / results.length) * 100) : 0;
  const decision = buildApprovalDecision(gate, manifest, results);

  // --- SECTION A: Approver-Facing Human Scenario Cards ---
  const risk = manifest.riskProfile || {};
  const nativeComps = (risk.nativeComponentsFound || []).map((c) => c.tag);
  const nativeApis = (risk.nativeApisFound || []).map((a) => `wx.${a.api}`);
  const pluginRefs = (risk.pluginsFound || []).map((p) => p.plugin);
  const wxStubs = manifest.wxApiStubsUsed || [];

  const humanIssues = [];
  for (const r of results) {
    if (r.status !== 'PASS') {
      const def = contractCaseMap.get(r.caseId) || {};
      const title = def.title || r.caseId;
      const failedAsserts = (r.assertions || []).filter((a) => !a.pass);
      const plainReason = r.errorMessage
        ? `页面执行时发生异常：${r.errorMessage}`
        : failedAsserts.length
        ? `核验未通过：${failedAsserts.map((a) => `${a.op}（期望 ${fmtJson(a.expected)}，实际 ${fmtJson(a.actual)}）`).join('；')}`
        : `场景状态为 ${r.status}`;
      humanIssues.push({ title, caseId: r.caseId, route: r.route, status: r.status, reason: plainReason });
    }
  }

  const approverScenarioCards = results.map((r, idx) => {
    const def = contractCaseMap.get(r.caseId) || {};
    const title = def.title || r.caseId;
    const summary = def.summary || `访问 ${r.route || ''} 并验证核心交互与状态`;
    const stInfo = humanizeStatus(r.status);
    const passedAsserts = (r.assertions || []).filter((a) => a.pass).length;
    const totalAsserts = (r.assertions || []).length;

    // Pick best representative screenshot (prefer explicit screenshot, else last step trace screenshot)
    const stepShots = (r.steps || []).filter((s) => s.screenshot?.path && shotMap.get(s.screenshot.path));
    const explicitShot = stepShots.find((s) => s.screenshot.tag === 'explicit');
    const heroShot = explicitShot || stepShots[stepShots.length - 1] || null;
    const heroUri = heroShot ? shotMap.get(heroShot.screenshot.path) : null;

    // Build concise natural-language journey bullets
    const journeySteps = (r.steps || [])
      .map((s) => ({ text: humanizeStep(s), status: s.status }))
      .filter((x) => x.text);

    const journeyHtml = journeySteps.length
      ? `<ol class="journey-list">${journeySteps.map((js) => `<li class="j-${js.status === 'PASS' ? 'ok' : 'bad'}">${esc(js.text)}</li>`).join('')}</ol>`
      : '';

    const failCallout = r.status !== 'PASS'
      ? `<div class="human-fail-note"><strong>问题说明：</strong>${esc(r.errorMessage || '部分业务断言未满足，请点击右上角切换到「开发与审计视图」查看详细比对与堆栈。')}</div>`
      : '';

    return `<div class="scenario-card ${r.status !== 'PASS' ? 'scenario-card--fail' : ''}">
      <div class="scenario-main">
        <div class="scenario-head">
          <span class="pill ${stInfo.cls}">${esc(stInfo.label)}</span>
          <h3 class="scenario-title">${esc(title)}</h3>
          <span class="scenario-time">${r.durationMs}ms</span>
        </div>
        <p class="scenario-desc">${esc(summary)}</p>
        <div class="scenario-tags">
          <span>页面 <code>${esc(r.route || '-')}</code></span>
          ${r.routing ? `<span>引擎 <code>${esc(r.routing.providerUsed)}${r.routing.fallback ? '（降级）' : ''}</code></span>` : ''}
          <span>通过核验 ${passedAsserts}/${totalAsserts} 项</span>
          <span>拦截接口 ${(r.networkLogs || []).length} 次</span>
          <a href="javascript:void(0)" class="jump-dev" onclick="openDevCase(${idx})">查看底层日志与全步截图 →</a>
        </div>
        ${failCallout}
        ${journeyHtml}
      </div>
      ${heroUri ? `<div class="scenario-thumb">
        <img src="${heroUri}" alt="${esc(title)}" data-caption="${esc(`${title} · 实拍页面截图`)}" onclick="openLightbox(this.src, this.dataset.caption)" />
        <div class="thumb-cap">点击放大查看页面实拍</div>
      </div>` : `<div class="scenario-thumb scenario-thumb--empty"><span>${r.status === 'ERROR' ? '页面启动异常<br/>未生成截图' : manifest.provider === 'browser-visual' ? '纯文本/接口核验<br/>未触发截图步骤' : '逻辑层快速模式<br/>未采集页面截图'}</span></div>`}
    </div>`;
  }).join('');

  // --- SECTION B: Developer & Machine Audit View + Interactive Trace Viewer ---
  const embeddedTraces = {};
  const devCaseHtmlBlocks = results.map((r, idx) => {
    const isFail = r.status !== 'PASS';
    const def = contractCaseMap.get(r.caseId) || {};
    const passedAsserts = (r.assertions || []).filter((a) => a.pass).length;
    const totalAsserts = (r.assertions || []).length;
    const badgeClass =
      r.status === 'PASS'
        ? 'badge-pass'
        : r.status === 'UNSUPPORTED' || r.status === 'BLOCKED' || r.status === 'FLAKY' || r.status === 'EXPECTED_FAIL' || r.status === 'SKIPPED'
        ? 'badge-warn'
        : 'badge-fail';

    const traceBundle = r.tracePath ? traceMap.get(r.tracePath) : null;
    const caseViewportW = r.uxAudit?.viewport?.width || manifest.device?.viewport?.width || 375;
    const caseViewportH = r.uxAudit?.viewport?.height || manifest.device?.viewport?.height || 812;
    if (traceBundle && Array.isArray(traceBundle.steps) && traceBundle.steps.length > 0) {
      embeddedTraces[idx] = traceBundle.steps.map((f) => ({
        step: f.step ?? f.stepIndex ?? 0,
        op: f.op,
        target: f.target,
        status: f.status,
        durationMs: f.durationMs,
        viewportW: caseViewportW,
        viewportH: caseViewportH,
        beforeScreenshot: f.beforeScreenshot ? shotMap.get(f.beforeScreenshot) || null : null,
        screenshot: f.screenshot ? shotMap.get(f.screenshot) || null : null,
        actionPoint: f.actionPoint || null,
        actionRect: f.actionRect || null,
        stateDiff: Array.isArray(f.stateDiff) ? sanitizeStateForTrace(f.stateDiff.slice(0, 16)) : [],
        wxml: f.wxml ? redactString(String(f.wxml).slice(0, 12000)) : null,
        pageData: f.pageData ? sanitizeStateForTrace(f.pageData) : null,
        networkDelta: redactNetworkLogs((f.networkDelta || []).slice(0, 12))
      }));
    }

    const stepsRows = (r.steps || []).map((st, sIdx) => {
      const stClass = st.status === 'PASS' ? 'st-pass' : st.status === 'UNSUPPORTED' ? 'st-warn' : 'st-fail';
      const dataUri = st.screenshot?.path ? shotMap.get(st.screenshot.path) : null;
      const diffHtml =
        st.expected !== null || st.actual !== null
          ? `<div class="step-io">
              ${st.expected !== null ? `<div><span class="io-label">Expected:</span> <code>${esc(fmtJson(st.expected))}</code></div>` : ''}
              ${st.actual !== null ? `<div><span class="io-label">Actual:</span> <code>${esc(fmtJson(st.actual))}</code></div>` : ''}
            </div>`
          : '';
      const imgHtml = dataUri
        ? `<div class="step-shot"><img src="${dataUri}" alt="${esc(st.screenshot.path)}" data-caption="${esc(st.screenshot.path)}" onclick="openLightbox(this.src, this.dataset.caption)" /><div class="shot-cap">${esc(st.screenshot.tag || 'screenshot')} · 点击放大</div></div>`
        : '';
      let visualDiffHtml = '';
      if (st.visualDiff) {
        const bUri = st.visualDiff.baselinePath ? shotMap.get(st.visualDiff.baselinePath) : null;
        const cUri = st.visualDiff.currentPath ? shotMap.get(st.visualDiff.currentPath) : null;
        const dUri = st.visualDiff.diffPath ? shotMap.get(st.visualDiff.diffPath) : null;
        const ratioPct = ((st.visualDiff.metrics?.diffRatio ?? 0) * 100).toFixed(3);
        const maskedNote =
          st.visualDiff.metrics?.maskedRegions > 0
            ? ` · 已遮罩 ${st.visualDiff.metrics.maskedRegions} 处动态区域`
            : '';
        const sliderId = `vslider-${idx}-${sIdx}`;
        const sliderHtml =
          bUri && cUri
            ? `<div class="diff-slider-box">
                <div class="shot-cap">交互滑块对比（左 Baseline / 右 Current${maskedNote}）</div>
                <div class="diff-slider-stage" id="${sliderId}">
                  <img src="${cUri}" class="diff-slider-base" alt="Current" />
                  <div class="diff-slider-clip" style="width:50%"><img src="${bUri}" alt="Baseline" /></div>
                </div>
                <input type="range" min="0" max="100" value="50" class="diff-range" oninput="updateDiffSlider('${sliderId}', this.value)" />
              </div>`
            : '';
        visualDiffHtml = `<div class="diff-trio">
          ${bUri ? `<div class="diff-col"><div class="shot-cap">Baseline 基线</div><img src="${bUri}" onclick="openLightbox(this.src, 'Baseline')" /></div>` : ''}
          ${cUri ? `<div class="diff-col"><div class="shot-cap">Current 本次</div><img src="${cUri}" onclick="openLightbox(this.src, 'Current')" /></div>` : ''}
          ${dUri ? `<div class="diff-col"><div class="shot-cap">Pixel Diff (${ratioPct}%${maskedNote})</div><img src="${dUri}" onclick="openLightbox(this.src, 'Diff (${ratioPct}%)')" /></div>` : ''}
        </div>${sliderHtml}`;
      }

      return `<div class="step-row ${stClass}">
        <div class="step-main">
          <span class="step-idx">#${st.index}</span>
          <span class="step-op">${esc(st.op)}</span>
          <span class="step-target">${esc(st.target)}</span>
          <span class="step-status ${stClass}">${esc(st.status)}</span>
          <span class="step-ms">${st.durationMs}ms</span>
        </div>
        ${diffHtml}
        ${imgHtml}
        ${visualDiffHtml}
      </div>`;
    }).join('');

    const traceFrames = embeddedTraces[idx] || [];
    const filmstripHtml = traceFrames.some((f) => f.screenshot)
      ? `<div class="trace-filmstrip">${traceFrames
          .map(
            (f, fi) =>
              `<button class="film-card ${fi === 0 ? 'active' : ''}" onclick="selectTraceFrame(${idx}, ${fi})">
                ${f.screenshot ? `<img src="${f.screenshot}" alt="#${f.step}" />` : '<div class="film-empty">无图</div>'}
                <div class="film-cap">#${f.step} ${esc(f.op)} · ${f.durationMs}ms</div>
              </button>`
          )
          .join('')}</div>`
      : '';
    const traceViewerHtml = traceFrames.length
      ? `${filmstripHtml}<div class="trace-viewer" id="trace-viewer-${idx}">
          <div class="trace-rail" id="trace-rail-${idx}">
            ${traceFrames
              .map(
                (f, fi) => `<button class="trace-step-btn ${fi === 0 ? 'active' : ''}" onclick="selectTraceFrame(${idx}, ${fi})">
                  <span class="trace-dot ${f.status === 'PASS' ? 'dot-pass' : f.status === 'UNSUPPORTED' ? 'dot-warn' : 'dot-fail'}"></span>
                  <span class="trace-step-label">#${f.step} ${esc(f.op)} ${esc(String(f.target || '').slice(0, 22))}</span>
                  <span class="trace-step-ms">${f.durationMs}ms</span>
                </button>`
              )
              .join('')}
          </div>
          <div class="trace-inspector" id="trace-inspector-${idx}"></div>
        </div>`
      : '<div class="empty-note">当前模式未保留逐步骤 Trace（可使用 <code>--trace on</code> 或 <code>--trace retain-on-failure</code> 开启）</div>';

    // --- Report 2.0: Visual Issue Overlay + UX Scorecard + Step Waterfall ---
    const uxAuditData = r.uxAudit || null;
    const uxCaseShot = (() => {
      const explicit = (r.screenshots || []).find((s) => s.path && shotMap.get(s.path));
      if (explicit) return shotMap.get(explicit.path);
      const stepWithShot = (r.steps || []).slice().reverse().find((s) => s.screenshot?.path && shotMap.get(s.screenshot.path));
      return stepWithShot ? shotMap.get(stepWithShot.screenshot.path) : null;
    })();
    const overlayIssues = [];
    if (uxAuditData && Array.isArray(uxAuditData.issues)) {
      for (const iss of uxAuditData.issues) {
        if (iss.rect && iss.rect.width > 0 && iss.rect.height > 0) {
          overlayIssues.push(iss);
        }
      }
    }
    // Also surface bounding rects from failed layoutAssert steps as overlays
    for (const st of r.steps || []) {
      if (st.op === 'layoutAssert' && st.status !== 'PASS' && st.actual && typeof st.actual === 'object') {
        for (const listKey of ['overlaps', 'truncated', 'overflowing']) {
          for (const item of st.actual[listKey] || []) {
            if (item.rect && item.rect.width > 0 && item.rect.height > 0) {
              overlayIssues.push({
                rule: st.target || listKey,
                severity: 'error',
                selector: item.className || item.tag || st.target,
                message: `布局异常 (${listKey}): ${item.text || item.tag || ''}`,
                rect: item.rect
              });
            }
          }
        }
      }
    }
    const overlayBoxesHtml =
      uxCaseShot && overlayIssues.length > 0
        ? overlayIssues
            .map((iss, oi) => {
              const leftPct = Math.max(0, Math.min(98, (iss.rect.x / caseViewportW) * 100));
              const topPct = Math.max(0, Math.min(98, (iss.rect.y / caseViewportH) * 100));
              const wPct = Math.max(2, Math.min(100 - leftPct, (iss.rect.width / caseViewportW) * 100));
              const hPct = Math.max(1.5, Math.min(100 - topPct, (iss.rect.height / caseViewportH) * 100));
              const cls = iss.severity === 'error' ? 'ov-err' : 'ov-warn';
              return `<div class="ov-box ${cls}" title="${esc(iss.message || iss.rule)}" style="left:${leftPct.toFixed(2)}%;top:${topPct.toFixed(2)}%;width:${wPct.toFixed(2)}%;height:${hPct.toFixed(2)}%;"><span>${oi + 1}</span></div>`;
            })
            .join('')
        : '';

    const maxStepMs = Math.max(1, ...(r.steps || []).map((s) => Number(s.durationMs) || 0));
    const timelineHtml = renderTimelineWaterfallHtml(r.timeline);
    const waterfallHtml = timelineHtml || ((r.steps || []).length
      ? `<div class="wf-list">${(r.steps || [])
          .map((st) => {
            const pct = Math.max(2, Math.min(100, Math.round(((Number(st.durationMs) || 0) / maxStepMs) * 100)));
            const barCls = st.status === 'PASS' ? (st.durationMs > 500 ? 'wf-warn' : 'wf-pass') : 'wf-fail';
            return `<div class="wf-row">
              <div class="wf-label">#${st.index} <code>${esc(st.op)}</code> ${esc(String(st.target || '').slice(0, 26))}</div>
              <div class="wf-track"><div class="wf-bar ${barCls}" style="width:${pct}%"></div></div>
              <div class="wf-ms">${st.durationMs}ms</div>
            </div>`;
          })
          .join('')}</div>`
      : '<div class="empty-note">无步骤耗时记录</div>');

    const uxPanelHtml = `<div class="ux-panel">
      ${uxAuditData ? `<div class="ux-score-bar">
        <div class="ux-score-badge ${uxAuditData.score >= 85 ? 'pill-pass' : uxAuditData.score >= 65 ? 'pill-warn' : 'pill-fail'}">UX 体验分 ${uxAuditData.score} / 100 (${esc(uxAuditData.grade)})</div>
        <span>严重问题 <strong>${uxAuditData.errorCount}</strong></span>
        <span>体验建议 <strong>${uxAuditData.warningCount}</strong></span>
        <span>setData <strong>${uxAuditData.telemetry?.setDataCalls ?? 0}</strong> 次（峰值 ${((uxAuditData.telemetry?.setDataMaxBytes ?? 0) / 1024).toFixed(1)}KB）</span>
        <span>最高点击延迟 <strong>${uxAuditData.telemetry?.maxTapLatencyMs ?? 0}ms</strong></span>
        ${uxAuditData.telemetry?.deadTapCount ? `<span style="color:var(--warn)">疑似死点 <strong>${uxAuditData.telemetry.deadTapCount}</strong></span>` : ''}
      </div>` : '<div class="empty-note">本次未开启 UX 自动体检（可在 CLI 附加 <code>--ux-audit</code> 或在测试中调用 <code>expect(page).toPassUxAudit()</code>）。</div>'}
      ${r.playwrightTracePath ? `<div class="risk-callout" style="margin:8px 0"><strong>Playwright 原生 Trace 已生成：</strong>可执行 <code>npx playwright show-trace ${esc(path.join(absDir, r.playwrightTracePath))}</code> 在官方 Trace Viewer 中交互回放。</div>` : ''}
      <div class="ux-grid">
        ${uxCaseShot ? `<div class="overlay-col">
          <div class="shot-cap">页面视觉标注叠加层（Overlay · 共标出 ${overlayIssues.length} 处坐标问题）</div>
          <div class="overlay-stage">
            <img src="${uxCaseShot}" alt="UX Overlay" data-caption="${esc(`${r.caseId} · 页面视觉标注`)}" onclick="openLightbox(this.src, this.dataset.caption)" />
            ${overlayBoxesHtml}
          </div>
        </div>` : ''}
        <div class="ux-issues-col">
          <h4>UX 与布局问题清单 (${uxAuditData?.issues?.length ?? overlayIssues.length})</h4>
          ${(uxAuditData?.issues || overlayIssues).length
            ? (uxAuditData?.issues || overlayIssues)
                .map(
                  (iss, oi) => `<div class="ux-issue-item ${iss.severity === 'error' ? 'ux-err' : 'ux-warn'}">
                    <div><span class="ux-idx">${oi + 1}</span> <code>${esc(iss.rule)}</code> · <strong>${esc(iss.selector || '')}</strong></div>
                    <div class="ux-msg">${esc(iss.message)}</div>
                    ${iss.suggestion ? `<div class="ux-tip">建议：${esc(iss.suggestion)}</div>` : ''}
                  </div>`
                )
                .join('')
            : '<div class="empty-note">✅ 未检出触控热区、对比度、安全区、裂图或 setData 性能问题。</div>'}
          <h4 style="margin-top:14px">步骤耗时瀑布流 &amp; 网络 / setData 联合时间轴 (Timeline Waterfall)</h4>
          ${waterfallHtml}
        </div>
      </div>
    </div>`;

    const safeNetworkLogs = redactNetworkLogs(r.networkLogs || []);
    const netRows = safeNetworkLogs.length
      ? `<table class="net-table"><thead><tr><th>Method</th><th>URL</th><th>Matched</th><th>Status</th><th>耗时</th><th>Request / Response Preview（已自动脱敏）</th></tr></thead><tbody>${safeNetworkLogs.map((n) => `<tr>
          <td><code>${esc(n.method)}</code></td>
          <td class="url-cell"><code>${esc(n.url)}</code></td>
          <td>${n.matched ? '✅' : '❌'}</td>
          <td>${esc(n.statusCode ?? '-')}</td>
          <td>${typeof n.durationMs === 'number' ? `${n.durationMs}ms` : '-'}</td>
          <td>${n.data ? `<div class="io-label">Req:</div><pre class="json-mini">${esc(fmtJson(n.data).slice(0, 260))}</pre>` : ''}<div class="io-label">Res:</div><pre class="json-mini">${esc(fmtJson(n.responseData).slice(0, 360))}</pre></td>
        </tr>`).join('')}</tbody></table>`
      : '<div class="empty-note">无网络请求记录</div>';

    const safeStorageFinal = sanitizeStateForTrace(r.storageFinal || {});
    const safePageDataFinal = r.pageDataFinal ? sanitizeStateForTrace(r.pageDataFinal) : null;
    const taroSummary = safePageDataFinal ? summarizeTaroPageData(safePageDataFinal) : null;
    const uniSummary = !taroSummary && safePageDataFinal ? summarizeUniAppPageData(safePageDataFinal) : null;
    const diagHtml = `<div class="diag-grid">
      <div><h4>wx.storage 终态快照（已自动脱敏）</h4><pre class="json-block">${esc(fmtJson(safeStorageFinal))}</pre></div>
      <div><h4>运行时诊断 (Diagnostics)</h4><pre class="json-block">${esc(fmtJson(r.diagnostics || []))}</pre></div>
      ${taroSummary ? `<div style="grid-column:1/-1"><h4>页面语义摘要（Taro 节点树自动提取）</h4><pre class="json-block">${esc(fmtJson(taroSummary))}</pre></div>` : ''}
      ${uniSummary ? `<div style="grid-column:1/-1"><h4>页面语义摘要（UniApp Vue 状态自动提取）</h4><pre class="json-block">${esc(fmtJson(uniSummary))}</pre></div>` : ''}
      ${safePageDataFinal ? `<div style="grid-column:1/-1"><h4>页面数据终态快照 (Page Data · 已自动脱敏)</h4><pre class="json-block">${esc(fmtJson(safePageDataFinal))}</pre></div>` : ''}
      ${Array.isArray(r.attempts) && r.attempts.length > 1 ? `<div style="grid-column:1/-1"><h4>重试历史 (${r.attempts.length} 次尝试)</h4><pre class="json-block">${esc(fmtJson(r.attempts))}</pre></div>` : ''}
      ${r.cleanupWarning ? `<div style="grid-column:1/-1"><h4>会话清理告警 (Teardown Cleanup Warning — 不覆盖用例断言判定)</h4><pre class="json-block">${esc(fmtJson(r.cleanupWarning))}</pre></div>` : ''}
      ${r.lastWxmlSnippet ? `<div style="grid-column:1/-1"><h4>异常前最后 WXML 快照</h4><pre class="json-block">${esc(r.lastWxmlSnippet)}</pre></div>` : ''}
    </div>`;

    const firstFailedStep = (r.steps || []).find((st) => st.status === 'FAIL' || st.status === 'ERROR' || st.status === 'UNSUPPORTED');
    const unmatchedNets = safeNetworkLogs.filter((n) => n.matched === false).slice(0, 3);
    const firstUnhandled = Array.isArray(r.unhandledRejections) && r.unhandledRejections.length > 0 ? r.unhandledRejections[0] : null;
    const uxErrors = (uxAuditData?.issues || []).filter((iss) => iss.severity === 'error').slice(0, 2);
    const lastTraceShot = [...traceFrames].reverse().find((f) => f.screenshot || f.beforeScreenshot);
    const triageShotUri = lastTraceShot?.screenshot || lastTraceShot?.beforeScreenshot || uxCaseShot || null;

    const failureTriageHtml = isFail
      ? `<div class="fail-triage-card">
          <div class="fail-triage-main">
            <div class="fail-triage-title">🔎 一站式失败根因诊断</div>
            ${firstFailedStep ? `<div class="fail-triage-row"><strong>失败步骤：</strong><code>#${esc(firstFailedStep.step)} ${esc(firstFailedStep.op)}</code>${firstFailedStep.target ? ` · <code>${esc(firstFailedStep.target)}</code>` : ''}</div>` : ''}
            ${firstFailedStep && (firstFailedStep.expected !== undefined || firstFailedStep.actual !== undefined) ? `<div class="fail-triage-row"><strong>期望 vs 实际：</strong>期望 <code>${esc(fmtJson(firstFailedStep.expected).slice(0, 140))}</code> · 实际 <code>${esc(fmtJson(firstFailedStep.actual).slice(0, 140))}</code></div>` : ''}
            ${r.errorMessage ? `<div class="fail-triage-row"><strong>错误信息：</strong><code>${esc(r.errorMessage)}</code></div>` : ''}
            ${firstUnhandled ? `<div class="fail-triage-row"><strong>未捕获异常：</strong><code>${esc(typeof firstUnhandled === 'string' ? firstUnhandled : firstUnhandled.message || fmtJson(firstUnhandled).slice(0, 180))}</code></div>` : ''}
            ${unmatchedNets.length > 0 ? `<div class="fail-triage-row"><strong>未匹配请求（疑似缺 Mock）：</strong>${unmatchedNets.map((n) => `<code>${esc(n.method || 'GET')} ${esc(n.url)}</code>`).join(' · ')}</div>` : ''}
            ${uxErrors.length > 0 ? `<div class="fail-triage-row"><strong>严重 UX 阻塞：</strong>${uxErrors.map((u) => `<code>${esc(u.rule)}</code> ${esc(u.message)}`).join('；')}</div>` : ''}
            ${r.errorStack ? `<details style="margin-top:4px"><summary style="cursor:pointer;color:#b45309">查看 JS Stack Trace</summary><pre class="json-mini" style="margin-top:6px;color:#991b1b">${esc(r.errorStack)}</pre></details>` : ''}
          </div>
          ${triageShotUri ? `<div class="fail-triage-shot"><img src="${triageShotUri}" alt="失败现场截图" data-caption="${esc(`${r.caseId} · 失败现场截图`)}" onclick="openLightbox(this.src, this.dataset.caption)" /><div class="shot-cap">失败现场 · 点击放大</div></div>` : ''}
        </div>`
      : r.errorMessage
      ? `<div class="dev-error-banner">
          <div><strong>详情：</strong> ${esc(r.errorMessage)}</div>
          ${r.errorStack ? `<details style="margin-top:8px"><summary style="cursor:pointer;color:#b45309">查看 JS Stack Trace</summary><pre class="json-mini" style="margin-top:6px;color:#991b1b">${esc(r.errorStack)}</pre></details>` : ''}
        </div>`
      : '';

    return `<details id="dev-case-${idx}" class="case-card" data-status="${esc(r.status)}" data-search="${esc(`${r.caseId} ${def.title || ''} ${r.ac} ${r.route || ''}`.toLowerCase())}" ${isFail ? 'open' : ''}>
      <summary class="case-summary">
        <span class="badge ${badgeClass}">${esc(r.status)}</span>
        <span class="case-id">${esc(r.caseId)}</span>
        ${def.title ? `<span class="case-human-name">${esc(def.title)}</span>` : ''}
        <span class="case-ac">${esc(r.ac)}</span>
        <span class="case-route">${esc(r.route || '')}</span>
        <span class="case-meta">断言 ${passedAsserts}/${totalAsserts} · 请求 ${(r.networkLogs || []).length}${r.retryCount ? ` · 重试 ${r.retryCount}` : ''} · ${r.durationMs}ms</span>
      </summary>
      <div class="case-body">
        ${failureTriageHtml}
        <div class="subtabs" data-case="${idx}">
          <button class="subtab active" onclick="switchTab(${idx}, 'steps', this)">执行步骤与截图 (${(r.steps || []).length})</button>
          <button class="subtab" onclick="switchTab(${idx}, 'trace', this)">Trace 胶片与 Diff (${traceFrames.length})</button>
          <button class="subtab" onclick="switchTab(${idx}, 'ux', this)">UX 标注与耗时瀑布${uxAuditData ? ` (${uxAuditData.score}分)` : ''}</button>
          <button class="subtab" onclick="switchTab(${idx}, 'network', this)">网络请求 (${(r.networkLogs || []).length})</button>
          <button class="subtab" onclick="switchTab(${idx}, 'diag', this)">State & 诊断</button>
        </div>
        <div class="tab-panel" id="panel-${idx}-steps">${stepsRows || '<div class="empty-note">无步骤记录</div>'}</div>
        <div class="tab-panel hidden" id="panel-${idx}-trace">${traceViewerHtml}</div>
        <div class="tab-panel hidden" id="panel-${idx}-ux">${uxPanelHtml}</div>
        <div class="tab-panel hidden" id="panel-${idx}-network">${netRows}</div>
        <div class="tab-panel hidden" id="panel-${idx}-diag">${diagHtml}</div>
      </div>
    </details>`;
  }).join('');

  const suiteTitle = contract.title || contract.name || '小程序自动化验收报告';
  const suiteDescription = contract.description || '基于真实小程序编译产物执行的自动化功能交互与页面排版验收。';
  const createdStr = manifest.createdAt ? new Date(manifest.createdAt).toLocaleString('zh-CN', { hour12: false }) : '';

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>${esc(suiteTitle)} · 质量验收报告</title>
<style>${REPORT_CSS}</style>
</head>
<body>
<div class="topbar">
  <div class="topbar-inner">
    <div class="brand-area">
      <span class="brand-dot"></span>
      <div>
        <div class="brand-title">${esc(suiteTitle)}</div>
        <div class="brand-sub">${esc(suiteDescription)}</div>
      </div>
    </div>
    <div class="mode-switch" role="tablist">
      <button id="btn-mode-human" class="mode-btn active" onclick="setViewMode('human')">👔 审批与业务总览</button>
      <button id="btn-mode-dev" class="mode-btn" onclick="setViewMode('dev')">🛠️ 开发排错与机器审计</button>
    </div>
  </div>
</div>

<div class="wrap">
  <!-- ================= VIEW 1: APPROVER / HUMAN VIEW ================= -->
  <div id="view-human">
    <div class="hero hero--${decision.tone}">
      <div class="hero-top">
        <span class="decision-badge">${esc(decision.badge)}</span>
        <span style="color:var(--muted);font-size:12px">执行时间：${esc(createdStr)}</span>
      </div>
      <h1>${esc(decision.headline)}</h1>
      <p class="hero-advice">${esc(decision.advice)}</p>
      <div class="hero-meta">
        <span>验证方式：<strong>${esc(humanizeEvidenceLevel(manifest.evidenceLevel))}</strong></span>
        ${manifest.device ? `<span>仿真机型：<strong>${esc(manifest.device.label)}（${manifest.device.viewport?.width}×${manifest.device.viewport?.height} · ${esc(manifest.device.colorScheme || 'light')}）</strong></span>` : ''}
        ${manifest.hybridSummary ? `<span>混合分流：<strong>无头 ${manifest.hybridSummary.headlessCount} / 官方模拟器 ${manifest.hybridSummary.officialCount}${manifest.hybridSummary.fallbackCount ? ` / 降级 ${manifest.hybridSummary.fallbackCount}` : ''}</strong></span>` : ''}
        <span>网络模式：<strong>${manifest.networkMode === 'passthrough' ? '联调透传（测试服直连）' : manifest.replayMocksUsed ? '录制夹具离线回放' : '契约离线 Mock'}</strong></span>
        <span>被测产物指纹：<code>${esc((manifest.artifactBefore?.sha256 || '').slice(0, 12))}</code>（${manifest.artifactBefore?.files ?? 0} 个文件）</span>
        ${manifest.runtimeIdentity?.observedSentinels?.[0] ? `<span>运行期版本确认：<code>${esc(manifest.runtimeIdentity.observedSentinels[0])}</code></span>` : ''}
        ${manifest.filtered ? `<span>运行范围：<strong>增量回归（${manifest.filterSummary.selectedCases}/${manifest.filterSummary.totalCases} 场景）</strong></span>` : '<span>运行范围：<strong>全量契约</strong></span>'}
      </div>
    </div>

    <div class="kpi-grid">
      <div class="kpi">
        <div class="kpi-label">业务场景通过率</div>
        <div class="kpi-val" style="color:${failedCount === 0 ? 'var(--pass)' : 'var(--fail)'}">${passRate}%</div>
        <div class="kpi-sub">通过 ${passedCount} / 共 ${results.length} 个场景</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">发现阻塞 / 失败项</div>
        <div class="kpi-val" style="color:${failedCount === 0 ? 'var(--pass)' : 'var(--fail)'}">${failedCount}</div>
        <div class="kpi-sub">能力不支持/阻塞 ${unsupportedCount} 项</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">核验断言总数</div>
        <div class="kpi-val">${gate.summary?.passedAssertions ?? 0} / ${gate.summary?.assertions ?? 0}</div>
        <div class="kpi-sub">每条结果均绑定防事后篡改封签与产物指纹</div>
      </div>
      <div class="kpi">
        <div class="kpi-label">总耗时</div>
        <div class="kpi-val">${((manifest.timings?.totalMs ?? 0) / 1000).toFixed(2)}s</div>
        <div class="kpi-sub">无需启动微信开发者工具</div>
      </div>
      ${manifest.uxSummary ? `<div class="kpi">
        <div class="kpi-label">UX 综合体验评分</div>
        <div class="kpi-val" style="color:${manifest.uxSummary.avgScore >= 85 ? 'var(--pass)' : manifest.uxSummary.avgScore >= 65 ? 'var(--warn)' : 'var(--fail)'}">${manifest.uxSummary.avgScore} <span style="font-size:14px">(${esc(manifest.uxSummary.grade)})</span></div>
        <div class="kpi-sub">严重 ${manifest.uxSummary.totalErrors} · 建议 ${manifest.uxSummary.totalWarnings} · setData峰值 ${(manifest.uxSummary.maxSetDataBytes / 1024).toFixed(1)}KB</div>
      </div>` : ''}
      ${manifest.routeCoverage?.totalDeclaredRoutes > 0 ? `<div class="kpi">
        <div class="kpi-label">页面路由覆盖率</div>
        <div class="kpi-val" style="color:${manifest.routeCoverage.coveragePct >= 80 ? 'var(--pass)' : manifest.routeCoverage.coveragePct >= 50 ? 'var(--warn)' : 'var(--fail)'}">${manifest.routeCoverage.coveragePct}%</div>
        <div class="kpi-sub">已覆盖 ${manifest.routeCoverage.coveredCount} / 共 ${manifest.routeCoverage.totalDeclaredRoutes} 个声明页面</div>
      </div>` : ''}
    </div>

    ${renderRouteCoverageCard(manifest.routeCoverage)}
    ${renderFlowGraphSvg(manifest.flowGraph)}

    ${runDiff ? `<div class="trend-card">
      <strong>📈 基线趋势对比（对比基线 <code>${esc(runDiff.prevRunId)}</code>）</strong>
      <div class="trend-grid">
        <span>新增回归：<strong style="color:${runDiff.regressions.length ? 'var(--fail)' : 'var(--pass)'}">${runDiff.regressions.length}</strong>${runDiff.regressions.length ? ` (${esc(runDiff.regressions.map((x) => x.caseId).join(', '))})` : ''}</span>
        <span>本次修复：<strong style="color:var(--pass)">${runDiff.fixed.length}</strong></span>
        <span>总耗时变化：<strong style="color:${runDiff.totalMsDelta > 0 ? 'var(--warn)' : 'var(--pass)'}">${runDiff.totalMsDelta >= 0 ? '+' : ''}${runDiff.totalMsDelta}ms (${runDiff.totalPctDelta >= 0 ? '+' : ''}${runDiff.totalPctDelta}%)</strong></span>
        ${runDiff.uxDelta !== null ? `<span>UX 体验分变化：<strong style="color:${runDiff.uxDelta >= 0 ? 'var(--pass)' : 'var(--fail)'}">${runDiff.uxDelta >= 0 ? '+' : ''}${runDiff.uxDelta}</strong></span>` : ''}
      </div>
    </div>` : ''}

    ${(humanIssues.length > 0 || risk.requiresOfficialVerify || (manifest.capabilityPreflight && !manifest.capabilityPreflight.compatible)) ? `<div class="section-box">
      <h2>⚠️ 需审批者重点关注</h2>
      ${manifest.capabilityPreflight && !manifest.capabilityPreflight.compatible ? `<div class="risk-callout" style="margin-bottom:10px">
        <strong>Provider 能力不匹配提醒：</strong>
        当前使用 <code>${esc(manifest.capabilityPreflight.provider)}</code> 执行，缺少 <code>${esc((manifest.capabilityPreflight.missingCapabilities || []).join(', '))}</code> 能力，影响 <strong>${manifest.capabilityPreflight.unsupportedCases}/${manifest.capabilityPreflight.totalCases}</strong> 个场景（步骤类型：<code>${esc((manifest.capabilityPreflight.unsupportedOps || []).join(', '))}</code>）。
        ${esc(manifest.capabilityPreflight.recommendation || '')}
      </div>` : ''}
      ${humanIssues.map((it) => `<div class="issue-item">
        <div class="issue-title">【${esc(humanizeStatus(it.status).label)}】${esc(it.title)}（页面 ${esc(it.route || '-')}）</div>
        <div class="issue-reason">${esc(it.reason)}</div>
      </div>`).join('')}
      ${risk.requiresOfficialVerify ? `<div class="risk-callout">
        <strong>高风险原生能力提醒（风险等级：${esc(risk.riskLevel)}）：</strong>
        自动扫描发现该小程序包含无头环境无法完全替代的微信原生能力
        ${nativeComps.length ? `— 原生组件：<code>${esc(nativeComps.join(', '))}</code>` : ''}
        ${nativeApis.length ? `；原生 API：<code>${esc(nativeApis.join(', '))}</code>` : ''}
        ${pluginRefs.length ? `；第三方插件：<code>${esc(pluginRefs.join(', '))}</code>` : ''}
        ${risk.skylineDetected ? `；检测到 <code>Skyline</code> 渲染引擎配置` : ''}。
        建议在正式发版前，对涉及以上能力的页面使用微信官方模拟器或真机进行复验。
      </div>` : ''}
      ${wxStubs.length ? `<div class="risk-callout" style="margin-top:8px">
        <strong>桩替代透明披露：</strong>本次运行使用了 <code>wxApiMocks</code> 模拟以下原生接口：<code>${esc(wxStubs.map((x) => `wx.${x}`).join(', '))}</code>（发版前需真机确认真实行为）。
      </div>` : ''}
    </div>` : ''}

    <div class="section-box">
      <h2>📋 本次验证了哪些业务场景（含页面实拍）</h2>
      ${approverScenarioCards}
    </div>

    <div class="section-box">
      <h2>🛡️ 自动化覆盖边界说明（透明披露）</h2>
      <div class="scope-grid">
        <div class="scope-col">
          <h3>✅ 本次已自动验证</h3>
          <ul>
            <li>真实微信小程序编译产物加载与页面路由跳转/返回</li>
            <li>用户交互链路（点击、输入、表单切换、接口参数与状态更新）</li>
            ${manifest.evidenceLevel === 'BROWSER_VISUAL' ? '<li>真实 Chromium 排版渲染、溢出/遮挡校验与关键页面实拍截图</li>' : '<li>逻辑树与状态校验（未包含浏览器视觉排版检查）</li>'}
            <li>运行产物完整性与证据防篡改校验（SHA-256 Seal）</li>
          </ul>
        </div>
        <div class="scope-col">
          <h3>🔍 仍需官方模拟器 / 真机复验（投影边界）</h3>
          <ul>
            <li><strong>截图非微信原生渲染</strong>：<code>browser-visual</code> 截图为 WXML/WXSS → Chromium DOM 投影——<strong>文案/布局/显隐/溢出可信</strong>，但原生组件（<code>picker</code> 弹层、<code>map</code>、<code>canvas</code>、<code>video</code>、<code>camera</code>、<code>live-player</code>、<code>web-view</code>）外观不可作为真机视觉依据</li>
            <li>微信真实登录授权、支付链路与 iOS / Android 真机及 Skyline 渲染差异</li>
            <li>Mock 接口仅验证前端处理逻辑，线上真实后端联调需在测试环境确认</li>
          </ul>
        </div>
      </div>
      ${Array.isArray(manifest.handoff?.handoffRequired) && manifest.handoff.handoffRequired.length > 0 ? `<div style="margin-top:14px">
        <h3 style="margin:0 0 8px;font-size:14px">🤝 自动交接清单（Handoff Required · ${manifest.handoff.summary?.requiredCount ?? 0} 必验 / ${manifest.handoff.summary?.advisoryCount ?? 0} 建议抽检）</h3>
        <table style="width:100%;border-collapse:collapse;font-size:12px">
          <thead>
            <tr style="background:var(--surface-2);text-align:left">
              <th style="padding:6px 8px;border:1px solid var(--border)">路由</th>
              <th style="padding:6px 8px;border:1px solid var(--border)">类别</th>
              <th style="padding:6px 8px;border:1px solid var(--border)">原因</th>
              <th style="padding:6px 8px;border:1px solid var(--border)">交接目标</th>
              <th style="padding:6px 8px;border:1px solid var(--border)">建议复验命令 / 清单</th>
            </tr>
          </thead>
          <tbody>
            ${manifest.handoff.handoffRequired.map((h) => `<tr>
              <td style="padding:6px 8px;border:1px solid var(--border)"><code>${esc(h.route || '全局')}</code></td>
              <td style="padding:6px 8px;border:1px solid var(--border)"><code>${esc(h.category)}</code> (${esc(h.severity)})</td>
              <td style="padding:6px 8px;border:1px solid var(--border)">${(h.reasons || []).map((x) => `<code>${esc(x)}</code>`).join(' ')}</td>
              <td style="padding:6px 8px;border:1px solid var(--border)"><code>${esc(h.target)}</code></td>
              <td style="padding:6px 8px;border:1px solid var(--border)"><code>${esc(h.suggestedCommand || '')}</code>${Array.isArray(h.manualChecklist) && h.manualChecklist.length ? `<div style="color:var(--muted);margin-top:4px">${h.manualChecklist.map(esc).join('；')}</div>` : ''}</td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>` : ''}
    </div>
  </div>

  <!-- ================= VIEW 2: DEVELOPER / MACHINE AUDIT VIEW ================= -->
  <div id="view-dev" class="hidden">
    ${gate.reasons?.length ? `<div class="dev-error-banner"><strong>Gate 原始拒绝原因 (${gate.reasons.length})：</strong><br/>${gate.reasons.map(esc).join('<br/>')}</div>` : ''}
    ${renderCpuFlameSummaryHtml(manifest.cpuProfileSummary)}

    <div class="toolbar">
      <button class="filter-btn active" onclick="filterCases('ALL', this)">全部 (${results.length})</button>
      <button class="filter-btn" onclick="filterCases('PASS', this)">通过 (${passedCount})</button>
      <button class="filter-btn" onclick="filterCases('FAIL', this)">失败 (${failedCount})</button>
      ${flakyCount ? `<button class="filter-btn" onclick="filterCases('FLAKY', this)">抖动 (${flakyCount})</button>` : ''}
      ${expectedFailCount ? `<button class="filter-btn" onclick="filterCases('EXPECTED_FAIL', this)">已知缺口 (${expectedFailCount})</button>` : ''}
      <button class="filter-btn" onclick="filterCases('UNSUPPORTED', this)">不支持/阻塞 (${unsupportedCount})</button>
      <input class="search-box" placeholder="按 Case ID / 名称 / AC / 路由筛选..." oninput="searchCases(this.value)" />
    </div>

    <div id="cases-container">${devCaseHtmlBlocks}</div>

    <div class="audit-card">
      <div><strong>机器可验证证据清单（Run Directory: <code>${esc(manifest.runId)}</code>）</strong></div>
      <div style="margin-top:6px">
        Runtime: <code>${esc(manifest.runtime?.name || 'mp-headless-runtime')}@${esc(manifest.runtime?.version || 'unknown')}${manifest.runtime?.shortCommit ? ` (${manifest.runtime.shortCommit})` : ''}</code> ·
        Simulator: <code>@mpcore/simulator@${esc(manifest.runtime?.dependencies?.['@mpcore/simulator'] || '-')}</code> ·
        Provider: <code>${esc(manifest.provider)}</code> ·
        EvidenceLevel: <code>${esc(manifest.evidenceLevel)}</code> ·
        LayerVerdict: <code>${esc(gate.layerVerdict)}</code> ·
        ReleaseVerdict: <code>${esc(gate.releaseVerdict)}</code>
      </div>
      <div style="margin-top:4px">
        Artifact SHA256: <code>${esc(manifest.artifactBefore?.sha256)}</code> ·
        Contract SHA256: <code>${esc(manifest.contractSha256)}</code> ·
        Results Seal: <code>${esc(seal['results.json'])}</code>
      </div>
      <div class="machine-links">
        <span class="machine-pill">manifest.json</span>
        <span class="machine-pill">results.json</span>
        <span class="machine-pill">ai-summary.json</span>
        <span class="machine-pill">events.jsonl</span>
        <span class="machine-pill">assertions.csv</span>
        <span class="machine-pill">seal.json</span>
        <span class="machine-pill">junit.xml</span>
        <span class="machine-pill">pr-summary.md</span>
        ${manifest.cpuProfileSummary?.profilePath ? `<span class="machine-pill">${esc(manifest.cpuProfileSummary.profilePath)}</span>` : ''}
      </div>
    </div>
  </div>
</div>

<div id="lightbox" class="lightbox hidden" onclick="this.classList.add('hidden')">
  <img id="lightbox-img" src="" alt="" />
  <div id="lightbox-cap" class="lightbox-cap"></div>
</div>

<script>${renderReportClientScript(embeddedTraces)}</script>
</body>
</html>`;
}
