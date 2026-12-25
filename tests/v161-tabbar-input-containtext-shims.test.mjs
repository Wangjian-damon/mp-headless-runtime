import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';
import { runProgrammaticTests } from '../src/core/test-runner.mjs';
import { scanArtifactWxApiGaps } from '../src/core/risk-router.mjs';
import { BUILT_IN_WX_SHIM_CATALOG } from '../src/core/shims/runtime-wx-shims.mjs';

async function makeTempMiniapp(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v161-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
  return dir;
}

test('v161-1: browser-visual isolates native TabBar from page fixed bottom dock (actionable tap + no false safe-area-overlap)', async () => {
  const rootDir = await makeTempMiniapp({
    'app.json': JSON.stringify({
      pages: ['pages/home/index', 'pages/other/index'],
      tabBar: {
        color: '#666666',
        selectedColor: '#1664FF',
        backgroundColor: '#FFFFFF',
        list: [
          { pagePath: 'pages/home/index', text: '首页' },
          { pagePath: 'pages/other/index', text: '配置' }
        ]
      }
    }),
    'app.js': 'App({});',
    'pages/home/index.json': JSON.stringify({}),
    'pages/home/index.js': `Page({
      data: { tapped: 0 },
      onDockTap() { this.setData({ tapped: this.data.tapped + 1 }); }
    });`,
    'pages/home/index.wxss': `
      .page-body { min-height: 1200px; padding: 16px; }
      .dock { position: fixed; left: 0; right: 0; bottom: 0; height: 48px; background: #fff; display: flex; align-items: center; justify-content: flex-end; padding: 0 12px; }
      .dock-btn { height: 40px; padding: 0 16px; background: #1664FF; color: #fff; }
    `,
    'pages/home/index.wxml': `
      <view class="page-body"><text>已点击 {{tapped}} 次</text></view>
      <view class="dock"><button id="btn-dock" class="dock-btn" bindtap="onDockTap">AI助填</button></view>
    `,
    'pages/other/index.json': JSON.stringify({}),
    'pages/other/index.js': 'Page({});',
    'pages/other/index.wxml': '<view>配置页</view>'
  });

  const bv = createBrowserVisualProvider({ device: 'iphone-15-pro' });
  try {
    const sess = await bv.open(rootDir, { id: 'T-TABBAR', ac: 'AC-TAB', route: '/pages/home/index', steps: [] });
    try {
      // Must NOT fail with ACTIONABILITY_OBSCURED by .mp-simulated-tabbar
      await sess.tap({ id: 'btn-dock' });
      const snap = await sess.pageDataSnapshot();
      assert.equal(snap.data.tapped, 1);

      // UX audit must NOT emit false safe-area-overlap on a dock cleanly lifted above native TabBar
      const ux = await sess.runUxAudit();
      const falseSafeArea = ux.issues.filter((i) => i.rule === 'safe-area-overlap');
      assert.equal(falseSafeArea.length, 0, `unexpected safe-area-overlap: ${JSON.stringify(falseSafeArea)}`);

      // Full-page screenshot should move .mp-simulated-tabbar out of mid-page fixed overlay and restore afterwards
      const shotPath = path.join(rootDir, 'shot.png');
      const shot = await sess.screenshot(shotPath);
      assert.ok(shot.bytes > 0);
      await fs.rm(shotPath, { force: true });
    } finally {
      await sess.close();
    }
  } finally {
    await bv.dispose();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('v161-2: getByPlaceholder / .input() / .blur() auto-drills into nested native <input> inside custom components (e.g. t-input)', async () => {
  const rootDir = await makeTempMiniapp({
    'app.json': JSON.stringify({ pages: ['pages/form/index'] }),
    'app.js': 'App({});',
    'components/my-input/index.json': JSON.stringify({ component: true }),
    'components/my-input/index.js': `Component({
      properties: { placeholder: { type: String, value: '' }, value: { type: String, value: '' } },
      methods: {
        onInnerInput(e) { this.triggerEvent('change', { value: e.detail.value }); },
        onInnerBlur(e) { this.triggerEvent('blur', { value: e.detail.value }); }
      }
    });`,
    'components/my-input/index.wxml': `
      <view class="wrap"><input class="inner" placeholder="{{placeholder}}" value="{{value}}" bindinput="onInnerInput" bindblur="onInnerBlur" /></view>
    `,
    'pages/form/index.json': JSON.stringify({ usingComponents: { 'my-input': '/components/my-input/index' } }),
    'pages/form/index.js': `Page({
      data: { idVal: '', blurredVal: '' },
      onFieldChange(e) { this.setData({ idVal: e.detail.value }); },
      onFieldBlur(e) { this.setData({ blurredVal: e.detail.value }); }
    });`,
    'pages/form/index.wxml': `
      <view>
        <my-input placeholder="请输入18位身份证号" value="{{idVal}}" bind:change="onFieldChange" bind:blur="onFieldBlur" />
        <text id="out">当前值：{{idVal}} | 失焦值：{{blurredVal}}</text>
      </view>
    `
  });

  const logic = createHeadlessLogicProvider();
  try {
    const sess = await logic.open(rootDir, { id: 'T-DRILL', ac: 'AC-DRILL', route: '/pages/form/index', steps: [] });
    try {
      await sess.input({ placeholder: '请输入18位身份证号', value: '11010519491231002X' });
      await sess.blur({ placeholder: '请输入18位身份证号', value: '11010519491231002X' });
      const snap = await sess.pageDataSnapshot();
      assert.equal(snap.data.idVal, '11010519491231002X');
      assert.equal(snap.data.blurredVal, '11010519491231002X');
    } finally {
      await sess.close();
    }
  } finally {
    await logic.dispose();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('v161-3: expect(page|locator).toContainText(string|RegExp) & toHaveText(RegExp) work across programmatic runner', async () => {
  const rootDir = await makeTempMiniapp({
    'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
    'app.js': 'App({});',
    'pages/index/index.json': JSON.stringify({}),
    'pages/index/index.js': 'Page({ data: { msg: "✓ AI 已核验写入 6 项，红线守门 2 项" } });',
    'pages/index/index.wxml': '<view><text id="banner">{{msg}}</text><view id="json">{"name":"林知行","status":"ok"}</view><view id="closed-modal" hidden="{{true}}">隐藏弹窗文案</view><view id="hidden-style" style="display: none;">不可见样式文本</view></view>'
  });
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v161-out-'));
  try {
    const res = await runProgrammaticTests({
      artifact: rootDir,
      provider: 'headless-logic',
      outDir,
      defineSuite(t, exp) {
        t('supports toContainText and RegExp', { route: '/pages/index/index', bootMode: 'direct' }, async ({ page }) => {
          await exp(page).toContainText('AI 已核验写入');
          await exp(page).toContainText(/已核验写入\s*6\s*项/);
          await exp(page).toHaveText(/红线守门\s*2\s*项/);
          await exp(page).not.toContainText('绝不存在的文本');
          await exp(page).not.toContainText('隐藏弹窗文案');
          await exp(page).not.toContainText(/隐藏弹窗文案/);
          await exp(page).not.toContainText('不可见样式文本');
          await exp(page.locator('#json')).toContainText('林知行');
          await exp(page.locator('#banner')).toContainText(/6\s*项/);
        });
      }
    });
    assert.equal(res.results.length, 1);
    assert.equal(res.results[0].status, 'PASS');
    assert.equal(res.results[0].assertions.length, 9);
    assert.ok(res.results[0].assertions.every((a) => a.pass === true));
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('v161-4: wx.getRecorderManager and wx.chooseLocation built-in shims work and clear wxApiGaps', async () => {
  const rootDir = await makeTempMiniapp({
    'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
    'app.js': 'App({});',
    'pages/index/index.json': JSON.stringify({}),
    'pages/index/index.js': `Page({
      data: { recStopped: false, locName: '' },
      onLoad() {
        const rm = wx.getRecorderManager();
        rm.onStop((res) => {
          this.setData({ recStopped: Boolean(res && res.tempFilePath) });
        });
        rm.start({ format: 'mp3' });
        rm.stop();
        wx.chooseLocation({
          success: (res) => {
            this.setData({ locName: res && res.name ? res.name : '' });
          }
        });
      }
    });`,
    'pages/index/index.wxml': '<view>{{recStopped ? "REC_OK" : "NO"}} {{locName}}</view>'
  });

  const logic = createHeadlessLogicProvider();
  try {
    const sess = await logic.open(rootDir, { id: 'T-SHIMS', ac: 'AC-SHIM', route: '/pages/index/index', steps: [] });
    try {
      const snap = await sess.pageDataSnapshot();
      assert.equal(snap.data.recStopped, true);
      assert.ok(snap.data.locName.length > 0, 'chooseLocation should return synthetic location name');
      const gaps = await scanArtifactWxApiGaps(
        rootDir,
        [...Object.keys(sess.session.getWx())],
        BUILT_IN_WX_SHIM_CATALOG
      );
      assert.equal(gaps.missingCount, 0, `expected 0 missing wx APIs, got: ${JSON.stringify(gaps.missingApis)}`);
    } finally {
      await sess.close();
    }
  } finally {
    await logic.dispose();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('v161-5: wx.pageScrollTo mirrors into Chromium even on unchanged DOM, 100vh flex clamps above TabBar, getRecorderManager replaces callback, and browser-visual RegExp/g assertions work', async () => {
  const rootDir = await makeTempMiniapp({
    'app.json': JSON.stringify({
      pages: ['pages/scroll/index', 'pages/flex/index'],
      tabBar: {
        color: '#666666',
        selectedColor: '#1664FF',
        backgroundColor: '#FFFFFF',
        list: [
          { pagePath: 'pages/scroll/index', text: '滚动页' },
          { pagePath: 'pages/flex/index', text: '全屏页' }
        ]
      }
    }),
    'app.js': 'App({});',
    'pages/scroll/index.json': JSON.stringify({}),
    'pages/scroll/index.js': `Page({
      data: { recStops: 0, lastTag: '' },
      onBackTop() {
        // Deliberately does NOT call setData so DOM HTML stays identical
        wx.pageScrollTo({ scrollTop: 0, duration: 0 });
      },
      onDoubleRecord() {
        const rm = wx.getRecorderManager();
        rm.onStop(() => { this.setData({ recStops: this.data.recStops + 1, lastTag: 'first' }); });
        rm.onStop(() => { this.setData({ recStops: this.data.recStops + 1, lastTag: 'second' }); });
        rm.start({ format: 'mp3' });
        rm.stop();
      }
    });`,
    'pages/scroll/index.wxss': '.tall { height: 1800px; padding: 16px; } .btn { height: 40px; }',
    'pages/scroll/index.wxml': `
      <view class="tall">
        <text id="status">录音次数={{recStops}} 标签={{lastTag}}</text>
        <button id="btn-rec" class="btn" bindtap="onDoubleRecord">双注册录音</button>
        <view style="margin-top: 1200px;"><button id="btn-top" class="btn" bindtap="onBackTop">回顶部</button></view>
      </view>
    `,
    'pages/flex/index.json': JSON.stringify({}),
    'pages/flex/index.js': 'Page({ data: { flexTapped: 0 }, onFlexTap() { this.setData({ flexTapped: this.data.flexTapped + 1 }); } });',
    'pages/flex/index.wxss': `
      .full { height: 100vh; display: flex; flex-direction: column; overflow: hidden; }
      .body { flex: 1; }
      .bar { height: 48px; display: flex; align-items: center; justify-content: center; }
    `,
    'pages/flex/index.wxml': '<view class="full"><view class="body">内容</view><view class="bar"><button id="btn-flex" bindtap="onFlexTap">按住说话</button></view></view>'
  });

  const bv = createBrowserVisualProvider({ device: 'iphone-15-pro' });
  try {
    // 1) wx.pageScrollTo with unchanged DOM + getRecorderManager callback replacement (no double fire)
    const s1 = await bv.open(rootDir, { id: 'T-SCROLL', ac: 'AC-SCROLL', route: '/pages/scroll/index', steps: [] });
    try {
      await s1.tap({ id: 'btn-rec' });
      const d = (await s1.pageDataSnapshot()).data;
      assert.equal(d.recStops, 1, 'onStop must replace previous handler rather than accumulating');
      assert.equal(d.lastTag, 'second');

      // Tap button at y~1200 so browser scrolls down, then tap triggers wx.pageScrollTo({ scrollTop: 0 }) with NO DOM mutation
      await s1.tap({ id: 'btn-top' });
      await s1.syncToBrowser();
      const yAfter = await s1.browserPage.evaluate(() => window.scrollY);
      assert.equal(yAfter, 0, `expected browser scrollY=0 after wx.pageScrollTo({ scrollTop: 0 }), got ${yAfter}`);
    } finally {
      await s1.close();
    }

    // 2) 100vh overflow:hidden flex page bottom button clamped cleanly above native TabBar
    const s2 = await bv.open(rootDir, { id: 'T-FLEX', ac: 'AC-FLEX', route: '/pages/flex/index', steps: [] });
    try {
      await s2.tap({ id: 'btn-flex' });
      const d2 = (await s2.pageDataSnapshot()).data;
      assert.equal(d2.flexTapped, 1);
    } finally {
      await s2.close();
    }
  } finally {
    await bv.dispose();
  }

  // 3) Stateful /g RegExp on browser-visual toContainText & toHaveText
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v161-bv-out-'));
  try {
    const res = await runProgrammaticTests({
      artifact: rootDir,
      provider: 'browser-visual',
      outDir,
      defineSuite(t, exp) {
        t('browser-visual RegExp/g assertions stay deterministic', { route: '/pages/scroll/index', bootMode: 'direct' }, async ({ page }) => {
          const re = /录音次数=\d+/g;
          await exp(page).toContainText(re);
          await exp(page).toHaveText(re);
          await exp(page.locator('#status')).toContainText(re);
        });
      }
    });
    assert.equal(res.results[0].status, 'PASS');
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  }
});
