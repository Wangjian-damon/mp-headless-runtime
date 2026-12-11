import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runContract } from '../src/core/runner.mjs';
import { evaluateGate } from '../src/core/gate.mjs';
import { generateHtmlReport } from '../src/core/html-report.mjs';
import {
  rewriteWxmlClassArrayValue,
  resolveUniAppScopedSlotsInWxml
} from '../src/core/fidelity-shims.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';
import { createMcpToolset } from '../src/mcp/tools.mjs';

const UNIAPP_V3_ARTIFACT = path.resolve('fixtures/uniapp-vue3-app');

async function writeProjectFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
}

test('v0.14 UniApp Unit: rewriteWxmlClassArrayValue and resolveUniAppScopedSlotsInWxml cover edge cases', () => {
  // 1. Simple Vue 3 :class array with conditional expression
  assert.equal(
    rewriteWxmlClassArrayValue("{{['order-card', 'data-v-c6ad407a', f && 'order-card--selected']}}"),
    "order-card data-v-c6ad407a {{(f && 'order-card--selected')||''}}"
  );
  // 2. Nested Vue 2 :class array with ternary
  assert.equal(
    rewriteWxmlClassArrayValue("{{['u-btn', ['u-btn--sm', active ? 'is-on' : ''], extra]}}"),
    "u-btn u-btn--sm {{(active ? 'is-on' : '')||''}} {{(extra)||''}}"
  );
  // 3. Non-array expressions or indexed expressions stay untouched (null)
  assert.equal(rewriteWxmlClassArrayValue('{{myClass}}'), null);
  assert.equal(rewriteWxmlClassArrayValue('{{[a, b][0]}}'), null);
  assert.equal(rewriteWxmlClassArrayValue('static-class'), null);

  // 4. Scoped slots: multiple named slots + default ("d") slot via sibling JS metadata
  const wxml =
    `<card u-s="{{['header','badge','footer','d']}}">` +
    `<view wx:for="{{item.a}}" wx:for-item="v1" slot="{{v1.d}}"><text>H</text></view>` +
    `<view wx:for="{{item.b}}" wx:for-item="v2" slot="{{v2.d}}"><text>B</text></view>` +
    `<view wx:for="{{item.c}}" wx:for-item="v3" slot="{{v3.d}}"><text>D</text></view>` +
    `<button slot="footer">F</button>` +
    `</card>`;
  const js =
    `e.w(fn1,{name:"header",path:"o["+n+"].a",vueId:"1"});` +
    `e.w(fn2,{path:"o["+n+"].b",name:"badge",vueId:"1"});` +
    `e.w(fn3,{name:"d",path:"o["+n+"].c",vueId:"1"});`;
  const resolved = resolveUniAppScopedSlotsInWxml(wxml, js);
  assert.ok(resolved.includes('wx:for="{{item.a}}" wx:for-item="v1" slot="header"'), resolved);
  assert.ok(resolved.includes('wx:for="{{item.b}}" wx:for-item="v2" slot="badge"'), resolved);
  assert.ok(resolved.includes('wx:for="{{item.c}}" wx:for-item="v3" slot="default"'), resolved);
  assert.ok(resolved.includes('<button slot="footer">F</button>'), resolved);

  // 5. Fallback resolution using enclosing u-s when sibling JS is absent
  const fallback = resolveUniAppScopedSlotsInWxml(
    `<card u-s="{{['badge','footer','d']}}"><view wx:for="{{rows}}" slot="{{v1.d}}"><text>X</text></view><button slot="footer">F</button></card>`,
    null
  );
  assert.ok(fallback.includes('slot="badge"'), fallback);
});

test('v0.14 UniApp Vue 3 (Real Compiled Vite + Pinia + Easycom + Scoped Slots + virtualHost + Subpackage): headless-logic & browser-visual E2E', async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v14-uni3-e2e-'));
  try {
    const baseCase = {
      id: 'TC-UNI3-FULL',
      ac: 'AC-UNI3-FULL',
      route: '/pages/index/index',
      storage: { tenant: 'acme' },
      mocks: {
        modal: { confirm: true, cancel: false },
        request: [
          {
            urlRegex: '/orders\\?tenant=acme',
            method: 'GET',
            response: {
              items: [
                { id: 'WO-101', title: '核心网关扩容', status: 'pending', priority: 'high', amount: 8800, owner: '陈工' },
                { id: 'WO-102', title: '常规权限续期', status: 'approved', priority: 'normal', amount: 1200, owner: '林工' }
              ]
            }
          },
          {
            urlRegex: '/orders/approve',
            method: 'POST',
            response: { ok: true }
          }
        ]
      },
      steps: [
        { op: 'waitText', expected: 'WO-101 · 核心网关扩容' },
        { op: 'text', expected: '待审 1 / 已审 1' },
        { op: 'text', expected: '金额:¥8800 · 申请人:陈工' },
        { op: 'text', expected: '查看详情 WO-101' },
        // Header u-tag + 2 scoped-slot #badge u-tags inside OrderCard
        { op: 'elementCount', className: 'u-tag-pill', expected: 3 },
        // Input filter
        { op: 'input', className: 'kw-input', value: '网关' },
        { op: 'absentText', expected: 'WO-102 · 常规权限续期' },
        { op: 'input', className: 'kw-input', value: '' },
        { op: 'waitText', expected: 'WO-102 · 常规权限续期' },
        // Picker filter
        { op: 'change', selector: 'picker', value: 1 },
        { op: 'text', expected: '状态筛选:待审批' },
        { op: 'absentText', expected: 'WO-102 · 常规权限续期' },
        { op: 'change', selector: 'picker', value: 0 },
        { op: 'waitText', expected: 'WO-102 · 常规权限续期' },
        // Switch filter
        { op: 'change', className: 'urgent-switch', value: true },
        { op: 'absentText', expected: 'WO-102 · 常规权限续期' },
        { op: 'change', className: 'urgent-switch', value: false },
        { op: 'waitText', expected: 'WO-102 · 常规权限续期' },
        // Dynamic bindtap="{{k}}" + template ref invoking child defineExpose()
        { op: 'tap', text: '调用子组件Ref' },
        { op: 'waitText', expected: 'CARD_MARKED:WO-101:true' },
        // Child catchtap="{{e}}" + emit('approve') -> parent bindapprove="{{item.i}}"
        { op: 'tap', text: '快速审批 WO-101' },
        { op: 'waitText', expected: '最近动作:APPROVED:WO-101' },
        { op: 'text', expected: '待审 0 / 已审 2' },
        { op: 'toastAssert', expected: '已快速审批 WO-101' },
        { op: 'requestAssert', urlIncludes: '/orders/approve', method: 'POST', bodyContains: { id: 'WO-101', source: 'quick' } },
        // Named slot button with loop-scoped bindtap="{{item.e}}" -> subpackage navigation
        { op: 'tap', text: '查看详情 WO-102' },
        { op: 'waitText', expected: '工单详情:WO-102' },
        { op: 'routeAssert', expectedRoute: '/subpkg/detail/index', expectedDepth: 2, expectedQueryContains: { id: 'WO-102', from: 'index' } },
        { op: 'text', expected: '标题:常规权限续期' },
        // Subpackage createSelectorQuery().in(instance.proxy)
        { op: 'tap', text: '测量头部尺寸' },
        { op: 'waitText', expected: 'RECT_OK:0' },
        // showModal + Pinia cross-page update + navigateBack
        { op: 'tap', text: '确认审批并返回' },
        { op: 'waitText', expected: 'UniApp Vue3 工单台' },
        { op: 'routeAssert', expectedRoute: '/pages/index/index', expectedDepth: 1 },
        { op: 'text', expected: '最近动作:APPROVED:WO-102' }
      ]
    };

    // 1. headless-logic full E2E
    const hlRes = await runContract({
      artifact: UNIAPP_V3_ARTIFACT,
      contract: {
        schemaVersion: 2,
        name: 'uniapp-vue3-hl',
        requirements: ['AC-UNI3-FULL'],
        cases: [baseCase]
      },
      outDir,
      provider: createHeadlessLogicProvider(),
      strictMocks: true
    });
    const hlGate = await evaluateGate(hlRes.dir);
    assert.equal(hlGate.ok, true, JSON.stringify(hlGate.reasons));
    assert.equal(hlRes.manifest.artifactBefore.sha256, hlRes.manifest.artifactAfter.sha256);
    assert.ok(
      hlRes.results[0].pageDataFinal?.uniState?.['pinia:orders']?.lastAction === 'APPROVED:WO-102',
      `expected Pinia state in pageDataFinal.uniState, got: ${JSON.stringify(hlRes.results[0].pageDataFinal?.uniState)}`
    );
    const html = await generateHtmlReport(hlRes.dir);
    assert.ok(html.includes('页面语义摘要（UniApp Vue 状态自动提取）'));

    // 2. browser-visual full E2E with layoutAssert + screenshot + real Chromium SelectorQuery geometry (375 - 2*14 = 347px!)
    const bvSteps = baseCase.steps.flatMap((s) =>
      s.op === 'waitText' && s.expected === 'RECT_OK:0'
        ? [
            { op: 'waitText', expected: 'RECT_OK:347' },
            { op: 'absentText', expected: 'RECT_OK:0' }
          ]
        : [s]
    );
    const bvRes = await runContract({
      artifact: UNIAPP_V3_ARTIFACT,
      contract: {
        schemaVersion: 2,
        name: 'uniapp-vue3-bv',
        requirements: ['AC-UNI3-FULL'],
        cases: [
          {
            ...baseCase,
            steps: [
              ...bvSteps,
              { op: 'layoutAssert', check: 'noHorizontalOverflow' },
              { op: 'screenshot' }
            ]
          }
        ]
      },
      outDir,
      provider: createBrowserVisualProvider(),
      strictMocks: true
    });
    const bvGate = await evaluateGate(bvRes.dir);
    assert.equal(bvGate.ok, true, JSON.stringify(bvGate.reasons));

    // 3. Chromium visual fidelity verification (scoped slots, externalClasses + data-v-*, virtualHost, class arrays, rich-text)
    const bv = createBrowserVisualProvider();
    const sess = await bv.open(UNIAPP_V3_ARTIFACT, baseCase);
    try {
      await sess.waitText('WO-101 · 核心网关扩容', 2000);
      await sess.tap({ text: '调用子组件Ref' });
      await sess.waitText('CARD_MARKED:WO-101:true', 1000);
      await sess.syncToBrowser({ force: true });
      const metrics = await sess.browserPage.evaluate(() => {
        const tags = [...document.querySelectorAll('.u-tag-pill')];
        const hdrTag = tags[0];
        const badgeTags = tags.slice(1);
        const selectedCards = [...document.querySelectorAll('.order-card--selected')];
        const virtualHosts = [...document.querySelectorAll('.mp-virtual-host')];
        const rtDiv = document.querySelector('rich-text div');
        return {
          tagCount: tags.length,
          tagTexts: tags.map((el) => el.textContent.trim()),
          hdrTagBorder: hdrTag ? window.getComputedStyle(hdrTag).borderTopColor : null,
          hdrTagBg: hdrTag ? window.getComputedStyle(hdrTag).backgroundColor : null,
          badgeWarnBg: badgeTags[0] ? window.getComputedStyle(badgeTags[0]).backgroundColor : null,
          badgeSuccessBg: badgeTags[1] ? window.getComputedStyle(badgeTags[1]).backgroundColor : null,
          selectedCardCount: selectedCards.length,
          selectedCardBg: selectedCards[0] ? window.getComputedStyle(selectedCards[0]).backgroundColor : null,
          virtualHostCount: virtualHosts.length,
          virtualHostDisplay: virtualHosts[0] ? window.getComputedStyle(virtualHosts[0]).display : null,
          rtFontSize: rtDiv ? window.getComputedStyle(rtDiv).fontSize : null,
          anyCommaClass: [...document.querySelectorAll('[class]')].some((el) => String(el.getAttribute('class')).includes(','))
        };
      });
      assert.equal(metrics.tagCount, 3);
      assert.deepEqual(metrics.tagTexts, ['待审 1 / 已审 1', '加急', '已审批']);
      assert.equal(metrics.hdrTagBorder, 'rgb(2, 132, 199)', 'externalClass hdr-tag with parent data-v-* scope must style child u-tag');
      assert.equal(metrics.hdrTagBg, 'rgb(224, 242, 254)');
      assert.equal(metrics.badgeWarnBg, 'rgb(254, 243, 199)');
      assert.equal(metrics.badgeSuccessBg, 'rgb(220, 252, 231)');
      assert.equal(metrics.selectedCardCount, 1);
      assert.equal(metrics.selectedCardBg, 'rgb(239, 246, 255)');
      assert.ok(metrics.virtualHostCount >= 5);
      assert.equal(metrics.virtualHostDisplay, 'contents');
      assert.equal(metrics.rtFontSize, '13px');
      assert.equal(metrics.anyCommaClass, false);
    } finally {
      await sess.close();
      await bv.dispose();
    }
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('v0.14 UniApp Vue 3 over MCP: mp_inspect_artifact (0 wxApiGaps), semantic ref mp_act, diff mode, mp_screenshot, and mp_export_contract -> mp_verify_gate', async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v14-uni3-mcp-'));
  const toolset = createMcpToolset();
  try {
    const insp = JSON.parse(
      (await toolset.callTool('mp_inspect_artifact', { artifact: UNIAPP_V3_ARTIFACT })).content[0].text
    );
    assert.equal(insp.wxApiGaps.missingCount, 0, `expected 0 missing wx APIs on UniApp Vue 3, got: ${JSON.stringify(insp.wxApiGaps)}`);
    assert.ok(insp.pages.includes('/pages/index/index'));

    const launched = JSON.parse(
      (
        await toolset.callTool('mp_launch', {
          artifact: UNIAPP_V3_ARTIFACT,
          provider: 'browser-visual',
          storage: { tenant: 'mcp' },
          mocks: [
            {
              urlRegex: '/orders\\?tenant=mcp',
              method: 'GET',
              response: {
                items: [{ id: 'WO-201', title: 'AI网关发布', status: 'pending', priority: 'high', amount: 5200, owner: '赵工' }]
              }
            },
            {
              urlRegex: '/orders/approve',
              method: 'POST',
              response: { ok: true }
            }
          ]
        })
      ).content[0].text
    );
    assert.ok(launched.snapshot.includes('WO-201 · AI网关发布'));
    assert.ok(launched.snapshot.includes('加急'), 'scoped slot badge must appear in MCP semantic snapshot');

    const refBtn = /button \[ref=(e\d+)\] "调用子组件Ref"/.exec(launched.snapshot);
    assert.ok(refBtn, `missing ref button in snapshot:\n${launched.snapshot}`);
    const act1 = JSON.parse(
      (
        await toolset.callTool('mp_act', {
          sessionId: launched.sessionId,
          action: 'tap',
          ref: refBtn[1],
          snapshotMode: 'diff'
        })
      ).content[0].text
    );
    assert.equal(act1.ok, true);
    assert.equal(act1.snapshotDiff.changed, true);
    assert.ok(act1.snapshotDiff.diffText.includes('CARD_MARKED:WO-201:true'), act1.snapshotDiff.diffText);

    const shotRes = await toolset.callTool('mp_screenshot', {
      sessionId: launched.sessionId,
      outPath: path.join(outDir, 'uni3.png'),
      layoutCheck: 'noHorizontalOverflow'
    });
    assert.ok(!shotRes.isError, shotRes.content[0].text);
    assert.equal(JSON.parse(shotRes.content[0].text).layoutCheck.pass, true);
    assert.ok(shotRes.content.some((c) => c.type === 'image' && c.mimeType === 'image/png' && c.data.length > 500));

    const exported = JSON.parse(
      (
        await toolset.callTool('mp_export_contract', {
          sessionId: launched.sessionId,
          name: 'uni3-mcp-exported',
          caseId: 'TC-UNI3-MCP',
          ac: 'AC-UNI3-MCP'
        })
      ).content[0].text
    );
    assert.equal(exported.ok, true);
    await toolset.callTool('mp_close', { sessionId: launched.sessionId });

    const gateOut = JSON.parse(
      (
        await toolset.callTool('mp_verify_gate', {
          artifact: UNIAPP_V3_ARTIFACT,
          contract: exported.contract,
          provider: 'headless-logic',
          outDir
        })
      ).content[0].text
    );
    assert.equal(gateOut.ok, true, JSON.stringify(gateOut));
  } finally {
    await toolset.closeAll();
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('v0.14 UniApp Vue 2 Compiled Idioms: global.webpackJsonp, vue-id/__l sync linking, data-event-opts array & ^/~ modifiers, .vue-ref with :class array, uni://form-field & relations', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v14-uni2-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v14-uni2-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'uni2-idioms', miniprogramRoot: 'dist/build/mp-weixin' }),
      'dist/build/mp-weixin/app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'dist/build/mp-weixin/app.wxss': 'page { background: #f8fafc; font-size: 28rpx; }',
      'dist/build/mp-weixin/common/runtime.js': `
        // UniApp Vue 2 webpack runtime expects global.webpackJsonp
        global.webpackJsonp = global.webpackJsonp || [];
        function dispatchVue2Event(inst, e) {
          const opts = e && e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.eventOpts;
          if (!Array.isArray(opts)) throw new Error('expected dataset.eventOpts to preserve Array, got ' + typeof opts);
          inst._onceFired = inst._onceFired || {};
          for (const entry of opts) {
            const rawEv = entry[0];
            const handlers = entry[1] || [];
            const isOnce = rawEv.startsWith('^');
            const cleanEv = rawEv.replace(/^[~^]+/, '');
            if (cleanEv !== e.type) continue;
            if (isOnce && inst._onceFired[rawEv]) continue;
            if (isOnce) inst._onceFired[rawEv] = true;
            for (const h of handlers) {
              const method = h[0];
              const args = (h[1] || []).map((a) => (a === '$event' ? e : a));
              if (typeof inst[method] === 'function') inst[method](...args);
            }
          }
        }
        global.createUni2Page = function(def) { return Page(def); };
        global.createUni2Component = function(def) { return Component(def); };
        module.exports = { dispatchVue2Event };
      `,
      'dist/build/mp-weixin/app.js': `
        require('./common/runtime.js');
        App({ onLaunch() { this.globalData = { hasWebpackJsonp: Array.isArray(global.webpackJsonp) }; } });
      `,
      'dist/build/mp-weixin/components/u-form/index.json': JSON.stringify({ component: true }),
      'dist/build/mp-weixin/components/u-form/index.wxml': `
        <view class="{{['u-form-box', ['u-form-pad', active ? 'u-form--active' : '']]}}">
          <text class="form-link-count">表单项:{{linkedCount}}</text>
          <slot></slot>
          <button class="btn-submit-form" bindtap="onSubmit">提交表单</button>
        </view>
      `,
      'dist/build/mp-weixin/components/u-form/index.wxss': `.u-form--active { background: rgb(236, 253, 245); }`,
      'dist/build/mp-weixin/components/u-form/index.js': `
        global.createUni2Component({
          behaviors: ['uni://form-field'],
          properties: {
            vueId: { type: String, value: '' },
            active: { type: Boolean, value: false }
          },
          relations: {
            '../u-form-item/index': {
              type: 'child',
              linked() {
                const nodes = this.getRelationNodes('../u-form-item/index');
                this.setData({ linkedCount: nodes.length });
              }
            }
          },
          data: { linkedCount: 0 },
          lifetimes: {
            attached() {
              const linkDetail = { vueId: this.properties.vueId, child: this };
              this.triggerEvent('__l', linkDetail);
              this._linkedParent = linkDetail.parent || null;
            }
          },
          methods: {
            validateAll() {
              return 'VALID:' + this.data.linkedCount + ':' + Boolean(this._linkedParent);
            },
            onSubmit() {
              this.triggerEvent('confirm', { ok: true, items: this.data.linkedCount });
            }
          }
        });
      `,
      'dist/build/mp-weixin/components/u-form-item/index.json': JSON.stringify({ component: true }),
      'dist/build/mp-weixin/components/u-form-item/index.wxml': `<view class="u-form-item"><text>{{label}}</text></view>`,
      'dist/build/mp-weixin/components/u-form-item/index.js': `
        global.createUni2Component({
          behaviors: ['uni://form-field'],
          properties: { label: { type: String, value: '' } },
          relations: {
            '../u-form/index': { type: 'parent' }
          }
        });
      `,
      'dist/build/mp-weixin/pages/index/index.json': JSON.stringify({
        usingComponents: {
          'u-form': '/components/u-form/index',
          'u-form-item': '/components/u-form-item/index'
        }
      }),
      'dist/build/mp-weixin/pages/index/index.wxml': `
        <view class="uni2-page">
          <text class="boot-flag">WEBPACK:{{hasWebpackJsonp}}</text>
          <u-form
            class="{{['vue-ref', 'form-host', active ? 'is-host-on' : '']}}"
            data-ref="mainForm"
            vue-id="f-1"
            active="{{active}}"
            bind:__l="__l"
            bind:confirm="__e"
            data-event-opts="{{[['~confirm',[['onFormConfirm',['$event']]]]]}}"
          >
            <u-form-item label="报销金额" />
            <u-form-item label="费用归属" />
          </u-form>
          <button
            class="btn-once"
            bindtap="__e"
            data-event-opts="{{[['^tap',[['onOnceClick',[]]]],['tap',[['onSelect',['$event','ITEM-9']]]]]}}"
          >触发事件</button>
          <button class="btn-validate" bindtap="runRefValidate">校验Ref</button>
          <text class="out-once">ONCE:{{onceCount}}</text>
          <text class="out-sel">SEL:{{selectedId}}</text>
          <text class="out-ref">REF:{{refMsg}}</text>
          <text class="out-confirm">CONFIRM:{{confirmMsg}}</text>
        </view>
      `,
      'dist/build/mp-weixin/pages/index/index.js': `
        const { dispatchVue2Event } = require('../../common/runtime.js');
        global.createUni2Page({
          data: {
            hasWebpackJsonp: false,
            active: true,
            onceCount: 0,
            selectedId: '',
            refMsg: '',
            confirmMsg: ''
          },
          onLoad() {
            this.setData({ hasWebpackJsonp: Boolean(getApp().globalData.hasWebpackJsonp) });
          },
          __l(e) {
            if (e && e.detail) e.detail.parent = this;
          },
          __e(e) {
            dispatchVue2Event(this, e);
          },
          onOnceClick() {
            this.setData({ onceCount: this.data.onceCount + 1 });
          },
          onSelect(_e, id) {
            this.setData({ selectedId: id });
          },
          runRefValidate() {
            const formComp = this.selectComponent('.vue-ref');
            this.setData({ refMsg: formComp ? formComp.validateAll() : 'REF_NOT_FOUND' });
          },
          onFormConfirm(e) {
            this.setData({ confirmMsg: 'OK:' + (e.detail && e.detail.items) });
          }
        });
      `
    });

    const contract = {
      schemaVersion: 2,
      name: 'uniapp-vue2-idioms',
      requirements: ['AC-UNI2'],
      cases: [
        {
          id: 'TC-UNI2',
          ac: 'AC-UNI2',
          route: '/pages/index/index',
          steps: [
            { op: 'text', expected: 'WEBPACK:true' },
            { op: 'text', expected: '表单项:2' },
            { op: 'text', expected: '报销金额' },
            { op: 'text', expected: '费用归属' },
            // Tap twice: ^tap fires once (ONCE:1), normal tap passes arg ITEM-9
            { op: 'tap', className: 'btn-once' },
            { op: 'tap', className: 'btn-once' },
            { op: 'text', expected: 'ONCE:1' },
            { op: 'text', expected: 'SEL:ITEM-9' },
            // .vue-ref inside dynamic :class array must resolve via selectComponent('.vue-ref') + sync __l parent link
            { op: 'tap', className: 'btn-validate' },
            { op: 'text', expected: 'REF:VALID:2:true' },
            // Child custom triggerEvent('confirm') -> parent bind:confirm="__e" with ~confirm event-opts
            { op: 'tap', text: '提交表单' },
            { op: 'text', expected: 'CONFIRM:OK:2' }
          ]
        }
      ]
    };

    for (const prov of ['headless-logic', 'browser-visual']) {
      const res = await runContract({
        artifact: proj,
        contract,
        outDir: runsDir,
        provider: prov === 'browser-visual' ? createBrowserVisualProvider() : createHeadlessLogicProvider()
      });
      const gate = await evaluateGate(res.dir);
      assert.equal(gate.ok, true, `${prov} failed: ${JSON.stringify(gate.reasons)} ${res.results[0].errorMessage || ''}`);
    }

    // Verify nested :class array applied .u-form--active background in browser-visual
    const bv = createBrowserVisualProvider();
    const sess = await bv.open(proj, contract.cases[0]);
    try {
      const bg = await sess.browserPage.evaluate(() => {
        const el = document.querySelector('.u-form--active');
        return el ? window.getComputedStyle(el).backgroundColor : null;
      });
      assert.equal(bg, 'rgb(236, 253, 245)');
    } finally {
      await sess.close();
      await bv.dispose();
    }
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});
