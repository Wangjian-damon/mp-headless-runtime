import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSuite } from '../src/sdk.mjs';
import { runContract } from '../src/core/runner.mjs';
import { evaluateGate } from '../src/core/gate.mjs';
import { generateHtmlReport } from '../src/core/html-report.mjs';
import { analyzeArtifactRisk } from '../src/core/risk-router.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';

function startLocalTestServer() {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url.startsWith('/api/balance')) {
        res.writeHead(200, { 'content-type': 'application/json', 'x-auth-token': 'header-secret-999' });
        res.end(JSON.stringify({
          code: 0,
          balance: 88000,
          access_token: 'top-secret-token-value',
          note: 'Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123456789'
        }));
        return;
      }
      if (req.url.startsWith('/api/chat-sse')) {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: 实时\n\n');
        setTimeout(() => {
          res.write('data: 联调成功\n\n');
          res.end();
        }, 20);
        return;
      }
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'not found' }));
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

test('v0.7: network passthrough (JSON + SSE), host allowlist guardrail, automatic redaction, and 0-network mock replay', async () => {
  const { server, baseUrl } = await startLocalTestServer();
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v07-net-'));
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v07-net-out-'));
  const recordedPath = path.join(outDir, 'recorded-mocks.json');

  try {
    await fs.mkdir(path.join(proj, 'pages/index'), { recursive: true });
    await fs.writeFile(path.join(proj, 'project.config.json'), JSON.stringify({ miniprogramRoot: './', appid: 'touristappid', compileType: 'miniprogram' }));
    await fs.writeFile(path.join(proj, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }));
    await fs.writeFile(path.join(proj, 'app.js'), 'App({});');
    await fs.writeFile(path.join(proj, 'pages/index/index.json'), '{}');
    await fs.writeFile(
      path.join(proj, 'pages/index/index.wxml'),
      `<view>
        <text class="bal">余额:{{balance}}</text>
        <text class="sse">流:{{sse}}</text>
        <text class="err">{{errMsg}}</text>
        <button bindtap="loadLive">拉取联调</button>
        <button bindtap="callForbidden">越权请求</button>
      </view>`
    );
    await fs.writeFile(
      path.join(proj, 'pages/index/index.js'),
      `Page({
        data: { balance: 0, sse: '', errMsg: '' },
        loadLive() {
          wx.request({
            url: '${baseUrl}/api/balance?acct=001',
            method: 'GET',
            success: (res) => {
              this.setData({ balance: res.data.balance });
            }
          });
          const task = wx.request({
            url: '${baseUrl}/api/chat-sse',
            method: 'POST',
            enableChunked: true,
            data: { q: 'ping' }
          });
          if (task && task.onChunkReceived) {
            task.onChunkReceived((ev) => {
              const txt = new TextDecoder().decode(new Uint8Array(ev.data));
              const delta = txt.split('\\n').filter((l) => l.startsWith('data: ')).map((l) => l.slice(6)).join('');
              if (delta) this.setData({ sse: this.data.sse + delta });
            });
          }
        },
        callForbidden() {
          wx.request({
            url: 'https://prod.forbidden.example/transfer',
            method: 'POST',
            fail: (err) => this.setData({
              errMsg: String(err.errMsg || '').includes('PASSTHROUGH_HOST_BLOCKED') ? 'PASSTHROUGH_HOST_BLOCKED' : String(err.errMsg || 'blocked')
            })
          });
        }
      });`
    );

    const contract = createSuite('v07-live-suite')
      .test('TC-LIVE-01', 'AC-LIVE', '/pages/index/index', (t) =>
        t
          .tapButton('拉取联调')
          .waitText('余额:88000', 3000)
          .waitText('流:实时联调成功', 3000)
          .expectText('余额:88000')
          .expectText('流:实时联调成功')
          .expectRequest('/api/balance', { method: 'GET', queryParams: { acct: '001' } })
          .tapButton('越权请求')
          .waitText('PASSTHROUGH_HOST_BLOCKED', 2000)
          .expectText('PASSTHROUGH_HOST_BLOCKED')
      )
      .toContract();

    // 1. Live passthrough run with allowHosts=['127.0.0.1'] + automatic mock recording
    const liveRun = await runContract({
      artifact: proj,
      contract,
      outDir,
      provider: createHeadlessLogicProvider(),
      networkMode: 'passthrough',
      allowHosts: ['127.0.0.1'],
      recordMocksPath: recordedPath
    });
    const liveGate = await evaluateGate(liveRun.dir);
    assert.equal(liveGate.ok, true, JSON.stringify(liveGate.reasons));

    // Verify recorded mock fixture exists and automatically redacted secrets
    const recorded = JSON.parse(await fs.readFile(recordedPath, 'utf8'));
    assert.equal(recorded.redacted, true);
    assert.equal(recorded.ruleCount, 2);
    const balRule = recorded.rules.find((r) => r.urlRegex.includes('balance'));
    assert.ok(balRule);
    assert.equal(balRule.response.balance, 88000);
    assert.equal(balRule.response.access_token, '[REDACTED]');
    assert.equal(balRule.header['x-auth-token'], '[REDACTED]');
    assert.ok(!JSON.stringify(balRule).includes('top-secret-token-value'));
    assert.ok(!JSON.stringify(balRule).includes('eyJhbGci'));

    // 2. Shut down HTTP server completely, then replay offline using --replay-mocks (0 network!)
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));

    const replayContract = createSuite('v07-replay-suite')
      .test('TC-REPLAY-01', 'AC-REPLAY', '/pages/index/index', (t) =>
        t
          .tapButton('拉取联调')
          .waitText('余额:88000', 2000)
          .waitText('流:实时联调成功', 2000)
          .expectText('余额:88000')
          .expectText('流:实时联调成功')
      )
      .toContract();

    const replayRun = await runContract({
      artifact: proj,
      contract: replayContract,
      outDir,
      provider: createHeadlessLogicProvider(),
      networkMode: 'mock',
      replayMocksPath: recordedPath
    });
    const replayGate = await evaluateGate(replayRun.dir);
    assert.equal(replayGate.ok, true, JSON.stringify(replayGate.reasons));
  } finally {
    try { server.closeAllConnections?.(); server.close(); } catch { /* already closed */ }
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('v0.7: longpress, scrollToLower, switchTab + tabBar visual render, and wxApiMocks transparent disclosure', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v07-ev-'));
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v07-ev-out-'));

  try {
    await fs.mkdir(path.join(proj, 'pages/home'), { recursive: true });
    await fs.mkdir(path.join(proj, 'pages/mine'), { recursive: true });
    await fs.writeFile(path.join(proj, 'project.config.json'), JSON.stringify({ miniprogramRoot: './', appid: 'touristappid', compileType: 'miniprogram' }));
    await fs.writeFile(
      path.join(proj, 'app.json'),
      JSON.stringify({
        pages: ['pages/home/index', 'pages/mine/index'],
        tabBar: {
          color: '#666666',
          selectedColor: '#07c160',
          list: [
            { pagePath: 'pages/home/index', text: '首页' },
            { pagePath: 'pages/mine/index', text: '我的' }
          ]
        }
      })
    );
    await fs.writeFile(path.join(proj, 'app.js'), 'App({});');
    await fs.writeFile(path.join(proj, 'pages/home/index.json'), '{}');
    await fs.writeFile(
      path.join(proj, 'pages/home/index.wxml'),
      `<view class="wrap">
        <text>{{status}}</text>
        <button class="lp-btn" bindlongpress="onLong">按住语音</button>
        <button bindtap="onScan">扫码核验</button>
        <scroll-view class="feed" scroll-y="true" bindscrolltolower="onMore"><text>列表页数:{{page}}</text></scroll-view>
      </view>`
    );
    await fs.writeFile(
      path.join(proj, 'pages/home/index.js'),
      `Page({
        data: { status: '待操作', page: 1 },
        onLong() { this.setData({ status: '长按触发成功' }); },
        onMore() { this.setData({ page: this.data.page + 1 }); },
        onScan() {
          wx.scanCode({
            success: (res) => this.setData({ status: '扫码:' + res.result })
          });
        }
      });`
    );
    await fs.writeFile(path.join(proj, 'pages/mine/index.json'), '{}');
    await fs.writeFile(path.join(proj, 'pages/mine/index.wxml'), '<view><text>个人中心页</text></view>');
    await fs.writeFile(path.join(proj, 'pages/mine/index.js'), 'Page({});');

    const suite = createSuite('v07-events-suite').test('TC-EV-01', 'AC-EV', '/pages/home/index', (t) =>
      t
        .title('手势长按、触底加载、扫码桩与底部 Tab 切换')
        .mockWxApi('scanCode', { result: 'QR-9988' })
        .longpress({ className: 'lp-btn' })
        .expectText('长按触发成功')
        .scrollToLower('feed')
        .expectText('列表页数:2')
        .tapButton('扫码核验')
        .waitText('扫码:QR-9988')
        .expectText('扫码:QR-9988')
        .expectVisible('.mp-simulated-tabbar')
        .switchTab('/pages/mine/index')
        .expectRoute('/pages/mine/index', 1)
        .expectText('个人中心页')
    );

    const res = await suite.run({ artifact: proj, outDir, provider: 'browser-visual' });
    assert.equal(res.gate.ok, true, JSON.stringify(res.gate.reasons));
    assert.deepEqual(res.manifest.wxApiStubsUsed, ['scanCode']);

    const html = await generateHtmlReport(res.dir);
    assert.ok(html.includes('wx.scanCode'), 'Approver report should disclose stubbed wxApiMocks');
    assert.ok(html.includes('长按「lp-btn」'));
    assert.ok(html.includes('切换底部 Tab 至 /pages/mine/index'));
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('v0.7: risk-router detects Skyline renderer, plugin:// components, WXS scripts, and customTabBar', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v07-risk-'));
  try {
    await fs.mkdir(path.join(proj, 'pages/index'), { recursive: true });
    await fs.writeFile(path.join(proj, 'project.config.json'), JSON.stringify({ miniprogramRoot: './' }));
    await fs.writeFile(
      path.join(proj, 'app.json'),
      JSON.stringify({
        pages: ['pages/index/index'],
        renderer: 'skyline',
        tabBar: { custom: true, list: [{ pagePath: 'pages/index/index', text: '首页' }] },
        plugins: { bankPlugin: { version: '1.0.0', provider: 'wx123456' } }
      })
    );
    await fs.writeFile(
      path.join(proj, 'pages/index/index.json'),
      JSON.stringify({ usingComponents: { 'bank-card': 'plugin://bankPlugin/card' } })
    );
    await fs.writeFile(path.join(proj, 'pages/index/helper.wxs'), 'module.exports = { fmt: function(x){ return x; } };');

    const profile = await analyzeArtifactRisk(proj);
    assert.equal(profile.skylineDetected, true);
    assert.equal(profile.customTabBarDetected, true);
    assert.equal(profile.wxsFilesCount, 1);
    assert.ok(profile.pluginsFound.length >= 1);
    assert.equal(profile.riskLevel, 'HIGH');
    assert.equal(profile.requiresOfficialVerify, true);
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
  }
});
