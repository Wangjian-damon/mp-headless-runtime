import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createMcpToolset } from '../src/mcp/tools.mjs';

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

function parseToolJson(res) {
  const txt = res?.content?.find((c) => c.type === 'text')?.text || '{}';
  return JSON.parse(txt);
}

test('v141-1: wot-design-uni (UniApp Vue 3 compiled custom components, virtualHost, SelectorQuery.in(this) & MCP gate)', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v141-wot-'));
  const artifactDir = path.join(tmp, 'dist-uni');
  const outDir = path.join(tmp, 'gate-out');
  const contractPath = path.join(tmp, 'wot-contract.json');
  const toolset = createMcpToolset();

  try {
    await writeFiles(artifactDir, {
      'app.json': JSON.stringify({
        pages: ['pages/index/index'],
        window: { navigationBarTitleText: 'wot-design-uni E2E' }
      }),
      'app.js': 'App({});',
      'pages/index/index.json': JSON.stringify({
        usingComponents: {
          'wd-tabs': '/uni_modules/wot-design-uni/components/wd-tabs/wd-tabs',
          'wd-cell': '/uni_modules/wot-design-uni/components/wd-cell/wd-cell',
          'wd-button': '/uni_modules/wot-design-uni/components/wd-button/wd-button',
          'wd-popup': '/uni_modules/wot-design-uni/components/wd-popup/wd-popup'
        }
      }),
      'pages/index/index.js': `
        Page({
          data: {
            tabs: ['Overview', 'Specs'],
            activeTab: 0,
            notifyEnabled: false,
            popupVisible: false,
            submitCount: 0
          },
          onTabChange(e) {
            this.setData({ activeTab: Number(e.detail?.index ?? 0) });
          },
          onToggleNotify() {
            this.setData({ notifyEnabled: !this.data.notifyEnabled });
          },
          onOpenPopup() {
            this.setData({ popupVisible: true });
          },
          onClosePopup() {
            this.setData({ popupVisible: false });
          },
          onSubmitTap() {
            this.setData({ submitCount: this.data.submitCount + 1 });
          }
        });
      `,
      'pages/index/index.wxml': `
        <view class="page">
          <wd-tabs items="{{tabs}}" modelValue="{{activeTab}}" custom-class="page-tabs" bind:change="onTabChange" />
          <view class="panel">
            <text class="panel-state">Tab={{activeTab}} Count={{submitCount}}</text>
            <wd-cell title="Delivery Alerts" label="{{notifyEnabled ? 'Enabled' : 'Disabled'}}">
              <button id="wd-notify-toggle" class="mini-toggle" bindtap="onToggleNotify">{{notifyEnabled ? 'ON' : 'OFF'}}</button>
            </wd-cell>
            <view class="actions">
              <wd-button id="wd-open-popup-host" type="plain" customStyle="margin-bottom: 16rpx;" bind:click="onOpenPopup">Open Specs</wd-button>
              <wd-button id="wd-submit-host" type="primary" customClass="cta-pill" bind:click="onSubmitTap">Submit Order</wd-button>
            </view>
          </view>
          <wd-popup modelValue="{{popupVisible}}" bind:close="onClosePopup">
            <view class="popup-inner">
              <text class="popup-copy">Wot Design Popup Ready</text>
              <button id="wd-close-popup" class="popup-close" bindtap="onClosePopup">Close Popup</button>
            </view>
          </wd-popup>
        </view>
      `,
      'pages/index/index.wxss': `
        .page { padding: 24rpx; background: #f5f7fa; min-height: 100vh; }
        .panel { margin-top: 24rpx; background: #ffffff; padding: 24rpx; border-radius: 16rpx; }
        .panel-state { display: block; font-size: 30rpx; color: #1f2329; margin-bottom: 20rpx; }
        .mini-toggle { min-height: 76rpx; min-width: 140rpx; background: #1d4ed8; color: #ffffff; font-size: 28rpx; border-radius: 12rpx; }
        .actions { margin-top: 24rpx; display: flex; flex-direction: column; gap: 16rpx; }
        .popup-inner { padding: 32rpx; background: #ffffff; border-radius: 16rpx; }
        .popup-copy { display: block; font-size: 30rpx; color: #111827; margin-bottom: 20rpx; }
        .popup-close { min-height: 84rpx; background: #111827; color: #ffffff; font-size: 28rpx; }
      `,
      'uni_modules/wot-design-uni/components/wd-tabs/wd-tabs.json': '{"component":true}',
      'uni_modules/wot-design-uni/components/wd-tabs/wd-tabs.js': `
        Component({
          options: { virtualHost: true },
          externalClasses: ['custom-class'],
          properties: {
            items: { type: Array, value: [] },
            modelValue: { type: Number, value: 0 }
          },
          methods: {
            onSelect(e) {
              this.triggerEvent('change', { index: Number(e.currentTarget.dataset.index || 0) });
            }
          }
        });
      `,
      'uni_modules/wot-design-uni/components/wd-tabs/wd-tabs.wxml': `
        <view id="wd-tabs-root" class="wd-tabs custom-class">
          <view wx:for="{{items}}" wx:key="*this" class="wd-tabs__nav-item {{index === modelValue ? 'is-active' : ''}}" data-index="{{index}}" bindtap="onSelect">
            <text>{{item}}</text>
          </view>
        </view>
      `,
      'uni_modules/wot-design-uni/components/wd-tabs/wd-tabs.wxss': `
        .wd-tabs { display: flex; gap: 16rpx; background: #ffffff; padding: 12rpx 20rpx; border-radius: 16rpx; }
        .wd-tabs__nav-item { min-height: 80rpx; padding: 0 24rpx; display: flex; align-items: center; font-size: 28rpx; color: #374151; }
        .wd-tabs__nav-item.is-active { color: #1d4ed8; font-weight: 600; }
      `,
      'uni_modules/wot-design-uni/components/wd-cell/wd-cell.json': '{"component":true}',
      'uni_modules/wot-design-uni/components/wd-cell/wd-cell.js': `
        Component({
          options: { virtualHost: true, multipleSlots: true },
          properties: {
            title: { type: String, value: '' },
            label: { type: String, value: '' }
          }
        });
      `,
      'uni_modules/wot-design-uni/components/wd-cell/wd-cell.wxml': `
        <view class="wd-cell">
          <view class="wd-cell__left">
            <text class="wd-cell__title">{{title}}</text>
            <text class="wd-cell__label">{{label}}</text>
          </view>
          <slot />
        </view>
      `,
      'uni_modules/wot-design-uni/components/wd-cell/wd-cell.wxss': `
        .wd-cell { display: flex; align-items: center; justify-content: space-between; min-height: 96rpx; padding: 16rpx 0; border-bottom: 1rpx solid #e5e7eb; }
        .wd-cell__left { display: flex; flex-direction: column; gap: 6rpx; }
        .wd-cell__title { font-size: 30rpx; color: #111827; }
        .wd-cell__label { font-size: 26rpx; color: #4b5563; }
      `,
      'uni_modules/wot-design-uni/components/wd-button/wd-button.json': '{"component":true,"styleIsolation":"apply-shared"}',
      'uni_modules/wot-design-uni/components/wd-button/wd-button.js': `
        Component({
          options: { virtualHost: true, multipleSlots: true },
          externalClasses: ['custom-class'],
          properties: {
            type: { type: String, value: 'primary' },
            customStyle: { type: String, value: '' }
          },
          data: { measuredWidth: 0 },
          lifetimes: {
            ready() {
              const q = wx.createSelectorQuery().in(this);
              q.select('.wd-button').boundingClientRect((rect) => {
                if (rect) this.setData({ measuredWidth: Math.round(rect.width) });
              }).exec();
            }
          },
          methods: {
            onTap(e) {
              this.triggerEvent('click', e.detail || {});
            }
          }
        });
      `,
      'uni_modules/wot-design-uni/components/wd-button/wd-button.wxml': `
        <button class="wd-button wd-button--{{type}} custom-class" style="{{customStyle}}" bindtap="onTap"><slot /></button>
      `,
      'uni_modules/wot-design-uni/components/wd-button/wd-button.wxss': `
        .wd-button { display: flex; align-items: center; justify-content: center; width: 100%; min-height: 88rpx; border-radius: 16rpx; font-size: 30rpx; }
        .wd-button--primary { background: #1d4ed8; color: #ffffff; }
        .wd-button--plain { background: #eff6ff; color: #1e3a8a; border: 2rpx solid #1d4ed8; }
      `,
      'uni_modules/wot-design-uni/components/wd-popup/wd-popup.json': '{"component":true}',
      'uni_modules/wot-design-uni/components/wd-popup/wd-popup.js': `
        Component({
          options: { virtualHost: true },
          properties: { modelValue: { type: Boolean, value: false } }
        });
      `,
      'uni_modules/wot-design-uni/components/wd-popup/wd-popup.wxml': `
        <view wx:if="{{modelValue}}" class="wd-popup-mask"><view class="wd-popup"><slot /></view></view>
      `,
      'uni_modules/wot-design-uni/components/wd-popup/wd-popup.wxss': `
        .wd-popup-mask { margin-top: 24rpx; padding: 16rpx; background: #e5e7eb; border-radius: 16rpx; }
        .wd-popup { background: #ffffff; border-radius: 16rpx; }
      `
    });

    const inspectRes = parseToolJson(await toolset.callTool('mp_inspect_artifact', { artifact: artifactDir }));
    assert.equal(inspectRes.wxApiGaps.missingCount, 0, `unexpected wx API gaps: ${JSON.stringify(inspectRes.wxApiGaps)}`);
    assert.equal(inspectRes.handoff.handoffRequired.length, 0);

    const launchRes = parseToolJson(
      await toolset.callTool('mp_launch', {
        artifact: artifactDir,
        provider: 'browser-visual',
        device: 'iphone-15-pro'
      })
    );
    assert.ok(launchRes.sessionId);
    assert.match(launchRes.snapshot, /Submit Order/);

    const tapSpecs = parseToolJson(await toolset.callTool('mp_act', { sessionId: launchRes.sessionId, action: 'tap', text: 'Specs' }));
    assert.equal(tapSpecs.ok, true);

    await toolset.callTool('mp_act', { sessionId: launchRes.sessionId, action: 'tap', selector: '#wd-notify-toggle' });
    await toolset.callTool('mp_act', { sessionId: launchRes.sessionId, action: 'tap', text: 'Open Specs' });
    const afterSubmit = parseToolJson(
      await toolset.callTool('mp_act', { sessionId: launchRes.sessionId, action: 'tap', text: 'Submit Order' })
    );
    assert.match(afterSubmit.snapshot, /Wot Design Popup Ready/);

    const state = parseToolJson(await toolset.callTool('mp_inspect_state', { sessionId: launchRes.sessionId }));
    assert.equal(state.pageData.data.activeTab, 1);
    assert.equal(state.pageData.data.notifyEnabled, true);
    assert.equal(state.pageData.data.popupVisible, true);
    assert.equal(state.pageData.data.submitCount, 1);

    const ux = parseToolJson(await toolset.callTool('mp_ux_audit', { sessionId: launchRes.sessionId, minScore: 80, maxErrors: 0 }));
    assert.equal(ux.pass, true, `unexpected UX audit issues: ${JSON.stringify(ux.issues)}`);
    assert.equal(ux.errorCount, 0);

    const shotRes = await toolset.callTool('mp_screenshot', {
      sessionId: launchRes.sessionId,
      layoutCheck: 'noHorizontalOverflow'
    });
    const shotMeta = parseToolJson(shotRes);
    assert.equal(shotMeta.layoutCheck.pass, true);
    assert.ok(shotRes.content.some((c) => c.type === 'image'));

    const exported = parseToolJson(
      await toolset.callTool('mp_export_contract', { sessionId: launchRes.sessionId, outPath: contractPath })
    );
    assert.ok(exported.stepsCount >= 3);

    const gateRes = parseToolJson(
      await toolset.callTool('mp_verify_gate', {
        artifact: artifactDir,
        contractPath,
        provider: 'browser-visual',
        device: 'iphone-15-pro',
        outDir,
        uxAudit: true,
        minUxScore: 80,
        maxUxErrors: 0
      })
    );
    assert.equal(gateRes.ok, true, `gate failed: ${JSON.stringify(gateRes.reasons)}`);
    assert.equal(gateRes.layerVerdict, 'PASS_BROWSER_VISUAL');
  } finally {
    await toolset.closeAll();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v141-2: uview-plus (custom navigationStyle, capsule clearance, wechatChrome DOM geometry exclusion & u-input/u-button)', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v141-uview-'));
  const artifactDir = path.join(tmp, 'dist-uview');
  const toolset = createMcpToolset();

  try {
    await writeFiles(artifactDir, {
      'app.json': JSON.stringify({
        pages: ['pages/form/index'],
        window: { navigationStyle: 'custom', navigationBarTitleText: 'uView Plus' }
      }),
      'app.js': 'App({});',
      'pages/form/index.json': JSON.stringify({
        usingComponents: {
          'u-navbar': '/uni_modules/uview-plus/components/u-navbar/u-navbar',
          'u-input': '/uni_modules/uview-plus/components/u-input/u-input',
          'u-button': '/uni_modules/uview-plus/components/u-button/u-button'
        }
      }),
      'pages/form/index.js': `
        Page({
          data: {
            accountName: '',
            submittedName: '',
            menuRect: null,
            domBridgeCheck: null
          },
          onReady() {
            const menuRect = typeof wx.getMenuButtonBoundingClientRect === 'function'
              ? wx.getMenuButtonBoundingClientRect()
              : null;
            const q = wx.createSelectorQuery();
            q.select('.mp-simulated-capsule').boundingClientRect();
            q.select('.mp-simulated-navbar').boundingClientRect();
            q.select('#u-page-banner').boundingClientRect();
            q.exec((res) => {
              this.setData({
                menuRect,
                domBridgeCheck: {
                  capsuleRect: res?.[0] || null,
                  chromeNavbarRect: res?.[1] || null,
                  bannerRect: res?.[2] || null
                }
              });
            });
          },
          onNameChange(e) {
            this.setData({ accountName: String(e.detail?.value || '') });
          },
          onSubmit() {
            this.setData({ submittedName: this.data.accountName });
          }
        });
      `,
      'pages/form/index.wxml': `
        <view class="u-page">
          <u-navbar title="Order Form" />
          <view id="u-page-banner" class="u-banner">
            <text class="u-banner__text">Safe Top Navbar Active</text>
          </view>
          <view class="u-card">
            <u-input modelValue="{{accountName}}" placeholder="Enter account" bind:change="onNameChange" />
            <u-button text="Submit uView" bind:click="onSubmit" />
            <text wx:if="{{submittedName}}" class="u-result">Saved: {{submittedName}}</text>
          </view>
        </view>
      `,
      'pages/form/index.wxss': `
        .u-page { background: #f3f4f6; min-height: 100vh; }
        .u-banner { margin: 20rpx 24rpx; padding: 24rpx; background: #ffffff; border-radius: 16rpx; }
        .u-banner__text { font-size: 28rpx; color: #1f2937; }
        .u-card { margin: 20rpx 24rpx; padding: 24rpx; background: #ffffff; border-radius: 16rpx; display: flex; flex-direction: column; gap: 20rpx; }
        .u-result { font-size: 28rpx; color: #047857; font-weight: 600; }
      `,
      'uni_modules/uview-plus/components/u-navbar/u-navbar.json': '{"component":true,"styleIsolation":"shared"}',
      'uni_modules/uview-plus/components/u-navbar/u-navbar.js': `
        Component({
          properties: { title: { type: String, value: '' } },
          data: { statusPaddingPx: 44, rightSafePx: 110 },
          lifetimes: {
            attached() {
              const rect = typeof wx.getMenuButtonBoundingClientRect === 'function'
                ? wx.getMenuButtonBoundingClientRect()
                : { top: 48, height: 32, left: 280 };
              const rightSafePx = rect && rect.left ? Math.max(96, 390 - rect.left + 12) : 110;
              this.setData({
                statusPaddingPx: Math.max(40, Number(rect?.top || 44)),
                rightSafePx
              });
            }
          }
        });
      `,
      'uni_modules/uview-plus/components/u-navbar/u-navbar.wxml': `
        <view class="u-navbar" style="padding-top: {{statusPaddingPx}}px; padding-right: {{rightSafePx}}px;">
          <text class="u-navbar__title">{{title}}</text>
        </view>
      `,
      'uni_modules/uview-plus/components/u-navbar/u-navbar.wxss': `
        .u-navbar { background: #ffffff; padding-left: 24rpx; padding-bottom: 18rpx; border-bottom: 1rpx solid #e5e7eb; display: flex; align-items: center; min-height: 88rpx; }
        .u-navbar__title { font-size: 32rpx; font-weight: 600; color: #111827; }
      `,
      'uni_modules/uview-plus/components/u-input/u-input.json': '{"component":true}',
      'uni_modules/uview-plus/components/u-input/u-input.js': `
        Component({
          properties: {
            modelValue: { type: String, value: '' },
            placeholder: { type: String, value: '' }
          },
          methods: {
            onInput(e) {
              this.triggerEvent('change', { value: e.detail?.value ?? '' });
            }
          }
        });
      `,
      'uni_modules/uview-plus/components/u-input/u-input.wxml': `
        <view class="u-input"><input id="u-name-input" class="u-input__field" value="{{modelValue}}" placeholder="{{placeholder}}" bindinput="onInput" /></view>
      `,
      'uni_modules/uview-plus/components/u-input/u-input.wxss': `
        .u-input { border: 2rpx solid #d1d5db; border-radius: 12rpx; padding: 12rpx 20rpx; background: #ffffff; }
        .u-input__field { width: 100%; min-height: 64rpx; font-size: 28rpx; color: #111827; }
      `,
      'uni_modules/uview-plus/components/u-button/u-button.json': '{"component":true}',
      'uni_modules/uview-plus/components/u-button/u-button.js': `
        Component({
          properties: { text: { type: String, value: '' } },
          methods: {
            onClick() { this.triggerEvent('click'); }
          }
        });
      `,
      'uni_modules/uview-plus/components/u-button/u-button.wxml': `
        <button id="u-submit-btn" class="u-button" bindtap="onClick">{{text}}</button>
      `,
      'uni_modules/uview-plus/components/u-button/u-button.wxss': `
        .u-button { width: 100%; min-height: 88rpx; background: #1d4ed8; color: #ffffff; font-size: 30rpx; border-radius: 14rpx; display: flex; align-items: center; justify-content: center; }
      `
    });

    const inspectRes = parseToolJson(await toolset.callTool('mp_inspect_artifact', { artifact: artifactDir }));
    assert.equal(inspectRes.wxApiGaps.missingCount, 0);

    const launchRes = parseToolJson(
      await toolset.callTool('mp_launch', {
        artifact: artifactDir,
        provider: 'browser-visual',
        device: 'iphone-15-pro',
        wechatChrome: true
      })
    );
    assert.ok(launchRes.sessionId);

    const state0 = parseToolJson(await toolset.callTool('mp_inspect_state', { sessionId: launchRes.sessionId }));
    assert.ok(state0.pageData.data.menuRect && state0.pageData.data.menuRect.width > 0);
    assert.equal(state0.pageData.data.domBridgeCheck.capsuleRect, null, 'captureBrowserDomGeometry must exclude .mp-simulated-capsule');
    assert.equal(state0.pageData.data.domBridgeCheck.chromeNavbarRect, null, 'captureBrowserDomGeometry must exclude .mp-simulated-navbar');
    assert.ok(state0.pageData.data.domBridgeCheck.bannerRect && state0.pageData.data.domBridgeCheck.bannerRect.height > 0);

    const inputRes = await toolset.callTool('mp_act', {
      sessionId: launchRes.sessionId,
      action: 'input',
      id: 'u-name-input',
      value: 'Alice'
    });
    assert.notEqual(inputRes.isError, true, `mp_act input failed: ${JSON.stringify(inputRes)}`);
    assert.equal(parseToolJson(inputRes).ok, true);
    const afterSubmit = parseToolJson(
      await toolset.callTool('mp_act', {
        sessionId: launchRes.sessionId,
        action: 'tap',
        text: 'Submit uView'
      })
    );
    assert.match(afterSubmit.snapshot, /Saved: Alice/);

    const ux = parseToolJson(await toolset.callTool('mp_ux_audit', { sessionId: launchRes.sessionId, minScore: 80, maxErrors: 0 }));
    assert.equal(ux.pass, true, `unexpected UX audit failure: ${JSON.stringify(ux.issues)}`);
    assert.equal(ux.issues.some((i) => i.rule === 'capsule-overlap'), false);

    const shotRes = await toolset.callTool('mp_screenshot', {
      sessionId: launchRes.sessionId,
      includeWeChatChrome: true,
      layoutCheck: 'noHorizontalOverflow'
    });
    assert.equal(parseToolJson(shotRes).layoutCheck.pass, true);
    assert.ok(shotRes.content.some((c) => c.type === 'image'));
  } finally {
    await toolset.closeAll();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v141-3: nutui-taro (Taro 4 React-compiled CSS variables, nut-tabs/nut-cell/nut-popup/nut-button & MCP gate)', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v141-nutui-'));
  const artifactDir = path.join(tmp, 'dist-taro');
  const outDir = path.join(tmp, 'gate-out');
  const contractPath = path.join(tmp, 'nutui-contract.json');
  const toolset = createMcpToolset();

  try {
    await writeFiles(artifactDir, {
      'app.json': JSON.stringify({
        pages: ['pages/cart/index'],
        window: { navigationBarTitleText: 'NutUI Taro E2E' }
      }),
      'app.js': 'App({});',
      'app.wxss': 'page { --nutui-brand-color: #c81e1e; --nutui-brand-text: #ffffff; }',
      'pages/cart/index.json': JSON.stringify({
        usingComponents: {
          'nut-tabs': '/components/nut-tabs/index',
          'nut-cell': '/components/nut-cell/index',
          'nut-popup': '/components/nut-popup/index',
          'nut-button': '/components/nut-button/index'
        }
      }),
      'pages/cart/index.js': `
        Page({
          data: {
            tab: 'Cart',
            couponOpen: false,
            checkoutCount: 0
          },
          onTabTap(e) {
            this.setData({ tab: e.detail?.name || 'Cart' });
          },
          onOpenCoupon() {
            this.setData({ couponOpen: true });
          },
          onCheckout() {
            this.setData({ checkoutCount: this.data.checkoutCount + 1 });
          }
        });
      `,
      'pages/cart/index.wxml': `
        <view class="taro-cart">
          <nut-tabs active="{{tab}}" items="{{['Cart', 'Coupons']}}" bind:change="onTabTap" />
          <nut-cell title="Subtotal" subTitle="2 items ready" />
          <view class="taro-actions">
            <nut-button id="nut-coupon-btn" type="default" bind:click="onOpenCoupon">Apply Coupon</nut-button>
            <nut-button id="nut-checkout-btn" type="primary" bind:click="onCheckout">Checkout Now</nut-button>
          </view>
          <nut-popup show="{{couponOpen}}">
            <text class="coupon-msg">VIP-20 Applied</text>
          </nut-popup>
        </view>
      `,
      'pages/cart/index.wxss': `
        .taro-cart { padding: 24rpx; background: #f8fafc; min-height: 100vh; }
        .taro-actions { margin-top: 24rpx; display: flex; flex-direction: column; gap: 16rpx; }
        .coupon-msg { font-size: 28rpx; color: #111827; padding: 24rpx; display: block; }
      `,
      'components/nut-tabs/index.json': '{"component":true}',
      'components/nut-tabs/index.js': `
        Component({
          options: { virtualHost: true },
          properties: {
            items: { type: Array, value: [] },
            active: { type: String, value: '' }
          },
          methods: {
            onSelect(e) {
              this.triggerEvent('change', { name: e.currentTarget.dataset.name });
            }
          }
        });
      `,
      'components/nut-tabs/index.wxml': `
        <view class="nut-tabs">
          <view wx:for="{{items}}" wx:key="*this" class="nut-tabs__item {{item === active ? 'is-active' : ''}}" data-name="{{item}}" bindtap="onSelect">
            <text>{{item}}</text>
          </view>
        </view>
      `,
      'components/nut-tabs/index.wxss': `
        .nut-tabs { display: flex; gap: 16rpx; background: #ffffff; padding: 12rpx 20rpx; border-radius: 14rpx; margin-bottom: 20rpx; }
        .nut-tabs__item { min-height: 76rpx; padding: 0 24rpx; display: flex; align-items: center; font-size: 28rpx; color: #374151; }
        .nut-tabs__item.is-active { color: var(--nutui-brand-color); font-weight: 600; }
      `,
      'components/nut-cell/index.json': '{"component":true}',
      'components/nut-cell/index.js': `
        Component({
          options: { virtualHost: true },
          properties: { title: String, subTitle: String }
        });
      `,
      'components/nut-cell/index.wxml': `
        <view class="nut-cell"><text class="nut-cell__title">{{title}}</text><text class="nut-cell__sub">{{subTitle}}</text></view>
      `,
      'components/nut-cell/index.wxss': `
        .nut-cell { display: flex; justify-content: space-between; align-items: center; background: #ffffff; padding: 24rpx; border-radius: 14rpx; min-height: 88rpx; }
        .nut-cell__title { font-size: 30rpx; color: #111827; }
        .nut-cell__sub { font-size: 26rpx; color: #4b5563; }
      `,
      'components/nut-button/index.json': '{"component":true}',
      'components/nut-button/index.js': `
        Component({
          options: { virtualHost: true, multipleSlots: true },
          properties: { type: { type: String, value: 'primary' } },
          methods: { onTap() { this.triggerEvent('click'); } }
        });
      `,
      'components/nut-button/index.wxml': `
        <button class="nut-button nut-button--{{type}}" bindtap="onTap"><slot /></button>
      `,
      'components/nut-button/index.wxss': `
        .nut-button { width: 100%; min-height: 88rpx; border-radius: 999rpx; font-size: 30rpx; display: flex; align-items: center; justify-content: center; }
        .nut-button--primary { background: var(--nutui-brand-color); color: var(--nutui-brand-text); }
        .nut-button--default { background: #ffffff; color: #111827; border: 2rpx solid #d1d5db; }
      `,
      'components/nut-popup/index.json': '{"component":true}',
      'components/nut-popup/index.js': `
        Component({
          options: { virtualHost: true },
          properties: { show: { type: Boolean, value: false } }
        });
      `,
      'components/nut-popup/index.wxml': `
        <view wx:if="{{show}}" class="nut-popup"><slot /></view>
      `,
      'components/nut-popup/index.wxss': `
        .nut-popup { margin-top: 20rpx; background: #ffffff; border-radius: 16rpx; border: 2rpx solid #e5e7eb; }
      `
    });

    const inspectRes = parseToolJson(await toolset.callTool('mp_inspect_artifact', { artifact: artifactDir }));
    assert.equal(inspectRes.wxApiGaps.missingCount, 0);

    const launchRes = parseToolJson(
      await toolset.callTool('mp_launch', {
        artifact: artifactDir,
        provider: 'browser-visual',
        device: 'iphone-15-pro'
      })
    );
    await toolset.callTool('mp_act', { sessionId: launchRes.sessionId, action: 'tap', text: 'Coupons' });
    const afterCoupon = parseToolJson(
      await toolset.callTool('mp_act', { sessionId: launchRes.sessionId, action: 'tap', text: 'Apply Coupon' })
    );
    assert.match(afterCoupon.snapshot, /VIP-20 Applied/);
    await toolset.callTool('mp_act', { sessionId: launchRes.sessionId, action: 'tap', text: 'Checkout Now' });

    const state = parseToolJson(await toolset.callTool('mp_inspect_state', { sessionId: launchRes.sessionId }));
    assert.equal(state.pageData.data.tab, 'Coupons');
    assert.equal(state.pageData.data.couponOpen, true);
    assert.equal(state.pageData.data.checkoutCount, 1);

    const ux = parseToolJson(await toolset.callTool('mp_ux_audit', { sessionId: launchRes.sessionId, minScore: 80, maxErrors: 0 }));
    assert.equal(ux.pass, true);

    await toolset.callTool('mp_export_contract', { sessionId: launchRes.sessionId, outPath: contractPath });
    const gateRes = parseToolJson(
      await toolset.callTool('mp_verify_gate', {
        artifact: artifactDir,
        contractPath,
        provider: 'browser-visual',
        device: 'iphone-15-pro',
        outDir,
        uxAudit: true,
        minUxScore: 80,
        maxUxErrors: 0
      })
    );
    assert.equal(gateRes.ok, true);
    assert.equal(gateRes.layerVerdict, 'PASS_BROWSER_VISUAL');
  } finally {
    await toolset.closeAll();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v141-4: MCP mp_reload buildCommand/runBuild rejects shell metacharacters, preserves session on BUILD_FAILED/TIMEOUT, and rebuilds cleanly', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v141-build-'));
  const distDir = path.join(tmp, 'dist');
  const srcDir = path.join(tmp, 'src');
  const scriptPath = path.join(tmp, 'mock-build.mjs');
  const toolset = createMcpToolset();

  async function runLocalBuildScript(labelText) {
    await writeFiles(distDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/index.js': `Page({ data: { banner: ${JSON.stringify(labelText)} } });`,
      'pages/index/index.wxml': '<view class="wrap"><text class="banner">{{banner}}</text></view>',
      'pages/index/index.wxss': '.wrap { padding: 24rpx; } .banner { font-size: 32rpx; color: #111827; }'
    });
  }

  try {
    await writeFiles(srcDir, { 'label.txt': 'Build v1' });
    await fs.writeFile(
      scriptPath,
      `import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const failFlag = path.join(root, 'src', 'fail.flag');
const slowFlag = path.join(root, 'src', 'slow.flag');
const labelFile = path.join(root, 'src', 'label.txt');
const distDir = path.join(root, 'dist');

if (fs.existsSync(failFlag)) {
  console.error('Compile failed with Authorization: Bearer super_secret_token_v141');
  process.exit(2);
}

if (fs.existsSync(slowFlag)) {
  setTimeout(() => process.exit(0), 5000);
} else {
  const label = fs.readFileSync(labelFile, 'utf8').trim();
  const pageDir = path.join(distDir, 'pages', 'index');
  fs.mkdirSync(pageDir, { recursive: true });
  fs.writeFileSync(path.join(pageDir, 'index.js'), 'Page({ data: { banner: ' + JSON.stringify(label) + ' } });', 'utf8');
  console.log('Rebuilt banner:', label);
}
`,
      'utf8'
    );
    await runLocalBuildScript('Build v1');

    // 1) Unsafe buildCommand on mp_launch must reject upfront
    const badLaunchRes = await toolset.callTool('mp_launch', {
      artifact: distDir,
      provider: 'browser-visual',
      buildCommand: 'node mock-build.mjs && rm -rf /'
    });
    assert.equal(badLaunchRes.isError, true);
    assert.equal(parseToolJson(badLaunchRes).code, 'UNSAFE_BUILD_COMMAND');

    // 2) Valid launch with safe buildCommand
    const launchRes = parseToolJson(
      await toolset.callTool('mp_launch', {
        artifact: distDir,
        provider: 'browser-visual',
        buildCommand: 'node mock-build.mjs',
        buildCwd: tmp,
        storage: { draftCartId: 'persist-123' },
        mocks: [{ url: 'https://api.example.com/status', response: { data: { status: 'ok' }, statusCode: 200 } }]
      })
    );
    assert.ok(launchRes.sessionId);
    assert.equal(launchRes.buildCommand, 'node mock-build.mjs');
    assert.match(launchRes.snapshot, /Build v1/);

    // 3) Failing build must NOT close active session and must redact secrets from stderrTail
    await fs.writeFile(path.join(srcDir, 'fail.flag'), '1', 'utf8');
    const failedReloadRaw = await toolset.callTool('mp_reload', {
      sessionId: launchRes.sessionId,
      runBuild: true
    });
    assert.equal(failedReloadRaw.isError, true);
    const failedReload = parseToolJson(failedReloadRaw);
    assert.equal(failedReload.error, 'BUILD_FAILED');
    assert.equal(failedReload.sessionPreserved, true);
    assert.equal(failedReload.build.exitCode, 2);
    assert.doesNotMatch(failedReload.build.stderrTail, /super_secret_token_v141/);

    // Live session remains healthy after failed build
    const stateAfterFail = parseToolJson(await toolset.callTool('mp_inspect_state', { sessionId: launchRes.sessionId }));
    assert.equal(stateAfterFail.storage.draftCartId, 'persist-123');
    assert.equal(stateAfterFail.pageData.data.banner, 'Build v1');

    // 4) Unsafe buildCommand override on mp_reload rejects & preserves live session
    const unsafeReloadRaw = await toolset.callTool('mp_reload', {
      sessionId: launchRes.sessionId,
      buildCommand: 'node mock-build.mjs; echo pwned'
    });
    assert.equal(unsafeReloadRaw.isError, true);
    assert.equal(parseToolJson(unsafeReloadRaw).code, 'UNSAFE_BUILD_COMMAND');

    // 5) Build timeout rejects with BUILD_TIMEOUT & preserves session
    await fs.rm(path.join(srcDir, 'fail.flag'), { force: true });
    await fs.writeFile(path.join(srcDir, 'slow.flag'), '1', 'utf8');
    const timeoutReloadRaw = await toolset.callTool('mp_reload', {
      sessionId: launchRes.sessionId,
      runBuild: true,
      buildTimeoutMs: 150
    });
    assert.equal(timeoutReloadRaw.isError, true);
    const timeoutReload = parseToolJson(timeoutReloadRaw);
    assert.equal(timeoutReload.error, 'BUILD_TIMEOUT');
    assert.equal(timeoutReload.build.timedOut, true);
    assert.equal(timeoutReload.sessionPreserved, true);

    // 6) Successful rebuild updates compiled output, invalidates fingerprint, and returns snapshotDiff
    await fs.rm(path.join(srcDir, 'slow.flag'), { force: true });
    await fs.writeFile(path.join(srcDir, 'label.txt'), 'Build v2', 'utf8');
    // Ensure mtime advances reliably across fast filesystems before running build
    await new Promise((r) => setTimeout(r, 30));
    const okReload = parseToolJson(
      await toolset.callTool('mp_reload', {
        sessionId: launchRes.sessionId,
        runBuild: true,
        snapshotMode: 'diff'
      })
    );
    assert.equal(okReload.ok, true);
    assert.equal(okReload.build.ok, true);
    assert.equal(okReload.build.exitCode, 0);
    assert.equal(okReload.artifactChanged, true);
    assert.match(okReload.build.stdoutTail, /Rebuilt banner: Build v2/);
    assert.match(okReload.snapshotDiff.diffText, /Build v2/);

    const stateAfterOk = parseToolJson(await toolset.callTool('mp_inspect_state', { sessionId: launchRes.sessionId }));
    assert.equal(stateAfterOk.storage.draftCartId, 'persist-123');
    assert.equal(stateAfterOk.pageData.data.banner, 'Build v2');
  } finally {
    await toolset.closeAll();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
