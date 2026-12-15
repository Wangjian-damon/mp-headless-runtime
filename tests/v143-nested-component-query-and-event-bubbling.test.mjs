import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';
import { createMcpToolset } from '../src/mcp/tools.mjs';

async function writeTree(rootDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(rootDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

async function createRecursiveParserFixture() {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v143-parser-'));
  await writeTree(rootDir, {
    'app.json': JSON.stringify({
      pages: ['packageAllowance/pages/allowance/applyAllowance']
    }),
    'app.js': 'App({});\n',
    'base.wxml': `
<template name="taro_tmpl">
  <block wx:for="{{root.cn}}" wx:key="sid">
    <template is="tmpl_0_parser" data="{{i:item}}" />
  </block>
</template>
<template name="tmpl_0_parser">
  <parser id="{{i.id}}" data-sid="{{i.sid}}" bindcustomtap="eh" bindcustom-tap="onHyphenTap" id="{{i.uid||i.sid}}" />
</template>
`,
    'packageAllowance/pages/allowance/applyAllowance.json': JSON.stringify({
      usingComponents: {
        parser: '/components/parser/parser'
      }
    }),
    'packageAllowance/pages/allowance/applyAllowance.wxml': `
<import src="../../../base.wxml" />
<template is="taro_tmpl" data="{{root:root}}" />
`,
    'packageAllowance/pages/allowance/applyAllowance.wxss': `
page { background: #f8fafc; font-size: 28rpx; }
`,
    'packageAllowance/pages/allowance/applyAllowance.js': `
Page({
  data: {
    root: {
      cn: [{ nn: 'parser', sid: '_n_parser', uid: 'parser' }]
    },
    selectedAccount: '',
    selectedDate: '',
    customTapEvents: [],
    hyphenTapEvents: []
  },
  onReady() {
    const p = this.selectComponent('#parser');
    if (p) {
      p.init([
        {
          type: 'section',
          title: '消费信息填写',
          children: [
            {
              type: 'group',
              children: [
                {
                  type: 'custom-select',
                  sourcePath: 'account',
                  placeholder: '请选择消费账户'
                },
                {
                  type: 'date-picker',
                  sourcePath: 'consumeDate',
                  placeholder: '请选择消费日期'
                }
              ]
            }
          ]
        }
      ]);
    }
  },
  eh(e) {
    const next = [...this.data.customTapEvents, {
      type: e.type,
      detail: e.detail,
      id: e.currentTarget && e.currentTarget.id,
      sid: e.currentTarget && e.currentTarget.dataset && e.currentTarget.dataset.sid,
      hasTimeStamp: typeof e.timeStamp === 'number' && e.timeStamp > 0
    }];
    this.setData({ customTapEvents: next });
    if (e.detail && e.detail.sourcePath === 'account') {
      const p = this.selectComponent('#parser');
      if (p) p.openSelectBySourcePath('account');
    }
  },
  onHyphenTap(e) {
    this.setData({
      hyphenTapEvents: [...this.data.hyphenTapEvents, e.detail]
    });
  }
});
`,
    'components/parser/parser.json': JSON.stringify({
      component: true,
      usingComponents: {
        trees: '../trees/trees'
      }
    }),
    'components/parser/parser.wxml': `
<view id="parser_container" class="parser-container" mark:parserMark="root-parser">
  <trees id="root_trees" nodes="{{nodes}}" />
</view>
`,
    'components/parser/parser.wxss': `
.parser-container { padding: 24rpx; }
`,
    'components/parser/parser.js': `
Component({
  data: {
    nodes: [],
    ownerRoute: ''
  },
  attached() {
    const owner = this.selectOwnerComponent();
    this.setData({ ownerRoute: owner && owner.route ? owner.route : '' });
  },
  methods: {
    init(nodes) {
      this.setData({ nodes });
    },
    openSelectBySourcePath(sourcePath) {
      const allTrees = this.selectAllComponents('trees');
      for (let i = 0; i < allTrees.length; i++) {
        const selects = allTrees[i].selectAllComponents('custom-select');
        for (let j = 0; j < selects.length; j++) {
          if (selects[j].properties.sourcePath === sourcePath) {
            selects[j].openModal();
          }
        }
      }
    }
  }
});
`,
    'components/trees/trees.json': JSON.stringify({
      component: true,
      usingComponents: {
        trees: './trees',
        'custom-select': '../custom-select/index'
      }
    }),
    // Uses intentionally empty wx:key field to produce :key-:duplicate-1 paths like real parser artifacts,
    // and nests multiple <view> layers between catchtap="nodeTap" and the placeholder leaf.
    'components/trees/trees.wxml': `
<block wx:for="{{nodes}}" wx:key="missingKey">
  <view wx:if="{{item.type == 'section'}}" class="sec-box">
    <view class="sec-title">{{item.title}}</view>
    <trees nodes="{{item.children}}" />
  </view>
  <view wx:elif="{{item.type == 'group'}}" class="grp-box">
    <trees nodes="{{item.children}}" />
  </view>
  <view wx:elif="{{item.type == 'custom-select'}}" class="node-tap-host" catchtap="nodeTap" data-source-path="{{item.sourcePath}}" mark:treeMark="from-tree">
    <view class="lvl-1"><view class="lvl-2"><view class="lvl-3"><view class="lvl-4"><view class="lvl-5">
      <custom-select source-path="{{item.sourcePath}}" placeholder="{{item.placeholder}}" />
    </view></view></view></view></view>
  </view>
  <view wx:else class="picker-wrap">
    <picker mode="date" value="{{dateVal}}" bindchange="onDateChange">
      <view class="picker-label">{{dateVal || item.placeholder}}</view>
    </picker>
  </view>
</block>
`,
    'components/trees/trees.wxss': `
.sec-title { font-weight: 600; margin-bottom: 16rpx; }
.node-tap-host { padding: 16rpx 0; }
.picker-label { padding: 16rpx 0; color: #334155; }
`,
    'components/trees/trees.js': `
Component({
  properties: {
    nodes: { type: Array, value: [] }
  },
  data: {
    dateVal: '',
    lastTapMark: null
  },
  methods: {
    nodeTap(e) {
      this.setData({ lastTapMark: e.mark || null });
      // Emit camelCase customTap (testing case-insensitive matching against Taro's bindcustomtap="eh")
      // AND hyphenated custom-tap (testing bindcustom-tap without colon)
      this.triggerEvent('customTap', {
        sourcePath: e.currentTarget.dataset.sourcePath,
        mark: e.mark || null
      }, { bubbles: true, composed: true });
      this.triggerEvent('custom-tap', {
        sourcePath: e.currentTarget.dataset.sourcePath
      }, { bubbles: true, composed: true });
    },
    onDateChange(e) {
      this.setData({ dateVal: e.detail.value });
    }
  }
});
`,
    'components/custom-select/index.json': JSON.stringify({
      component: true,
      usingComponents: {
        'custom-action-sheet-modal': '../custom-action-sheet-modal/index'
      }
    }),
    // Includes a dynamic catchtap="{{disabled ? 'noop' : ''}}" that resolves to "" when not disabled
    // (must NOT swallow bubbling!) and a hidden action-sheet-modal with catchtap="closeModal".
    'components/custom-select/index.wxml': `
<view class="cs-root" mark:leafMark="from-select">
  <view class="cs-shell" catchtap="{{disabled ? 'noop' : ''}}">
    <view class="cs-row">
      <view id="accountPlaceholder" class="cs-placeholder">{{selected || placeholder}}</view>
    </view>
  </view>
  <custom-action-sheet-modal hidden="{{hideFlag}}" bindclose="onCloseModal" />
</view>
`,
    'components/custom-select/index.wxss': `
.cs-root { padding: 12rpx 0; }
.cs-placeholder { display: inline-block; padding: 8rpx 12rpx; color: #0f172a; }
`,
    'components/custom-select/index.js': `
Component({
  properties: {
    sourcePath: { type: String, value: '' },
    placeholder: { type: String, value: '' },
    disabled: { type: Boolean, value: false }
  },
  data: {
    hideFlag: true,
    selected: '',
    closeCalls: 0
  },
  methods: {
    noop() {},
    openModal() {
      this.setData({ hideFlag: false });
    },
    onCloseModal() {
      this.setData({ hideFlag: true, closeCalls: this.data.closeCalls + 1 });
    }
  }
});
`,
    'components/custom-action-sheet-modal/index.json': JSON.stringify({ component: true }),
    'components/custom-action-sheet-modal/index.wxml': `
<view class="modal-root">
  <view class="mask" catchtap="closeModal"></view>
  <view class="sheet">
    <view class="sheet-item">招商银行 尾号 8888</view>
  </view>
</view>
`,
    'components/custom-action-sheet-modal/index.wxss': `
.mask { position: fixed; left: 0; top: 0; right: 0; bottom: 0; background: rgba(0, 0, 0, 0.4); }
.sheet { position: fixed; left: 0; right: 0; bottom: 0; background: #ffffff; padding: 32rpx; z-index: 10; }
`,
    'components/custom-action-sheet-modal/index.js': `
Component({
  methods: {
    closeModal() {
      this.triggerEvent('close', {});
    }
  }
});
`
  });
  return rootDir;
}

test('v1.4.3-1: query() ancestor-scope prefix matching finds nested parser/trees/picker nodes without leaking sibling scopes', async () => {
  const rootDir = await createRecursiveParserFixture();
  const provider = createHeadlessLogicProvider();
  try {
    const sess = await provider.open(rootDir, {
      id: 'TC-SCOPE-QUERY',
      ac: 'AC-1',
      route: '/packageAllowance/pages/allowance/applyAllowance',
      bootMode: 'direct'
    });
    try {
      // 1. Nested component nodes are now locatable via CSS selectors from page root
      assert.equal(await sess.countElements({ selector: '#parser_container' }), 1, '#parser_container inside parser must match');
      assert.equal(await sess.countElements({ selector: 'picker' }), 1, 'selector="picker" inside nested trees must match');

      const ph = await sess.resolveTarget({ text: '请选择消费账户' });
      assert.ok(ph.nodeId.includes('/trees/'), 'placeholder nodeId should live inside nested trees');
      assert.ok(ph.nodeId.includes(':key-'), 'placeholder nodeId should contain loop key path');

      // 2. [data-sim-node="..."] selector must locate nested component node
      assert.equal(
        await sess.countElements({ selector: `[data-sim-node="${ph.nodeId}"]` }),
        1,
        '[data-sim-node="..."] must match nested component node without timing out'
      );

      // 3. action: change via selector="picker" must work inside nested trees
      await sess.change({ selector: 'picker', value: '2026-12-15' });
      assert.equal(await sess.hasText('2026-12-15'), true, 'picker change via selector="picker" must update rendered value');

      // 4. Component-scoped queries must remain isolated to that component and its descendants
      const pageHandle = await sess.handle.currentPage();
      const parserHandle = await pageHandle.$('[data-sim-component="parser"]');
      assert.ok(parserHandle, 'parser host must be found');
      assert.equal((await parserHandle.$$('#parser_container')).length, 1);
      assert.equal((await parserHandle.$$('#accountPlaceholder')).length, 1);

      const pickerHandles = await pageHandle.$$('picker');
      assert.equal(pickerHandles.length, 1);
      // Querying inside picker subtree must NOT match sibling custom-select's #accountPlaceholder
      assert.equal((await pickerHandles[0].$$('#accountPlaceholder')).length, 0);

      // 5. Direct-child "component" selector must still return direct child components (no exponential BFS blowup)
      const directComps = await pageHandle.$$('component');
      assert.equal(directComps.length, 1, 'page.$$("component") must return only direct child component (parser)');
    } finally {
      await sess.close();
    }
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('v1.4.3-2: cross-component tap bubbling reaches catchtap="nodeTap" -> customtap -> bindcustomtap="eh" and opens modal', async () => {
  const rootDir = await createRecursiveParserFixture();
  const provider = createHeadlessLogicProvider();
  try {
    const sess = await provider.open(rootDir, {
      id: 'TC-CROSS-BUBBLE',
      ac: 'AC-2',
      route: '/packageAllowance/pages/allowance/applyAllowance',
      bootMode: 'direct'
    });
    try {
      const ph = await sess.resolveTarget({ text: '请选择消费账户' });
      // Tap placeholder via [data-sim-node="..."] selector; must traverse empty dynamic catchtap="" in custom-select,
      // bubble 10+ levels up to trees' catchtap="nodeTap", collect mark:* attributes, triggerEvent('customTap')
      // matching Taro's lowercase bindcustomtap="eh", and flip custom-select's hideFlag to false!
      await sess.tap({ selector: `[data-sim-node="${ph.nodeId}"]` });

      const pageSnap = await sess.pageDataSnapshot();
      assert.equal(pageSnap.data.customTapEvents.length, 1, 'bindcustomtap="eh" must receive composed customTap event');
      assert.equal(pageSnap.data.customTapEvents[0].detail.sourcePath, 'account');
      assert.equal(pageSnap.data.customTapEvents[0].id, 'parser');
      assert.equal(pageSnap.data.customTapEvents[0].sid, '_n_parser');
      assert.equal(pageSnap.data.customTapEvents[0].hasTimeStamp, true);
      assert.deepEqual(pageSnap.data.customTapEvents[0].detail.mark, {
        parserMark: 'root-parser',
        treeMark: 'from-tree',
        leafMark: 'from-select'
      });

      assert.equal(pageSnap.data.hyphenTapEvents.length, 1, 'bindcustom-tap (hyphen without colon) must also receive event');
      assert.equal(pageSnap.data.hyphenTapEvents[0].sourcePath, 'account');

      // Verify custom-select modal opened (hideFlag === false)
      const parserInst = sess.session.getCurrentPages().at(-1).selectComponent('#parser');
      assert.equal(parserInst.data.ownerRoute, 'packageAllowance/pages/allowance/applyAllowance', 'selectOwnerComponent() on page-owned component must return owning Page');
      const allTrees = parserInst.selectAllComponents('trees');
      const selects = allTrees.flatMap((t) => t.selectAllComponents('custom-select'));
      assert.equal(selects.length, 1);
      assert.equal(selects[0].data.hideFlag, false, 'custom-select hideFlag must flip to false after tap');
      assert.equal(selects[0].data.closeCalls, 0, 'hidden modal closeModal must NOT be fired');
    } finally {
      await sess.close();
    }
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('v1.4.3-3: resolveCustomComponentTapTarget skips hidden modal catchtap when tapping component host', async () => {
  const rootDir = await createRecursiveParserFixture();
  const provider = createHeadlessLogicProvider();
  try {
    const sess = await provider.open(rootDir, {
      id: 'TC-HIDDEN-HOST-TAP',
      ac: 'AC-3',
      route: '/packageAllowance/pages/allowance/applyAllowance',
      bootMode: 'direct'
    });
    try {
      // Tap custom-select component host directly: must NOT delegate into hidden custom-action-sheet-modal's catchtap="closeModal"
      await sess.tap({ selector: '[data-sim-component="custom-select"]' });

      const parserInst = sess.session.getCurrentPages().at(-1).selectComponent('#parser');
      const selects = parserInst.selectAllComponents('trees').flatMap((t) => t.selectAllComponents('custom-select'));
      assert.equal(selects[0].data.closeCalls, 0, 'tapping custom-select host must not trigger hidden modal closeModal');
      assert.equal(selects[0].data.hideFlag, false, 'tap on custom-select host must still bubble up to trees nodeTap and open modal');
    } finally {
      await sess.close();
    }
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('v1.4.3-4: mut-bind:tap, capture-bind/capture-catch, and missing-method catchtap="true" follow WeChat event semantics', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v143-events-'));
  try {
    await writeTree(rootDir, {
      'app.json': JSON.stringify({ pages: ['pages/ev/index'] }),
      'app.js': 'App({});\n',
      'pages/ev/index.json': JSON.stringify({}),
      'pages/ev/index.wxml': `
<view id="outerMut" mut-bind:tap="onOuterMut" capture-bind:tap="onOuterCapture">
  <view id="innerMut" mut-bind:tap="onInnerMut" bindtap="onInnerBind">
    <text id="leafMut">MutTap</text>
  </view>
</view>
<view id="captureStopOuter" capture-catch:tap="onCaptureCatch">
  <view id="captureStopInner" bindtap="onBlockedInner">
    <text id="leafCap">CapTap</text>
  </view>
</view>
<view id="parentAfterTrue" bindtap="onParentAfterTrue">
  <view id="stopWithTrue" catchtap="true">
    <text id="leafTrue">StopTrue</text>
  </view>
</view>
`,
      'pages/ev/index.js': `
Page({
  data: { log: [] },
  push(name) { this.setData({ log: [...this.data.log, name] }); },
  onOuterCapture() { this.push('outerCapture'); },
  onOuterMut() { this.push('outerMut'); },
  onInnerMut() { this.push('innerMut'); },
  onInnerBind() { this.push('innerBind'); },
  onCaptureCatch() { this.push('captureCatch'); },
  onBlockedInner() { this.push('blockedInner'); },
  onParentAfterTrue() { this.push('parentAfterTrue'); }
});
`
    });
    const provider = createHeadlessLogicProvider();
    const sess = await provider.open(rootDir, { id: 'TC-EV', ac: 'AC-4', route: '/pages/ev/index', bootMode: 'direct' });
    try {
      await sess.tap({ id: 'leafMut' });
      let log = (await sess.pageDataSnapshot()).data.log;
      assert.deepEqual(log, ['outerCapture', 'innerMut', 'innerBind'], 'capture-bind runs first; mut-bind fires once (innerMut) and suppresses outerMut while allowing innerBind');

      await sess.tap({ id: 'leafCap' });
      log = (await sess.pageDataSnapshot()).data.log;
      assert.deepEqual(log.slice(3), ['captureCatch'], 'capture-catch must stop descent and bubble');

      await sess.tap({ id: 'leafTrue' });
      log = (await sess.pageDataSnapshot()).data.log;
      assert.deepEqual(log.slice(4), [], 'catchtap="true" (missing method idiom) must stop propagation without throwing TypeError');
    } finally {
      await sess.close();
    }
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('v1.4.3-4b: slotted component triggerEvent({ bubbles: true, composed: false }) skips wrapper shadow tree and reaches declaring scope without crossing out', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v143-slot-bubble-'));
  try {
    await writeTree(rootDir, {
      'app.json': JSON.stringify({ pages: ['pages/slot/index'] }),
      'app.js': 'App({});\n',
      'pages/slot/index.json': JSON.stringify({
        usingComponents: {
          owner: '/components/owner/index'
        }
      }),
      'pages/slot/index.wxml': '<view bindping="onPagePing"><owner /></view>',
      'pages/slot/index.js': `
Page({
  data: { pagePings: 0 },
  onPagePing() { this.setData({ pagePings: this.data.pagePings + 1 }); }
});
`,
      'components/owner/index.json': JSON.stringify({
        component: true,
        usingComponents: {
          wrapper: '../wrapper/index',
          child: '../child/index'
        }
      }),
      'components/owner/index.wxml': '<view bindping="onOwnerPing"><wrapper><child /></wrapper></view>',
      'components/owner/index.js': `
Component({
  data: { ownerPings: 0 },
  methods: {
    onOwnerPing() { this.setData({ ownerPings: this.data.ownerPings + 1 }); }
  }
});
`,
      'components/wrapper/index.json': JSON.stringify({ component: true }),
      'components/wrapper/index.wxml': '<view bindping="onWrapperPing"><slot /></view>',
      'components/wrapper/index.js': `
Component({
  data: { wrapperPings: 0 },
  methods: {
    onWrapperPing() { this.setData({ wrapperPings: this.data.wrapperPings + 1 }); }
  }
});
`,
      'components/child/index.json': JSON.stringify({ component: true }),
      'components/child/index.wxml': '<view id="firePing" bindtap="fire">Fire</view>',
      'components/child/index.js': `
Component({
  methods: {
    fire() {
      this.triggerEvent('ping', { v: 1 }, { bubbles: true, composed: false });
    }
  }
});
`
    });
    const provider = createHeadlessLogicProvider();
    const sess = await provider.open(rootDir, { id: 'TC-SLOT-BUBBLE', ac: 'AC-4b', route: '/pages/slot/index', bootMode: 'direct' });
    try {
      await sess.tap({ selector: '#firePing' });
      const pageSnap = await sess.pageDataSnapshot();
      const page = sess.session.getCurrentPages().at(-1);
      const owner = page.selectComponent('owner');
      const wrapper = owner.selectComponent('wrapper');
      assert.equal(wrapper.data.wrapperPings, 0, 'non-composed event must NOT trigger listeners inside slot wrapper shadow tree');
      assert.equal(owner.data.ownerPings, 1, 'non-composed event MUST reach declaring owner scope outside slot wrapper');
      assert.equal(pageSnap.data.pagePings, 0, 'non-composed event must NOT cross out of owner into page');
    } finally {
      await sess.close();
    }
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('v1.4.3-5: MCP mp_snapshot + mp_act({ ref }) on browser-visual opens nested custom-select modal end-to-end', async () => {
  const rootDir = await createRecursiveParserFixture();
  const mcp = createMcpToolset();
  let sessionId = null;
  try {
    const launchRes = await mcp.callTool('mp_launch', {
      artifact: rootDir,
      route: '/packageAllowance/pages/allowance/applyAllowance',
      provider: 'browser-visual',
      bootMode: 'direct'
    });
    const launchData = JSON.parse(launchRes.content[0].text);
    sessionId = launchData.sessionId;
    assert.ok(launchData.snapshot.includes('请选择消费账户'), 'initial snapshot must contain placeholder text');

    // Find ref for #accountPlaceholder
    const refMatch = /\[ref=(e\d+)\][^\n]*请选择消费账户/.exec(launchData.snapshot);
    assert.ok(refMatch, `expected snapshot ref for 请选择消费账户, got:\n${launchData.snapshot}`);
    const ref = refMatch[1];

    // Act by ref in browser-visual (passes Chromium actionability hit-test + direct nodeId resolution + cross-component bubbling)
    const actRes = await mcp.callTool('mp_act', {
      sessionId,
      action: 'tap',
      ref,
      timeoutMs: 3000
    });
    const actData = JSON.parse(actRes.content[0].text);
    assert.equal(actData.ok, true);
    assert.ok(actData.snapshot.includes('招商银行 尾号 8888'), `modal content must become visible in snapshot after tap, got:\n${actData.snapshot}`);
  } finally {
    if (sessionId) {
      await mcp.callTool('mp_close', { sessionId }).catch(() => {});
    }
    await mcp.closeAll();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});
