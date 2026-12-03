import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSuite } from '../src/sdk.mjs';
import { runContract } from '../src/core/runner.mjs';
import { evaluateGate } from '../src/core/gate.mjs';
import { analyzeArtifactRisk } from '../src/core/risk-router.mjs';
import { generateHtmlReport } from '../src/core/html-report.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';

const TARO_ARTIFACT = path.resolve('fixtures/taro-app/dist/weapp');

async function makeTempMiniProgram({ wxml, js, extraFiles = {} }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-p0-proj-'));
  await fs.mkdir(path.join(dir, 'pages/index'), { recursive: true });
  await fs.writeFile(
    path.join(dir, 'project.config.json'),
    JSON.stringify({ miniprogramRoot: './', appid: 'touristappid', compileType: 'miniprogram' })
  );
  await fs.writeFile(path.join(dir, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }));
  await fs.writeFile(path.join(dir, 'app.js'), 'App({});');
  await fs.writeFile(path.join(dir, 'pages/index/index.json'), '{}');
  await fs.writeFile(path.join(dir, 'pages/index/index.wxml'), wxml);
  await fs.writeFile(path.join(dir, 'pages/index/index.js'), js);
  for (const [rel, content] of Object.entries(extraFiles)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
  return dir;
}

test('P0-1: strict requestAssert checks method/queryParams/bodyContains/headerContains/maxCount & rejects wrong body or duplicate calls', async () => {
  const proj = await makeTempMiniProgram({
    wxml: `<view><button bindtap="onPay">提交订单</button><text>{{done}}</text></view>`,
    js: `Page({
      data: { done: '' },
      onPay() {
        wx.request({
          url: 'https://api.example.test/orders?channel=weapp&env=test',
          method: 'POST',
          header: { 'X-Auth-Token': 'tok_12345' },
          data: { orderId: 'ORD-9', amount: 100, nested: { currency: 'CNY' } },
          success: () => this.setData({ done: '已提交' })
        });
      }
    });`
  });
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-p0-req-'));

  try {
    // 1. Positive strict match
    const okSuite = createSuite('p0-req-ok').test('TC-REQ-OK', 'AC-REQ', '/pages/index/index', (t) =>
      t
        .strictMocks(true)
        .mockRequest('api\\.example\\.test/orders', { code: 0 })
        .tapButton('提交订单')
        .expectText('已提交')
        .expectRequest('/orders', {
          method: 'POST',
          minCount: 1,
          maxCount: 1,
          queryParams: { channel: 'weapp', env: 'test' },
          bodyContains: { orderId: 'ORD-9', amount: 100, nested: { currency: 'CNY' } },
          headerContains: { 'x-auth-token': 'tok_12345' }
        })
    );
    const okRes = await okSuite.run({ artifact: proj, outDir, provider: 'headless-logic' });
    assert.equal(okRes.gate.ok, true, JSON.stringify(okRes.gate.reasons));

    // 2. Negative: wrong body field must FAIL
    const badBodySuite = createSuite('p0-req-bad-body').test('TC-REQ-BAD-BODY', 'AC-REQ', '/pages/index/index', (t) =>
      t
        .mockRequest('api\\.example\\.test/orders', { code: 0 })
        .tapButton('提交订单')
        .expectRequest('/orders', { method: 'POST', bodyContains: { amount: 999 } })
    );
    const badBodyRes = await badBodySuite.run({ artifact: proj, outDir, provider: 'headless-logic' });
    assert.equal(badBodyRes.gate.ok, false);

    // 3. Negative: duplicate call violates maxCount=1
    const dupSuite = createSuite('p0-req-dup').test('TC-REQ-DUP', 'AC-REQ', '/pages/index/index', (t) =>
      t
        .mockRequest('api\\.example\\.test/orders', { code: 0 })
        .tapButton('提交订单')
        .tapButton('提交订单')
        .expectRequest('/orders', { method: 'POST', minCount: 1, maxCount: 1 })
    );
    const dupRes = await dupSuite.run({ artifact: proj, outDir, provider: 'headless-logic' });
    assert.equal(dupRes.gate.ok, false);
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('P0-2: auto-waiting taps dynamically delayed button (250ms) without any explicit wait/sleep', async () => {
  const proj = await makeTempMiniProgram({
    wxml: `<view><button wx:if="{{ready}}" bindtap="onGo">延迟按钮</button><text>{{clicked}}</text></view>`,
    js: `Page({
      data: { ready: false, clicked: '未点击' },
      onLoad() { setTimeout(() => this.setData({ ready: true }), 250); },
      onGo() { this.setData({ clicked: '已点击延迟按钮' }); }
    });`
  });
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-p0-wait-'));

  try {
    const suite = createSuite('p0-autowait').test('TC-AUTOWAIT', 'AC-WAIT', '/pages/index/index', (t) =>
      t.tapButton('延迟按钮').expectText('已点击延迟按钮')
    );
    const res = await suite.run({ artifact: proj, outDir, provider: 'browser-visual' });
    assert.equal(res.gate.ok, true, JSON.stringify(res.gate.reasons));
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('P0-3: noOverlap, noTextTruncation, and zero-dependency PNG visualDiff detect layout & visual regressions', async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-p0-vis-'));
  const baselinePath = path.join(outDir, 'baselines/taro-index.png');

  const makeContract = (extraCss = '') => ({
    schemaVersion: 2,
    name: 'p0-visual-accuracy',
    requirements: ['VIS-ACC'],
    cases: [
      {
        id: 'TC-VIS-ACC',
        ac: 'VIS-ACC',
        route: '/pages/index/index',
        injectVisualCss: extraCss,
        mocks: {
          request: [
            {
              urlRegex: 'tab=all&page=1',
              response: {
                code: 0,
                hasMore: false,
                items: [
                  { id: 'WO-101', title: '修复支付回调超时', status: 'pending', owner: '张工', priority: 'high' },
                  { id: 'WO-102', title: '巡检日志归档', status: 'done', owner: '李工', priority: 'normal' }
                ]
              }
            }
          ]
        },
        steps: [
          { op: 'waitText', expected: '修复支付回调超时' },
          { op: 'layoutAssert', check: 'noOverlap', selector: '.item-card' },
          { op: 'layoutAssert', check: 'noTextTruncation', selector: '.item-card__title' },
          { op: 'visualDiff', baseline: baselinePath, maxDiffRatio: 0.005 }
        ]
      }
    ]
  });

  try {
    // 1. Create baseline & verify clean layout passes
    const seedRun = await runContract({
      artifact: TARO_ARTIFACT,
      contract: makeContract(),
      outDir,
      provider: createBrowserVisualProvider(),
      updateBaselines: true,
      trace: false
    });
    assert.equal((await evaluateGate(seedRun.dir)).ok, true);

    // 2. Identical run matches baseline with 0% pixel diff
    const matchRun = await runContract({
      artifact: TARO_ARTIFACT,
      contract: makeContract(),
      outDir,
      provider: createBrowserVisualProvider(),
      trace: false
    });
    const matchGate = await evaluateGate(matchRun.dir);
    assert.equal(matchGate.ok, true, JSON.stringify(matchGate.reasons));

    // 3. Overlap + text truncation + visual pixel regression all detected simultaneously!
    const brokenRun = await runContract({
      artifact: TARO_ARTIFACT,
      contract: makeContract(
        '.item-card { margin-bottom: -80px !important; } .item-card__title { display: block !important; width: 40px !important; overflow: hidden !important; white-space: nowrap !important; color: #ff0000 !important; }'
      ),
      outDir,
      provider: createBrowserVisualProvider(),
      trace: false
    });
    const brokenGate = await evaluateGate(brokenRun.dir);
    assert.equal(brokenGate.ok, false);
    assert.ok(brokenGate.reasons.some((r) => r.includes('TC-VIS-ACC:1:1:layoutAssert')), 'overlap must fail');
    assert.ok(brokenGate.reasons.some((r) => r.includes('TC-VIS-ACC:1:2:layoutAssert')), 'truncation must fail');
    assert.ok(brokenGate.reasons.some((r) => r.includes('TC-VIS-ACC:1:3:visualDiff')), 'visualDiff must fail');

    // Verify 3-up Baseline/Current/Diff HTML report renders cleanly
    const html = await generateHtmlReport(brokenRun.dir);
    assert.ok(html.includes('Pixel Diff'));
    assert.ok(html.includes('Baseline 基线'));
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('P0-4: automatic risk-router allows clean Taro artifact on headless but blocks native-component artifact when enforceRiskRouting=true', async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-p0-risk-'));
  const nativeProj = await makeTempMiniProgram({
    wxml: `<view><live-player src="rtmp://example/live" /><text>直播页</text></view>`,
    js: `Page({ onPay() { wx.requestPayment({}); } });`
  });

  try {
    // 1. Clean Taro dist/weapp has LOW risk -> headless passes even with enforceRiskRouting
    const taroRisk = await analyzeArtifactRisk(TARO_ARTIFACT);
    assert.equal(taroRisk.riskLevel, 'LOW');
    assert.equal(taroRisk.requiresOfficialVerify, false);

    // 2. Native component + wx.requestPayment artifact -> requiresOfficialVerify=true
    const nativeRisk = await analyzeArtifactRisk(nativeProj);
    assert.equal(nativeRisk.requiresOfficialVerify, true);
    assert.ok(nativeRisk.nativeComponentsFound.some((c) => c.tag === 'live-player'));
    assert.ok(nativeRisk.nativeApisFound.some((a) => a.api === 'requestPayment'));

    const run = await runContract({
      artifact: nativeProj,
      contract: {
        schemaVersion: 2,
        requirements: ['LIVE-01'],
        cases: [
          {
            id: 'TC-LIVE',
            ac: 'LIVE-01',
            route: '/pages/index/index',
            steps: [{ op: 'text', expected: '直播页' }]
          }
        ]
      },
      outDir,
      provider: createHeadlessLogicProvider()
    });

    // Without enforceRiskRouting: headless logic layer itself passes
    const softGate = await evaluateGate(run.dir);
    assert.equal(softGate.ok, true);
    assert.equal(softGate.summary.riskProfile.requiresOfficialVerify, true);

    // With enforceRiskRouting=true: gate REFUSES headless-only pass and demands official-ide!
    const strictGate = await evaluateGate(run.dir, { enforceRiskRouting: true });
    assert.equal(strictGate.ok, false);
    assert.ok(
      strictGate.reasons.some((r) => r.includes('RISK_ROUTING_REQUIRES_OFFICIAL_VERIFY:live-player,wx.requestPayment')),
      JSON.stringify(strictGate.reasons)
    );
  } finally {
    await fs.rm(nativeProj, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  }
});
