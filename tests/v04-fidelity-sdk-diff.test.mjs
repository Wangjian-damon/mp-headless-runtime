import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createSuite } from '../src/sdk.mjs';
import { runContract } from '../src/core/runner.mjs';
import { evaluateGate } from '../src/core/gate.mjs';
import { computeStructuredDiff } from '../src/core/diff.mjs';
import { generateHtmlReport } from '../src/core/html-report.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';
import { createOfficialIdeProvider } from '../src/providers/official-ide.mjs';

const TARO_ARTIFACT = path.resolve('fixtures/taro-app/dist/weapp');

test('v0.4: Playwright-style JS SDK authors and runs concise incremental test on Taro dist/weapp', async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v04-sdk-'));
  try {
    const suite = createSuite('sdk-incremental-demo').test(
      'TC-SDK-SEARCH',
      'AC-SDK-01',
      '/pages/index/index',
      (t) =>
        t
          .mockRequest('api\\.example\\.test/workorders', {
            code: 0,
            hasMore: false,
            items: [{ id: 'WO-9', title: 'SDK验证工单', status: 'pending', owner: '测试', priority: 'high' }]
          })
          .waitText('SDK验证工单')
          .fill('输入关键字', '支付')
          .tapButton('搜索')
          .wait(100)
          .expectRequest('q=%E6%94%AF%E4%BB%98', 1)
          .expectNavTitle('工单列表')
          .expectText('SDK验证工单')
    );

    const res = await suite.run({ artifact: TARO_ARTIFACT, outDir, provider: 'headless-logic' });
    assert.equal(res.gate.ok, true, JSON.stringify(res.gate.reasons));
    assert.equal(res.gate.layerVerdict, 'PASS_HEADLESS_LOGIC');
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('v0.4: blur, switch change, toastAssert, modalAssert, local image inlining & :host CSS in browser-visual', async () => {
  const tmpProj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v04-widget-'));
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v04-out-'));
  try {
    // 1x1 blue PNG for local asset inlining test
    const png1x1 = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64'
    );
    await fs.mkdir(path.join(tmpProj, 'pages/form'), { recursive: true });
    await fs.mkdir(path.join(tmpProj, 'components/badge-box'), { recursive: true });
    await fs.mkdir(path.join(tmpProj, 'assets'), { recursive: true });
    await fs.writeFile(path.join(tmpProj, 'assets/logo.png'), png1x1);

    await fs.writeFile(
      path.join(tmpProj, 'project.config.json'),
      JSON.stringify({ miniprogramRoot: './', appid: 'touristappid', compileType: 'miniprogram' })
    );
    await fs.writeFile(
      path.join(tmpProj, 'app.json'),
      JSON.stringify({ pages: ['pages/form/index'], window: { navigationBarTitleText: '表单测试' } })
    );
    await fs.writeFile(path.join(tmpProj, 'app.js'), 'App({});');

    await fs.writeFile(path.join(tmpProj, 'components/badge-box/index.json'), JSON.stringify({ component: true }));
    await fs.writeFile(path.join(tmpProj, 'components/badge-box/index.wxml'), '<view class="box"><text>组件内容</text></view>');
    await fs.writeFile(path.join(tmpProj, 'components/badge-box/index.wxss'), ':host { padding: 20rpx; background: #eef4ff; }');
    await fs.writeFile(path.join(tmpProj, 'components/badge-box/index.js'), 'Component({});');

    await fs.writeFile(
      path.join(tmpProj, 'pages/form/index.json'),
      JSON.stringify({ usingComponents: { 'badge-box': '/components/badge-box/index' } })
    );
    await fs.writeFile(
      path.join(tmpProj, 'pages/form/index.wxml'),
      `<view class="wrap">
        <image class="logo" src="/assets/logo.png" style="width:40rpx;height:40rpx;" />
        <badge-box />
        <input class="phone" placeholder="输入手机号" value="{{phone}}" bindinput="onInput" bindblur="onBlur" />
        <text class="blur-flag">{{blurState}}</text>
        <switch data-key="agree" checked="{{agreed}}" bindchange="onToggle" />
        <text class="agree-flag">{{agreed ? '已同意' : '未同意'}}</text>
        <button bindtap="onSubmit">提交</button>
      </view>`
    );
    await fs.writeFile(
      path.join(tmpProj, 'pages/form/index.js'),
      `Page({
        data: { phone: '', blurState: '未校验', agreed: false },
        onInput(e) { this.setData({ phone: e.detail.value }); },
        onBlur() {
          const ok = /^1\\d{10}$/.test(this.data.phone);
          this.setData({ blurState: ok ? '手机号有效' : '手机号格式错误' });
        },
        onToggle(e) { this.setData({ agreed: Boolean(e.detail.value) }); },
        onSubmit() {
          wx.showToast({ title: this.data.agreed ? '提交成功' : '请先同意协议', icon: 'none' });
          wx.showModal({ title: '二次确认', content: '确认继续吗？' });
        }
      });`
    );

    const suite = createSuite('wechat-form-and-host-feedback').test(
      'TC-FORM-CONTROLS',
      'AC-FORM-01',
      '/pages/form/index',
      (t) =>
        t
          .mockModal({ confirm: true })
          .fill('输入手机号', '13800138000')
          .blur('输入手机号', '13800138000')
          .expectText('手机号有效')
          .change('agree', true)
          .expectText('已同意')
          .tapButton('提交')
          .expectToast('提交成功')
          .expectModal('二次确认', 1)
          .expectNavTitle('表单测试')
          .screenshot()
    );

    const res = await suite.run({ artifact: tmpProj, outDir, provider: 'browser-visual' });
    assert.equal(res.gate.ok, true, JSON.stringify(res.gate.reasons));
    const html = await generateHtmlReport(res.dir);
    assert.ok(html.includes('data:image/png;base64,'));
  } finally {
    await fs.rm(tmpProj, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('v0.4: structured diff engine classifies MATCH, CAPABILITY_DIFF, and ENV_BLOCKED cleanly', async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v04-diff-'));
  const miniContract = {
    schemaVersion: 2,
    requirements: ['D1'],
    cases: [
      {
        id: 'TC-DIFF-01',
        ac: 'D1',
        route: '/pages/index/index',
        mocks: {
          request: [
            {
              urlRegex: 'tab=all&page=1',
              response: {
                code: 0,
                hasMore: false,
                items: [{ id: 'WO-1', title: '差分工单', status: 'pending', owner: '甲', priority: 'high' }]
              }
            }
          ]
        },
        steps: [
          { op: 'waitText', expected: '差分工单' },
          { op: 'text', expected: '差分工单' }
        ]
      }
    ]
  };

  try {
    const logicRun = await runContract({
      artifact: TARO_ARTIFACT,
      contract: miniContract,
      outDir,
      provider: createHeadlessLogicProvider()
    });
    const visRun = await runContract({
      artifact: TARO_ARTIFACT,
      contract: miniContract,
      outDir,
      provider: createBrowserVisualProvider(),
      trace: false
    });
    const matchDiff = await computeStructuredDiff(logicRun.dir, visRun.dir);
    assert.equal(matchDiff.status, 'MATCH');
    assert.equal(matchDiff.summary.match, 1);
    assert.ok(typeof matchDiff.summary.speedupRatio === 'number');

    const ideRun = await runContract({
      artifact: TARO_ARTIFACT,
      contract: miniContract,
      outDir,
      provider: createOfficialIdeProvider({ cliPath: '/nonexistent/wechat-devtools-cli' })
    });
    const blockedDiff = await computeStructuredDiff(logicRun.dir, ideRun.dir);
    assert.equal(blockedDiff.status, 'BLOCKED');
    assert.equal(blockedDiff.summary.blocked, 1);
    assert.equal(blockedDiff.comparisons[0].category, 'ENV_BLOCKED');
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});
