import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  createBrowserVisualProvider,
  createHeadlessLogicProvider,
  runProgrammaticTests,
  evaluateGate,
  discoverTestFiles
} from '../src/sdk.mjs';
import { rewriteTemplateDataShorthand } from '../src/core/fidelity-shims.mjs';

const execFileAsync = promisify(execFile);

test('v0.18 Public Ecosystem: custom component host tap delegation (Vant bind:click / TDesign virtualHost catch:tap), <block> text geometry, <template> ES6 shorthand & built-in wx.* shims', async () => {
  // 1. Unit tests for <template data="{{a, b, ...c}}"/> ES6 shorthand expansion
  assert.equal(
    rewriteTemplateDataShorthand('{{title, buttons, innerShow}}'),
    '{{title: title, buttons: buttons, innerShow: innerShow}}'
  );
  assert.equal(
    rewriteTemplateDataShorthand('{{title, label: "ok", ...extra}}'),
    '{{title: title, label: "ok", ...extra}}'
  );
  assert.equal(rewriteTemplateDataShorthand('{{a: 1, b: 2}}'), null);

  // 2. Self-contained fixture replicating Vant, TDesign (virtualHost), WeUI (<template> shorthand), and <block> text tabs
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v18-eco-'));
  const artifactDir = path.join(tmpDir, 'miniapp');
  try {
    await fs.mkdir(path.join(artifactDir, 'pages/index'), { recursive: true });
    await fs.mkdir(path.join(artifactDir, 'components/v-btn'), { recursive: true });
    await fs.mkdir(path.join(artifactDir, 'components/t-btn'), { recursive: true });
    await fs.mkdir(path.join(artifactDir, 'components/w-dialog'), { recursive: true });

    await fs.writeFile(
      path.join(artifactDir, 'app.json'),
      JSON.stringify({
        pages: ['pages/index/index'],
        usingComponents: {
          'v-btn': '/components/v-btn/index',
          't-btn': '/components/t-btn/index',
          'w-dialog': '/components/w-dialog/index'
        }
      })
    );
    await fs.writeFile(path.join(artifactDir, 'app.js'), 'App({});');
    await fs.writeFile(path.join(artifactDir, 'app.wxss'), 'page { background: #fff; padding: 16px; }');

    // Vant-style button: dynamic bindtap="{{ disabled ? '' : 'onClick' }}" -> triggerEvent('click')
    await fs.writeFile(path.join(artifactDir, 'components/v-btn/index.json'), JSON.stringify({ component: true }));
    await fs.writeFile(path.join(artifactDir, 'components/v-btn/index.wxss'), '.v-btn { height: 44px; background: #07c160; color: #fff; }');
    await fs.writeFile(
      path.join(artifactDir, 'components/v-btn/index.wxml'),
      `<button class="v-btn" bindtap="{{ disabled ? '' : 'onClick' }}"><slot /></button>`
    );
    await fs.writeFile(
      path.join(artifactDir, 'components/v-btn/index.js'),
      `Component({
        properties: { disabled: Boolean },
        methods: { onClick() { this.triggerEvent('click', { from: 'v-btn' }); } }
      });`
    );

    // TDesign-style button: virtualHost: true (display: contents) + catch:tap="handleTap" with disabled guard
    await fs.writeFile(path.join(artifactDir, 'components/t-btn/index.json'), JSON.stringify({ component: true }));
    await fs.writeFile(path.join(artifactDir, 'components/t-btn/index.wxss'), '.t-btn { height: 44px; width: 200px; background: #0052d9; color: #fff; }');
    await fs.writeFile(
      path.join(artifactDir, 'components/t-btn/index.wxml'),
      `<button class="t-btn" catch:tap="handleTap"><slot /></button>`
    );
    await fs.writeFile(
      path.join(artifactDir, 'components/t-btn/index.js'),
      `Component({
        options: { virtualHost: true },
        properties: { disabled: Boolean },
        methods: {
          handleTap(e) {
            if (this.data.disabled) return;
            this.triggerEvent('tap', e);
          }
        }
      });`
    );

    // WeUI-style dialog using <template is="body" data="{{title, buttons, innerShow}}"/> ES6 shorthand
    await fs.writeFile(path.join(artifactDir, 'components/w-dialog/index.json'), JSON.stringify({ component: true }));
    await fs.writeFile(path.join(artifactDir, 'components/w-dialog/index.wxss'), '.dlg { padding: 12px; border: 1px solid #ddd; }');
    await fs.writeFile(
      path.join(artifactDir, 'components/w-dialog/index.wxml'),
      `<template name="body">
        <view class="dlg" wx:if="{{innerShow}}">
          <text class="dlg-title">{{title}}</text>
          <view wx:for="{{buttons}}" wx:key="index" class="dlg-btn" data-index="{{index}}" bindtap="onBtnTap">{{item.text}}</view>
        </view>
      </template>
      <view wx:if="{{show}}"><template is="body" data="{{title, buttons, innerShow}}"/></view>`
    );
    await fs.writeFile(
      path.join(artifactDir, 'components/w-dialog/index.js'),
      `Component({
        options: { virtualHost: true },
        properties: {
          title: String,
          show: { type: Boolean, value: false, observer(v) { this.setData({ innerShow: Boolean(v) }); } },
          buttons: { type: Array, value: [] }
        },
        data: { innerShow: false },
        methods: {
          onBtnTap(e) { this.triggerEvent('buttontap', { index: e.currentTarget.dataset.index }); }
        }
      });`
    );

    await fs.writeFile(path.join(artifactDir, 'pages/index/index.json'), '{}');
    await fs.writeFile(path.join(artifactDir, 'pages/index/index.wxss'), '.tab-item { padding: 12px; display: inline-block; }');
    await fs.writeFile(
      path.join(artifactDir, 'pages/index/index.wxml'),
      `<view class="root">
        <text class="status">{{status}}</text>
        <text class="wx-check">{{wxCheck}}</text>
        <v-btn class="btn-vant" bind:click="onVantClick">Vant 提交 ({{vCount}})</v-btn>
        <t-btn class="btn-td" bind:tap="onTdTap">TDesign 动作 ({{tCount}})</t-btn>
        <t-btn class="btn-td-disabled" disabled="{{true}}" bind:tap="onTdTap">禁用按钮</t-btn>
        <view class="tab-item" bindtap="onTabSwitch"><block wx:if="{{true}}">切换标签</block></view>
        <w-dialog title="确认审批" show="{{showDlg}}" buttons="{{dlgBtns}}" bind:buttontap="onDlgBtn" />
      </view>`
    );
    await fs.writeFile(
      path.join(artifactDir, 'pages/index/index.js'),
      `Page({
        data: {
          status: 'INIT',
          wxCheck: 'PENDING',
          vCount: 0,
          tCount: 0,
          showDlg: false,
          dlgBtns: [{ text: '取消' }, { text: '确认提交' }]
        },
        onLoad() {
          wx.onMenuButtonBoundingClientRectWeightChange(() => {});
          wx.offMenuButtonBoundingClientRectWeightChange(() => {});
          wx.onWindowResize(() => {});
          wx.previewMedia({ sources: [] });
          const io = this.createIntersectionObserver ? this.createIntersectionObserver() : wx.createIntersectionObserver();
          io.relativeToViewport().observe('.root', () => {});
          wx.getUserProfile({
            desc: 'test',
            success: (res) => {
              this.setData({ wxCheck: 'WX_OK:' + (res.userInfo && res.userInfo.nickName ? 'yes' : 'no') });
            }
          });
        },
        onVantClick() { this.setData({ vCount: this.data.vCount + 1, showDlg: true }); },
        onTdTap() { this.setData({ tCount: this.data.tCount + 1 }); },
        onTabSwitch() { this.setData({ status: 'TAB_SWITCHED' }); },
        onDlgBtn(e) {
          if (e.detail.index === 1) this.setData({ showDlg: false, status: 'DLG_CONFIRMED' });
        }
      });`
    );

    const elemShotPath = path.join(tmpDir, 'td-btn.png');
    const runRes = await runProgrammaticTests({
      artifact: artifactDir,
      outDir: path.join(tmpDir, 'runs'),
      provider: createBrowserVisualProvider({ device: 'iphone-15-pro' }),
      uxAudit: true,
      defineSuite(t, exp) {
        t('Vant bind:click + TDesign virtualHost bbox/screenshot/disabled + <block> tab + WeUI <template> dialog', { id: 'ECO-ALL' }, async ({ page }) => {
          await exp(page).toHaveText('WX_OK:yes');

          // TDesign virtualHost:true button must be visible, have non-zero boundingBox, take element screenshot, tap once, and honor disabled
          await exp(page.locator('.btn-td')).toBeVisible();
          const box = await page.locator('.btn-td').boundingBox();
          assert.ok(box && box.width >= 100 && box.height >= 30, `Expected non-zero virtualHost box, got ${JSON.stringify(box)}`);
          const elShot = await page.locator('.btn-td').screenshot('td-btn');
          assert.ok(elShot && elShot.sha256 && elShot.boundingBox?.width >= 100, `virtualHost element screenshot must produce valid PNG, got ${JSON.stringify(elShot)}`);
          const elStat = await fs.stat(elShot.path);
          assert.ok(elStat.size > 200);

          await page.locator('.btn-td').tap();
          await exp(page).toHaveText('TDesign 动作 (1)');
          await page.locator('.btn-td-disabled').tap();
          await exp(page).toHaveText('TDesign 动作 (1)');

          // <block> display:contents text node tap via Range geometry
          await page.getByText('切换标签').tap();
          await exp(page).toHaveText('TAB_SWITCHED');

          // Vant host tap delegation -> opens WeUI <template> shorthand dialog -> confirm button tap
          await page.locator('.btn-vant').tap();
          await exp(page).toHaveText('Vant 提交 (1)');
          await exp(page).toHaveText('确认审批');
          await page.getByText('确认提交').tap();
          await exp(page).toHaveText('DLG_CONFIRMED');
        });
      }
    });

    const gate = await evaluateGate(runRes.dir);
    assert.equal(
      gate.ok,
      true,
      `ECO-ALL gate failed: ${JSON.stringify(gate.reasons)} | err=${runRes.results[0]?.errorMessage} | stack=${runRes.results[0]?.errorStack}`
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('v0.18 30-second onboarding: `mp-headless init` auto-detects artifact, emits UX preview Report 2.0, scaffolds TS smoke spec, and runs .spec.ts to PASS', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v18-init-'));
  const projDir = path.join(tmpDir, 'my-taro-app');
  const distDir = path.join(projDir, 'dist/weapp');
  try {
    await fs.mkdir(path.join(distDir, 'pages/home'), { recursive: true });
    await fs.writeFile(path.join(projDir, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}');
    await fs.writeFile(path.join(distDir, 'app.json'), JSON.stringify({ pages: ['pages/home/index'] }));
    await fs.writeFile(path.join(distDir, 'app.js'), 'App({});');
    await fs.writeFile(path.join(distDir, 'taro.js'), '// marker');
    await fs.writeFile(path.join(distDir, 'pages/home/index.json'), '{}');
    await fs.writeFile(path.join(distDir, 'pages/home/index.wxss'), '.card { padding: 16px; } .btn { height: 44px; background: #1d4ed8; color: #fff; }');
    await fs.writeFile(
      path.join(distDir, 'pages/home/index.wxml'),
      '<view class="card"><text>欢迎首页</text><button class="btn" bindtap="onGo">立即体验</button></view>'
    );
    await fs.writeFile(
      path.join(distDir, 'pages/home/index.js'),
      `Page({
        onLoad() {
          wx.request({ url: 'https://api.example.test/v1/bootstrap?token=secret_abc123', method: 'GET' });
        },
        onGo() {}
      });`
    );

    const cliPath = path.resolve('src/cli.mjs');
    const testEntry = path.resolve('src/test.mjs');
    const sdkEntry = path.resolve('src/sdk.mjs');

    // 1. Auto-detect dist/weapp without --artifact!
    const { stdout: initOutRaw } = await execFileAsync(process.execPath, [
      cliPath,
      'init',
      '--cwd', projDir,
      '--import-from', testEntry,
      '--config-import-from', sdkEntry
    ]);
    const initOut = JSON.parse(initOutRaw);
    assert.equal(initOut.ok, true);
    assert.equal(initOut.detectedStack, 'Taro');
    assert.equal(initOut.entryRoute, '/pages/home/index');
    assert.equal(initOut.discoveredStartupMocksCount, 1);
    assert.equal(initOut.scaffolded.typescript, true);
    assert.ok(initOut.scaffolded.specPath.endsWith('smoke.spec.ts'));
    assert.ok(initOut.preview?.reportHtml);
    assert.ok(initOut.preview?.screenshot);
    assert.equal(typeof initOut.preview.uxScore, 'number');
    assert.ok(initOut.riskProfile?.level);

    // Verify preview Report 2.0 & screenshot actually exist on disk
    await fs.access(initOut.preview.reportHtml);
    await fs.access(initOut.preview.screenshot);

    // Verify init does not leak token query secret into scaffolded config
    const cfgRaw = await fs.readFile(initOut.scaffolded.configPath, 'utf8');
    assert.equal(cfgRaw.includes('secret_abc123'), false, 'scaffolded config must not leak startup query token');

    // Verify discoverTestFiles picks up .spec.ts
    const discovered = await discoverTestFiles({ testDir: path.join(projDir, 'mp-tests') });
    assert.equal(discovered.length, 1);
    assert.ok(discovered[0].endsWith('smoke.spec.ts'));

    // 2. Re-running init without --force skips existing files
    const { stdout: init2Raw } = await execFileAsync(process.execPath, [
      cliPath,
      'init',
      '--cwd', projDir,
      '--skip-preview',
      '--import-from', testEntry,
      '--config-import-from', sdkEntry
    ]);
    const init2 = JSON.parse(init2Raw);
    assert.equal(init2.scaffolded.created.length, 0);
    assert.equal(init2.scaffolded.skipped.length, 2);

    // 3. Execute the auto-generated TypeScript smoke.spec.ts via `mp-headless test --config`!
    const { stdout: testOutRaw } = await execFileAsync(process.execPath, [
      cliPath,
      'test',
      '--config', initOut.scaffolded.configPath
    ]);
    const testOut = JSON.parse(testOutRaw);
    assert.equal(testOut.ok, true, `Auto-generated smoke.spec.ts failed: ${JSON.stringify(testOut.reasons)}`);
    assert.equal(testOut.layerVerdict, 'PASS_BROWSER_VISUAL');
    assert.equal(testOut.discoveredFiles.length, 1);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
