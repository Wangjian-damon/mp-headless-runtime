import { performance } from 'node:perf_hooks';
import { createHeadlessLogicProvider } from '../../src/providers/headless-logic.mjs';
import { evalWxmlExpression } from '../../src/core/shims/fast-wxml-engine.mjs';
import { withTempDir, writeTree, runBenchCase, summarizeSuite } from './helpers.mjs';

async function writeDeepTaroParserFixture(rootDir, { siblingCount = 300, attachedSetData = true } = {}) {
  const dummyTemplates = Array.from(
    { length: 60 },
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
      <parser id="{{i.id}}" data-sid="{{i.sid}}" bindcustomtap="eh" />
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
      <parser id="{{i.id}}" data-sid="{{i.sid}}" bindcustomtap="eh" />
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
      <parser id="{{i.id}}" data-sid="{{i.sid}}" bindcustomtap="eh" />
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
          label: idx === 0 ? '消费账户' : `字段 ${idx}`,
          placeholder: idx === 0 ? '请选择消费账户' : `请输入 ${idx}`,
          childItem: { code: `C${idx}`, rules: [{ required: true }] }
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
    'app.json': JSON.stringify({ pages: ['pages/parser/index'] }),
    'app.js': 'App({});\n',
    'base.wxml': baseWxml,
    'pages/parser/index.json': JSON.stringify({ usingComponents: { parser: '/components/parser/parser' } }),
    'pages/parser/index.wxml': '<import src="../../base.wxml" /><template is="taro_tmpl" data="{{root: root}}" />',
    'pages/parser/index.js': `
      Page({
        data: {
          pickedCard: '',
          root: {
            cn: [
              { nn: 'view', sid: '_n_root', cn: [{ nn: 'parser', sid: '_n_parser', id: 'parser' }] },
              ...${JSON.stringify(siblings)}
            ]
          }
        },
        eh(e) {
          if (e && e.detail && e.detail.pickedCard) {
            this.setData({ pickedCard: e.detail.pickedCard });
          }
        }
      });
    `,
    'components/parser/parser.json': JSON.stringify({
      component: true,
      usingComponents: { trees: '/components/parser/trees/trees' }
    }),
    'components/parser/parser.wxml': '<view class="parser-root"><trees nodes="{{nodes}}" /></view>',
    'components/parser/parser.js': `
      Component({
        data: { nodes: ${JSON.stringify(deepTree)} },
        ${attachCode}
      });
    `,
    'components/parser/trees/trees.json': JSON.stringify({
      component: true,
      usingComponents: {
        trees: './trees',
        'custom-select': '/components/custom-select/index',
        'custom-input': '/components/custom-input/index',
        'custom-time-picker': '/components/custom-time-picker/index',
        'custom-upload': '/components/custom-upload/index'
      }
    }),
    'components/parser/trees/trees.wxml': `
      <block wx:for="{{nodes}}" wx:key="id">
        <view wx:if="{{item.type === 'container'}}" class="tree-box">
          <trees nodes="{{item.children}}" />
        </view>
        <custom-select wx:elif="{{item.type === 'custom-select'}}" source-path="{{item.sourcePath}}" label="{{item.label}}" placeholder="{{item.placeholder}}" child-item="{{item.childItem}}" />
        <custom-input wx:elif="{{item.type === 'custom-input'}}" source-path="{{item.sourcePath}}" label="{{item.label}}" placeholder="{{item.placeholder}}" child-item="{{item.childItem}}" />
        <custom-time-picker wx:elif="{{item.type === 'custom-time-picker'}}" source-path="{{item.sourcePath}}" label="{{item.label}}" placeholder="{{item.placeholder}}" child-item="{{item.childItem}}" />
        <custom-upload wx:elif="{{item.type === 'custom-upload'}}" source-path="{{item.sourcePath}}" label="{{item.label}}" placeholder="{{item.placeholder}}" child-item="{{item.childItem}}" />
      </block>
    `,
    'components/parser/trees/trees.js': `Component({ properties: { nodes: { type: Array, value: [] } }, data: { readyTick: 0 }, ${attachCode} });`,
    'components/custom-select/index.json': JSON.stringify({ component: true }),
    'components/custom-select/index.wxml': `
      <view class="cs">
        <text>{{label}}</text>
        <view class="cs-trigger" bindtap="openModal">{{selected || placeholder}}</view>
        <view class="cs-mask" hidden="{{hideFlag}}" catchtap="noop">
          <view class="cs-opt" bindtap="pickBank">建设银行 6217000000000001</view>
        </view>
      </view>
    `,
    'components/custom-select/index.js': `
      Component({
        properties: { sourcePath: String, label: String, placeholder: String, childItem: Object },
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
    'components/custom-input/index.wxml': '<view><text>{{label}}</text><input placeholder="{{placeholder}}" /></view>',
    'components/custom-input/index.js': `Component({ properties: { sourcePath: String, label: String, placeholder: String, childItem: Object }, data: { readyTick: 0 }, ${attachCode} });`,
    'components/custom-time-picker/index.json': JSON.stringify({ component: true }),
    'components/custom-time-picker/index.wxml': '<view><picker mode="date"><text>{{placeholder}}</text></picker></view>',
    'components/custom-time-picker/index.js': `Component({ properties: { sourcePath: String, label: String, placeholder: String, childItem: Object }, data: { readyTick: 0 }, ${attachCode} });`,
    'components/custom-upload/index.json': JSON.stringify({ component: true }),
    'components/custom-upload/index.wxml': '<view><text>{{label}}</text></view>',
    'components/custom-upload/index.js': `Component({ properties: { sourcePath: String, label: String, placeholder: String, childItem: Object }, data: { readyTick: 0 }, ${attachCode} });`
  });
}

async function runDifferentialPageScenario(rootDir, useFastRenderer) {
  const provider = createHeadlessLogicProvider();
  try {
    await provider.beginRun(rootDir);
    const sess = await provider.open(
      rootDir,
      { id: useFastRenderer ? 'S11.3-FAST' : 'S11.3-ORIG', ac: 'S11.3', route: '/pages/diff/index', steps: [] },
      {
        configureSessionHook(s) {
          s.__mpFastRendererActive = useFastRenderer;
        }
      }
    );
    try {
      await sess.waitForStable({ timeoutMs: 400, stableFrames: 2, pollMs: 15 });
      const readSnapshot = async () => {
        const ids = ['cond', 'forArr', 'forObj', 'tplOut', 'incOut', 'wxsOut', 'slotHost', 'compProp', 'relInfo', 'exportedVal'];
        const texts = {};
        for (const id of ids) {
          try {
            const t = await sess.resolveTarget({ id });
            texts[id] = String(t?.textContent || '').replace(/\s+/g, ' ').trim();
          } catch {
            texts[id] = null;
          }
        }
        const pageData = (await sess.pageDataSnapshot())?.data || {};
        return { texts, pageData };
      };

      const initial = await readSnapshot();
      await sess.tap({ id: 'toggleBtn' });
      await sess.waitForStable({ timeoutMs: 400, stableFrames: 2, pollMs: 15 });
      const afterToggle = await readSnapshot();
      const fastStats = sess.session.__getFastRendererStats?.() || null;

      let strForText = null;
      let numForText = null;
      if (useFastRenderer) {
        strForText = (await sess.resolveTarget({ id: 'forStr' })).textContent.replace(/\s+/g, '').trim();
        numForText = (await sess.resolveTarget({ id: 'forNum' })).textContent.replace(/\s+/g, '').trim();
      }

      return { initial, afterToggle, fastStats, strForText, numForText };
    } finally {
      await sess.close();
    }
  } finally {
    await provider.dispose();
  }
}

export async function runSuiteS11({ quick = false } = {}) {
  const tSuite0 = performance.now();
  const cases = [];

  // S11.1 BASELINE: 110-Component Deep Taro Parser Scale, Compact WXML & Zero-Fallback Perf Ceiling
  cases.push(
    await runBenchCase({
      id: 'S11.1',
      name: 'Fast-Renderer 110-Component Taro Parser Scale, Compact WXML & Zero-Fallback Perf Ceiling',
      kind: 'baseline',
      severity: 'P0',
      category: 'render-perf',
      fn: async () =>
        withTempDir('mp-bench-s11-scale-', async (rootDir) => {
          await writeDeepTaroParserFixture(rootDir, { siblingCount: quick ? 150 : 300, attachedSetData: true });
          const provider = createHeadlessLogicProvider();
          try {
            await provider.beginRun(rootDir);
            const tOpen0 = performance.now();
            const sess = await provider.open(rootDir, {
              id: 'S11.1',
              ac: 'S11.1',
              route: '/pages/parser/index',
              bootMode: 'direct',
              steps: []
            });
            const coldOpenMs = Math.round((performance.now() - tOpen0) * 100) / 100;
            try {
              const mountedComponents = sess.session.componentCache.size;
              const ph = await sess.resolveTarget({ text: '请选择消费账户' });
              const canonicalNodeIdOk =
                Boolean(ph?.nodeId?.includes('/trees/')) && Boolean(ph?.nodeId?.includes(':key-'));

              sess.session.__bumpRenderEpoch?.();
              const tSteady0 = performance.now();
              const rendered = sess.session.renderCurrentPage();
              const steadyRenderMs = Math.round((performance.now() - tSteady0) * 100) / 100;

              const wxml = rendered.wxml;
              const compactWxmlChars = wxml.length;
              const simBytes = (wxml.match(/data-sim-(?:node|scope)="[^"]*"/g) || []).reduce(
                (a, b) => a + b.length,
                0
              );
              const simAttrPct = Math.round((simBytes / Math.max(1, compactWxmlChars)) * 1000) / 10;
              const usesShortSimIds = /data-sim-node="n\d+"/.test(wxml);

              const beforeTapRenders = sess.session.__mpRenderExecCount || 0;
              const tTap0 = performance.now();
              await sess.tap({ text: '请选择消费账户' });
              const tapMs = Math.round((performance.now() - tTap0) * 100) / 100;
              const rendersForTap = (sess.session.__mpRenderExecCount || 0) - beforeTapRenders;

              const modalOpened = await sess.hasText('建设银行 6217000000000001');
              await sess.tap({ text: '建设银行 6217000000000001' });
              const pickedCard = (await sess.pageDataSnapshot())?.data?.pickedCard;
              const stats = sess.session.__getFastRendererStats?.() || {};

              const pass =
                mountedComponents >= 100 &&
                coldOpenMs < 2000 &&
                steadyRenderMs < 120 &&
                tapMs < 500 &&
                rendersForTap <= 4 &&
                compactWxmlChars < 350_000 &&
                simAttrPct < 45 &&
                usesShortSimIds &&
                canonicalNodeIdOk &&
                modalOpened &&
                pickedCard === '6217000000000001' &&
                stats.fallbackCount === 0 &&
                stats.fastRenderCount > 0;

              return {
                pass,
                summary: pass
                  ? `110+ comps open=${coldOpenMs}ms, steady=${steadyRenderMs}ms, tap=${tapMs}ms (${rendersForTap} renders), WXML=${Math.round(compactWxmlChars / 1024)}KB (simAttr=${simAttrPct}%), fallbacks=0`
                  : `Perf/scale failure: comps=${mountedComponents}, open=${coldOpenMs}ms, steady=${steadyRenderMs}ms, tap=${tapMs}ms (${rendersForTap} renders), WXML=${compactWxmlChars}, simAttr=${simAttrPct}%, fallbacks=${stats.fallbackCount}, picked=${pickedCard}`,
                metrics: {
                  mountedComponents,
                  coldOpenMs,
                  steadyRenderMs,
                  tapMs,
                  rendersForTap,
                  compactWxmlChars,
                  simAttrPct,
                  usesShortSimIds,
                  canonicalNodeIdOk,
                  fastRenderCount: stats.fastRenderCount ?? 0,
                  fallbackCount: stats.fallbackCount ?? -1
                }
              };
            } finally {
              await sess.close();
            }
          } finally {
            await provider.dispose();
          }
        })
    })
  );

  // S11.2 PROBE (P0): Fast WXS Engine Sandbox Escape, Path Traversal & Infinite-Loop DoS Isolation
  cases.push(
    await runBenchCase({
      id: 'S11.2',
      name: '[Probe] Fast WXS Sandbox Isolation (VM Escape, Path Traversal, Infinite-Loop Timeout & Expr Proto Guard)',
      kind: 'probe',
      severity: 'P0',
      category: 'wxs-security',
      fn: async () =>
        withTempDir('mp-bench-s11-wxs-sec-', async (rootDir) => {
          const attackVectors = [
            {
              name: 'module-ctor-escape',
              wxml: `<wxs module="e">var c = "construc" + "tor"; var P = module[c][c]("return process")(); module.exports = { pid: P && P.pid };</wxs><view>{{e.pid}}</view>`
            },
            {
              name: 'require-err-ctor-escape',
              wxml: `<wxs module="e">var c = "construc" + "tor"; var pid = 0; try { require("invalid"); } catch (err) { var P = err[c][c]("return process")(); pid = P && P.pid; } module.exports = { pid: pid };</wxs><view>{{e.pid}}</view>`
            },
            {
              name: 'getDate-ctor-escape',
              wxml: `<wxs module="e">var c = "construc" + "tor"; var P = getDate()[c][c]("return process")(); module.exports = { pid: P && P.pid };</wxs><view>{{e.pid}}</view>`
            },
            {
              name: 'call-arg-ctor-escape',
              wxml: `<wxs module="e">var c = "construc" + "tor"; module.exports = { leak: function(x) { return x[c][c]("return process")().pid; } };</wxs><view>{{e.leak(payload)}}</view>`
            },
            {
              name: 'require-path-traversal',
              wxml: `<wxs module="e">module.exports = require("../../../outside.wxs");</wxs><view>{{e.x}}</view>`
            },
            {
              name: 'wxs-src-traversal',
              wxml: `<wxs src="../../../outside.wxs" module="e" /><view>{{e.x}}</view>`
            },
            {
              name: 'load-infinite-loop',
              wxml: `<wxs module="e">while (true) {}</wxs><view>OK</view>`
            },
            {
              name: 'call-infinite-loop',
              wxml: `<wxs module="e">module.exports = { hang: function() { while (true) {} } };</wxs><view>{{e.hang()}}</view>`
            }
          ];

          const treeFiles = {
            'app.json': JSON.stringify({ pages: attackVectors.map((_, i) => `pages/v${i}/index`) }),
            'app.js': 'App({});\n'
          };
          for (let i = 0; i < attackVectors.length; i += 1) {
            treeFiles[`pages/v${i}/index.json`] = '{}';
            treeFiles[`pages/v${i}/index.wxml`] = attackVectors[i].wxml;
            treeFiles[`pages/v${i}/index.js`] = 'Page({ data: { payload: { a: 1 } } });';
          }
          await writeTree(rootDir, treeFiles);

          const results = {};
          let allBlocked = true;
          const provider = createHeadlessLogicProvider();
          try {
            for (let i = 0; i < attackVectors.length; i += 1) {
              const vec = attackVectors[i];
              let blocked = false;
              let code = null;
              let leakedPid = false;
              try {
                const sess = await provider.open(rootDir, {
                  id: `S11.2-${vec.name}`,
                  ac: 'S11.2',
                  route: `/pages/v${i}/index`,
                  bootMode: 'direct',
                  steps: []
                });
                try {
                  const text = await sess.renderedWxml();
                  leakedPid = text.includes(String(process.pid));
                } finally {
                  await sess.close();
                }
              } catch (err) {
                code = err?.code || 'ERR';
                blocked =
                  code === 'MP_WXS_SECURITY_ERROR' ||
                  code === 'MP_WXS_TIMEOUT_ERROR' ||
                  /sandbox security violation|escapes project root|timed out|Code generation from strings disallowed/i.test(
                    String(err?.message || '')
                  );
              }
              if (!blocked || leakedPid) allBlocked = false;
              results[vec.name] = { blocked, code, leakedPid };
            }
          } finally {
            await provider.dispose();
          }

          // Also verify fast-wxml-expr blocks __proto__ / constructor / prototype access and spread pollution
          const protoBlocked =
            evalWxmlExpression('obj.constructor', { obj: { a: 1 } }) === undefined &&
            evalWxmlExpression('obj.__proto__', { obj: { a: 1 } }) === undefined &&
            Object.getPrototypeOf(
              evalWxmlExpression('({ ...evil })', { evil: JSON.parse('{"__proto__":{"polluted":1},"ok":2}') })
            ) === Object.prototype &&
            ({}).polluted === undefined;

          const pass = allBlocked && protoBlocked;
          const failedVectors = Object.entries(results)
            .filter(([, r]) => !r.blocked || r.leakedPid)
            .map(([k]) => k);

          return {
            pass,
            summary: pass
              ? `All ${attackVectors.length} WXS VM/traversal/timeout attacks blocked + WXML expr prototype guard intact`
              : `Security bypass detected: failed=[${failedVectors.join(', ')}], protoBlocked=${protoBlocked}`,
            metrics: { results, protoBlocked },
            finding: {
              rootCause: 'fast-wxml-engine.mjs WXS VM context or runtime-wx-shims.mjs fallback allowed host-realm escape, path traversal, or hang',
              observed: { failedVectors, protoBlocked }
            }
          };
        })
    })
  );

  // S11.3 PROBE (P1): Differential Equivalence (fast-renderer vs @mpcore/simulator) + WeChat Spec wx:for String/Number
  cases.push(
    await runBenchCase({
      id: 'S11.3',
      name: '[Probe] Differential Equivalence (fast-renderer vs @mpcore/simulator) & WeChat wx:for String/Number Spec',
      kind: 'probe',
      severity: 'P1',
      category: 'render-fidelity',
      fn: async () =>
        withTempDir('mp-bench-s11-diff-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/diff/index'] }),
            'app.js': 'App({});\n',
            'pages/diff/shared.wxml': '<template name="cardTpl"><text>{{title}}:{{extra}}</text></template>',
            'pages/diff/inc.wxml': '<text>INC_{{label}}</text>',
            'pages/diff/sub.wxs': 'module.exports = { tag: function(v) { return "[" + v + "]"; } };',
            'pages/diff/fmt.wxs': `
              var sub = require('./sub.wxs');
              function format(arr, dt) {
                var re = getRegExp('^\\d+$');
                var d = getDate(dt);
                return sub.tag(arr.constructor + ':' + d.constructor + ':' + (re.test('42') ? 'Y' : 'N'));
              }
              module.exports = { format: format };
            `,
            'components/rel-parent/index.json': JSON.stringify({ component: true }),
            'components/rel-parent/index.wxml': '<view id="relInfo"><text>L={{linkedCount}}|U={{unlinkedCount}}</text><slot /></view>',
            'components/rel-parent/index.js': `
              Component({
                data: { linkedCount: 0, unlinkedCount: 0 },
                relations: {
                  '../rel-child/index': {
                    type: 'child',
                    linked() { this.setData({ linkedCount: this.data.linkedCount + 1 }); },
                    unlinked() { this.setData({ unlinkedCount: this.data.unlinkedCount + 1 }); }
                  }
                }
              });
            `,
            'components/rel-child/index.json': JSON.stringify({ component: true }),
            'components/rel-child/index.wxml': '<view id="compProp">{{propLabel}}|obs={{obsHits}}</view>',
            'components/rel-child/index.js': `
              Component({
                behaviors: ['wx://component-export'],
                properties: { propLabel: { type: String, value: 'init' } },
                data: { obsHits: 0 },
                observers: {
                  propLabel() { this.setData({ obsHits: this.data.obsHits + 1 }); }
                },
                relations: {
                  '../rel-parent/index': { type: 'parent' }
                },
                export() { return { magic: 'EXPORT_42' }; }
              });
            `,
            'components/slot-box/index.json': JSON.stringify({ component: true, multipleSlots: true }),
            'components/slot-box/index.wxml': '<view id="slotHost"><slot name="header" />|<slot /></view>',
            'components/slot-box/index.js': 'Component({});',
            'pages/diff/index.json': JSON.stringify({
              usingComponents: {
                'rel-parent': '/components/rel-parent/index',
                'rel-child': '/components/rel-child/index',
                'slot-box': '/components/slot-box/index'
              }
            }),
            'pages/diff/index.wxml': `
              <import src="./shared.wxml" />
              <wxs src="./fmt.wxs" module="fmt" />
              <view>
                <view id="cond">
                  <text wx:if="{{step === 0}}">S0</text>
                  <text wx:elif="{{step === 1}}">S1</text>
                  <text wx:else>S2</text>
                </view>
                <view id="forArr"><text wx:for="{{arr}}" wx:key="id">{{index}}:{{item.name}};</text></view>
                <view id="forObj"><text wx:for="{{objMap}}" wx:for-index="k" wx:for-item="v" wx:key="*this">{{k}}={{v}};</text></view>
                <view id="forStr"><text wx:for="abc" wx:key="*this">{{index}}:{{item}}|</text></view>
                <view id="forNum"><text wx:for="{{3}}" wx:key="*this">{{index}}:{{item}}|</text></view>
                <view id="tplOut"><template is="cardTpl" data="{{ ...tplBase, title }}" /></view>
                <view id="incOut"><include src="./inc.wxml" /></view>
                <view id="wxsOut">{{fmt.format(arr, 1700000000000)}}</view>
                <slot-box>
                  <text slot="header">HDR</text>
                  <text>BODY_{{step}}</text>
                </slot-box>
                <rel-parent>
                  <rel-child wx:if="{{showChild}}" id="childComp" prop-label="{{childLabel}}" />
                </rel-parent>
                <view id="exportedVal">{{exportedMagic}}</view>
                <button id="toggleBtn" bindtap="onToggle">Toggle</button>
              </view>
            `,
            'pages/diff/index.js': `
              Page({
                data: {
                  step: 0,
                  arr: [{ id: 'a', name: 'Alpha' }, { id: 'b', name: 'Beta' }],
                  objMap: { x: 1, y: 2 },
                  title: 'T1',
                  tplBase: { extra: 'E1' },
                  label: 'L1',
                  showChild: true,
                  childLabel: 'P1',
                  exportedMagic: ''
                },
                onReady() {
                  const exp = this.selectComponent('#childComp');
                  this.setData({ exportedMagic: exp && exp.magic ? exp.magic : 'MISS' });
                },
                onToggle() {
                  this.setData({
                    step: 1,
                    title: 'T2',
                    childLabel: 'P2',
                    showChild: false
                  });
                }
              });
            `
          });

          const fastRes = await runDifferentialPageScenario(rootDir, true);
          const origRes = await runDifferentialPageScenario(rootDir, false);

          const mismatches = [];
          for (const phase of ['initial', 'afterToggle']) {
            for (const key of Object.keys(origRes[phase].texts)) {
              const a = fastRes[phase].texts[key];
              const b = origRes[phase].texts[key];
              if (a !== b) {
                mismatches.push({ phase, key, fast: a, orig: b });
              }
            }
          }

          const zeroFallback = fastRes.fastStats?.fallbackCount === 0 && (fastRes.fastStats?.fastRenderCount || 0) > 0;
          const wxForStringOk = fastRes.strForText === '0:a|1:b|2:c|';
          const wxForNumOk = fastRes.numForText === '0:0|1:1|2:2|';
          const pass = mismatches.length === 0 && zeroFallback && wxForStringOk && wxForNumOk;

          return {
            pass,
            summary: pass
              ? 'Fast-renderer matched @mpcore/simulator 100% across templates/slots/WXS/observers/relations with 0 fallbacks + WeChat wx:for string/number parity'
              : `Divergence: mismatches=${JSON.stringify(mismatches)}, fallbackCount=${fastRes.fastStats?.fallbackCount}, wxForStr=${fastRes.strForText}, wxForNum=${fastRes.numForText}`,
            metrics: {
              mismatches,
              fastStats: fastRes.fastStats,
              wxForStringOk,
              wxForNumOk,
              strForText: fastRes.strForText,
              numForText: fastRes.numForText
            },
            finding: {
              rootCause: 'fast-renderer diverged from @mpcore/simulator or triggered silent fallback',
              observed: { mismatches, fastStats: fastRes.fastStats }
            }
          };
        })
    })
  );

  // S11.4 PROBE (P1): Long-Session simIdRegistry Memory Bound, Live Ref Stability & Fallback Telemetry
  cases.push(
    await runBenchCase({
      id: 'S11.4',
      name: '[Probe] Long-Session simIdRegistry Pruning Bound, Live Short-ID Stability & Fallback Telemetry',
      kind: 'probe',
      severity: 'P1',
      category: 'render-memory',
      fn: async () =>
        withTempDir('mp-bench-s11-mem-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/churn/index', 'pages/clean/index'] }),
            'app.js': 'App({});\n',
            'pages/churn/index.json': '{}',
            'pages/churn/index.wxml': `
              <view>
                <view id="wave">W={{wave}}|hits={{hits}}</view>
                <view wx:for="{{rows}}" wx:key="id" class="row" data-id="{{item.id}}" bindtap="onRowTap">{{item.label}}</view>
              </view>
            `,
            'pages/churn/index.js': `
              Page({
                data: { wave: 0, hits: 0, rows: [] },
                setWave(w) {
                  const rows = [];
                  for (let i = 0; i < 80; i += 1) {
                    rows.push({ id: 'w' + w + '_' + i, label: 'Item ' + w + '-' + i });
                  }
                  this.setData({ wave: w, rows });
                },
                onRowTap() {
                  this.setData({ hits: this.data.hits + 1 });
                }
              });
            `,
            'pages/clean/index.json': '{}',
            'pages/clean/index.wxml': '<view id="clean">CLEAN_ROUTE</view>',
            'pages/clean/index.js': 'Page({});'
          });

          const provider = createHeadlessLogicProvider();
          try {
            const sess = await provider.open(rootDir, { id: 'S11.4', ac: 'S11.4', route: '/pages/churn/index', steps: [] });
            try {
              const totalWaves = quick ? 20 : 40;
              let peakNodes = 0;
              for (let w = 1; w <= totalWaves; w += 1) {
                sess.session.currentPageInstance.setWave(w);
                const rendered = sess.session.renderCurrentPage();
                void rendered.wxml; // materialize compact short IDs on every wave
                const sz = sess.session.__getFastRendererStats().simIdRegistrySize.nodes;
                if (sz > peakNodes) peakNodes = sz;
              }
              const afterChurnNodes = sess.session.__getFastRendererStats().simIdRegistrySize.nodes;
              // Every live item from the final wave must remain tappable via compact IDs
              await sess.tap({ text: `Item ${totalWaves}-0` });
              const hitsAfterTap = (await sess.pageDataSnapshot())?.data?.hits;

              // reLaunch to clean route must clear old route's registry entries
              sess.session.reLaunch('/pages/clean/index');
              const cleanRendered = sess.session.renderCurrentPage();
              void cleanRendered.wxml;
              const afterReLaunchNodes = sess.session.__getFastRendererStats().simIdRegistrySize.nodes;
              const stats = sess.session.__getFastRendererStats();

              // Without pruning, 40 waves * 80 rows would exceed 3,200+ entries; with pruning peak/final stay strictly bounded
              const boundedDuringChurn = afterChurnNodes <= 2400 && peakNodes <= 2600;
              const clearedOnReLaunch = afterReLaunchNodes < 30;
              const liveTapOk = hitsAfterTap === 1;
              const telemetryOk =
                typeof stats.fastRenderCount === 'number' &&
                stats.fastRenderCount >= totalWaves &&
                stats.fallbackCount === 0 &&
                stats.lastFallbackError === null;

              const pass = boundedDuringChurn && clearedOnReLaunch && liveTapOk && telemetryOk;
              return {
                pass,
                summary: pass
                  ? `simIdRegistry bounded across ${totalWaves} churn waves (peak=${peakNodes}, final=${afterChurnNodes}, postReLaunch=${afterReLaunchNodes}), live tap ok, telemetry active`
                  : `Memory/telemetry issue: peak=${peakNodes}, final=${afterChurnNodes}, postReLaunch=${afterReLaunchNodes}, liveTapOk=${liveTapOk}, telemetryOk=${telemetryOk}`,
                metrics: {
                  totalWaves,
                  peakNodes,
                  afterChurnNodes,
                  afterReLaunchNodes,
                  hitsAfterTap,
                  stats
                },
                finding: {
                  rootCause: 'sim-id-registry.mjs grew unboundedly without pruning stale nodeIds or clearing on reLaunch',
                  observed: { peakNodes, afterChurnNodes, afterReLaunchNodes, liveTapOk }
                }
              };
            } finally {
              await sess.close();
            }
          } finally {
            await provider.dispose();
          }
        })
    })
  );

  return summarizeSuite(
    'S11',
    'Fast-Renderer Security, Differential Equivalence & Scale Performance Guard',
    cases,
    performance.now() - tSuite0
  );
}
