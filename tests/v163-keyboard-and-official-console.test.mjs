import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';
import { createOfficialIdeProvider } from '../src/providers/official-ide.mjs';
import { runProgrammaticTests } from '../src/core/test-runner.mjs';
import { runContract } from '../src/core/runner.mjs';
import { BUILT_IN_WX_SHIM_CATALOG } from '../src/core/shims/runtime-wx-shims.mjs';

async function makeTempMiniapp(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v163-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
  return dir;
}

test('v163-1: page.setKeyboardHeight simulates soft-keyboard occlusion, skips UX/overflow false positives, cleans up on no-setData wx.hideKeyboard, clamps edge inputs, and forwards contract fullPage:false', async () => {
  // Verify BUILT_IN_WX_SHIM_CATALOG metadata for keyboard APIs
  const byApi = new Map(BUILT_IN_WX_SHIM_CATALOG.map((e) => [e.api, e]));
  assert.equal(byApi.get('hideKeyboard')?.kind, 'synthetic-shim');
  assert.equal(byApi.get('onKeyboardHeightChange')?.kind, 'synthetic-shim');
  assert.equal(byApi.get('offKeyboardHeightChange')?.kind, 'synthetic-shim');

  const rootDir = await makeTempMiniapp({
    'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
    'app.js': 'App({});',
    'pages/index/index.json': '{}',
    'pages/index/index.js': `Page({
      data: { kbHeight: 0, kbEvents: 0, tappedBottom: 0, unsubEvents: 0 },
      onLoad() {
        this._throwingListener = () => {
          throw new Error('listener boom');
        };
        this._kbListener = (res) => {
          if (this._suppressSetData) return;
          this.setData({ kbHeight: res.height, kbEvents: this.data.kbEvents + 1 });
        };
        this._unsubListener = () => {
          this.setData({ unsubEvents: this.data.unsubEvents + 1 });
        };
        wx.onKeyboardHeightChange(this._throwingListener);
        wx.onKeyboardHeightChange(this._kbListener);
        wx.onKeyboardHeightChange(this._unsubListener);
        wx.offKeyboardHeightChange(this._unsubListener);
      },
      onTapBottom() {
        this.setData({ tappedBottom: this.data.tappedBottom + 1 });
      },
      onDismissKb() {
        this._suppressSetData = false;
        wx.hideKeyboard();
      },
      onSilentDismissKb() {
        // Calls wx.hideKeyboard() WITHOUT triggering any setData() DOM mutation
        this._suppressSetData = true;
        wx.hideKeyboard();
      }
    });`,
    'pages/index/index.wxss': `
      .tall-body { height: 2200rpx; background: #111827; color: #f8fafc; padding: 24rpx; }
      .top-btn { height: 88rpx; background: #1d4ed8; color: #ffffff; text-align: center; line-height: 88rpx; margin-top: 16rpx; font-size: 32rpx; }
      .bottom-cta { position: fixed; left: 24rpx; right: 24rpx; bottom: 24rpx; height: 88rpx; background: #047857; color: #ffffff; text-align: center; line-height: 88rpx; font-size: 32rpx; }
    `,
    'pages/index/index.wxml': `
      <view class="tall-body">
        <view id="kb-state">KB={{kbHeight}} EV={{kbEvents}} UNSUB={{unsubEvents}} TAP={{tappedBottom}}</view>
        <view id="btn-dismiss" class="top-btn" bindtap="onDismissKb">收起键盘</view>
        <view id="btn-silent-dismiss" class="top-btn" bindtap="onSilentDismissKb">静默收起</view>
        <view id="btn-bottom" class="bottom-cta" bindtap="onTapBottom">底部提交</view>
      </view>
    `
  });
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v163-out-'));
  const contractOutDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v163-contract-'));
  const provider = createBrowserVisualProvider({ colorScheme: 'dark' });

  try {
    let vpShotPath = null;
    let fullShotPath = null;
    let blockedError = null;
    let blockedError2 = null;
    let kbUxAudit = null;

    const res = await runProgrammaticTests({
      artifact: rootDir,
      provider,
      outDir,
      defineSuite(t, exp) {
        t('keyboard height & viewport screenshot', { route: '/pages/index/index', bootMode: 'direct' }, async ({ page }) => {
          await exp(page).toContainText('KB=0 EV=0 UNSUB=0 TAP=0');

          // Viewport-only screenshot should stay strictly shorter than fullPage screenshot on a 2200rpx tall page
          const vpShot = await page.screenshot('vp-only', { fullPage: false });
          const fullShot = await page.screenshot('full-page', { fullPage: true });
          vpShotPath = vpShot.path;
          fullShotPath = fullShot.path;

          // Raise soft keyboard to 300px -> surviving listener fires despite earlier throwing listener
          await page.setKeyboardHeight(300);
          await exp(page).toContainText('KB=300 EV=1 UNSUB=0');

          // While keyboard overlay is open in dark mode, UX audit & overflow check must NOT flag .mp-simulated-keyboard
          await exp(page).toHaveNoOverflow();
          kbUxAudit = await page.uxAudit();

          // Bottom fixed CTA is occluded by the 300px simulated keyboard -> real hit-test rejects click-through
          try {
            await page.locator('#btn-bottom').tap({ timeoutMs: 400 });
          } catch (err) {
            blockedError = String(err?.message || err);
          }

          // Top button calls wx.hideKeyboard() with setData -> lowers keyboard to 0 & fires listener again
          await page.locator('#btn-dismiss').tap();
          await exp(page).toContainText('KB=0 EV=2 UNSUB=0');
          await page.locator('#btn-bottom').tap();
          await exp(page).toContainText('TAP=1');

          // Raise keyboard again, then dismiss via silent wx.hideKeyboard() WITHOUT any setData() DOM change
          await page.setKeyboardHeight(300);
          try {
            await page.locator('#btn-bottom').tap({ timeoutMs: 400 });
          } catch (err) {
            blockedError2 = String(err?.message || err);
          }
          await page.locator('#btn-silent-dismiss').tap();
          // Overlay must still be cleared despite unchanged DOM / __renderEpoch
          await page.locator('#btn-bottom').tap();
          await exp(page).toContainText('TAP=2');

          // Negative & NaN edge inputs clamp cleanly to 0 without throwing
          await page.setKeyboardHeight(-50);
          await page.setKeyboardHeight(Number.NaN);
          await page.locator('#btn-bottom').tap();
          await exp(page).toContainText('TAP=3');
        });
      }
    });

    assert.equal(res.results[0].status, 'PASS', `expected PASS, got error=${res.results[0].errorMessage}`);
    assert.ok(blockedError && /obscur|occlud|not actionable|blocked|keyboard|intercept/i.test(blockedError), `expected keyboard occlusion error, got: ${blockedError}`);
    assert.ok(blockedError2 && /obscur|occlud|not actionable|blocked|keyboard|intercept/i.test(blockedError2), `expected second keyboard occlusion error, got: ${blockedError2}`);
    assert.ok(kbUxAudit, 'expected uxAudit result while keyboard open');
    const kbSelfIssues = (kbUxAudit.issues || []).filter((i) => /mp-simulated-keyboard|模拟软键盘/i.test(JSON.stringify(i)));
    assert.equal(kbSelfIssues.length, 0, `expected zero UX issues from simulated keyboard overlay, got: ${JSON.stringify(kbSelfIssues)}`);
    assert.equal(kbUxAudit.errorCount, 0, `expected 0 UX errors in dark mode with keyboard open, got: ${JSON.stringify(kbUxAudit.issues)}`);

    // Verify PNG height from IHDR header (bytes 20..23): viewport < fullPage
    const vpBuf = await fs.readFile(vpShotPath);
    const fullBuf = await fs.readFile(fullShotPath);
    assert.ok(vpBuf.readUInt32BE(20) < fullBuf.readUInt32BE(20), 'expected viewport screenshot shorter than fullPage');

    // Verify contract runner forwards fullPage: false and executes setKeyboardHeight cleanly
    const contractRes = await runContract({
      artifact: rootDir,
      provider,
      outDir: contractOutDir,
      contract: {
        schemaVersion: 1,
        name: 'v163-contract-shots',
        requirements: ['AC-SHOT'],
        cases: [
          {
            id: 'C-SHOT',
            ac: 'AC-SHOT',
            route: '/pages/index/index',
            bootMode: 'direct',
            steps: [
              { op: 'screenshot', fullPage: false },
              { op: 'screenshot', fullPage: true },
              { op: 'setKeyboardHeight', height: 280 },
              { op: 'setKeyboardHeight', height: 0 },
              { op: 'routeAssert', expectedRoute: '/pages/index/index' }
            ]
          }
        ]
      }
    });
    assert.equal(contractRes.results[0].status, 'PASS');
    const [shot0, shot1] = contractRes.results[0].screenshots;
    const cVpBuf = await fs.readFile(path.resolve(contractRes.dir, shot0.path));
    const cFullBuf = await fs.readFile(path.resolve(contractRes.dir, shot1.path));
    assert.ok(cVpBuf.readUInt32BE(20) < cFullBuf.readUInt32BE(20), 'expected contract fullPage:false shorter than fullPage:true');
  } finally {
    await provider.dispose();
    await fs.rm(rootDir, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
    await fs.rm(contractOutDir, { recursive: true, force: true });
  }
});

test('v163-2: official-ide persists PII-redacted consoleLogs & warn/error diagnostics via test-runner and runner, handles BigInt exceptions, and unbinds listeners', async () => {
  const emitter = new EventEmitter();
  const mockMp = Object.assign(emitter, {
    async callWxMethod() { return { keys: [] }; },
    async evaluate(fn, ...args) { return fn(...args); },
    async mockWxMethod() {},
    async restoreWxMethod() {},
    async reLaunch() {},
    async currentPage() {
      return {
        path: 'pages/index/index',
        async $() { return null; },
        async $$() { return []; },
        async data() { return {}; },
        async size() { return { width: 375, height: 812 }; }
      };
    },
    async pageStack() { return [{ path: 'pages/index/index' }]; },
    async systemInfo() { return { windowWidth: 375, windowHeight: 812, pixelRatio: 2 }; },
    async close() {}
  });

  const provider = createOfficialIdeProvider({
    assumeAvailable: true,
    automator: {
      async launch() {
        return mockMp;
      }
    }
  });
  const artifactDir = await makeTempMiniapp({
    'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
    'app.js': 'App({});',
    'pages/index/index.json': '{}',
    'pages/index/index.js': 'Page({});',
    'pages/index/index.wxml': '<view>ok</view>'
  });
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v163-official-out-'));
  const contractOutDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v163-official-contract-'));

  try {
    // 1. Direct provider check: warn/error forwarded into diagnostics, BigInt exception safe, setKeyboardHeight honest
    const s1 = await provider.open(artifactDir, { id: 'C1', route: '/pages/index/index', initialSettleMs: 10 });
    emitter.emit('console', { type: 'log', args: ['info ping'] });
    emitter.emit('console', { type: 'warn', args: ['Property warning phone=13800138000 token=SECRET_TOK_999'] });
    emitter.emit('console', { type: 'error', args: ['SDK error custNo=90012345'] });
    emitter.emit('exception', { bad: 123n });

    const kbPos = await s1.setKeyboardHeight(300);
    const kbZero = await s1.setKeyboardHeight(0);
    assert.deepEqual(kbPos, { height: 300, simulated: false });
    assert.deepEqual(kbZero, { height: 0, simulated: true });

    const logs1 = await s1.consoleLogs();
    const diags1 = await s1.diagnostics();
    assert.equal(logs1.length, 3);
    assert.equal(logs1[1].level, 'warn');
    assert.ok(!logs1[1].text.includes('13800138000'));
    assert.ok(!logs1[1].text.includes('SECRET_TOK_999'));
    // warn + error console events + BigInt exception => 3 diagnostics (info log not in diagnostics)
    assert.equal(diags1.length, 3);
    assert.deepEqual(diags1.map((d) => d.type), ['console.warn', 'console.error', 'exception']);
    assert.ok(!diags1[1].message.includes('90012345'));
    await s1.close();
    assert.equal(emitter.listenerCount('console'), 0);
    assert.equal(emitter.listenerCount('exception'), 0);

    // 2. End-to-end test-runner.mjs persists consoleLogs + diagnostics in results.json
    const progRes = await runProgrammaticTests({
      artifact: artifactDir,
      provider,
      outDir,
      defineSuite(t) {
        t('official console persistence', { route: '/pages/index/index', initialSettleMs: 10 }, async ({ page }) => {
          await page.wait(5);
          emitter.emit('console', { type: 'warn', args: ['SDK warn phone=13911112222'] });
        });
      }
    });
    const persistedProg = JSON.parse(await fs.readFile(path.join(progRes.dir, 'results.json'), 'utf8'));
    assert.equal(persistedProg[0].consoleLogs.length, 1);
    assert.equal(persistedProg[0].consoleLogs[0].level, 'warn');
    assert.ok(!persistedProg[0].consoleLogs[0].text.includes('13911112222'));
    assert.equal(persistedProg[0].diagnostics.length, 1);
    assert.equal(persistedProg[0].diagnostics[0].type, 'console.warn');
    assert.equal(emitter.listenerCount('console'), 0);

    // 3. End-to-end runner.mjs persists consoleLogs in results.json
    const cRes = await runContract({
      artifact: artifactDir,
      provider,
      outDir: contractOutDir,
      contract: {
        schemaVersion: 1,
        name: 'official-console-contract',
        requirements: ['AC-OC1'],
        cases: [{ id: 'OC1', ac: 'AC-OC1', route: '/pages/index/index', initialSettleMs: 10, steps: [{ op: 'wait', ms: 5 }, { op: 'routeAssert', expectedRoute: '/pages/index/index' }] }]
      }
    });
    const persistedContract = JSON.parse(await fs.readFile(path.join(cRes.dir, 'results.json'), 'utf8'));
    assert.ok(Array.isArray(persistedContract[0].consoleLogs));
    assert.equal(persistedContract[0].consoleLogs.length, 0);
  } finally {
    await provider.dispose();
    await fs.rm(artifactDir, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
    await fs.rm(contractOutDir, { recursive: true, force: true });
  }
});

test('v163-3: official-ide retries transient cold-webview getPageMetaByWebviewId/rawPath errors and unbinds listeners if retries exhaust', async () => {
  let reLaunchCalls = 0;
  const emitter = new EventEmitter();
  const mockMp = Object.assign(emitter, {
    async callWxMethod() { return { keys: [] }; },
    async evaluate(fn, ...args) { return fn(...args); },
    async mockWxMethod() {},
    async restoreWxMethod() {},
    async reLaunch() {
      reLaunchCalls += 1;
      if (reLaunchCalls <= 2) {
        throw new Error("Cannot destructure property 'rawPath' of 't.getPageMetaByWebviewId(...)' as it is null.");
      }
    },
    async currentPage() {
      return {
        path: 'pages/compat-audit/index',
        async $() { return null; },
        async $$() { return []; },
        async data() { return {}; },
        async size() { return { width: 375, height: 812 }; }
      };
    },
    async pageStack() { return [{ path: 'pages/compat-audit/index' }]; },
    async systemInfo() { return { windowWidth: 375, windowHeight: 812, pixelRatio: 2 }; },
    async close() {}
  });

  const provider = createOfficialIdeProvider({
    assumeAvailable: true,
    automator: { async launch() { return mockMp; } }
  });
  try {
    const s = await provider.open(process.cwd(), { id: 'C-RETRY', route: '/pages/compat-audit/index', initialSettleMs: 10 });
    assert.equal(reLaunchCalls, 3);
    await s.close();
    assert.equal(emitter.listenerCount('console'), 0);
    assert.equal(emitter.listenerCount('exception'), 0);

    // Exhausting a fatal error must still unbind listeners cleanly
    mockMp.reLaunch = async () => {
      throw new Error('Fatal launch error');
    };
    await assert.rejects(
      () => provider.open(process.cwd(), { id: 'C-FAIL', route: '/pages/compat-audit/index', initialSettleMs: 10 }),
      /Fatal launch error/
    );
    assert.equal(emitter.listenerCount('console'), 0);
    assert.equal(emitter.listenerCount('exception'), 0);
  } finally {
    await provider.dispose();
  }
});
