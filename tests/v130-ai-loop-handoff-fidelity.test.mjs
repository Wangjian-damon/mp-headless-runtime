import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { pathToFileURL } from 'node:url';
import * as sdk from '../src/sdk.mjs';
import { createMcpToolset } from '../src/mcp/tools.mjs';
import { computeStructuredDiff } from '../src/core/diff.mjs';
import { evaluatePolicyGate } from '../src/core/ci-export.mjs';
import { generateHtmlReport } from '../src/core/html-report.mjs';

const REPO_ROOT = process.cwd();

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    if (Buffer.isBuffer(content)) {
      await fs.writeFile(abs, content);
    } else {
      await fs.writeFile(abs, content, 'utf8');
    }
  }
}

function parseToolJson(res) {
  const txt = res?.content?.find((c) => c.type === 'text')?.text || '{}';
  return JSON.parse(txt);
}

function makeSolidPng(width, height, [r, g, b, a = 255]) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = a;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function readPngDimensions(buf) {
  assert.equal(buf.subarray(0, 8).toString('hex'), '89504e470d0a1a0a', 'expected valid PNG header');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20)
  };
}

function createMockAutomator({ pngBuffer, pageWidth = 375, elements = {}, routeInitial = '/pages/native/index' }) {
  let currentRoute = routeInitial;
  const routeStack = [routeInitial];
  const storage = new Map();

  function wrapEl(spec) {
    return {
      id: spec.id || '',
      tagName: spec.tagName || 'view',
      async text() { return spec.text || ''; },
      async wxml() { return spec.wxml || `<${spec.tagName || 'view'}>${spec.text || ''}</${spec.tagName || 'view'}>`; },
      async size() { return spec.size || { width: 100, height: 40 }; },
      async offset() { return spec.offset || { left: 10, top: 20 }; },
      async style(prop) { return spec.styles?.[prop] || ''; },
      async attribute(name) { return spec.attrs?.[name] ?? null; },
      async value() { return spec.value ?? ''; },
      async tap() {},
      async longpress() {},
      async trigger() {},
      async input() {}
    };
  }

  const pageObj = {
    get path() { return currentRoute.replace(/^\//, ''); },
    async data() { return { route: currentRoute, ok: true }; },
    async size() { return { width: pageWidth, height: 812 }; },
    async $(sel) {
      const list = await this.$$(sel);
      return list[0] || null;
    },
    async $$(sel) {
      const out = [];
      for (const part of String(sel).split(',').map((s) => s.trim())) {
        if (elements[part]) {
          for (const item of elements[part]) out.push(wrapEl(item));
        }
      }
      return out;
    }
  };

  const mp = {
    async callWxMethod(name, ...args) {
      if (name === 'clearStorageSync') storage.clear();
      if (name === 'setStorageSync') storage.set(args[0], args[1]);
      if (name === 'getStorageSync') return storage.get(args[0]);
      if (name === 'getStorageInfoSync') return { keys: [...storage.keys()] };
    },
    async evaluate(fn, ...args) { return fn(...args); },
    async mockWxMethod() {},
    async restoreWxMethod() {},
    async reLaunch(url) {
      currentRoute = url.split('?')[0];
      routeStack.length = 0;
      routeStack.push(currentRoute);
    },
    async switchTab(url) {
      currentRoute = url.split('?')[0];
      routeStack.length = 0;
      routeStack.push(currentRoute);
    },
    async navigateBack() {
      if (routeStack.length > 1) routeStack.pop();
      currentRoute = routeStack[routeStack.length - 1];
    },
    async currentPage() { return pageObj; },
    async pageStack() { return routeStack.map((r) => ({ path: r.replace(/^\//, '') })); },
    async systemInfo() {
      return { windowWidth: 375, windowHeight: 812, screenHeight: 812, pixelRatio: 1, safeArea: { top: 44, bottom: 778 } };
    },
    async screenshot({ path: outPath }) { await fs.writeFile(outPath, pngBuffer); },
    async pageScrollTo() {},
    async close() {},
    async disconnect() {}
  };

  return {
    async launch() { return mp; },
    async connect() { return mp; }
  };
}

test('v130-1: MCP warm pool fingerprint invalidation & mp_reload hot loop preserves mocks/storage and reuses Chromium', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v130-reload-'));
  const toolset = createMcpToolset();

  try {
    await writeFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v130reload', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': JSON.stringify({}),
      'pages/index/index.wxss': '.card { padding: 16px; background: #ffffff; color: #0f172a; }',
      'pages/index/index.js': `Page({
        data: { pingMsg: 'NONE', role: '' },
        onLoad() {
          this.setData({ role: wx.getStorageSync('role') || '' });
          wx.request({
            url: 'https://v130.local/api/ping',
            success: (res) => { this.setData({ pingMsg: res?.data?.msg || 'ERR' }); }
          });
        }
      });`,
      'pages/index/index.wxml': `<view class="card">
        <text id="ping">{{pingMsg}}</text>
        <text id="role">{{role}}</text>
        <text id="ver">BUILD_V1</text>
      </view>`
    });

    const launchRes = await toolset.callTool('mp_launch', {
      artifact: proj,
      provider: 'browser-visual',
      storage: { role: 'qa' },
      mocks: [{ urlRegex: '/api/ping', response: { msg: 'MOCK_ALIVE' } }]
    });
    const launchData = parseToolJson(launchRes);
    assert.ok(launchData.sessionId);
    assert.ok(launchData.artifactFingerprint);
    assert.equal(launchData.warmPoolHit, false);
    assert.ok(launchData.snapshot.includes('BUILD_V1'));

    const statsBeforeReload = toolset.getStats();
    const initialInvalidations = statsBeforeReload.artifactInvalidations || 0;

    // Modify WXML (both content & length) without closing pool
    await fs.writeFile(
      path.join(proj, 'pages/index/index.wxml'),
      `<view class="card">
        <text id="ping">{{pingMsg}}</text>
        <text id="role">{{role}}</text>
        <text id="ver">BUILD_V2_RELOADED_HOT</text>
      </view>`,
      'utf8'
    );

    const reloadRes = await toolset.callTool('mp_reload', {
      sessionId: launchData.sessionId,
      snapshotMode: 'diff',
      includeScreenshot: true,
      includeHandoff: true
    });
    const reloadData = parseToolJson(reloadRes);
    assert.equal(reloadData.ok, true);
    assert.equal(reloadData.artifactChanged, true);
    assert.equal(reloadData.warmPoolHit, true, 'must hit warm entry & refresh in place instead of relaunching Chromium');
    assert.equal(reloadData.preservedMocks, true);
    assert.equal(reloadData.preservedStorage, true);
    assert.notEqual(reloadData.artifactFingerprint, launchData.artifactFingerprint);
    assert.equal(reloadData.snapshotDiff?.changed, true);
    const diffBlob = [
      reloadData.snapshotDiff?.diffText || '',
      ...(reloadData.snapshotDiff?.added || []).map((x) => (typeof x === 'string' ? x : x?.line || ''))
    ].join('\n');
    assert.ok(diffBlob.includes('BUILD_V2_RELOADED_HOT'), `expected updated marker in diff, got: ${diffBlob}`);
    assert.ok(reloadData.handoff, 'expected handoff in mp_reload when includeHandoff=true');

    const imgBlock = reloadRes.content.find((c) => c.type === 'image');
    assert.ok(imgBlock && imgBlock.mimeType === 'image/png' && imgBlock.data.length > 50, 'expected inline PNG from mp_reload');

    const stateData = parseToolJson(await toolset.callTool('mp_inspect_state', { sessionId: launchData.sessionId }));
    assert.equal(stateData.pageData?.data?.pingMsg, 'MOCK_ALIVE', 'active request mocks must persist across mp_reload');
    assert.equal(stateData.pageData?.data?.role, 'qa', 'live storage must persist across mp_reload');

    const statsAfterReload = toolset.getStats();
    assert.equal(statsAfterReload.artifactInvalidations, initialInvalidations + 1);

    // Reload again WITHOUT file changes -> warmPoolHit=true, artifactChanged=false
    const reloadSame = parseToolJson(await toolset.callTool('mp_reload', {
      sessionId: launchData.sessionId,
      snapshotMode: 'diff'
    }));
    assert.equal(reloadSame.ok, true);
    assert.equal(reloadSame.artifactChanged, false);
    assert.equal(reloadSame.warmPoolHit, true);

    // Direct edit -> mp_launch must also invalidate stale cache automatically
    await fs.writeFile(
      path.join(proj, 'pages/index/index.wxml'),
      `<view class="card"><text id="ver">BUILD_V3_DIRECT_LAUNCH_CHECK</text></view>`,
      'utf8'
    );
    const relaunchData = parseToolJson(await toolset.callTool('mp_launch', {
      artifact: proj,
      provider: 'browser-visual'
    }));
    assert.equal(relaunchData.warmPoolHit, true);
    assert.equal(relaunchData.artifactChanged, true);
    assert.ok(relaunchData.snapshot.includes('BUILD_V3_DIRECT_LAUNCH_CHECK'));
  } finally {
    await toolset.closeAll();
    await fs.rm(proj, { recursive: true, force: true });
  }
});

test('v130-2: cross-module require/import risk tracing, built-in stub tracking & structured handoff across all outputs', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v130-handoff-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v130-runs-'));
  const toolset = createMcpToolset();

  try {
    await writeFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v130handoff', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({
        pages: ['pages/clean/index', 'pages/pay/index', 'pages/skyline/index']
      }),
      'app.js': 'App({});',
      'utils/pay.js': `function runCheckout() {
        wx.scanCode({ success() {} });
        wx.requestPayment({ timeStamp: '1', nonceStr: 'n', package: 'p', signType: 'MD5', paySign: 's' });
      }
      module.exports = { runCheckout };`,
      'pages/clean/index.json': JSON.stringify({}),
      'pages/clean/index.wxml': '<view><text>CLEAN_HOME:{{profileStatus}}</text></view>',
      'pages/clean/index.js': `Page({
        data: { profileStatus: 'INIT' },
        onLoad() {
          wx.getUserProfile({
            desc: 'verify stub tracking',
            success: () => this.setData({ profileStatus: 'STUB_OK' })
          });
        }
      });`,
      'pages/pay/index.json': JSON.stringify({}),
      'pages/pay/index.wxml': '<view><text>PAY_PAGE</text></view>',
      'pages/pay/index.js': `const { runCheckout } = require('../../utils/pay.js');
      Page({ onTapPay() { runCheckout(); } });`,
      'pages/skyline/index.json': JSON.stringify({ renderer: 'skyline' }),
      'pages/skyline/index.wxml': '<view><text>SKYLINE_PAGE</text></view>',
      'pages/skyline/index.js': 'Page({});'
    });

    // 1. Static cross-module risk tracing
    const byRoute = await sdk.analyzeArtifactRiskByRoute(proj);
    const payRisk = byRoute.routes['/pages/pay/index'];
    assert.ok(payRisk, 'expected /pages/pay/index route risk entry');
    assert.ok(payRisk.strictNativeReasons.includes('api:wx.requestPayment'));
    assert.ok(payRisk.strictNativeReasons.includes('api:wx.scanCode'));
    assert.ok(
      payRisk.nativeApiSources.some((s) => s.api === 'requestPayment' && s.file === 'utils/pay.js'),
      `expected cross-module source utils/pay.js in ${JSON.stringify(payRisk.nativeApiSources)}`
    );
    assert.equal(byRoute.routes['/pages/skyline/index']?.skyline, true);

    // 2. runContract produces manifest.handoff + builtInStubHits
    const contract = {
      schemaVersion: 2,
      name: 'v130-handoff-contract',
      requirements: ['AC-HO-1'],
      cases: [
        {
          id: 'TC-CLEAN',
          ac: 'AC-HO-1',
          route: '/pages/clean/index',
          steps: [
            { op: 'waitText', expected: 'CLEAN_HOME:STUB_OK' },
            { op: 'text', expected: 'CLEAN_HOME:STUB_OK' }
          ]
        }
      ]
    };
    const contractRun = await sdk.runContract({
      artifact: proj,
      contract,
      outDir: path.join(runsDir, 'contract'),
      provider: sdk.createHeadlessLogicProvider()
    });
    const ho = contractRun.manifest.handoff;
    assert.ok(ho && ho.schemaVersion === 1);
    assert.ok(ho.verifiedInHeadless.some((v) => v.route === '/pages/clean/index' && v.status === 'PASS'));
    assert.ok(ho.handoffRequired.some((h) => h.category === 'native-api' && h.route === '/pages/pay/index'));
    assert.ok(ho.handoffRequired.some((h) => h.category === 'skyline' && h.route === '/pages/skyline/index'));
    assert.ok(
      ho.handoffRequired.some(
        (h) => h.category === 'runtime-stub' && h.reasons.some((r) => r.includes('builtInStub:wx.getUserProfile'))
      ),
      `expected runtime-stub for wx.getUserProfile, got: ${JSON.stringify(ho.handoffRequired)}`
    );

    // 3. Downstream consumers: ai-summary, pr-comment, html-report
    const gate = await sdk.evaluateGate(contractRun.dir);
    const aiSummary = sdk.buildAiRunSummary({ manifest: contractRun.manifest, results: contractRun.results, gate });
    assert.ok(aiSummary.handoff?.handoffRequired?.length >= 3);

    const pr = await sdk.formatStickyPrComment(contractRun.dir);
    assert.ok(pr.markdown.includes('Handoff Required'));
    assert.ok(pr.markdown.includes('/pages/pay/index'));

    const html = await generateHtmlReport(contractRun.dir);
    assert.ok(html.includes('Handoff Required') || html.includes('自动交接清单'));
    assert.ok(html.includes('/pages/pay/index'));

    // 4. runProgrammaticTests produces manifest.handoff too
    const specFile = path.join(runsDir, 'handoff.spec.mjs');
    await fs.writeFile(
      specFile,
      `import { test, expect } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src/test.mjs')).href)};
      test.use({ route: '/pages/clean/index' });
      test('clean stub hit', { ac: 'AC-SPEC-HO' }, async ({ page }) => {
        await expect(page).toHaveText('STUB_OK');
      });`,
      'utf8'
    );
    const specRun = await sdk.runProgrammaticTests({
      artifact: proj,
      files: [specFile],
      outDir: path.join(runsDir, 'spec'),
      provider: 'headless-logic'
    });
    assert.ok(specRun.manifest.handoff?.handoffRequired?.some((h) => h.category === 'native-api' && h.route === '/pages/pay/index'));
    assert.ok(
      specRun.manifest.handoff?.handoffRequired?.some(
        (h) => h.category === 'runtime-stub' && h.reasons.some((r) => r.includes('builtInStub:wx.getUserProfile'))
      )
    );

    // 5. MCP mp_launch & mp_diagnose surface handoff
    const launchRes = parseToolJson(await toolset.callTool('mp_launch', {
      artifact: proj,
      route: '/pages/clean/index',
      provider: 'headless-logic'
    }));
    assert.ok(launchRes.handoff?.handoffRequired?.some((h) => h.route === '/pages/pay/index'));

    const diagRes = parseToolJson(await toolset.callTool('mp_diagnose', { sessionId: launchRes.sessionId }));
    assert.ok(diagRes.handoff?.handoffRequired?.some((h) => h.route === '/pages/skyline/index'));
  } finally {
    await toolset.closeAll();
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v130-3: cold-boot Page.onReady and post-navigateTo wx.createSelectorQuery() receive real Chromium geometry', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v130-sq-'));
  try {
    await writeFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v130sq', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index', 'pages/detail/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': JSON.stringify({}),
      'pages/index/index.wxss': '#box-a { width: 400rpx; height: 160rpx; background: #07c160; }',
      'pages/index/index.wxml': `
        <view id="box-a"><text id="rect-a">RECT_A:{{rectA}}</text></view>
        <button id="go-detail" bindtap="onGoDetail">去详情页</button>
      `,
      'pages/index/index.js': `Page({
        data: { rectA: 'PENDING' },
        onReady() {
          wx.createSelectorQuery()
            .select('#box-a')
            .boundingClientRect((r) => {
              this.setData({ rectA: r ? Math.round(r.width) + 'x' + Math.round(r.height) : 'NULL' });
            })
            .exec();
        },
        onGoDetail() {
          wx.navigateTo({ url: '/pages/detail/index' });
        }
      });`,
      'pages/detail/index.json': JSON.stringify({}),
      'pages/detail/index.wxss': '#box-b { width: 300rpx; height: 120rpx; background: #2563eb; }',
      'pages/detail/index.wxml': '<view id="box-b"><text id="rect-b">RECT_B:{{rectB}}</text></view>',
      'pages/detail/index.js': `Page({
        data: { rectB: 'PENDING' },
        onReady() {
          wx.createSelectorQuery()
            .select('#box-b')
            .boundingClientRect((r) => {
              this.setData({ rectB: r ? Math.round(r.width) + 'x' + Math.round(r.height) : 'NULL' });
            })
            .exec();
        }
      });`
    });

    const provider = sdk.createBrowserVisualProvider({ viewport: { width: 375, height: 812 } });
    try {
      const sess = await provider.open(proj, { id: 'TC-SQ', ac: 'AC-SQ', route: '/pages/index/index', steps: [] });
      try {
        assert.equal(await sess.hasText('RECT_A:200x80'), true, 'cold-boot onReady SelectorQuery must measure 200x80');
        await sess.tap({ text: '去详情页' });
        await sess.waitText('RECT_B:150x60', 3000);
        assert.equal(await sess.hasText('RECT_B:150x60'), true, 'post-navigateTo onReady SelectorQuery must measure 150x60');
      } finally {
        await sess.close();
      }
    } finally {
      await provider.dispose();
    }
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
  }
});

test('v130-4: visual/UX calibration fixes large-font overflow, exempts gradient/img contrast & clipped containers, and preserves legacy ignoreRules aliases', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v130-uxcal-'));
  const imgUri =
    'data:image/svg+xml;utf8,' +
    encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120"><rect width="320" height="120" fill="#0f172a"/></svg>');

  try {
    await writeFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v130ux', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index', 'pages/legacy/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': JSON.stringify({}),
      'pages/index/index.js': 'Page({ onTiny() {} });',
      'pages/index/index.wxss': `
        .wrap { width: 750rpx; box-sizing: border-box; padding: 12px; background: #ffffff; }
        .lf-text { font-size: 16px; color: #0f172a; }
        .grad-box { background: linear-gradient(135deg, #0f172a, #1d4ed8); padding: 14px; margin-bottom: 10px; }
        .grad-txt { color: #ffffff; font-size: 16px; }
        .img-box { position: relative; width: 320px; height: 120px; overflow: hidden; margin-bottom: 10px; }
        .img-bg { position: absolute; left: 0; top: 0; width: 320px; height: 120px; }
        .img-txt { position: relative; z-index: 2; color: #ffffff; font-size: 16px; padding: 12px; display: block; }
        .clip-box { width: 100%; overflow: hidden; margin-bottom: 10px; }
        .clip-inner { width: 1200rpx; height: 24px; color: #0f172a; background: #e2e8f0; }
        .real-overflow { width: 900rpx; height: 24px; background: #fee2e2; color: #7f1d1d; }
        .low-surface { background: #f1f5f9; padding: 10px; }
        .real-low { color: #cbd5e1; font-size: 14px; }
        .tiny-tap { width: 24px; height: 24px; background: #0f172a; color: #ffffff; font-size: 12px; }
        .tiny-font { color: #0f172a; font-size: 9px; }
      `,
      'pages/index/index.wxml': `<view class="wrap">
        <text class="lf-text">Large Font Card Text</text>
        <view class="grad-box"><text class="grad-txt">Hero Over Gradient</text></view>
        <view class="img-box">
          <image class="img-bg" mode="aspectFill" src="${imgUri}" />
          <text class="img-txt">Text Over Image</text>
        </view>
        <view class="clip-box"><view class="clip-inner">Clipped strip</view></view>
        <view class="real-overflow">True Overflow</view>
        <view class="low-surface"><text class="real-low">Low Contrast Text</text></view>
        <view class="tiny-tap" bind:tap="onTiny">Go</view>
        <text class="tiny-font">Footnote 9px</text>
      </view>`,
      'pages/legacy/index.json': JSON.stringify({}),
      'pages/legacy/index.js': 'Page({});',
      'pages/legacy/index.wxss': '.lf-card { width: 750rpx; box-sizing: border-box; padding: 16px; background: #ffffff; color: #0f172a; font-size: 16px; }',
      'pages/legacy/index.wxml': '<view class="lf-card"><text class="scaled-label">Scaled Font Only</text></view>'
    });

    // 1. Check wechat-large-font scales fontSize without zooming box width into horizontal overflow
    const lfProvider = sdk.createBrowserVisualProvider({ device: 'wechat-large-font' });
    try {
      const sLf = await lfProvider.open(proj, { id: 'TC-LF', ac: 'AC-LF', route: '/pages/legacy/index', steps: [] });
      try {
        const cardUx = await sLf.runUxAudit();
        assert.equal(
          cardUx.issues.filter((i) => i.rule === 'horizontal-overflow').length,
          0,
          `wechat-large-font must not cause false horizontal overflow on 750rpx card: ${JSON.stringify(cardUx.issues)}`
        );
        const metrics = await sLf.browserPage.evaluate(() => {
          const card = document.querySelector('.lf-card').getBoundingClientRect();
          const txtFs = parseFloat(window.getComputedStyle(document.querySelector('.scaled-label')).fontSize);
          return { cardWidth: Math.round(card.width), txtFs };
        });
        assert.ok(metrics.cardWidth <= 393, `cardWidth should stay <= 393px (got ${metrics.cardWidth})`);
        assert.ok(metrics.txtFs >= 21, `expected scaled font size (~22px), got ${metrics.txtFs}`);
      } finally {
        await sLf.close();
      }
    } finally {
      await lfProvider.dispose();
    }

    // 2. Check traps exempt vs real issues caught + legacy ignoreRules aliases
    const normalProvider = sdk.createBrowserVisualProvider({ device: 'iphone-se' });
    try {
      const sess = await normalProvider.open(proj, { id: 'TC-CAL', ac: 'AC-CAL', route: '/pages/index/index', steps: [] });
      try {
        const fullAudit = await sess.runUxAudit();
        const issues = fullAudit.issues;
        assert.equal(issues.some((i) => i.selector.includes('grad-txt') && i.rule === 'color-contrast'), false);
        assert.equal(issues.some((i) => i.selector.includes('img-txt') && i.rule === 'color-contrast'), false);
        assert.equal(issues.some((i) => i.selector.includes('clip-inner') && i.rule === 'horizontal-overflow'), false);

        assert.equal(issues.some((i) => i.selector.includes('real-overflow') && i.rule === 'horizontal-overflow'), true);
        assert.equal(issues.some((i) => i.selector.includes('real-low') && i.rule === 'color-contrast'), true);
        assert.equal(issues.some((i) => i.selector.includes('tiny-tap') && i.rule === 'tap-target-size'), true);
        assert.equal(issues.some((i) => i.selector.includes('tiny-font') && i.rule === 'small-font'), true);

        const ignoredAudit = await sess.runUxAudit({ ignoreRules: ['tap-target-too-small', 'tiny-font'] });
        assert.equal(ignoredAudit.issues.some((i) => i.rule === 'tap-target-size'), false);
        assert.equal(ignoredAudit.issues.some((i) => i.rule === 'small-font'), false);
      } finally {
        await sess.close();
      }
    } finally {
      await normalProvider.dispose();
    }
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
  }
});

test('v130-5: honesty fixes for official-ide layoutCheck/elementScreenshot, diff.mjs BOTH_FAILED, and ci-export HYBRID gate', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v130-honesty-'));
  const greenFullPng = makeSolidPng(375, 812, [7, 193, 96, 255]);

  try {
    // 1. official-ide layoutCheck unsupported + real cropped elementScreenshot
    const mockAutomator = createMockAutomator({
      pngBuffer: greenFullPng,
      elements: {
        '#crop-box': [
          {
            id: 'crop-box',
            tagName: 'view',
            text: 'Crop Target',
            size: { width: 120, height: 48 },
            offset: { left: 20, top: 40 }
          }
        ]
      }
    });
    const ideProvider = sdk.createOfficialIdeProvider({ automator: mockAutomator, assumeAvailable: true });
    try {
      const sess = await ideProvider.open(tmp, { id: 'IDE-HONEST', ac: 'AC-IDE-H', route: '/pages/native/index', steps: [] });
      try {
        const unsupportedLayout = await sess.layoutCheck({ check: 'noOverlap', selector: 'view' });
        assert.equal(unsupportedLayout.pass, false, 'unsupported layoutCheck must never silently pass');
        assert.equal(unsupportedLayout.unsupported, true);

        const elShotPath = path.join(tmp, 'cropped-box.png');
        const shotMeta = await sess.elementScreenshot({ selector: '#crop-box' }, elShotPath);
        const dims = readPngDimensions(await fs.readFile(elShotPath));
        assert.deepEqual(dims, { width: 120, height: 48 }, `elementScreenshot should crop PNG to element bounds, got ${JSON.stringify(dims)}`);
        assert.deepEqual({ width: shotMeta.boundingBox.width, height: shotMeta.boundingBox.height }, { width: 120, height: 48 });
      } finally {
        await sess.close();
      }
    } finally {
      await ideProvider.dispose();
    }

    // 2. diff.mjs BOTH_FAILED classification
    const leftDir = path.join(tmp, 'diff-left');
    const rightDir = path.join(tmp, 'diff-right');
    await writeFiles(leftDir, {
      'manifest.json': JSON.stringify({ runId: 'L', provider: 'headless-logic', evidenceLevel: 'HEADLESS_LOGIC', timings: { totalMs: 100 } }),
      'results.json': JSON.stringify([{ caseId: 'TC-1', ac: 'AC-1', iteration: 1, status: 'ERROR', errorMessage: 'boom', durationMs: 50 }])
    });
    await writeFiles(rightDir, {
      'manifest.json': JSON.stringify({ runId: 'R', provider: 'browser-visual', evidenceLevel: 'BROWSER_VISUAL', timings: { totalMs: 200 } }),
      'results.json': JSON.stringify([{ caseId: 'TC-1', ac: 'AC-1', iteration: 1, status: 'ERROR', errorMessage: 'boom', durationMs: 80 }])
    });
    const diff = await computeStructuredDiff(leftDir, rightDir);
    assert.equal(diff.status, 'BOTH_FAILED');
    assert.equal(diff.summary.bothFailed, 1);
    assert.equal(diff.summary.match, 0);
    assert.equal(diff.comparisons[0].category, 'BOTH_FAILED');

    // 3. ci-export evaluatePolicyGate recognizes clean HYBRID run in release mode
    const hybApp = path.join(tmp, 'hyb-app');
    await writeFiles(hybApp, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'hyb', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index', 'pages/cam/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': JSON.stringify({}),
      'pages/index/index.wxml': '<view><text>CLEAN_OK</text></view>',
      'pages/index/index.js': 'Page({});',
      'pages/cam/index.json': JSON.stringify({}),
      'pages/cam/index.wxml': '<view><camera device-position="back" /></view>',
      'pages/cam/index.js': 'Page({});'
    });
    const mockCamAutomator = createMockAutomator({
      pngBuffer: greenFullPng,
      routeInitial: '/pages/cam/index',
      elements: {
        page: [{ tagName: 'page', text: 'CAMERA_OK', wxml: '<page><text>CAMERA_OK</text></page>' }]
      }
    });
    const hybProvider = sdk.createHybridProvider({
      primaryProvider: 'headless-logic',
      officialProvider: sdk.createOfficialIdeProvider({ automator: mockCamAutomator, assumeAvailable: true })
    });
    const hybRes = await sdk.runContract({
      artifact: hybApp,
      outDir: path.join(tmp, 'hyb-runs'),
      provider: hybProvider,
      contract: {
        schemaVersion: 2,
        name: 'hyb-policy-check',
        requirements: ['AC-H1'],
        cases: [
          { id: 'TC-CLEAN', ac: 'AC-H1', route: '/pages/index/index', steps: [{ op: 'text', expected: 'CLEAN_OK' }] },
          { id: 'TC-CAM', ac: 'AC-H1', route: '/pages/cam/index', steps: [{ op: 'text', expected: 'CAMERA_OK' }] }
        ]
      }
    });
    const releasePolicy = await evaluatePolicyGate({ runDir: hybRes.dir, mode: 'release' });
    assert.equal(releasePolicy.ok, true);
    assert.equal(releasePolicy.policyVerdict, 'RELEASE_GATE_PASS_HYBRID');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v130-6: MCP mp_launch supports device & hybrid options and mp_verify_gate executes .spec.mjs directly', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v130-mcp-spec-'));
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v130-mcp-out-'));
  const toolset = createMcpToolset();

  try {
    await writeFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v130mcp', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index', 'pages/cam/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': JSON.stringify({}),
      'pages/index/index.wxml': '<view><text>SPEC_READY</text><button bindtap="onAct">触发</button><text>{{clicked}}</text></view>',
      'pages/index/index.js': 'Page({ data: { clicked: "" }, onAct() { this.setData({ clicked: "ACTED" }); } });',
      'pages/cam/index.json': JSON.stringify({}),
      'pages/cam/index.wxml': '<view><camera /></view>',
      'pages/cam/index.js': 'Page({});'
    });

    const launchHybrid = parseToolJson(await toolset.callTool('mp_launch', {
      artifact: proj,
      route: '/pages/index/index',
      provider: 'hybrid',
      device: 'iphone-15-pro',
      hybridFallback: true
    }));
    assert.equal(launchHybrid.provider, 'hybrid');
    assert.equal(launchHybrid.device, 'iphone-15-pro');
    assert.ok(launchHybrid.handoff?.handoffRequired?.some((h) => h.route === '/pages/cam/index'));

    const specPath = path.join(outDir, 'mcp-smoke.spec.mjs');
    await fs.writeFile(
      specPath,
      `import { test, expect } from ${JSON.stringify(pathToFileURL(path.join(REPO_ROOT, 'src/test.mjs')).href)};
      test.use({ route: '/pages/index/index' });
      test('mcp spec smoke', { ac: 'AC-MCP-SPEC' }, async ({ page }) => {
        await expect(page).toHaveText('SPEC_READY');
        await page.getByText('触发').tap();
        await expect(page).toHaveText('ACTED');
      });`,
      'utf8'
    );

    const gateRes = parseToolJson(await toolset.callTool('mp_verify_gate', {
      artifact: proj,
      specPath,
      outDir,
      provider: 'headless-logic'
    }));
    assert.equal(gateRes.ok, true);
    assert.ok(gateRes.summary.passedCases >= 1);
    assert.ok(gateRes.handoff?.handoffRequired?.some((h) => h.route === '/pages/cam/index'));
    assert.ok(gateRes.htmlReport && gateRes.aiSummaryPath);
    const aiExists = await fs.stat(gateRes.aiSummaryPath).then(() => true, () => false);
    assert.equal(aiExists, true);
  } finally {
    await toolset.closeAll();
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  }
});
