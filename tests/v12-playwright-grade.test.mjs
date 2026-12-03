import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  createSuite,
  defineConfig,
  runContract,
  evaluateGate,
  mergeShardRuns
} from '../src/sdk.mjs';
import { generateHtmlReport } from '../src/core/html-report.mjs';
import { generateJUnitXml, generatePrSummary } from '../src/core/ci-export.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve('src/cli.mjs');

async function writeProjectFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
}

async function runCli(args, cwd = process.cwd()) {
  try {
    const r = await execFileAsync(process.execPath, [CLI_PATH, ...args], { cwd, timeout: 45000 });
    return { code: 0, stdout: r.stdout, stderr: r.stderr };
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout || '',
      stderr: err.stderr || ''
    };
  }
}

test('v0.12 Pillar 1: back, selectorTrigger, routeAssert query, within/nth locators, extract+vars interpolation, contract composition & SDK (headless-logic & browser-visual)', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v12-p1-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v12-p1-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v12p1', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/list/index', 'pages/detail/index'] }),
      'app.js': 'App({});',
      'pages/list/index.json': '{}',
      'pages/list/index.wxss': '.card { padding: 12rpx; margin: 8rpx; border: 1px solid #ddd; }',
      'pages/list/index.wxml': [
        '<view class="list-page">',
        '  <text class="user-banner">用户:{{user}}|环境:{{env}}</text>',
        '  <view class="card card-a" id="card-a">',
        '    <button class="act-btn" bindtap="openA">查看详情</button>',
        '    <button class="act-btn" bindtap="openALast">查看详情</button>',
        '  </view>',
        '  <view class="card card-b" id="card-b">',
        '    <button class="act-btn" bindtap="openB">查看详情</button>',
        '  </view>',
        '  <text class="back-status">{{backStatus}}</text>',
        '</view>'
      ].join('\n'),
      'pages/list/index.js': `Page({
        data: { user: '', env: '', authToken: 'super-secret-jwt-xyz', backStatus: 'init' },
        onLoad() {
          this.setData({ user: wx.getStorageSync('sharedUser') || 'anon' });
          wx.request({
            url: 'https://api.v12.test/config',
            success: (res) => this.setData({ env: res.data.env || 'none' })
          });
        },
        onShow() {
          if (this._visitedDetail) this.setData({ backStatus: 'returned-from-detail' });
        },
        openA() {
          this._visitedDetail = true;
          wx.navigateTo({ url: '/pages/detail/index?orderId=ORD-A1&source=cardA' });
        },
        openALast() {
          this._visitedDetail = true;
          wx.navigateTo({ url: '/pages/detail/index?orderId=ORD-A2&source=cardALast' });
        },
        openB() {
          this._visitedDetail = true;
          wx.navigateTo({ url: '/pages/detail/index?orderId=ORD-B1&source=cardB' });
        }
      });`,
      'pages/detail/index.json': '{}',
      'pages/detail/index.wxss': '.detail { padding: 16rpx; }',
      'pages/detail/index.wxml': [
        '<view class="detail">',
        '  <text class="order-line">订单号:{{orderId}}</text>',
        '  <view id="custom-widget" bindcustomapply="onCustomApply">自定义组件:{{appliedCode}}</view>',
        '  <text class="verify-line">{{verifyMsg}}</text>',
        '</view>'
      ].join('\n'),
      'pages/detail/index.js': `Page({
        data: { orderId: '', appliedCode: 'none', verifyMsg: '', authToken: 'detail-secret-999' },
        onLoad(options) {
          this.setData({ orderId: options.orderId || '' });
          wx.request({
            url: 'https://api.v12.test/order/info',
            data: { orderId: options.orderId },
            success: (res) => this.setData({ verifyMsg: '票据:' + res.data.ticket })
          });
        },
        onCustomApply(e) {
          this.setData({ appliedCode: e.detail.code || 'empty' });
        }
      });`
    });

    const suite = createSuite('v12-primitives-and-reuse')
      .sharedStorage({ sharedUser: 'VIP-Alice' })
      .sharedMockRequest('api\\.v12\\.test/config', { env: 'staging' })
      .preset('orderApi', {
        mocks: {
          request: [
            { urlRegex: 'api\\.v12\\.test/order/info', response: { ticket: 'TKT-7788' } }
          ]
        },
        beforeSteps: [{ op: 'waitText', expected: '用户:VIP-Alice|环境:staging' }]
      })
      .test('TC-FLOW-1', 'AC-FLOW-1', '/pages/list/index', (t) => {
        t.extends('orderApi')
          // Scoped `within` + negative `nth: -1` selects the 2nd button inside #card-a (openALast -> ORD-A2)
          .tap({ className: 'act-btn', nth: -1, within: { id: 'card-a' } })
          .waitText('票据:TKT-7788')
          .expectRoute('/pages/detail/index', {
            expectedDepth: 2,
            expectedQueryContains: { orderId: 'ORD-A2', source: 'cardALast' }
          })
          // Extract from routeQuery and request response, then interpolate into subsequent steps!
          .extract('oid', { from: 'routeQuery', key: 'orderId' })
          .extract('ticket', { from: 'request', urlIncludes: '/order/info', path: 'ticket' })
          .expectText('订单号:{{vars.oid}}')
          .expectText('票据:{{vars.ticket}}')
          // Custom event trigger (`selectorTrigger` / `trigger`)
          .trigger('#custom-widget', 'customapply', { code: '{{vars.ticket}}' })
          .expectText('自定义组件:TKT-7788')
          // Navigate back and assert stack + onShow state
          .back(1)
          .waitText('returned-from-detail')
          .expectRoute('/pages/list/index', 1);
      });

    for (const providerName of ['headless-logic', 'browser-visual']) {
      const res = await suite.run({
        artifact: proj,
        outDir: runsDir,
        provider: providerName,
        trace: 'on'
      });
      assert.equal(res.gate.ok, true, `${providerName} failed: ${JSON.stringify(res.gate.reasons)}`);
      const r0 = res.results[0];
      assert.equal(r0.extractedVars.oid, 'ORD-A2');
      assert.equal(r0.extractedVars.ticket, 'TKT-7788');
      // Verify sensitive page data keys are redacted automatically in snapshots
      assert.equal(r0.pageDataFinal.data.authToken, '[REDACTED]');
    }
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.12 Pillar 2: retries + FLAKY + failOnFlaky + expectedFail (EXPECTED_FAIL/UNEXPECTED_PASS/expired) + caseTimeoutMs + maxFailures', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v12-p2-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v12-p2-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v12p2', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/index.wxml': '<view><text>{{msg}}</text></view>',
      'pages/index/index.js': `Page({
        data: { msg: 'READY' },
        onLoad() {
          wx.request({
            url: 'https://api.v12.test/flaky',
            success: (res) => this.setData({ msg: res.data.msg || 'EMPTY' })
          });
        }
      });`
    });

    // Provider wrapper that simulates a flaky backend (attempt 0 fails, attempt 1 passes)
    const baseProv = createHeadlessLogicProvider();
    let flakyOpenCount = 0;
    const flakyProvider = {
      ...baseProv,
      async open(root, tc, runtimeOpts) {
        if (tc.id === 'TC-FLAKY') {
          flakyOpenCount += 1;
          const patchedTc = {
            ...tc,
            mocks: {
              request: [
                {
                  urlRegex: 'api\\.v12\\.test/flaky',
                  response: { msg: flakyOpenCount === 1 ? 'FIRST_TRY_BAD' : 'SECOND_TRY_OK' }
                }
              ]
            }
          };
          return baseProv.open(root, patchedTc, runtimeOpts);
        }
        return baseProv.open(root, tc, runtimeOpts);
      }
    };

    // 1. Retries -> FLAKY + EXPECTED_FAIL pass normal gate, failOnFlaky rejects FLAKY
    const res1 = await runContract({
      artifact: proj,
      outDir: runsDir,
      provider: flakyProvider,
      retries: 1,
      trace: 'on-first-retry',
      contract: {
        schemaVersion: 2,
        name: 'v12-flaky-and-xfail',
        requirements: ['AC-FLAKY', 'AC-XFAIL'],
        cases: [
          {
            id: 'TC-FLAKY',
            ac: 'AC-FLAKY',
            route: '/pages/index/index',
            steps: [{ op: 'text', expected: 'SECOND_TRY_OK' }]
          },
          {
            id: 'TC-XFAIL',
            ac: 'AC-XFAIL',
            route: '/pages/index/index',
            expectedFail: { reason: 'M16 产品缺口', issue: 'BUG-M16', expiresAt: '2099-12-31' },
            mocks: { request: [{ urlRegex: 'api\\.v12\\.test/flaky', response: { msg: 'STILL_BROKEN' } }] },
            steps: [{ op: 'text', expected: 'EXPECTED_FIXED_TEXT' }]
          }
        ]
      }
    });

    const rFlaky = res1.results.find((r) => r.caseId === 'TC-FLAKY');
    const rXfail = res1.results.find((r) => r.caseId === 'TC-XFAIL');
    assert.equal(rFlaky.status, 'FLAKY');
    assert.equal(rFlaky.retryCount, 1);
    assert.equal(rFlaky.attempts.length, 2);
    assert.ok(rFlaky.tracePath, 'on-first-retry must capture trace bundle on retry attempt');
    assert.equal(rXfail.status, 'EXPECTED_FAIL');
    assert.equal(rXfail.expectedFail.issue, 'BUG-M16');

    const gateNormal = await evaluateGate(res1.dir);
    assert.equal(gateNormal.ok, true, JSON.stringify(gateNormal.reasons));
    assert.equal(gateNormal.summary.flakyCases, 1);
    assert.equal(gateNormal.summary.expectedFailCases, 1);

    const gateStrictFlaky = await evaluateGate(res1.dir, { failOnFlaky: true });
    assert.equal(gateStrictFlaky.ok, false);
    assert.ok(gateStrictFlaky.reasons.some((r) => r.startsWith('FLAKY_CASE_REJECTED:TC-FLAKY')));

    const junit = await generateJUnitXml(res1.dir);
    assert.ok(junit.includes('<skipped message="expectedFail [BUG-M16]: M16 产品缺口" />'));
    const prMd = await generatePrSummary(res1.dir);
    assert.ok(prMd.includes('BUG-M16') && prMd.includes('抖动通过'));

    // 2. UNEXPECTED_PASS + expired expectedFail must FAIL gate
    const res2 = await runContract({
      artifact: proj,
      outDir: runsDir,
      provider: createHeadlessLogicProvider(),
      contract: {
        schemaVersion: 2,
        name: 'v12-xfail-guards',
        requirements: ['AC-UP', 'AC-EXP'],
        cases: [
          {
            id: 'TC-UNEXP',
            ac: 'AC-UP',
            route: '/pages/index/index',
            expectedFail: { reason: 'Already fixed bug', issue: 'BUG-1' },
            mocks: { request: [{ urlRegex: 'api\\.v12\\.test/flaky', response: { msg: 'FIXED' } }] },
            steps: [{ op: 'text', expected: 'FIXED' }]
          },
          {
            id: 'TC-EXPIRED',
            ac: 'AC-EXP',
            route: '/pages/index/index',
            expectedFail: { reason: 'Old bug', expiresAt: '2020-01-01' },
            mocks: { request: [{ urlRegex: 'api\\.v12\\.test/flaky', response: { msg: 'BROKEN' } }] },
            steps: [{ op: 'text', expected: 'NEVER' }]
          }
        ]
      }
    });
    assert.equal(res2.results[0].status, 'UNEXPECTED_PASS');
    assert.equal(res2.results[1].status, 'FAIL');
    const gate2 = await evaluateGate(res2.dir);
    assert.equal(gate2.ok, false);
    assert.ok(gate2.reasons.some((r) => r.startsWith('UNEXPECTED_PASS:TC-UNEXP')));
    assert.ok(gate2.reasons.some((r) => r.startsWith('CASE_NOT_PASS:TC-EXPIRED')));

    // 3. caseTimeoutMs + maxFailures fail-fast
    const res3 = await runContract({
      artifact: proj,
      outDir: runsDir,
      provider: createHeadlessLogicProvider(),
      caseTimeoutMs: 120,
      maxFailures: 1,
      concurrency: 1,
      contract: {
        schemaVersion: 2,
        name: 'v12-timeout-maxfail',
        requirements: ['AC-T1', 'AC-T2'],
        cases: [
          {
            id: 'TC-SLOW',
            ac: 'AC-T1',
            route: '/pages/index/index',
            mocks: { request: [{ urlRegex: 'api\\.v12\\.test/flaky', response: { msg: 'OK' } }] },
            steps: [{ op: 'wait', ms: 800 }, { op: 'text', expected: 'OK' }]
          },
          {
            id: 'TC-SKIPPED',
            ac: 'AC-T2',
            route: '/pages/index/index',
            mocks: { request: [{ urlRegex: 'api\\.v12\\.test/flaky', response: { msg: 'OK' } }] },
            steps: [{ op: 'text', expected: 'OK' }]
          }
        ]
      }
    });
    assert.equal(res3.results[0].status, 'ERROR');
    assert.ok(res3.results[0].errorMessage.includes('CASE_TIMEOUT'));
    assert.equal(res3.results[1].status, 'SKIPPED');
    const gate3 = await evaluateGate(res3.dir);
    assert.equal(gate3.ok, false);
    assert.equal(gate3.summary.skippedCases, 1);
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.12 Pillar 3: trace retain-on-failure, masked visualDiff, and interactive HTML Trace Viewer + Diff Slider', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v12-p3-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v12-p3-runs-'));
  const baselinePath = path.join(runsDir, 'baselines', 'clock-card.png');
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v12p3', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/card/index'] }),
      'app.js': 'App({});',
      'pages/card/index.json': '{}',
      'pages/card/index.wxss': '.box { padding: 24rpx; background: #fff; } .title { font-size: 36rpx; font-weight: 700; } .clock { margin-top: 16rpx; padding: 24rpx; height: 120rpx; background: #eef2ff; font-size: 36rpx; } .clock.alt { background: #1d4ed8; color: #ffffff; }',
      'pages/card/index.wxml': [
        '<view class="box">',
        '  <view class="title">固定标题</view>',
        '  <view class="clock {{clockAlt ? \'alt\' : \'\'}}">{{clock}}</view>',
        '</view>'
      ].join('\n'),
      'pages/card/index.js': `Page({
        data: { clock: '10:00:00', clockAlt: false, token: 'secret-abc' },
        onLoad() {
          const c = wx.getStorageSync('clockVal');
          if (c) this.setData({ clock: c, clockAlt: c !== '10:00:00' });
        }
      });`
    });

    // 1. Create visual baseline with clock = 10:00:00
    const baseRes = await runContract({
      artifact: proj,
      outDir: runsDir,
      provider: createBrowserVisualProvider(),
      updateBaselines: true,
      trace: 'retain-on-failure',
      contract: {
        schemaVersion: 2,
        name: 'v12-baseline-create',
        requirements: ['AC-VD'],
        cases: [
          {
            id: 'TC-BASE',
            ac: 'AC-VD',
            route: '/pages/card/index',
            storage: { clockVal: '10:00:00' },
            steps: [{ op: 'visualDiff', baseline: baselinePath, maxDiffRatio: 0.001 }]
          }
        ]
      }
    });
    assert.equal((await evaluateGate(baseRes.dir)).ok, true);
    // retain-on-failure must prune trace bundle for passing case!
    assert.equal(baseRes.results[0].tracePath, null);

    // 2. Change dynamic clock to '23:59:59':
    //    - TC-MASKED (with mask: ['.clock']) must PASS (diffRatio === 0, maskedRegions >= 1)
    //    - TC-UNMASKED (without mask) must FAIL AND retain its sealed trace JSON!
    const cmpRes = await runContract({
      artifact: proj,
      outDir: runsDir,
      provider: createBrowserVisualProvider(),
      trace: 'retain-on-failure',
      contract: {
        schemaVersion: 2,
        name: 'v12-masked-diff-and-trace',
        requirements: ['AC-MASKED', 'AC-UNMASKED'],
        cases: [
          {
            id: 'TC-MASKED',
            ac: 'AC-MASKED',
            route: '/pages/card/index',
            storage: { clockVal: '23:59:59' },
            steps: [
              { op: 'text', expected: '固定标题' },
              { op: 'visualDiff', baseline: baselinePath, maxDiffRatio: 0.001, mask: ['.clock'] }
            ]
          },
          {
            id: 'TC-UNMASKED',
            ac: 'AC-UNMASKED',
            route: '/pages/card/index',
            storage: { clockVal: '23:59:59' },
            steps: [
              { op: 'text', expected: '固定标题' },
              { op: 'visualDiff', baseline: baselinePath, maxDiffRatio: 0.001 }
            ]
          }
        ]
      }
    });

    const masked = cmpRes.results.find((r) => r.caseId === 'TC-MASKED');
    const unmasked = cmpRes.results.find((r) => r.caseId === 'TC-UNMASKED');
    assert.equal(masked.status, 'PASS');
    assert.equal(masked.tracePath, null, 'passing case trace must be pruned under retain-on-failure');
    const maskedMetrics = masked.assertions.find((a) => a.op === 'visualDiff').actual;
    assert.equal(maskedMetrics.diffRatio, 0);
    assert.ok(maskedMetrics.maskedRegions >= 1);

    assert.equal(unmasked.status, 'FAIL');
    assert.ok(unmasked.tracePath, 'failing case must retain sealed trace bundle');
    const traceJson = JSON.parse(await fs.readFile(path.join(cmpRes.dir, unmasked.tracePath), 'utf8'));
    assert.ok(traceJson.steps.length >= 2);
    assert.equal(traceJson.finalState.pageData.data.token, '[REDACTED]');

    // Verify HTML report embeds interactive Trace Viewer + Visual Diff Slider
    const html = await generateHtmlReport(cmpRes.dir);
    assert.ok(html.includes('EMBEDDED_TRACES'), 'HTML report must embed trace frames');
    assert.ok(html.includes('selectTraceFrame'), 'HTML report must include interactive Trace Viewer');
    assert.ok(html.includes('updateDiffSlider'), 'HTML report must include visual diff comparison slider');
    assert.ok(html.includes('已遮罩 1 处动态区域'), 'HTML report must disclose masked regions');
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.12 Pillar 4: mp-test.config.mjs (--config/--project), --shard K/N, and merge-reports CLI E2E', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v12-p4-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v12-p4-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v12p4', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/index.wxml': '<view><text>{{tag}}|{{shared}}</text></view>',
      'pages/index/index.js': `Page({
        data: { tag: '', shared: '' },
        onLoad() {
          this.setData({ tag: wx.getStorageSync('tag') || 'none', shared: wx.getStorageSync('globalKey') || 'none' });
        }
      });`
    });

    const contractPath = path.join(runsDir, 'contract.json');
    await fs.writeFile(
      contractPath,
      JSON.stringify({
        schemaVersion: 2,
        name: 'v12-sharded-suite',
        requirements: ['AC-1', 'AC-2', 'AC-3', 'AC-4'],
        cases: [
          { id: 'TC-1', ac: 'AC-1', route: '/pages/index/index', storage: { tag: 'T1' }, steps: [{ op: 'text', expected: 'T1|CFG-SHARED' }] },
          { id: 'TC-2', ac: 'AC-2', route: '/pages/index/index', storage: { tag: 'T2' }, steps: [{ op: 'text', expected: 'T2|CFG-SHARED' }] },
          { id: 'TC-3', ac: 'AC-3', route: '/pages/index/index', storage: { tag: 'T3' }, steps: [{ op: 'text', expected: 'T3|CFG-SHARED' }] },
          { id: 'TC-4', ac: 'AC-4', route: '/pages/index/index', storage: { tag: 'T4' }, steps: [{ op: 'text', expected: 'T4|CFG-SHARED' }] }
        ]
      })
    );

    const cfgPath = path.join(runsDir, 'mp-test.config.mjs');
    const cfgObj = defineConfig({
      artifact: proj,
      contract: contractPath,
      outDir: runsDir,
      sharedStorage: { globalKey: 'CFG-SHARED' },
      projects: [
        { name: 'smoke', provider: 'headless-logic', ac: ['AC-1', 'AC-2'], concurrency: 2 },
        { name: 'full', provider: 'headless-logic', concurrency: 2 }
      ]
    });
    await fs.writeFile(cfgPath, `export default ${JSON.stringify(cfgObj, null, 2)};\n`);

    // 1. Run via --config + --project smoke (2 cases, inherits sharedStorage from config!)
    const smokeCli = await runCli(['run', '--config', cfgPath, '--project', 'smoke']);
    assert.equal(smokeCli.code, 0, smokeCli.stderr || smokeCli.stdout);
    const smokeOut = JSON.parse(smokeCli.stdout);
    assert.equal(smokeOut.ok, true);
    assert.equal(smokeOut.summary.cases, 2);

    // 2. Run 2 shards via --config --project full --shard 1/2 and 2/2
    const s1 = await runCli(['run', '--config', cfgPath, '--project', 'full', '--shard', '1/2']);
    const s2 = await runCli(['run', '--config', cfgPath, '--project', 'full', '--shard', '2/2']);
    assert.equal(s1.code, 0, s1.stderr || s1.stdout);
    assert.equal(s2.code, 0, s2.stderr || s2.stdout);
    const s1Out = JSON.parse(s1.stdout);
    const s2Out = JSON.parse(s2.stdout);
    assert.equal(s1Out.summary.cases, 2);
    assert.equal(s2Out.summary.cases, 2);

    // 3. Merge shards via `merge-reports` CLI and verify cryptographic seal + case order!
    const mergedCli = await runCli(['merge-reports', '--runs', `${s1Out.dir},${s2Out.dir}`, '--out', runsDir]);
    assert.equal(mergedCli.code, 0, mergedCli.stderr || mergedCli.stdout);
    const mergedOut = JSON.parse(mergedCli.stdout);
    assert.equal(mergedOut.ok, true);
    assert.equal(mergedOut.summary.cases, 4);
    assert.equal(mergedOut.summary.passedCases, 4);
    const mergedResults = JSON.parse(await fs.readFile(path.join(mergedOut.dir, 'results.json'), 'utf8'));
    assert.deepEqual(
      mergedResults.map((r) => r.caseId),
      ['TC-1', 'TC-2', 'TC-3', 'TC-4'],
      'merged shards must restore deterministic original contract case order'
    );

    // 4. Tampering with shard 1 must cause mergeShardRuns to reject!
    const tamperedResultsPath = path.join(s1Out.dir, 'results.json');
    await fs.writeFile(tamperedResultsPath, `${await fs.readFile(tamperedResultsPath, 'utf8')} `);
    await assert.rejects(
      () => mergeShardRuns({ shardDirs: [s1Out.dir, s2Out.dir], outDir: runsDir }),
      /SHARD_SEAL_MISMATCH/
    );
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});
