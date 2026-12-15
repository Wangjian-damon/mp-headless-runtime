import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createMcpToolset } from '../src/mcp/tools.mjs';
import { analyzeArtifactRisk, analyzeArtifactRiskByRoute } from '../src/core/risk-router.mjs';
import { buildHandoffManifest } from '../src/core/handoff.mjs';
import { exportHandoffPackage, mergeHandoffRun } from '../src/core/handoff-workflow.mjs';
import { runContract } from '../src/core/runner.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';
import { createOfficialIdeProvider } from '../src/providers/official-ide.mjs';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';
import { getRuntimeMetadata } from '../src/core/runtime-meta.mjs';

const ARGS = new Set(process.argv.slice(2));
const QUICK = ARGS.has('--quick');
const NO_WRITE = ARGS.has('--no-write');
const REPORT_JSON = path.resolve('report/ai-loop-benchmark.json');

function summarizeLatency(samples) {
  const sorted = [...samples].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  const median = sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
  const avg = sorted.reduce((s, n) => s + n, 0) / Math.max(1, sorted.length);
  return {
    samples: sorted.map((n) => Math.round(n * 100) / 100),
    minMs: Math.round((sorted[0] ?? 0) * 100) / 100,
    medianMs: Math.round(median * 100) / 100,
    avgMs: Math.round(avg * 100) / 100,
    maxMs: Math.round((sorted[sorted.length - 1] ?? 0) * 100) / 100
  };
}

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

function parseToolJson(res) {
  const txt = res?.content?.find((c) => c.type === 'text')?.text || '{}';
  return JSON.parse(txt);
}

async function runPillar1AiReloadLoop(iterations) {
  const providers = ['headless-logic', 'browser-visual'];
  const providerResults = {};

  for (const providerName of providers) {
    const proj = await fs.mkdtemp(path.join(os.tmpdir(), `mp-bench-p1-${providerName}-`));
    const toolset = createMcpToolset();
    try {
      await writeFiles(proj, {
        'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'bench-reload', miniprogramRoot: '.' }),
        'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
        'app.js': 'App({});',
        'pages/index/index.json': JSON.stringify({}),
        'pages/index/index.wxss': '.card { padding: 24rpx; font-size: 28rpx; background: #ffffff; color: #0f172a; }',
        'pages/index/index.js': `Page({
          data: { banner: 'INIT', tenantSeen: '' },
          onLoad() {
            const tenant = wx.getStorageSync('tenant') || '';
            this.setData({ tenantSeen: tenant });
            wx.request({
              url: 'https://bench.local/api/banner',
              success: (res) => {
                this.setData({ banner: res?.data?.banner || 'ERR' });
              }
            });
          }
        });`,
        'pages/index/index.wxml': `<view class="card">
          <text id="banner">{{banner}}</text>
          <text id="tenant">{{tenantSeen}}</text>
          <text id="live-edit">AI_EDIT_ITER_0</text>
          <button id="btn-ok" type="primary">确认</button>
        </view>`
      });

      const tLaunch0 = performance.now();
      const launchRes = await toolset.callTool('mp_launch', {
        artifact: proj,
        provider: providerName,
        storage: { tenant: 'bench-tenant' },
        mocks: [{ urlRegex: '/api/banner', response: { banner: 'LIVE_MOCK_OK' } }]
      });
      const coldLaunchMs = Math.round((performance.now() - tLaunch0) * 100) / 100;
      const launchData = parseToolJson(launchRes);
      if (!launchData.sessionId || !launchData.snapshot) {
        throw new Error(`Pillar 1 ${providerName} launch failed: ${JSON.stringify(launchData)}`);
      }
      const fullSnapshotChars = launchData.snapshot.length;

      const reloadSamples = [];
      const diffCharsList = [];
      let allAssertionsOk = true;

      for (let i = 1; i <= iterations; i += 1) {
        const marker = `AI_EDIT_ITER_${i}_${'x'.repeat(i + 2)}`;
        await fs.writeFile(
          path.join(proj, 'pages/index/index.wxml'),
          `<view class="card">
            <text id="banner">{{banner}}</text>
            <text id="tenant">{{tenantSeen}}</text>
            <text id="live-edit">${marker}</text>
            <button id="btn-ok" type="primary">确认</button>
          </view>`,
          'utf8'
        );

        const tReload0 = performance.now();
        const reloadRes = await toolset.callTool('mp_reload', {
          sessionId: launchData.sessionId,
          snapshotMode: 'diff'
        });
        const elapsed = performance.now() - tReload0;
        const reloadData = parseToolJson(reloadRes);

        const stateRes = await toolset.callTool('mp_inspect_state', {
          sessionId: launchData.sessionId
        });
        const stateData = parseToolJson(stateRes);

        const addedLines = (reloadData.snapshotDiff?.added || []).map((x) => (typeof x === 'string' ? x : x?.line || ''));
        const diffBlob = `${reloadData.snapshotDiff?.diffText || ''}\n${addedLines.join('\n')}`;
        const hasUpdatedMarker = diffBlob.includes(marker);
        const mockAlive = stateData.pageData?.data?.banner === 'LIVE_MOCK_OK';
        const storageAlive = stateData.pageData?.data?.tenantSeen === 'bench-tenant';

        if (
          !reloadData.ok ||
          !reloadData.artifactChanged ||
          !reloadData.warmPoolHit ||
          !reloadData.preservedMocks ||
          !reloadData.preservedStorage ||
          !reloadData.snapshotDiff?.changed ||
          !hasUpdatedMarker ||
          !mockAlive ||
          !storageAlive
        ) {
          allAssertionsOk = false;
          throw new Error(
            `Pillar 1 ${providerName} iter=${i} check failed: ${JSON.stringify({
              ok: reloadData.ok,
              artifactChanged: reloadData.artifactChanged,
              warmPoolHit: reloadData.warmPoolHit,
              hasUpdatedMarker,
              mockAlive,
              storageAlive
            })}`
          );
        }

        reloadSamples.push(elapsed);
        diffCharsList.push(diffBlob.length);
      }

      const stats = toolset.getStats();
      if (stats.artifactInvalidations < iterations) {
        allAssertionsOk = false;
        throw new Error(`Pillar 1 ${providerName} expected artifactInvalidations >= ${iterations}, got ${stats.artifactInvalidations}`);
      }

      const avgDiffChars = Math.round(diffCharsList.reduce((s, n) => s + n, 0) / Math.max(1, diffCharsList.length));
      const diffTokenReductionPct =
        fullSnapshotChars > 0 ? Math.round(((fullSnapshotChars - avgDiffChars) / fullSnapshotChars) * 1000) / 10 : 0;

      providerResults[providerName] = {
        passed: allAssertionsOk,
        coldLaunchMs,
        reloadLatency: summarizeLatency(reloadSamples),
        fullSnapshotChars,
        avgDiffChars,
        diffTokenReductionPct,
        artifactInvalidations: stats.artifactInvalidations
      };
    } finally {
      await toolset.closeAll();
      await fs.rm(proj, { recursive: true, force: true });
    }
  }

  return providerResults;
}

async function runPillar2HandoffRecall() {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-bench-p2-handoff-'));
  try {
    const allRoutes = [
      '/pages/clean-list/index',
      '/pages/clean-form/index',
      '/pages/chart/index',
      '/pages/skyline/index',
      '/pages/scan/index',
      '/pages/checkout/index'
    ];
    await writeFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'bench-handoff', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: allRoutes.map((r) => r.slice(1)) }),
      'app.js': 'App({});',
      'utils/pay-helper.js': `module.exports = {
        triggerPay() {
          wx.scanCode({ success() {} });
          wx.requestPayment({ timeStamp: '1', nonceStr: 'n', package: 'p', signType: 'MD5', paySign: 's' });
        }
      };`,
      'pages/clean-list/index.json': JSON.stringify({}),
      'pages/clean-list/index.wxml': '<view><text>Clean List</text></view>',
      'pages/clean-list/index.js': 'Page({});',
      'pages/clean-form/index.json': JSON.stringify({}),
      'pages/clean-form/index.wxml': '<view><input placeholder="Name" /></view>',
      'pages/clean-form/index.js': 'Page({});',
      'pages/chart/index.json': JSON.stringify({}),
      'pages/chart/index.wxml': '<view><canvas id="c" type="2d" style="width:300px;height:150px;" /></view>',
      'pages/chart/index.js': 'Page({});',
      'pages/skyline/index.json': JSON.stringify({ renderer: 'skyline' }),
      'pages/skyline/index.wxml': '<view><text>Skyline View</text></view>',
      'pages/skyline/index.js': 'Page({});',
      'pages/scan/index.json': JSON.stringify({}),
      'pages/scan/index.wxml': '<view><camera device-position="back" /></view>',
      'pages/scan/index.js': 'Page({});',
      'pages/checkout/index.json': JSON.stringify({}),
      'pages/checkout/index.wxml': '<view><button bindtap="pay">Pay</button></view>',
      'pages/checkout/index.js': `const helper = require('../../utils/pay-helper.js'); Page({ pay() { helper.triggerPay(); } });`
    });

    const [riskProfile, routeRiskProfile] = await Promise.all([
      analyzeArtifactRisk(proj),
      analyzeArtifactRiskByRoute(proj)
    ]);
    const handoff = buildHandoffManifest({
      artifactRoot: proj,
      provider: 'browser-visual',
      evidenceLevel: 'BROWSER_VISUAL',
      riskProfile,
      routeRiskProfile,
      visitedRoutes: allRoutes
    });

    const expectedRequired = new Set(['/pages/skyline/index', '/pages/scan/index', '/pages/checkout/index']);
    const expectedCleanNonRequired = new Set(['/pages/clean-list/index', '/pages/clean-form/index', '/pages/chart/index']);

    const requiredItems = handoff.handoffRequired.filter((h) => h.severity === 'required');
    const flaggedRequiredRoutes = new Set(requiredItems.map((h) => h.route).filter(Boolean));

    const truePositives = [...expectedRequired].filter((r) => flaggedRequiredRoutes.has(r)).length;
    const falsePositives = [...expectedCleanNonRequired].filter((r) => flaggedRequiredRoutes.has(r)).length;

    const checkoutReasons = requiredItems
      .filter((h) => h.route === '/pages/checkout/index')
      .flatMap((h) => h.reasons || []);
    const citesHelper = checkoutReasons.some((s) => s.includes('pay-helper.js'));
    const chartAdvisory = handoff.handoffRequired.some(
      (h) => h.route === '/pages/chart/index' && h.severity === 'advisory' && h.category === 'bridged-visual-parity'
    );

    const recall = expectedRequired.size > 0 ? truePositives / expectedRequired.size : 1;
    const passed = recall === 1 && falsePositives === 0 && citesHelper && chartAdvisory;
    if (!passed) {
      throw new Error(
        `Pillar 2 handoff check failed: recall=${recall}, fp=${falsePositives}, citesHelper=${citesHelper}, chartAdvisory=${chartAdvisory}`
      );
    }

    return {
      passed,
      handoffRecall: recall,
      handoffFalsePositives: falsePositives,
      requiredRoutesDetected: [...flaggedRequiredRoutes].sort(),
      citesCrossModuleSource: citesHelper,
      bridgedRouteMarkedAdvisory: chartAdvisory
    };
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
  }
}

async function runPillar3UxCalibration() {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-bench-p3-ux-'));
  const imgDataUri =
    'data:image/svg+xml;utf8,' +
    encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120"><rect width="320" height="120" fill="#0f172a"/></svg>');

  try {
    await writeFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'bench-ux', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/ux-calibration/index', 'pages/large-font/index'] }),
      'app.js': 'App({});',
      'pages/ux-calibration/index.json': JSON.stringify({}),
      'pages/ux-calibration/index.js': 'Page({ onTinyTap() {} });',
      'pages/ux-calibration/index.wxss': `
        .page-wrap { padding: 12px; background: #ffffff; }
        .grad-hero { background: linear-gradient(135deg, #0f172a, #1d4ed8); padding: 16px; border-radius: 8px; margin-bottom: 12px; }
        .trap-grad-text { color: #ffffff; font-size: 16px; }
        .img-hero { position: relative; width: 320px; height: 120px; margin-bottom: 12px; overflow: hidden; }
        .img-hero-bg { position: absolute; left: 0; top: 0; width: 320px; height: 120px; }
        .trap-img-text { position: relative; z-index: 2; color: #ffffff; font-size: 16px; padding: 12px; display: block; }
        .clip-wrap { width: 100%; overflow: hidden; margin-bottom: 12px; }
        .trap-clipped-strip { width: 1200rpx; height: 24px; background: #e2e8f0; color: #0f172a; font-size: 14px; }
        .defect-overflow { width: 900rpx; height: 28px; background: #fee2e2; color: #7f1d1d; font-size: 14px; margin-bottom: 12px; }
        .low-bg { background: #f1f5f9; padding: 12px; margin-bottom: 12px; }
        .defect-low-contrast { color: #cbd5e1; font-size: 14px; }
        .defect-tiny-tap { width: 24px; height: 24px; background: #0f172a; color: #ffffff; font-size: 12px; line-height: 24px; text-align: center; }
      `,
      'pages/ux-calibration/index.wxml': `<view class="page-wrap">
        <view class="grad-hero"><text class="trap-grad-text">Gradient Hero</text></view>
        <view class="img-hero">
          <image class="img-hero-bg" mode="aspectFill" src="${imgDataUri}" />
          <text class="trap-img-text">Image Overlay</text>
        </view>
        <view class="clip-wrap"><view class="trap-clipped-strip">Clipped Inner Carousel</view></view>
        <view class="defect-overflow">Real Overflow Defect</view>
        <view class="low-bg"><text class="defect-low-contrast">Real Low Contrast</text></view>
        <view class="defect-tiny-tap" bindtap="onTinyTap">Go</view>
      </view>`,
      'pages/large-font/index.json': JSON.stringify({}),
      'pages/large-font/index.js': 'Page({});',
      'pages/large-font/index.wxss': `
        .lf-card { width: 750rpx; box-sizing: border-box; padding: 24rpx; background: #ffffff; color: #0f172a; font-size: 16px; }
      `,
      'pages/large-font/index.wxml': '<view class="lf-card"><text class="lf-title">关怀大字模式无溢出验证</text></view>'
    });

    const pNormal = createBrowserVisualProvider({ device: 'iphone-se' });
    let uxCard;
    try {
      const s1 = await pNormal.open(proj, { id: 'UX-CAL', ac: 'BENCH', route: '/pages/ux-calibration/index', steps: [] });
      try {
        uxCard = await s1.runUxAudit();
      } finally {
        await s1.close();
      }
    } finally {
      await pNormal.dispose();
    }

    const issues = uxCard?.issues || [];
    const caughtOverflow = issues.some((i) => i.rule === 'horizontal-overflow' && i.selector.includes('defect-overflow'));
    const caughtLowContrast = issues.some((i) => i.rule === 'color-contrast' && i.selector.includes('defect-low-contrast'));
    const caughtTinyTap = issues.some((i) => i.rule === 'tap-target-size' && i.selector.includes('defect-tiny-tap'));
    const defectCaughtCount = [caughtOverflow, caughtLowContrast, caughtTinyTap].filter(Boolean).length;

    const trapGradFlagged = issues.some((i) => i.rule === 'color-contrast' && i.selector.includes('trap-grad-text'));
    const trapImgFlagged = issues.some((i) => i.rule === 'color-contrast' && i.selector.includes('trap-img-text'));
    const trapClippedFlagged = issues.some((i) => i.rule === 'horizontal-overflow' && i.selector.includes('trap-clipped-strip'));

    const pLarge = createBrowserVisualProvider({ device: 'wechat-large-font' });
    let lfCard;
    try {
      const s2 = await pLarge.open(proj, { id: 'UX-LF', ac: 'BENCH', route: '/pages/large-font/index', steps: [] });
      try {
        lfCard = await s2.runUxAudit();
      } finally {
        await s2.close();
      }
    } finally {
      await pLarge.dispose();
    }

    const lfOverflowCount = (lfCard?.issues || []).filter((i) => i.rule === 'horizontal-overflow').length;
    const uxFalsePositives =
      (trapGradFlagged ? 1 : 0) + (trapImgFlagged ? 1 : 0) + (trapClippedFlagged ? 1 : 0) + lfOverflowCount;
    const uxRecall = defectCaughtCount / 3;
    const passed = uxRecall === 1 && uxFalsePositives === 0;
    if (!passed) {
      throw new Error(
        `Pillar 3 UX calibration failed: recall=${uxRecall}, fp=${uxFalsePositives}, issues=${JSON.stringify(issues)}, lfIssues=${JSON.stringify(lfCard?.issues)}`
      );
    }

    return {
      passed,
      uxRecall,
      uxFalsePositives,
      caughtDefects: { caughtOverflow, caughtLowContrast, caughtTinyTap },
      trapFalsePositives: { trapGradFlagged, trapImgFlagged, trapClippedFlagged, lfOverflowCount }
    };
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
  }
}

async function runPillar4OnReadySelectorQuery() {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-bench-p4-sq-'));
  try {
    await writeFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'bench-sq', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': JSON.stringify({}),
      'pages/index/index.wxss': '#hero-box { width: 400rpx; height: 160rpx; background: #07c160; }',
      'pages/index/index.wxml': '<view id="hero-box"><text id="rect-val">{{rect}}</text></view>',
      'pages/index/index.js': `Page({
        data: { rect: 'PENDING' },
        onReady() {
          wx.createSelectorQuery()
            .select('#hero-box')
            .boundingClientRect((r) => {
              this.setData({ rect: r ? Math.round(r.width) + 'x' + Math.round(r.height) : 'NULL' });
            })
            .exec();
        }
      });`
    });

    const provider = createBrowserVisualProvider({ viewport: { width: 375, height: 812 } });
    try {
      const sess = await provider.open(proj, { id: 'SQ-COLD', ac: 'BENCH', route: '/pages/index/index', steps: [] });
      try {
        const data = await sess.pageDataSnapshot();
        const rect = data?.data?.rect || null;
        const onReadySelectorQueryExact = rect === '200x80';
        if (!onReadySelectorQueryExact) {
          throw new Error(`Pillar 4 cold-boot onReady SelectorQuery expected "200x80", got "${rect}"`);
        }
        return {
          passed: true,
          onReadySelectorQueryExact: true,
          measuredRect: rect
        };
      } finally {
        await sess.close();
      }
    } finally {
      await provider.dispose();
    }
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
  }
}

async function runPillar1BLargeIncrementalReload() {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-bench-p1b-incr-'));
  const toolset = createMcpToolset();
  try {
    const pages = ['pages/index/index'];
    const files = {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'bench-large', miniprogramRoot: '.' }),
      'app.js': 'App({});'
    };
    const svgAsset = '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="#07c160"/></svg>';
    for (let a = 0; a < 20; a += 1) {
      files[`assets/icon-${a}.svg`] = `${svgAsset}<!-- ${a} -->`;
    }
    const itemsWxml = Array.from({ length: 35 }, (_, k) => `<view class="row-item"><text>Item #${k}</text><button size="mini" bindtap="onRow">Go</button></view>`).join('\n');
    files['pages/index/index.json'] = JSON.stringify({ navigationStyle: 'custom' });
    files['pages/index/index.wxss'] = '.row-item { padding: 8px 12px; background: #ffffff; color: #0f172a; font-size: 14px; }';
    files['pages/index/index.js'] = `Page({
      onLoad() {
        console.log('BENCH_LARGE_BOOT token=secret_bench_123');
      },
      onRow() {}
    });`;
    files['pages/index/index.wxml'] = `<view style="padding-top: 88px;"><text id="hdr">LARGE_APP_V0</text>${itemsWxml}</view>`;

    for (let p = 1; p < 50; p += 1) {
      const route = `pages/extra${p}/index`;
      pages.push(route);
      files[`${route}.json`] = JSON.stringify({});
      files[`${route}.wxss`] = `.p${p} { color: #0f172a; }`;
      files[`${route}.js`] = 'Page({});';
      files[`${route}.wxml`] = `<view class="p${p}"><text>Page ${p}</text></view>`;
    }
    files['app.json'] = JSON.stringify({ pages });
    await writeFiles(proj, files);

    const launchData = parseToolJson(
      await toolset.callTool('mp_launch', {
        artifact: proj,
        provider: 'browser-visual'
      })
    );
    const fullChars = launchData.snapshot.length;

    await fs.writeFile(
      path.join(proj, 'pages/index/index.wxml'),
      `<view style="padding-top: 88px;"><text id="hdr">LARGE_APP_V1_INCREMENTAL</text>${itemsWxml}</view>`,
      'utf8'
    );

    const reloadData = parseToolJson(
      await toolset.callTool('mp_reload', {
        sessionId: launchData.sessionId,
        snapshotMode: 'diff',
        includeUxAudit: true
      })
    );
    const added = (reloadData.snapshotDiff?.added || []).map((x) => (typeof x === 'string' ? x : x?.line || ''));
    const diffBlob = `${reloadData.snapshotDiff?.diffText || ''}\n${added.join('\n')}`;
    const diffTokenReductionPct =
      fullChars > 0 ? Math.round(((fullChars - diffBlob.length) / fullChars) * 1000) / 10 : 0;
    const logs = reloadData.consoleLogs || [];
    const redactedConsole = logs.some((l) => l.text.includes('BENCH_LARGE_BOOT') && !l.text.includes('secret_bench_123') && l.text.includes('[REDACTED]'));
    const stats = reloadData.refreshStats || {};
    const passed =
      Boolean(reloadData.ok) &&
      stats.reusedFiles >= 200 &&
      stats.reloadedFiles === 1 &&
      diffTokenReductionPct >= 65 &&
      typeof reloadData.uxAudit?.score === 'number' &&
      redactedConsole;

    if (!passed) {
      throw new Error(
        `Pillar 1B large incremental reload failed: ${JSON.stringify({
          stats,
          diffTokenReductionPct,
          hasUxAudit: Boolean(reloadData.uxAudit),
          redactedConsole
        })}`
      );
    }

    return {
      passed,
      totalFiles: stats.totalFiles,
      reusedFiles: stats.reusedFiles,
      reloadedFiles: stats.reloadedFiles,
      reloadMs: reloadData.reloadMs,
      fullSnapshotChars: fullChars,
      diffChars: diffBlob.length,
      diffTokenReductionPct,
      uxScore: reloadData.uxAudit.score,
      consoleRedacted: redactedConsole
    };
  } finally {
    await toolset.closeAll();
    await fs.rm(proj, { recursive: true, force: true });
  }
}

async function runPillar5HandoffClosure() {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-bench-p5-handoff-'));
  try {
    const appDir = path.join(tmp, 'app');
    const runsDir = path.join(tmp, 'runs');
    await writeFiles(appDir, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'bench-p5', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index', 'pages/cam/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': JSON.stringify({}),
      'pages/index/index.wxml': '<view><text>CLEAN_HOME_OK</text></view>',
      'pages/index/index.js': 'Page({});',
      'pages/cam/index.json': JSON.stringify({}),
      'pages/cam/index.wxml': '<view><camera device-position="back" /></view>',
      'pages/cam/index.js': 'Page({});'
    });

    const headlessRun = await runContract({
      artifact: appDir,
      outDir: runsDir,
      provider: createHeadlessLogicProvider(),
      contract: {
        schemaVersion: 2,
        name: 'bench-p5-handoff',
        requirements: ['AC-P5'],
        cases: [
          {
            id: 'TC-HOME',
            ac: 'AC-P5',
            route: '/pages/index/index',
            steps: [{ op: 'text', expected: 'CLEAN_HOME_OK' }]
          }
        ]
      }
    });

    const exported = await exportHandoffPackage(headlessRun.dir);
    const handoffContract = JSON.parse(await fs.readFile(exported.files.contractPath, 'utf8'));

    const mockMp = {
      async callWxMethod() { return { keys: [] }; },
      async evaluate(fn, ...args) { return fn(...args); },
      async mockWxMethod() {},
      async restoreWxMethod() {},
      async reLaunch() {},
      async currentPage() {
        return {
          path: 'pages/cam/index',
          async data() { return {}; },
          async size() { return { width: 375, height: 812 }; },
          async $() { return { id: '', tagName: 'page', async text() { return 'CAMERA_OK'; }, async wxml() { return '<page><camera/></page>'; } }; },
          async $$() { return []; }
        };
      },
      async pageStack() { return [{ path: 'pages/cam/index' }]; },
      async systemInfo() { return { windowWidth: 375, windowHeight: 812, pixelRatio: 1 }; },
      async close() {}
    };
    const officialProvider = createOfficialIdeProvider({
      automator: { async launch() { return mockMp; }, async connect() { return mockMp; } },
      assumeAvailable: true
    });
    const officialRun = await runContract({
      artifact: appDir,
      outDir: runsDir,
      provider: officialProvider,
      contract: handoffContract
    });

    const merged = await mergeHandoffRun({
      headlessRunDir: headlessRun.dir,
      officialRunDir: officialRun.dir,
      outDir: runsDir
    });

    const camResolvedInOfficial = merged.manifest.handoff?.verifiedInOfficialIde?.some((v) => v.route === '/pages/cam/index');
    const camStillRequired = merged.manifest.handoff?.handoffRequired?.some(
      (h) => h.route === '/pages/cam/index' && h.severity === 'required'
    );
    const passed =
      exported.requiredRoutes.includes('/pages/cam/index') &&
      merged.gate.ok === true &&
      merged.releasePolicy.policyVerdict === 'RELEASE_GATE_PASS_HYBRID' &&
      Boolean(camResolvedInOfficial) &&
      !camStillRequired;

    if (!passed) {
      throw new Error(
        `Pillar 5 handoff closure failed: ${JSON.stringify({
          exportedRequired: exported.requiredRoutes,
          gateOk: merged.gate.ok,
          policyVerdict: merged.releasePolicy.policyVerdict,
          camResolvedInOfficial,
          camStillRequired
        })}`
      );
    }

    return {
      passed,
      requiredRoutesExported: exported.requiredRoutes,
      slicedCaseCount: exported.slicedCaseCount,
      synthesizedCaseCount: exported.synthesizedCaseCount,
      policyVerdict: merged.releasePolicy.policyVerdict,
      officialVerifiedRoutes: merged.manifest.handoff.verifiedInOfficialIde.map((v) => v.route),
      remainingRequiredHandoffs: merged.manifest.handoff.summary.requiredCount
    };
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

async function main() {
  const iterations = QUICK ? 2 : 5;
  const meta = await getRuntimeMetadata();
  const startedAt = performance.now();

  const aiReloadLoop = await runPillar1AiReloadLoop(iterations);
  const largeIncrementalReload = await runPillar1BLargeIncrementalReload();
  const handoffQuality = await runPillar2HandoffRecall();
  const uxCalibration = await runPillar3UxCalibration();
  const selectorQueryOnReady = await runPillar4OnReadySelectorQuery();
  const handoffClosure = await runPillar5HandoffClosure();

  const allPassed =
    Boolean(aiReloadLoop['headless-logic']?.passed) &&
    Boolean(aiReloadLoop['browser-visual']?.passed) &&
    Boolean(largeIncrementalReload.passed) &&
    Boolean(handoffQuality.passed) &&
    Boolean(uxCalibration.passed) &&
    Boolean(selectorQueryOnReady.passed) &&
    Boolean(handoffClosure.passed);

  const report = {
    schemaVersion: 1,
    runtime: `${meta.name}@${meta.version}`,
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    platform: `${process.platform}/${process.arch}`,
    mode: QUICK ? 'quick' : 'standard',
    iterationsPerProvider: iterations,
    totalDurationMs: Math.round((performance.now() - startedAt) * 100) / 100,
    allPassed,
    handoffRecall: handoffQuality.handoffRecall,
    handoffFalsePositives: handoffQuality.handoffFalsePositives,
    uxRecall: uxCalibration.uxRecall,
    uxFalsePositives: uxCalibration.uxFalsePositives,
    onReadySelectorQueryExact: selectorQueryOnReady.onReadySelectorQueryExact,
    pillars: {
      aiReloadLoop,
      largeIncrementalReload,
      handoffQuality,
      uxCalibration,
      selectorQueryOnReady,
      handoffClosure
    }
  };

  if (!NO_WRITE) {
    await fs.mkdir(path.dirname(REPORT_JSON), { recursive: true });
    await fs.writeFile(REPORT_JSON, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
  }

  console.log(JSON.stringify(report, null, 2));
  if (!allPassed) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error(err?.stack || String(err));
  process.exitCode = 1;
});
