import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  computeRouteCoverage,
  buildPageFlowGraph,
  buildTimelineWaterfall,
  detectRedundantSetData,
  detectNetworkAnomalies,
  loadRouteWxmlBindings,
  buildUxScorecard,
  createHeadlessLogicProvider,
  createBrowserVisualProvider,
  runContract,
  runProgrammaticTests,
  evaluateGate
} from '../src/sdk.mjs';
import { generateHtmlReport } from '../src/core/html-report.mjs';
import { generatePrSummary } from '../src/core/ci-export.mjs';
import { renderFlowGraphSvg, renderTimelineWaterfallHtml, renderCpuFlameSummaryHtml } from '../src/core/report/report-charts.mjs';

async function createMiniObservabilityFixture(rootDir) {
  await fs.mkdir(path.join(rootDir, 'pages/home'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'pages/detail'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'pkgA/pages/promo'), { recursive: true });

  await fs.writeFile(
    path.join(rootDir, 'app.json'),
    JSON.stringify(
      {
        pages: ['pages/home/index', 'pages/detail/index'],
        subPackages: [
          {
            root: 'pkgA',
            pages: ['pages/promo/index']
          }
        ]
      },
      null,
      2
    )
  );
  await fs.writeFile(
    path.join(rootDir, 'app.js'),
    `App({
      globalData: { buildNonce: 'v19-obs-test' },
      __runtimeIdentity: { buildNonce: 'v19-obs-test', sentinelCheck: (s) => 'V19:' + s }
    });`
  );
  await fs.writeFile(path.join(rootDir, 'app.wxss'), 'page { background: #ffffff; color: #111827; font-size: 16px; }\n');

  // Home page: fetches API + updates bound `title` AND unbound `unusedBlob` + has button to navigate to detail
  await fs.writeFile(
    path.join(rootDir, 'pages/home/index.wxml'),
    `<view class="wrap">
      <text class="title">{{title}}</text>
      <button class="go-btn" bindtap="onGoDetail">去详情页</button>
    </view>`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/home/index.wxss'),
    `.wrap { padding: 20px; } .title { font-size: 18px; color: #111827; display: block; margin-bottom: 16px; } .go-btn { min-height: 48px; min-width: 140px; background: #1d4ed8; color: #ffffff; font-size: 16px; }`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/home/index.js'),
    `Page({
      data: { title: '加载中' },
      onLoad() {
        // Trigger 3 identical requests to exercise duplicate-network-request audit
        for (let i = 0; i < 3; i++) {
          wx.request({
            url: 'https://api.example.test/v1/feed?page=1',
            method: 'GET',
            success: (res) => {
              if (i === 0) {
                // Burn a tiny synchronous loop so CPU profiler captures samples reliably
                let acc = 0;
                for (let k = 0; k < 150000; k++) acc += (k % 7);
                this.setData({
                  title: (res.data && res.data.title) || '首页就绪',
                  unusedBlob: 'X'.repeat(2048) + String(acc),
                  root: 'framework-ignored',
                  $eS: { ignored: true },
                  r0: 123
                });
              }
            }
          });
        }
      },
      onGoDetail() {
        wx.navigateTo({ url: '/pages/detail/index?id=42' });
      }
    });`
  );
  await fs.writeFile(path.join(rootDir, 'pages/home/index.json'), '{}');

  // Detail page
  await fs.writeFile(
    path.join(rootDir, 'pages/detail/index.wxml'),
    `<view class="detail-wrap">
      <text class="detail-title">{{detailText}}</text>
      <button class="back-btn" bindtap="onBack">返回首页</button>
    </view>`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/detail/index.wxss'),
    `.detail-wrap { padding: 20px; } .detail-title { font-size: 18px; color: #111827; } .back-btn { min-height: 48px; background: #0f766e; color: #fff; }`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/detail/index.js'),
    `Page({
      data: { detailText: '详情页内容' },
      onLoad(q) {
        this.setData({ detailText: '详情ID:' + (q && q.id ? q.id : '0') });
      },
      onBack() {
        wx.navigateBack({ delta: 1 });
      }
    });`
  );
  await fs.writeFile(path.join(rootDir, 'pages/detail/index.json'), '{}');

  // Unvisited subPackage page
  await fs.writeFile(path.join(rootDir, 'pkgA/pages/promo/index.wxml'), '<view><text>活动页</text></view>');
  await fs.writeFile(path.join(rootDir, 'pkgA/pages/promo/index.js'), 'Page({ data: {} });');
  await fs.writeFile(path.join(rootDir, 'pkgA/pages/promo/index.json'), '{}');
}

test('v0.19.0: MiniTest performance audits (redundant-setdata, duplicate-network-request, serial-request-waterfall)', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v19-audits-'));
  try {
    await createMiniObservabilityFixture(tmp);

    // 1. WXML binding extraction + redundant-setdata detection (ignores framework keys & bound keys)
    const bindings = await loadRouteWxmlBindings(tmp, ['/pages/home/index']);
    assert.ok(bindings['/pages/home/index'].bindings.includes('title'));
    assert.equal(bindings['/pages/home/index'].bindings.includes('unusedBlob'), false);

    const redundant = detectRedundantSetData({
      setDataLog: [
        { at: 1000, route: '/pages/home/index', keys: ['title', 'unusedBlob', 'root', '$eS', 'r0', '_internal'], keyCount: 6, bytes: 6000 }
      ],
      routeWxmlBindings: bindings
    });
    assert.equal(redundant.length, 1);
    assert.equal(redundant[0].rule, 'redundant-setdata');
    assert.equal(redundant[0].metrics.key, 'unusedBlob');

    // Taro compiled template wrapper must NOT trigger false-positive redundant-setdata
    const taroRedundant = detectRedundantSetData({
      setDataLog: [{ at: 1000, route: '/pages/taro/index', keys: ['customKey'], keyCount: 1, bytes: 4096 }],
      routeWxmlBindings: { '/pages/taro/index': { bindings: ['root'], hasDynamicSpread: true } }
    });
    assert.equal(taroRedundant.length, 0);

    // 2. Duplicate network request + Serial request waterfall vs Parallel requests
    const serialAnomalies = detectNetworkAnomalies([
      { method: 'GET', url: 'https://api.example.test/a', startedAt: 1000, endedAt: 1060, durationMs: 60 },
      { method: 'GET', url: 'https://api.example.test/b', startedAt: 1065, endedAt: 1130, durationMs: 65 },
      { method: 'GET', url: 'https://api.example.test/c', startedAt: 1135, endedAt: 1210, durationMs: 75 },
      { method: 'GET', url: 'https://api.example.test/dup', startedAt: 2000, endedAt: 2010, durationMs: 10 },
      { method: 'GET', url: 'https://api.example.test/dup?ts=1', startedAt: 2012, endedAt: 2020, durationMs: 8 },
      { method: 'GET', url: 'https://api.example.test/dup?ts=2', startedAt: 2025, endedAt: 2035, durationMs: 10 }
    ]);
    assert.ok(serialAnomalies.some((i) => i.rule === 'serial-request-waterfall'));
    assert.ok(serialAnomalies.some((i) => i.rule === 'duplicate-network-request'));

    // Strictly parallel overlapping requests must NOT trigger serial-request-waterfall
    const parallelAnomalies = detectNetworkAnomalies([
      { method: 'GET', url: 'https://api.example.test/a', startedAt: 1000, endedAt: 1080, durationMs: 80 },
      { method: 'GET', url: 'https://api.example.test/b', startedAt: 1005, endedAt: 1090, durationMs: 85 },
      { method: 'GET', url: 'https://api.example.test/c', startedAt: 1010, endedAt: 1100, durationMs: 90 }
    ]);
    assert.equal(parallelAnomalies.some((i) => i.rule === 'serial-request-waterfall'), false);

    // 3. buildUxScorecard integrates all 3 rules & exposes telemetry counts
    const card = buildUxScorecard({
      setDataLog: [{ at: 1000, route: '/pages/home/index', keys: ['unusedBlob'], keyCount: 1, bytes: 2048 }],
      routeWxmlBindings: bindings,
      requestLogs: [
        { method: 'GET', url: 'https://api.example.test/a', startedAt: 1000, endedAt: 1060, durationMs: 60 },
        { method: 'GET', url: 'https://api.example.test/b', startedAt: 1062, endedAt: 1130, durationMs: 68 },
        { method: 'GET', url: 'https://api.example.test/c', startedAt: 1132, endedAt: 1200, durationMs: 68 }
      ]
    });
    assert.equal(card.telemetry.redundantSetDataCount, 1);
    assert.equal(card.telemetry.serialWaterfallCount, 1);
    assert.ok(card.issues.some((i) => i.rule === 'redundant-setdata'));
    assert.ok(card.issues.some((i) => i.rule === 'serial-request-waterfall'));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v0.19.0: End-to-end Route Coverage, Page Flow Graph, 3-Lane Timeline Waterfall, UX Audit & Opt-in CPU Profiler', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v19-e2e-'));
  const appDir = path.join(tmp, 'miniapp');
  const outDir = path.join(tmp, 'runs');
  try {
    await createMiniObservabilityFixture(appDir);

    const contract = {
      schemaVersion: 2,
      name: 'v19-observability-e2e',
      requirements: ['AC-OBS-01'],
      cases: [
        {
          id: 'TC-FLOW-01',
          ac: 'AC-OBS-01',
          title: '首页跳转详情再返回',
          route: '/pages/home/index',
          mocks: {
            request: [
              {
                urlRegex: 'api\\.example\\.test/v1/feed',
                response: { title: '实时列表标题' }
              }
            ]
          },
          steps: [
            { op: 'waitText', expected: '实时列表标题' },
            { op: 'tap', className: 'go-btn' },
            { op: 'routeAssert', expectedRoute: '/pages/detail/index', expectedDepth: 2 },
            { op: 'text', expected: '详情ID:42' },
            { op: 'tap', className: 'back-btn' },
            { op: 'routeAssert', expectedRoute: '/pages/home/index', expectedDepth: 1 }
          ]
        }
      ]
    };

    // 1. Default run (cpuProfile=false): verify zero CPU profile artifact, plus full coverage + flow graph + timed requests
    const defaultRun = await runContract({
      artifact: appDir,
      contract,
      outDir,
      provider: createHeadlessLogicProvider()
    });
    assert.equal(defaultRun.manifest.cpuProfileSummary, null);
    assert.equal(defaultRun.manifest.routeCoverage.totalDeclaredRoutes, 3);
    assert.equal(defaultRun.manifest.routeCoverage.coveredCount, 2);
    assert.deepEqual(defaultRun.manifest.routeCoverage.uncoveredRoutes, ['/pkgA/pages/promo/index']);
    assert.equal(defaultRun.manifest.routeCoverage.coveragePct, 66.7);

    // Flow graph captured both forward (home -> detail) and back (detail -> home) edges
    assert.equal(defaultRun.manifest.flowGraph.nodeCount, 2);
    assert.ok(defaultRun.manifest.flowGraph.totalTransitions >= 2);
    assert.ok(defaultRun.manifest.flowGraph.edges.some((e) => e.from === '/pages/home/index' && e.to === '/pages/detail/index'));
    assert.ok(defaultRun.manifest.flowGraph.edges.some((e) => e.from === '/pages/detail/index' && e.to === '/pages/home/index'));

    // Network logs have timing fields and 3-lane timeline waterfall is populated
    const r0 = defaultRun.results[0];
    assert.equal(r0.networkLogs.length, 3);
    assert.equal(typeof r0.networkLogs[0].startedAt, 'number');
    assert.equal(typeof r0.networkLogs[0].durationMs, 'number');
    assert.ok(r0.timeline.steps.length >= 6);
    assert.equal(r0.timeline.requests.length, 3);
    assert.ok(r0.timeline.setData.length >= 1);

    const gateDefault = await evaluateGate(defaultRun.dir);
    assert.equal(gateDefault.ok, true);

    // 2. Opt-in browser-visual + uxAudit + cpuProfile=true run
    const profiledRun = await runContract({
      artifact: appDir,
      contract,
      outDir,
      provider: createBrowserVisualProvider({ device: 'iphone-15-pro' }),
      uxAudit: true,
      cpuProfile: true
    });

    const gateProfiled = await evaluateGate(profiledRun.dir);
    assert.equal(gateProfiled.ok, true);

    // Verify UX audit inside browser-visual detected BOTH redundant-setdata AND duplicate-network-request
    const ux = profiledRun.results[0].uxAudit;
    assert.ok(ux, 'uxAudit should be populated');
    assert.ok(ux.issues.some((i) => i.rule === 'redundant-setdata'), 'expected redundant-setdata warning');
    assert.ok(ux.issues.some((i) => i.rule === 'duplicate-network-request'), 'expected duplicate-network-request warning');

    // Verify CPU profiler artifact & manifest summary
    const cpuSummary = profiledRun.manifest.cpuProfileSummary;
    assert.ok(cpuSummary, 'cpuProfileSummary should be present when cpuProfile=true');
    assert.equal(cpuSummary.profilePath, 'profiles/cpu-profile.cpuprofile');
    const cpuRaw = JSON.parse(await fs.readFile(path.join(profiledRun.dir, cpuSummary.profilePath), 'utf8'));
    assert.ok(Array.isArray(cpuRaw.nodes) && cpuRaw.nodes.length > 0);
    assert.ok(Array.isArray(cpuRaw.samples));

    // Verify ai-summary.json includes v0.19.0 observability fields (backwards-compatible schemaVersion 1)
    const aiSummary = JSON.parse(await fs.readFile(path.join(profiledRun.dir, 'ai-summary.json'), 'utf8'));
    assert.equal(aiSummary.schemaVersion, 1);
    assert.equal(aiSummary.routeCoverage.coveredCount, 2);
    assert.equal(aiSummary.routeCoverage.totalDeclaredRoutes, 3);
    assert.equal(aiSummary.flowGraph.nodeCount, 2);
    assert.equal(aiSummary.cpuProfileSummary.profilePath, 'profiles/cpu-profile.cpuprofile');

    // Verify Report 3.0 HTML & PR Summary render all new panels
    const html = await generateHtmlReport(profiledRun.dir);
    assert.ok(html.includes('页面路由覆盖率（Route Coverage）'));
    assert.ok(html.includes('页面交互流转图（Page Flow Graph）'));
    assert.ok(html.includes('aria-label="Page Interaction Flow Graph"'));
    assert.ok(html.includes('tl-waterfall'));
    assert.ok(html.includes('wx.request 网络泳道'));
    assert.ok(html.includes('setData 桥接通信脉冲'));
    assert.ok(html.includes('V8 CPU 热点函数剖析'));

    const prMd = await generatePrSummary(profiledRun.dir);
    assert.ok(prMd.includes('页面路由覆盖率'));
    assert.ok(prMd.includes('2/3 (66.7%)'));
    assert.ok(prMd.includes('页面交互流转'));

    // 3. Programmatic runner (`runProgrammaticTests`) also produces routeCoverage + flowGraph + cpuProfile
    const progRun = await runProgrammaticTests({
      artifact: appDir,
      outDir,
      provider: createHeadlessLogicProvider(),
      cpuProfile: true,
      defineSuite(t, expect) {
        t('prog flow test', { route: '/pages/home/index', mocks: contract.cases[0].mocks }, async ({ page }) => {
          await expect(page).toHaveText('实时列表标题');
          await page.locator('.go-btn').tap();
          await expect(page).toHaveRoute('/pages/detail/index');
        });
      }
    });
    assert.equal(progRun.manifest.routeCoverage.coveredCount, 2);
    assert.equal(progRun.manifest.flowGraph.nodeCount, 2);
    assert.ok(progRun.manifest.flowGraph.edges.some((e) => e.from === '/pages/home/index' && e.to === '/pages/detail/index'));
    assert.equal(progRun.manifest.cpuProfileSummary.profilePath, 'profiles/cpu-profile.cpuprofile');
    const progGate = await evaluateGate(progRun.dir);
    assert.equal(progGate.ok, true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v0.19.0: Report 3.0 chart renderers escape XSS payloads cleanly', () => {
  const xssFlow = buildPageFlowGraph([
    {
      caseId: 'xss-1',
      route: '/pages/<script>alert(1)</script>/index',
      status: 'PASS',
      durationMs: 12,
      routeTransitions: [
        { from: '/pages/<script>alert(1)</script>/index', to: '/pages/b', trigger: '"><img onerror=alert(1)>' }
      ]
    }
  ]);
  const svg = renderFlowGraphSvg(xssFlow);
  assert.equal(svg.includes('<script>'), false);
  assert.equal(svg.includes('<img onerror'), false);

  const tl = buildTimelineWaterfall({
    caseStartAt: 1000,
    caseDurationMs: 50,
    steps: [{ index: 0, op: 'tap', target: '<script>x</script>', status: 'PASS', startedAt: 1000, durationMs: 10 }],
    networkLogs: [{ method: 'GET', url: 'https://a.test/<b>?token=secret123', startedAt: 1005, endedAt: 1025, durationMs: 20, statusCode: 200, matched: true }],
    setDataLog: [{ at: 1030, route: '/pages/a', keys: ['<svg onload=1>'], keyCount: 1, bytes: 100 }]
  });
  const tlHtml = renderTimelineWaterfallHtml(tl);
  assert.equal(tlHtml.includes('<script>'), false);
  assert.equal(tlHtml.includes('<svg onload'), false);
  assert.equal(tlHtml.includes('secret123'), false);

  const cpuHtml = renderCpuFlameSummaryHtml({
    profilePath: 'profiles/cpu-profile.cpuprofile',
    totalDurationMs: 120,
    activeCpuMs: 40,
    idleCpuMs: 80,
    totalSamples: 10,
    topFunctions: [{ functionName: '<img src=x onerror=1>', url: 'app.js', lineNumber: 1, selfTimeMs: 20, selfPct: 50, hitCount: 5 }]
  });
  assert.equal(cpuHtml.includes('<img src=x'), false);
});
