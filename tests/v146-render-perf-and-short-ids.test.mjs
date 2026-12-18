import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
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

async function createDeepTaroParserPerfFixture({ siblingCount = 500, attachedSetData = true } = {}) {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v146-perf-'));
  const dummyTemplates = Array.from(
    { length: 80 },
    (_, k) =>
      `<template name="tmpl_0_comp_${k}"><view class="c-${k} {{i.cl}}" style="{{i.st}}" id="{{i.uid||i.sid}}" data-sid="{{i.sid}}"><block wx:for="{{i.cn}}" wx:key="sid"><template is="tmpl_1_comp_${k}" data="{{i:item}}" /></block></view></template>`
  ).join('\n');

  const baseWxml = `${dummyTemplates}
<template name="taro_tmpl">
  <view class="taro-wrap-0">
    <block wx:for="{{root.cn}}" wx:key="sid">
      <template is="tmpl_0_container" data="{{i:item}}" />
    </block>
  </view>
</template>
<template name="tmpl_0_container">
  <view class="taro-c0" id="{{i.id}}" data-sid="{{i.sid}}">
    <block wx:if="{{i.nn === 'parser'}}">
      <parser id="{{i.id}}" data-sid="{{i.sid}}" bindcustomtap="eh" id="{{i.uid||i.sid}}" />
    </block>
    <block wx:else>
      <block wx:for="{{i.cn}}" wx:key="sid">
        <template is="tmpl_1_container" data="{{i:item}}" />
      </block>
    </block>
  </view>
</template>
<template name="tmpl_1_container">
  <view class="taro-c1" id="{{i.id}}" data-sid="{{i.sid}}">
    <block wx:if="{{i.nn === 'parser'}}">
      <parser id="{{i.id}}" data-sid="{{i.sid}}" bindcustomtap="eh" id="{{i.uid||i.sid}}" />
    </block>
    <block wx:else>
      <block wx:for="{{i.cn}}" wx:key="sid">
        <template is="tmpl_2_container" data="{{i:item}}" />
      </block>
    </block>
  </view>
</template>
<template name="tmpl_2_container">
  <view class="taro-c2" id="{{i.id}}" data-sid="{{i.sid}}">
    <block wx:if="{{i.nn === 'parser'}}">
      <parser id="{{i.id}}" data-sid="{{i.sid}}" bindcustomtap="eh" id="{{i.uid||i.sid}}" />
    </block>
  </view>
</template>
`;

  let fieldCounter = 0;
  function makeTree(depth, maxDepth, branchId) {
    if (depth >= maxDepth) {
      const fields = [];
      for (let f = 0; f < 5; f += 1) {
        const idx = fieldCounter++;
        const kind =
          idx === 0
            ? 'custom-select'
            : ['custom-input', 'custom-select', 'custom-time-picker', 'custom-upload'][idx % 4];
        fields.push({
          id: `f_${idx}`,
          type: kind,
          sourcePath: idx === 0 ? 'account' : `field_${idx}`,
          label: idx === 0 ? '消费账户' : `字段名称 ${idx}`,
          placeholder: idx === 0 ? '请选择消费账户' : `请输入字段 ${idx}`,
          childItem: { code: `C${idx}`, rules: [{ required: true, msg: '必填' }] }
        });
      }
      return fields;
    }
    const children = [];
    for (let i = 0; i < 2; i += 1) {
      children.push({
        id: `n_${depth}_${branchId}_${i}`,
        type: 'container',
        title: `层${depth}-${i}`,
        children: makeTree(depth + 1, maxDepth, `${branchId}_${i}`)
      });
    }
    return children;
  }

  const deepTree = makeTree(0, 4, 'r'); // 30 recursive <trees> + 80 leaf field components = ~111 components
  const siblings = Array.from({ length: siblingCount }, (_, i) => ({
    nn: 'view',
    sid: `_s_${i}`,
    cl: `taro-sib-${i}`,
    cn: [{ nn: 'text', sid: `_t_${i}`, v: `s${i}` }]
  }));
  const attachCode = attachedSetData ? 'attached() { this.setData({ readyTick: 1 }); },' : '';

  await writeTree(rootDir, {
    'app.json': JSON.stringify({
      pages: ['packageAllowance/pages/allowance/applyAllowance']
    }),
    'app.js': 'App({});\n',
    'base.wxml': baseWxml,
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
page { background: #ffffff; font-size: 28rpx; }
`,
    'packageAllowance/pages/allowance/applyAllowance.js': `
const INITIAL_TREE = ${JSON.stringify(deepTree)};
const SIBLINGS = ${JSON.stringify(siblings)};
Page({
  data: {
    root: {
      cn: [{
        nn: 'view',
        sid: '_Cu',
        cn: [{
          nn: 'view',
          sid: '_Cv',
          cn: [{ nn: 'parser', sid: '_n_parser', uid: 'parser' }]
        }]
      }, ...SIBLINGS]
    },
    initBatch: 0,
    pickedCard: ''
  },
  onLoad() {
    // Burst of microtask + timer setData calls mimicking real Taro + parser init
    for (let k = 1; k <= 12; k++) {
      Promise.resolve().then(() => this.setData({ initBatch: k }));
    }
    setTimeout(() => {
      const p = this.selectComponent('#parser');
      if (p) p.init(INITIAL_TREE);
    }, 5);
  },
  eh(e) {
    if (e.detail && e.detail.sourcePath === 'account') {
      const p = this.selectComponent('#parser');
      if (p) p.openSelectBySourcePath('account');
    } else if (e.detail && e.detail.pickedCard) {
      this.setData({ pickedCard: e.detail.pickedCard });
    }
  }
});
`,
    'components/parser/parser.json': JSON.stringify({
      component: true,
      usingComponents: { trees: '../trees/trees' }
    }),
    'components/parser/parser.wxml': `
<view id="parser_container" class="parser-container">
  <trees id="root_trees" nodes="{{nodes}}" />
</view>
`,
    'components/parser/parser.wxss': '.parser-container { padding: 16rpx; }',
    'components/parser/parser.js': `
Component({
  data: { nodes: [] },
  methods: {
    init(nodes) {
      this.setData({ nodes });
    },
    openSelectBySourcePath(sp) {
      for (const t of this.selectAllComponents('trees')) {
        for (const s of t.selectAllComponents('custom-select')) {
          if (s.properties.sourcePath === sp) s.openModal();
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
        'custom-select': '../custom-select/index',
        'custom-input': '../custom-input/index',
        'custom-time-picker': '../custom-time-picker/index',
        'custom-upload': '../custom-upload/index'
      }
    }),
    'components/trees/trees.wxml': `
<block wx:for="{{nodes}}" wx:key="id">
  <block wx:if="{{item.type === 'container'}}">
    <view class="c-box"><view class="c-hd">{{item.title}}</view><view class="c-bd"><trees nodes="{{item.children}}" /></view></view>
  </block>
  <block wx:elif="{{item.type === 'custom-select'}}">
    <view class="fw" catchtap="nodeTap" data-source-path="{{item.sourcePath}}"><view class="fi"><custom-select source-path="{{item.sourcePath}}" label="{{item.label}}" placeholder="{{item.placeholder}}" child-item="{{item.childItem}}" /></view></view>
  </block>
  <block wx:elif="{{item.type === 'custom-input'}}">
    <view class="fw"><custom-input source-path="{{item.sourcePath}}" label="{{item.label}}" placeholder="{{item.placeholder}}" child-item="{{item.childItem}}" /></view>
  </block>
  <block wx:elif="{{item.type === 'custom-time-picker'}}">
    <view class="fw"><custom-time-picker source-path="{{item.sourcePath}}" label="{{item.label}}" placeholder="{{item.placeholder}}" child-item="{{item.childItem}}" /></view>
  </block>
  <block wx:else>
    <view class="fw"><custom-upload source-path="{{item.sourcePath}}" label="{{item.label}}" placeholder="{{item.placeholder}}" child-item="{{item.childItem}}" /></view>
  </block>
</block>
`,
    'components/trees/trees.js': `
Component({
  properties: { nodes: { type: Array, value: [] } },
  methods: {
    nodeTap(e) {
      this.triggerEvent('customTap', { sourcePath: e.currentTarget.dataset.sourcePath }, { bubbles: true, composed: true });
    }
  }
});
`,
    'components/custom-select/index.json': JSON.stringify({ component: true }),
    'components/custom-select/index.wxml': `
<view class="cs">
  <view class="cs-row" catchtap="{{disabled ? 'noop' : ''}}">
    <text class="cs-label">{{label}}</text>
    <view class="cs-val">{{selected || placeholder}}</view>
  </view>
  <view wx:if="{{!hideFlag}}" class="cs-modal">
    <view class="cs-opt" catchtap="pickBank">建设银行 6217000000000001</view>
  </view>
</view>
`,
    'components/custom-select/index.wxss': '.cs-row { padding: 12rpx; } .cs-opt { padding: 16rpx; background: #eff6ff; }',
    'components/custom-select/index.js': `
Component({
  properties: {
    sourcePath: { type: String, value: '' },
    label: { type: String, value: '' },
    placeholder: { type: String, value: '' },
    childItem: { type: Object, value: {} },
    disabled: { type: Boolean, value: false }
  },
  data: { hideFlag: true, selected: '', readyTick: 0 },
  ${attachCode}
  methods: {
    noop() {},
    openModal() { this.setData({ hideFlag: false }); },
    pickBank() {
      this.setData({ selected: '建设银行 6217000000000001', hideFlag: true });
      this.triggerEvent('customTap', { pickedCard: '6217000000000001' }, { bubbles: true, composed: true });
    }
  }
});
`,
    'components/custom-input/index.json': JSON.stringify({ component: true }),
    'components/custom-input/index.wxml': `<view class="ci"><text>{{label}}</text><input placeholder="{{placeholder}}" value="{{val}}" /></view>`,
    'components/custom-input/index.js': `Component({ properties: { sourcePath: String, label: String, placeholder: String, childItem: Object }, data: { val: '', readyTick: 0 }, ${attachCode} });`,
    'components/custom-time-picker/index.json': JSON.stringify({ component: true }),
    'components/custom-time-picker/index.wxml': `<view class="ct"><picker mode="date" value="{{val}}"><text>{{label}}</text><text>{{val || placeholder}}</text></picker></view>`,
    'components/custom-time-picker/index.js': `Component({ properties: { sourcePath: String, label: String, placeholder: String, childItem: Object }, data: { val: '', readyTick: 0 }, ${attachCode} });`,
    'components/custom-upload/index.json': JSON.stringify({ component: true }),
    'components/custom-upload/index.wxml': `<view class="cu"><text>{{label}}</text><view>{{placeholder}}</view></view>`,
    'components/custom-upload/index.js': `Component({ properties: { sourcePath: String, label: String, placeholder: String, childItem: Object }, data: { files: [], readyTick: 0 }, ${attachCode} });`
  });

  return rootDir;
}

test('v1.4.6-1: deep 110-component Taro parser page launches fast, eliminates attached/findObjectPaths/WXML bloat, and taps with minimal renders', async () => {
  const rootDir = await createDeepTaroParserPerfFixture({ siblingCount: 500, attachedSetData: true });
  const provider = createHeadlessLogicProvider();
  let actualRenderExecs = 0;

  try {
    await provider.beginRun(rootDir);
    const tOpen0 = performance.now();
    const sess = await provider.open(
      rootDir,
      {
        id: 'TC-V146-PERF-LOGIC',
        ac: 'PERF-1',
        route: '/packageAllowance/pages/allowance/applyAllowance',
        bootMode: 'direct'
      },
      {
        configureSessionHook(s) {
          const origRender = s.renderCurrentPage.bind(s);
          s.renderCurrentPage = (...args) => {
            const before = s.__mpFastRenderCount ?? s.__mpRenderExecCount ?? 0;
            const res = origRender(...args);
            const after = s.__mpFastRenderCount ?? s.__mpRenderExecCount ?? 0;
            if (after > before) actualRenderExecs += after - before;
            return res;
          };
        }
      }
    );
    const openMs = performance.now() - tOpen0;

    try {
      // 1. All ~110 nested components mounted and placeholder is visible
      assert.ok(sess.session.componentCache.size >= 100, `expected >=100 mounted components, got ${sess.session.componentCache.size}`);
      assert.equal(await sess.hasText('请选择消费账户'), true);
      assert.ok(openMs < 2000, `deep parser open took ${Math.round(openMs)}ms (expected < 2000ms)`);

      // 2. Canonical nodeId path semantics preserved (v143 parity)
      const ph = await sess.resolveTarget({ text: '请选择消费账户' });
      assert.ok(ph.nodeId.includes('/trees/'), 'canonical nodeId must preserve /trees/ path');
      assert.ok(ph.nodeId.includes(':key-'), 'canonical nodeId must preserve :key- loop path');

      // 3. Steady-state cold renderCurrentPage must be fast (< 120ms, not 1-3s)
      sess.session.__bumpRenderEpoch?.();
      const tSteady0 = performance.now();
      const rendered = sess.session.renderCurrentPage();
      const steadyMs = performance.now() - tSteady0;
      assert.ok(steadyMs < 120, `steady-state renderCurrentPage took ${steadyMs.toFixed(1)}ms (expected < 120ms)`);

      // 4. Serialized WXML uses compact short sim IDs (not 1.5MB+ of 93% data-sim-* path bloat)
      const wxml = rendered.wxml;
      assert.ok(wxml.includes('请选择消费账户'), 'compact WXML must preserve all page content');
      const simNodeBytes = (wxml.match(/data-sim-node="[^"]*"/g) || []).reduce((a, b) => a + b.length, 0);
      const simScopeBytes = (wxml.match(/data-sim-scope="[^"]*"/g) || []).reduce((a, b) => a + b.length, 0);
      const simPct = ((simNodeBytes + simScopeBytes) / wxml.length) * 100;
      assert.ok(wxml.length < 350_000, `compact WXML must be < 350KB (was ${wxml.length} chars)`);
      assert.ok(simPct < 45, `data-sim-* attrs should be < 45% of WXML (was ${simPct.toFixed(1)}%)`);

      // 5. Real cross-component tap -> modal open -> pick bank card executes fast and with minimal renders
      const rendersBeforeTap = actualRenderExecs;
      const tTap0 = performance.now();
      await sess.tap({ text: '请选择消费账户' });
      const tapMs = performance.now() - tTap0;
      const rendersForTap = actualRenderExecs - rendersBeforeTap;
      assert.equal(await sess.hasText('建设银行 6217000000000001'), true, 'tap must bubble and open bank modal');
      assert.ok(tapMs < 500, `single tap took ${Math.round(tapMs)}ms (expected < 500ms)`);
      assert.ok(rendersForTap <= 4, `single tap triggered ${rendersForTap} full renders (expected <= 4)`);

      await sess.tap({ text: '建设银行 6217000000000001' });
      const pageSnap = await sess.pageDataSnapshot();
      assert.equal(pageSnap.data.pickedCard, '6217000000000001');
    } finally {
      await sess.close();
    }
  } finally {
    await provider.dispose();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('v1.4.6-2: browser-visual + MCP flow works end-to-end with compact sim IDs and fast actionability', async () => {
  const rootDir = await createDeepTaroParserPerfFixture({ siblingCount: 200, attachedSetData: true });
  const toolset = createMcpToolset();

  try {
    const tLaunch0 = performance.now();
    const launchRes = JSON.parse(
      (
        await toolset.callTool('mp_launch', {
          artifact: rootDir,
          route: '/packageAllowance/pages/allowance/applyAllowance',
          provider: 'browser-visual',
          skipRiskScan: true
        })
      ).content[0].text
    );
    const launchMs = performance.now() - tLaunch0;
    assert.ok(launchRes.sessionId);
    assert.ok(launchRes.snapshot.includes('请选择消费账户'));
    assert.ok(launchMs < 5000, `browser-visual mp_launch took ${Math.round(launchMs)}ms (expected < 5000ms)`);

    const match = /\[ref=(e\d+)\][^\n]*请选择消费账户/.exec(launchRes.snapshot);
    assert.ok(match, `expected ref for 请选择消费账户 in snapshot:\n${launchRes.snapshot.slice(0, 800)}`);

    const tAct0 = performance.now();
    const actRes = JSON.parse(
      (
        await toolset.callTool('mp_act', {
          sessionId: launchRes.sessionId,
          action: 'tap',
          ref: match[1],
          snapshotMode: 'diff'
        })
      ).content[0].text
    );
    const actMs = performance.now() - tAct0;
    assert.equal(actRes.ok, true);
    assert.ok(actRes.snapshotDiff.diffText.includes('建设银行 6217000000000001'));
    assert.ok(actMs < 2500, `browser-visual mp_act tap took ${Math.round(actMs)}ms (expected < 2500ms)`);

    await toolset.callTool('mp_close', { sessionId: launchRes.sessionId });
  } finally {
    await toolset.closeAll();
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});
