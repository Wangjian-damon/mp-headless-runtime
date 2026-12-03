import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createSuite,
  createHeadlessLogicProvider,
  createBrowserVisualProvider
} from '../src/sdk.mjs';
import {
  createVirtualNpmResolver,
  rewriteWechatLocalJsSpecifiers
} from '../src/core/shims/module-overlay.mjs';
import {
  loadVirtualFilesAndAssets,
  collectComponentStyles
} from '../src/providers/visual/wxss-projector.mjs';

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

test('v21-1: virtual miniprogram_npm resolves scoped & unscoped packages from node_modules without mutating artifact', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v21-vnpm-'));
  const appDir = path.join(tmp, 'app');
  const outDir = path.join(tmp, 'runs');
  try {
    await writeFiles(appDir, {
      'package.json': JSON.stringify({
        name: 'vnpm-fixture',
        dependencies: {
          'mini-ui': '1.0.0',
          '@acme/math-util': '1.0.0'
        }
      }),
      'app.json': JSON.stringify({
        pages: ['pages/home/index']
      }),
      'app.js': 'App({});',
      'pages/home/index.json': JSON.stringify({
        usingComponents: {
          'm-badge': 'mini-ui/badge/index'
        }
      }),
      'pages/home/index.wxml': '<view class="wrap"><m-badge label="{{label}}"/></view>',
      'pages/home/index.wxss': '.wrap { padding: 16rpx; }',
      'pages/home/index.js': `
        const mathUtil = require('@acme/math-util');
        Page({
          data: { label: '' },
          onLoad() {
            this.setData({ label: mathUtil.formatPrice(298) });
          }
        });
      `,
      // Unscoped UI package with "miniprogram" dist directory (no miniprogram_npm/ built on disk!)
      'node_modules/mini-ui/package.json': JSON.stringify({
        name: 'mini-ui',
        miniprogram: 'miniprogram_dist'
      }),
      'node_modules/mini-ui/miniprogram_dist/badge/index.json': JSON.stringify({ component: true }),
      'node_modules/mini-ui/miniprogram_dist/badge/index.wxml': '<view class="m-badge-pill">PRICE:{{label}}</view>',
      'node_modules/mini-ui/miniprogram_dist/badge/index.wxss': '.m-badge-pill { background-color: rgb(250, 65, 38); color: #ffffff; }',
      'node_modules/mini-ui/miniprogram_dist/badge/index.js': `
        Component({
          properties: { label: { type: String, value: '' } }
        });
      `,
      // Scoped utility package with "main" field
      'node_modules/@acme/math-util/package.json': JSON.stringify({
        name: '@acme/math-util',
        main: 'dist/index.js'
      }),
      'node_modules/@acme/math-util/dist/index.js': `
        module.exports = {
          formatPrice(n) { return '¥' + n; }
        };
      `
    });

    // Verify WXSS projector maps node_modules/mini-ui/miniprogram_dist -> miniprogram_npm/mini-ui/...
    const { virtualFiles, assetDataUris } = await loadVirtualFilesAndAssets(appDir);
    const css = collectComponentStyles(virtualFiles, 'pages/home/index', 375, assetDataUris);
    assert.ok(css.includes('rgb(250, 65, 38)'), 'component CSS from node_modules miniprogram dir must be projected');

    // Verify full browser-visual E2E executes without miniprogram_npm/ on disk
    const suite = createSuite('v21-vnpm-e2e').test('render-vnpm', 'AC-V21-1', '/pages/home/index', (t) =>
      t.expectText('PRICE:¥298').screenshot('vnpm-home')
    );
    const res = await suite.run({ artifact: appDir, outDir, provider: 'browser-visual' });
    assert.equal(res.gate.ok, true, `expected gate ok, got: ${JSON.stringify(res.gate.reasons)}`);

    const manifest = JSON.parse(await fs.readFile(path.join(res.dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.artifactBefore.sha256, manifest.artifactAfter.sha256, 'artifact SHA-256 must stay identical');

    // Confirm miniprogram_npm was NEVER created on disk
    await assert.rejects(fs.access(path.join(appDir, 'miniprogram_npm')), /ENOENT/);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v21-2: WeChat bare local & root-relative JS specifiers preserve singleton cache and never shadow npm', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v21-spec-'));
  const appDir = path.join(tmp, 'app');
  const outDir = path.join(tmp, 'runs');
  try {
    await writeFiles(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/home/index'] }),
      'config.js': 'module.exports = { appTitle: "BareMall" };',
      'utils/counter.js': `
        let count = 0;
        module.exports = {
          inc() { count += 1; return count; },
          get() { return count; }
        };
      `,
      'miniprogram_npm/shared-pkg/index.js': 'module.exports = { tag: "FROM_NPM" };',
      'app.js': `
        const CONFIG = require('config.js');
        const counter = require('utils/counter');
        App({
          globalData: { title: CONFIG.appTitle, bootCount: counter.inc() }
        });
      `,
      'pages/home/index.wxml': '<view>{{summary}}</view>',
      'pages/home/index.js': `
        import cfg from '/config.js';
        const counter = require('/utils/counter');
        const pkg = require('shared-pkg');
        Page({
          data: { summary: '' },
          onLoad() {
            const next = counter.inc();
            this.setData({ summary: cfg.appTitle + '|count=' + next + '|pkg=' + pkg.tag });
          }
        });
      `
    });

    const suite = createSuite('v21-spec-e2e').test('singleton-require', 'AC-V21-2', '/pages/home/index', (t) =>
      t.expectText('BareMall|count=2|pkg=FROM_NPM')
    );
    const res = await suite.run({
      artifact: appDir,
      outDir,
      provider: createHeadlessLogicProvider()
    });
    assert.equal(res.gate.ok, true, `expected gate ok, got: ${JSON.stringify(res.gate.reasons)}`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v21-3: custom-tab-bar projects custom-tab-bar styles + nested components and suppresses synthetic tabbar', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v21-ctb-'));
  const appDir = path.join(tmp, 'app');
  const outDir = path.join(tmp, 'runs');
  try {
    await writeFiles(appDir, {
      'app.json': JSON.stringify({
        pages: ['pages/home/index', 'pages/cart/index'],
        tabBar: {
          custom: true,
          list: [
            { pagePath: 'pages/home/index', text: '首页' },
            { pagePath: 'pages/cart/index', text: '购物车' }
          ]
        }
      }),
      'app.js': 'App({});',
      'components/tab-pill/index.json': JSON.stringify({ component: true }),
      'components/tab-pill/index.wxml': '<view class="pill-item">{{text}}</view>',
      'components/tab-pill/index.wxss': '.pill-item { background-color: rgb(18, 52, 86); color: #fff; }',
      'components/tab-pill/index.js': 'Component({ properties: { text: String } });',
      'custom-tab-bar/index.json': JSON.stringify({
        component: true,
        usingComponents: { 'tab-pill': '../components/tab-pill/index' }
      }),
      'custom-tab-bar/index.wxml': '<view class="ctb-shell"><tab-pill text="自定义Tab"/></view>',
      'custom-tab-bar/index.wxss': '.ctb-shell { display: flex; border-top: 2rpx solid #eee; }',
      'custom-tab-bar/index.js': 'Component({});',
      'pages/home/index.json': JSON.stringify({
        usingComponents: { 'custom-tab-bar': '../../custom-tab-bar/index' }
      }),
      'pages/home/index.wxml': '<view>HOME_OK</view><custom-tab-bar/>',
      'pages/home/index.js': 'Page({});',
      'pages/cart/index.wxml': '<view>CART_OK</view>',
      'pages/cart/index.js': 'Page({});'
    });

    // 1. Verify WXSS projector collects both custom-tab-bar/index.wxss and its nested tab-pill component CSS
    const { virtualFiles, assetDataUris } = await loadVirtualFilesAndAssets(appDir);
    const css = collectComponentStyles(virtualFiles, 'pages/cart/index', 375, assetDataUris);
    assert.ok(css.includes('ctb-shell'), 'custom-tab-bar/index.wxss must be projected');
    assert.ok(css.includes('rgb(18, 52, 86)'), 'nested component CSS inside custom-tab-bar must be projected');

    // 2. Verify Chromium projection suppresses .mp-simulated-tabbar when tabBar.custom === true
    const provider = createBrowserVisualProvider();
    try {
      const session = await provider.open(appDir, {
        id: 'ctb-dom-check',
        ac: 'AC-V21-3',
        route: '/pages/home/index',
        steps: []
      });
      try {
        const hasSyntheticTabbar = await session.browserPage.evaluate(() =>
          Boolean(document.querySelector('.mp-simulated-tabbar'))
        );
        assert.equal(hasSyntheticTabbar, false, 'synthetic .mp-simulated-tabbar must be suppressed for custom tabBar');
        const pillBg = await session.browserPage.evaluate(() => {
          const el = document.querySelector('.pill-item');
          return el ? getComputedStyle(el).backgroundColor : null;
        });
        assert.equal(pillBg, 'rgb(18, 52, 86)', 'nested custom-tab-bar component CSS must apply in Chromium');
      } finally {
        await session.close();
      }
    } finally {
      await provider.dispose();
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v21-4: statusBarHeight + getMenuButtonBoundingClientRect align on iphone-15-pro and built-in wx APIs work', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v21-wxapi-'));
  const appDir = path.join(tmp, 'app');
  const outDir = path.join(tmp, 'runs');
  try {
    await writeFiles(appDir, {
      'project.config.json': JSON.stringify({ appid: 'wx1234567890abcdef' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': `
        App({
          globalData: {},
          onLaunch() {
            const menu = wx.getMenuButtonBoundingClientRect();
            const sys = wx.getSystemInfoSync();
            const navHeight = sys.statusBarHeight + menu.height + (menu.top - sys.statusBarHeight) * 2;
            const ext = wx.getExtConfigSync();
            const acct = wx.getAccountInfoSync();
            const audio = wx.createInnerAudioContext();
            audio.src = 'https://example.com/a.mp3';
            audio.play();
            wx.onNetworkStatusChange(() => {});
            wx.setTabBarBadge({ index: 0, text: '3' });
            wx.showShareMenu({ withShareTicket: true });
            this.globalData.metrics = {
              statusBarHeight: sys.statusBarHeight,
              menuTop: menu.top,
              menuRight: menu.right,
              navHeight,
              extOk: typeof ext === 'object' && ext !== null,
              appId: acct.miniProgram.appId,
              audioPlaying: audio.paused === false
            };
          }
        });
      `,
      'pages/index/index.wxml': '<view>{{line}}</view>',
      'pages/index/index.js': `
        Page({
          data: { line: '' },
          onLoad() {
            const m = getApp().globalData.metrics;
            wx.getNetworkType({
              success: (net) => {
                wx.getUserInfo({
                  success: (u) => {
                    this.setData({
                      line: [
                        'sb=' + m.statusBarHeight,
                        'top=' + m.menuTop,
                        'right=' + m.menuRight,
                        'nav=' + m.navHeight,
                        'ext=' + m.extOk,
                        'app=' + m.appId,
                        'audio=' + m.audioPlaying,
                        'net=' + net.networkType,
                        'nick=' + u.userInfo.nickName
                      ].join('|')
                    });
                  }
                });
              }
            });
          }
        });
      `
    });

    // Also verifies createSuite().run() forwards `device: 'iphone-15-pro'` to browser-visual provider
    const suite = createSuite('v21-wxapi-e2e').test('geometry-and-apis', 'AC-V21-4', '/pages/index/index', (t) =>
      t.expectText('sb=59|top=63|right=381|nav=99|ext=true|app=wx1234567890abcdef|audio=true|net=wifi|nick=微信用户')
    );
    const res = await suite.run({
      artifact: appDir,
      outDir,
      provider: 'browser-visual',
      device: 'iphone-15-pro'
    });
    assert.equal(res.gate.ok, true, `expected gate ok, got: ${JSON.stringify(res.gate.reasons)}`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v21-5: module-overlay unit edge cases (zero-package.json fallback, .js ext fallback, subpkg npm, specifier guards)', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v21-unit-'));
  try {
    await writeFiles(tmp, {
      'utils/helper.js': 'module.exports = 1;',
      'node_modules/dayjs/package.json': JSON.stringify({ name: 'dayjs', main: 'dayjs.min.js' }),
      'node_modules/dayjs/dayjs.min.js': 'module.exports = () => 1;',
      'node_modules/@ui/kit/package.json': JSON.stringify({ name: '@ui/kit', miniprogram: 'dist' }),
      'node_modules/@ui/kit/dist/btn/index.wxss': '.btn { color: red; }'
    });

    const resolver = createVirtualNpmResolver(tmp);
    // Direct .js probe (require('dayjs') probes miniprogram_npm/dayjs.js)
    const dayjsHit = resolver.resolve(path.join(tmp, 'miniprogram_npm', 'dayjs.js'));
    assert.equal(dayjsHit, path.join(tmp, 'node_modules', 'dayjs', 'dayjs.min.js'));

    // Subpackage miniprogram_npm fallback
    const subpkgHit = resolver.resolve(path.join(tmp, 'subpkg', 'miniprogram_npm', '@ui', 'kit', 'btn', 'index.wxss'));
    assert.equal(subpkgHit, path.join(tmp, 'node_modules', '@ui', 'kit', 'dist', 'btn', 'index.wxss'));

    // Zero root package.json fallback lists packages declaring `miniprogram`
    const listed = resolver.listPackages();
    assert.deepEqual(
      listed.map((p) => p.name),
      ['@ui/kit']
    );

    // Specifier rewriter guards: rewrites root-relative require.async, preserves relative & plugin:// & miniprogram_npm
    const existing = new Set([
      path.join(tmp, 'utils', 'helper.js'),
      path.join(tmp, 'miniprogram_npm', 'dayjs.js')
    ]);
    const hasFile = (p) => existing.has(path.resolve(p));
    const sample = [
      `const a = require('utils/helper');`,
      `const b = require.async('/utils/helper');`,
      `const c = require('dayjs');`,
      `const d = require('./local');`,
      `const e = require('plugin://myPlugin/api');`
    ].join('\n');
    const rewritten = rewriteWechatLocalJsSpecifiers(sample, path.join(tmp, 'pages', 'p', 'index.js'), tmp, hasFile);
    assert.ok(rewritten.includes(`require('../../utils/helper.js')`));
    assert.ok(rewritten.includes(`require.async('../../utils/helper.js')`));
    assert.ok(rewritten.includes(`require('dayjs')`), 'must not shadow npm package');
    assert.ok(rewritten.includes(`require('./local')`), 'must leave relative specifier untouched');
    assert.ok(rewritten.includes(`require('plugin://myPlugin/api')`), 'must leave plugin:// specifier untouched');

    // Must not rewrite inside miniprogram_npm
    const npmFile = rewriteWechatLocalJsSpecifiers(
      `const x = require('utils/helper');`,
      path.join(tmp, 'miniprogram_npm', 'foo', 'index.js'),
      tmp,
      hasFile
    );
    assert.equal(npmFile, `const x = require('utils/helper');`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
