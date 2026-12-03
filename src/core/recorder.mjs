import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveBrowserPageStyles } from './simulator-adapter.mjs';
import { createHeadlessLogicProvider } from '../providers/headless-logic.mjs';
import {
  resolveBrowserLaunchOptions,
  launchChromiumWithGuidance,
  loadVirtualFilesAndAssets,
  WECHAT_BASE_STYLESHEET,
  sanitizeWxmlToHtml,
  rewriteWechatCssTags,
  inlineCssUrls,
  collectComponentStyles
} from '../providers/browser-visual.mjs';
import { buildRecordedMocksFixture, loadReplayMocks } from './network-mocks.mjs';
import { validateContract, ASSERTION_OPS } from './contract.mjs';
import { stableJson } from './evidence.mjs';
import { registerCleanup } from './lifecycle.mjs';

function escHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function buildRecordedContract({
  artifactRoot,
  route,
  title,
  acId = 'AC-RECORDED-01',
  caseId = 'TC-RECORDED-01',
  steps = [],
  networkLogs = [],
  initialMocks = []
}) {
  const finalSteps = [...steps];
  const hasAssertion = finalSteps.some((s) => ASSERTION_OPS.has(s.op));
  if (!hasAssertion) {
    finalSteps.push({ op: 'routeAssert', expectedRoute: route, expectedDepth: 1 });
  }

  const recordedFixture = buildRecordedMocksFixture([{ networkLogs }], { redact: true });
  const mergedMocks = recordedFixture.rules.length > 0
    ? recordedFixture.rules
    : initialMocks.length > 0
    ? initialMocks
    : [{ urlRegex: '.*', response: { code: 0, data: {}, items: [] } }];

  const suiteTitle = title || `录制回归场景 · ${path.basename(artifactRoot)}`;
  const contract = {
    schemaVersion: 2,
    name: `recorded-${path.basename(artifactRoot)}`,
    title: suiteTitle,
    description: `由交互式录制器自动生成的业务回归契约（起始页面 ${route}，共 ${finalSteps.length} 步）。`,
    requirements: [acId],
    cases: [
      {
        id: caseId,
        ac: acId,
        title: suiteTitle,
        summary: `从 ${route} 开始，自动回放录制的用户交互与页面校验共 ${finalSteps.length} 步。`,
        route,
        mocks: {
          request: mergedMocks
        },
        steps: finalSteps
      }
    ]
  };
  return validateContract(contract);
}

export function contractToJsSpec(contract) {
  const tc = contract.cases[0];
  const lines = [
    `import { createSuite } from './src/sdk.mjs';`,
    '',
    `export const suite = createSuite(${JSON.stringify(contract.name)}).test(`,
    `  ${JSON.stringify(tc.id)},`,
    `  ${JSON.stringify(tc.ac)},`,
    `  ${JSON.stringify(tc.route)},`,
    `  (t) =>`,
    `    t`,
    `      .title(${JSON.stringify(tc.title || tc.id)}, ${JSON.stringify(tc.summary || '')})`
  ];
  for (const m of tc.mocks?.request || []) {
    lines.push(`      .mockRequest(${JSON.stringify(m.urlRegex)}, ${JSON.stringify(m.response ?? {})})`);
  }
  for (const s of tc.steps) {
    if (s.op === 'tap') {
      if (s.role === 'button' && s.name) lines.push(`      .tapButton(${JSON.stringify(s.name)})`);
      else {
        const { op, ...loc } = s;
        lines.push(`      .tap(${JSON.stringify(loc)})`);
      }
    } else if (s.op === 'input') {
      const { op, value, ...loc } = s;
      lines.push(`      .fill(${JSON.stringify(loc)}, ${JSON.stringify(value)})`);
    } else if (s.op === 'change') {
      const { op, value, ...loc } = s;
      lines.push(`      .change(${JSON.stringify(loc)}, ${JSON.stringify(value)})`);
    } else if (s.op === 'switchTab') {
      lines.push(`      .switchTab(${JSON.stringify(s.route)})`);
    } else if (s.op === 'text') {
      lines.push(`      .expectText(${JSON.stringify(s.expected)})`);
    } else if (s.op === 'routeAssert') {
      lines.push(`      .expectRoute(${JSON.stringify(s.expectedRoute)}${s.expectedDepth ? `, ${s.expectedDepth}` : ''})`);
    } else if (s.op === 'layoutAssert' && s.check === 'noHorizontalOverflow') {
      lines.push(`      .expectNoOverflow()`);
    } else if (s.op === 'screenshot') {
      lines.push(`      .screenshot()`);
    }
  }
  lines.push(');', '');
  return lines.join('\n');
}

function renderStudioShellHtml(viewport) {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Mini Program Interactive Recorder</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; background: #0f172a; color: #f8fafc;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif;
    display: flex; height: 100vh; overflow: hidden;
  }
  .stage {
    flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;
    padding: 16px; background: radial-gradient(circle at top, #1e293b, #0f172a);
  }
  .phone-bar {
    width: ${viewport.width}px; background: #1e293b; border-radius: 14px 14px 0 0;
    padding: 8px 12px; display: flex; justify-content: space-between; align-items: center;
    font-size: 12px; color: #cbd5e1; border: 1px solid #334155; border-bottom: none;
  }
  #mp-frame {
    width: ${viewport.width}px; height: ${Math.min(viewport.height, 740)}px;
    border: 1px solid #334155; border-radius: 0 0 14px 14px; background: #fff;
    box-shadow: 0 20px 50px rgba(0,0,0,0.45);
  }
  .panel {
    width: 390px; background: #111827; border-left: 1px solid #1f2937;
    display: flex; flex-direction: column; padding: 16px; gap: 12px;
  }
  .panel h2 { margin: 0; font-size: 16px; }
  .hint { font-size: 12px; color: #94a3b8; line-height: 1.5; }
  .mode-row { display: flex; gap: 8px; }
  .btn {
    border: 1px solid #334155; background: #1e293b; color: #f8fafc;
    border-radius: 8px; padding: 8px 10px; font-size: 12px; font-weight: 600; cursor: pointer;
  }
  .btn:hover { background: #334155; }
  .btn-active { background: #2563eb; border-color: #3b82f6; }
  .btn-save { background: #15803d; border-color: #16a34a; width: 100%; padding: 10px; font-size: 13px; }
  .btn-save:hover { background: #166534; }
  .quick-grid { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; }
  .step-list {
    flex: 1; overflow-y: auto; background: #0b1120; border: 1px solid #1f2937;
    border-radius: 10px; padding: 10px; font-size: 12px;
  }
  .step-item {
    padding: 6px 8px; border-radius: 6px; background: #1e293b; margin-bottom: 6px;
    display: flex; justify-content: space-between; align-items: center; gap: 8px;
  }
  .step-op { color: #60a5fa; font-weight: 700; font-family: ui-monospace, monospace; }
  .status-line { font-size: 12px; color: #a7f3d0; min-height: 18px; }
</style>
</head>
<body>
  <div class="stage">
    <div class="phone-bar">
      <span id="route-label">路由加载中...</span>
      <span id="net-label">已捕获接口 0 次</span>
    </div>
    <iframe id="mp-frame" title="Mini Program Preview"></iframe>
  </div>
  <div class="panel">
    <h2>🎬 小程序交互式录制器</h2>
    <div class="hint">在左侧手机画面中正常点击或输入，右侧自动生成可回放的测试契约与中文验收步骤。</div>
    <div class="mode-row">
      <button id="mode-act" class="btn btn-active" style="flex:1" onclick="setMode('act')">🖱️ 交互录制</button>
      <button id="mode-assert" class="btn" style="flex:1" onclick="setMode('assert')">✅ 拾取文本断言</button>
    </div>
    <div class="quick-grid">
      <button id="btn-shot" class="btn" onclick="window.__mpRecordAction({ type: 'screenshot' })">📸 记录截屏步骤</button>
      <button id="btn-overflow" class="btn" onclick="window.__mpRecordAction({ type: 'overflow' })">📐 校验无溢出</button>
      <button id="btn-route" class="btn" onclick="window.__mpRecordAction({ type: 'assertRoute' })">🧭 校验当前路由</button>
      <button id="btn-undo" class="btn" onclick="window.__mpRecordAction({ type: 'undo' })">↩️ 撤销上一步</button>
    </div>
    <div class="status-line" id="status-line">就绪：点击左侧小程序元素开始录制</div>
    <div class="step-list" id="step-list"></div>
    <button id="btn-save" class="btn btn-save" onclick="window.__mpRecordAction({ type: 'save' })">💾 保存并导出测试契约</button>
  </div>
  <script>
    window.__recorderMode = 'act';
    function setMode(m) {
      window.__recorderMode = m;
      document.getElementById('mode-act').classList.toggle('btn-active', m === 'act');
      document.getElementById('mode-assert').classList.toggle('btn-active', m === 'assert');
      document.getElementById('status-line').textContent = m === 'assert'
        ? '断言拾取模式：点击左侧任意文案即可添加「页面展示校验」'
        : '交互录制模式：点击按钮或输入表单内容自动录制';
    }
    window.__updateStudioState = function(state) {
      document.getElementById('route-label').textContent = state.route || '/';
      document.getElementById('net-label').textContent = '已捕获接口 ' + (state.netCount || 0) + ' 次';
      if (state.status) document.getElementById('status-line').textContent = state.status;
      const list = document.getElementById('step-list');
      list.textContent = '';
      const steps = state.steps || [];
      if (steps.length === 0) {
        const empty = document.createElement('div');
        empty.style.color = '#64748b';
        empty.textContent = '尚未录制步骤';
        list.appendChild(empty);
      } else {
        steps.forEach((s, idx) => {
          const row = document.createElement('div');
          row.className = 'step-item';
          const span = document.createElement('span');
          const strong = document.createElement('strong');
          strong.textContent = '#' + (idx + 1) + ' ';
          const opSpan = document.createElement('span');
          opSpan.className = 'step-op';
          opSpan.textContent = String(s.op || '');
          span.appendChild(strong);
          span.appendChild(opSpan);
          if (s.label) {
            span.appendChild(document.createTextNode(' ' + String(s.label)));
          }
          row.appendChild(span);
          list.appendChild(row);
        });
      }
      if (typeof state.frameHtml === 'string') {
        const frame = document.getElementById('mp-frame');
        frame.srcdoc = state.frameHtml;
      }
    };
  </script>
</body>
</html>`;
}

function buildRecorderFrameHtml({ wxml, pageCss, compCss, tabBarHtml, viewport }) {
  const hookScript = `<script>
    (function() {
      function deriveLocator(el) {
        const tag = el.tagName.toLowerCase();
        const text = (el.textContent || '').trim().slice(0, 40);
        const placeholder = el.getAttribute('placeholder') || '';
        const dataKey = el.getAttribute('data-key') || '';
        const cls = (el.getAttribute('class') || '').split(/\\s+/).filter(Boolean)[0] || '';
        if (tag === 'button' && text) return { role: 'button', name: text };
        if (placeholder) return { placeholder };
        if (dataKey) return { dataKey };
        if (cls) return { className: cls };
        if (text) return { text };
        return null;
      }
      document.addEventListener('click', function(ev) {
        const tabEl = ev.target.closest && ev.target.closest('[data-tab-route]');
        if (tabEl) {
          ev.preventDefault();
          ev.stopPropagation();
          window.parent.__mpRecordAction({ type: 'switchTab', route: tabEl.getAttribute('data-tab-route') });
          return;
        }
        const simEl = ev.target.closest && ev.target.closest('[data-sim-node]');
        if (!simEl) return;
        const mode = window.parent.__recorderMode || 'act';
        if (mode === 'assert') {
          ev.preventDefault();
          ev.stopPropagation();
          const textHost = simEl.tagName.toLowerCase() === 'block'
            ? (simEl.closest('text[data-sim-node], button[data-sim-node], view[data-sim-node]') || simEl)
            : simEl;
          const txt = (textHost.textContent || '').trim().slice(0, 60);
          if (txt) window.parent.__mpRecordAction({ type: 'assertText', expected: txt });
          return;
        }
        const interactiveEl = simEl.closest('button[data-sim-node], switch[data-sim-node], input[data-sim-node], textarea[data-sim-node]') || simEl;
        const tag = interactiveEl.tagName.toLowerCase();
        if (tag === 'input' || tag === 'textarea') return;
        const loc = deriveLocator(interactiveEl);
        if (!loc) return;
        ev.preventDefault();
        ev.stopPropagation();
        if (tag === 'switch') {
          const checked = !(interactiveEl.getAttribute('checked') === 'true' || interactiveEl.getAttribute('checked') === '');
          window.parent.__mpRecordAction({ type: 'change', locator: loc, value: checked });
        } else {
          window.parent.__mpRecordAction({ type: 'tap', locator: loc });
        }
      }, true);
      document.addEventListener('change', function(ev) {
        const simEl = ev.target.closest && ev.target.closest('[data-sim-node]');
        if (!simEl) return;
        const loc = deriveLocator(simEl);
        if (!loc) return;
        const tag = simEl.tagName.toLowerCase();
        if (tag === 'input' || tag === 'textarea') {
          window.parent.__mpRecordAction({ type: 'input', locator: loc, value: String(simEl.value ?? '') });
        }
      }, true);
    })();
  </script>`;
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=${viewport.width}, initial-scale=1.0" />
<style>${WECHAT_BASE_STYLESHEET}\n${pageCss}\n${compCss}\n${tabBarHtml ? 'page:not([data-sim-component]) { padding-bottom: 56px; }\n' : ''}[data-sim-node]:hover { outline: 1px dashed rgba(37,99,235,0.65); cursor: pointer; }</style>
</head>
<body>${wxml}${tabBarHtml}${hookScript}</body>
</html>`;
}

/**
 * Launches the interactive Chromium recorder studio for a compiled mini-program.
 * Users interact with the rendered mini-program on the left and export a runnable
 * schemaVersion=2 contract.json (and optional .mjs SDK spec) on save/close.
 */
export async function startInteractiveRecorder({
  artifact,
  route = null,
  outContractPath = 'recorded-contract.json',
  outSpecPath = null,
  title = null,
  networkMode = 'mock',
  allowHosts = [],
  replayMocksPath = null,
  mocks = null,
  headless = false,
  onReady = null
}) {
  const root = path.resolve(artifact);
  const { virtualFiles, assetDataUris } = await loadVirtualFilesAndAssets(root);

  let resolvedRoute = route;
  let appTabBar = null;
  const appJsonRaw = virtualFiles.get('app.json');
  if (typeof appJsonRaw === 'string') {
    const appJson = JSON.parse(appJsonRaw);
    if (!resolvedRoute && Array.isArray(appJson.pages) && appJson.pages[0]) {
      resolvedRoute = `/${appJson.pages[0].replace(/^\//, '')}`;
    }
    if (appJson.tabBar && Array.isArray(appJson.tabBar.list)) {
      appTabBar = appJson.tabBar;
    }
  }
  resolvedRoute = resolvedRoute || '/pages/index/index';

  const replayMocks = replayMocksPath ? (await loadReplayMocks(replayMocksPath)).rules : [];
  const initialMocks = Array.isArray(mocks) && mocks.length > 0
    ? mocks
    : networkMode === 'passthrough'
    ? []
    : replayMocks.length > 0
    ? replayMocks
    : [{ urlRegex: '.*', response: { code: 0, data: {}, items: [], list: [] } }];

  const viewport = { width: 375, height: 812 };
  const logicProvider = createHeadlessLogicProvider();
  const logicSession = await logicProvider.open(
    root,
    { route: resolvedRoute, mocks: { request: initialMocks } },
    { networkMode, allowHosts, replayMocks }
  );

  const launchOpts = await resolveBrowserLaunchOptions();
  const browser = await launchChromiumWithGuidance({ ...launchOpts, headless: Boolean(headless) });
  const unregisterRecorderCleanup = registerCleanup('recorder', () => browser.close());
  const context = await browser.newContext({ viewport: { width: 900, height: 820 } });
  const page = await context.newPage();

  const recordedSteps = [];
  let finishResolve;
  const finishedPromise = new Promise((resolve) => {
    finishResolve = resolve;
  });
  let savedResult = null;

  async function renderState(statusMsg) {
    const routeInfo = await logicSession.routeInfo();
    const curRoute = (routeInfo.route || resolvedRoute).replace(/^\//, '');
    const routeDir = path.posix.dirname(curRoute);
    const rendered = logicSession.session.renderCurrentPage();
    const styles = resolveBrowserPageStyles(virtualFiles, curRoute, { viewportWidth: viewport.width });
    const pageCss = rewriteWechatCssTags(inlineCssUrls(styles.cssText, routeDir, assetDataUris));
    const compCss = collectComponentStyles(virtualFiles, curRoute, viewport.width, assetDataUris);
    const htmlBody = sanitizeWxmlToHtml(rendered.wxml, routeDir, assetDataUris);

    let tabBarHtml = '';
    if (appTabBar && appTabBar.list.some((it) => String(it.pagePath || '').replace(/^\//, '') === curRoute)) {
      const itemsHtml = appTabBar.list.map((it) => {
        const active = String(it.pagePath || '').replace(/^\//, '') === curRoute;
        const rPath = `/${String(it.pagePath || '').replace(/^\//, '')}`;
        return `<div data-tab-route="${escHtml(rPath)}" style="flex:1;text-align:center;font-size:12px;color:${active ? '#07c160' : '#666'};font-weight:${active ? 700 : 400};cursor:pointer">${escHtml(it.text || rPath)}</div>`;
      }).join('');
      tabBarHtml = `<div style="position:fixed;left:0;right:0;bottom:0;height:48px;background:#fff;border-top:1px solid #e5e7eb;display:flex;align-items:center;z-index:999">${itemsHtml}</div>`;
    }

    const frameHtml = buildRecorderFrameHtml({ wxml: htmlBody, pageCss, compCss, tabBarHtml, viewport });
    const logs = await logicSession.requestLog();
    const stepLabels = recordedSteps.map((s) => ({
      op: s.op,
      label: s.name || s.text || s.expected || s.expectedRoute || s.route || s.placeholder || s.className || s.check || ''
    }));

    await page.evaluate((st) => window.__updateStudioState(st), {
      route: routeInfo.route || resolvedRoute,
      netCount: logs.length,
      steps: stepLabels,
      status: statusMsg,
      frameHtml
    });
  }

  async function saveAndFinish() {
    if (savedResult) return savedResult;
    const logs = await logicSession.requestLog();
    const contract = buildRecordedContract({
      artifactRoot: root,
      route: resolvedRoute,
      title,
      steps: recordedSteps,
      networkLogs: logs,
      initialMocks
    });
    const absContract = path.resolve(outContractPath);
    await fs.mkdir(path.dirname(absContract), { recursive: true });
    await fs.writeFile(absContract, stableJson(contract));

    let absSpec = null;
    if (outSpecPath) {
      absSpec = path.resolve(outSpecPath);
      await fs.mkdir(path.dirname(absSpec), { recursive: true });
      await fs.writeFile(absSpec, contractToJsSpec(contract));
    }

    savedResult = {
      contractPath: absContract,
      specPath: absSpec,
      stepsCount: contract.cases[0].steps.length,
      mocksCount: contract.cases[0].mocks.request.length,
      contract
    };
    finishResolve(savedResult);
    return savedResult;
  }

  await page.exposeFunction('__mpRecordAction', async (action) => {
    try {
      if (action.type === 'tap') {
        await logicSession.tap(action.locator);
        recordedSteps.push({ op: 'tap', ...action.locator });
        await renderState(`已录制点击：${action.locator.name || action.locator.text || action.locator.className || '元素'}`);
      } else if (action.type === 'input') {
        await logicSession.input({ ...action.locator, value: action.value });
        recordedSteps.push({ op: 'input', ...action.locator, value: action.value });
        await renderState(`已录制输入：${action.value}`);
      } else if (action.type === 'change') {
        await logicSession.change({ ...action.locator, value: action.value });
        recordedSteps.push({ op: 'change', ...action.locator, value: action.value });
        await renderState(`已录制切换：${JSON.stringify(action.value)}`);
      } else if (action.type === 'switchTab') {
        await logicSession.switchTab({ route: action.route });
        recordedSteps.push({ op: 'switchTab', route: action.route });
        await renderState(`已录制切 Tab：${action.route}`);
      } else if (action.type === 'assertText') {
        recordedSteps.push({ op: 'text', expected: action.expected });
        await renderState(`已添加文案断言：「${action.expected}」`);
      } else if (action.type === 'assertRoute') {
        const info = await logicSession.routeInfo();
        recordedSteps.push({ op: 'routeAssert', expectedRoute: info.route, expectedDepth: info.stackDepth });
        await renderState(`已添加路由断言：${info.route} (深度 ${info.stackDepth})`);
      } else if (action.type === 'overflow') {
        recordedSteps.push({ op: 'layoutAssert', check: 'noHorizontalOverflow' });
        await renderState('已添加排版无横向溢出校验');
      } else if (action.type === 'screenshot') {
        recordedSteps.push({ op: 'screenshot' });
        await renderState('已添加页面截屏步骤');
      } else if (action.type === 'undo') {
        recordedSteps.pop();
        await renderState('已撤销最后一步');
      } else if (action.type === 'save') {
        await saveAndFinish();
      }
    } catch (err) {
      await renderState(`操作提示：${err?.message || err}`);
    }
  });

  page.on('close', () => {
    saveAndFinish().catch(() => {});
  });

  try {
    await page.setContent(renderStudioShellHtml(viewport), { waitUntil: 'load' });
    await renderState('录制器已就绪：点击左侧画面开始录制');

    if (typeof onReady === 'function') {
      await onReady({ page, frame: page.frameLocator('#mp-frame') });
    }

    return await finishedPromise;
  } finally {
    unregisterRecorderCleanup();
    await browser.close().catch(() => {});
    await logicSession.close().catch(() => {});
  }
}
