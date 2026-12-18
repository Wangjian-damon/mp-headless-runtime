import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { createHeadlessLogicProvider } from '../../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../../src/providers/browser-visual.mjs';
import { transformWxsSemantics } from '../../src/core/shims/wxs-shim.mjs';
import {
  normalizeWxmlFidelity,
  rewriteWxmlClassArrayValue,
  rewriteTemplateDataShorthand
} from '../../src/core/shims/wxml-overlay.mjs';
import { parseJsonLenient } from '../../src/core/json-lenient.mjs';
import { writeTree, withTempDir, summarizeLatency, runBenchCase, summarizeSuite } from './helpers.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

export async function runSuiteS2({ quick = false } = {}) {
  const tSuite0 = performance.now();
  const cases = [];

  // S2.1: 3-Stack Real Compiled Fixture Execution Matrix (Native + Taro 4 + UniApp Vue 3)
  cases.push(
    await runBenchCase({
      id: 'S2.1',
      name: '3-Stack Real Fixture Matrix (Native WeChat, Taro 4 React, UniApp Vue 3)',
      kind: 'baseline',
      severity: 'P0',
      category: 'multi-stack',
      timeoutMs: 45000,
      fn: async () => {
        const stacks = [
          {
            name: 'native',
            artifact: path.join(REPO_ROOT, 'fixtures/native-demo'),
            route: '/pages/index/index',
            verify: async (sess) => {
              await sess.waitText('原生首页', 2000);
              await sess.tap({ text: '增加' });
              const ok = await sess.hasText('1');
              return { ok };
            }
          },
          {
            name: 'taro',
            artifact: path.join(REPO_ROOT, 'fixtures/taro-app/dist/weapp'),
            route: '/pages/index/index',
            mocks: {
              request: [
                {
                  urlRegex: 'tab=all',
                  response: {
                    code: 0,
                    hasMore: false,
                    items: [{ id: 'W1', title: '基准工单Taro', status: 'pending', owner: '王工', priority: 'high' }]
                  }
                }
              ]
            },
            verify: async (sess) => {
              await sess.waitText('基准工单Taro', 2500);
              const ok = await sess.hasText('基准工单Taro');
              return { ok };
            }
          },
          {
            name: 'uniapp-vue3',
            artifact: path.join(REPO_ROOT, 'fixtures/uniapp-vue3-app'),
            route: '/pages/index/index',
            storage: { tenant: 'bench' },
            mocks: {
              request: [
                {
                  urlRegex: '/orders\\?tenant=bench',
                  method: 'GET',
                  response: {
                    items: [
                      { id: 'WO-101', title: '核心网关扩容', status: 'pending', priority: 'high', amount: 8800, owner: '陈工' }
                    ]
                  }
                }
              ]
            },
            verify: async (sess) => {
              await sess.waitText('WO-101 · 核心网关扩容', 2500);
              await sess.tap({ text: '调用子组件Ref' });
              await sess.waitText('CARD_MARKED:WO-101:true', 2000);
              const snap = await sess.pageDataSnapshot();
              return { ok: true, hasUniState: Boolean(snap?.uniState) };
            }
          }
        ];

        const results = {};
        const hl = createHeadlessLogicProvider();
        const bv = createBrowserVisualProvider();
        try {
          for (const st of stacks) {
            const hlSamples = [];
            const iters = quick ? 2 : 3;
            let hlOk = true;
            for (let i = 0; i < iters; i += 1) {
              const t0 = performance.now();
              const sess = await hl.open(st.artifact, {
                id: `S2.1-HL-${st.name}-${i}`,
                ac: 'S2.1',
                route: st.route,
                storage: st.storage,
                mocks: st.mocks,
                steps: []
              });
              try {
                const v = await st.verify(sess);
                if (!v.ok) hlOk = false;
              } finally {
                await sess.close();
              }
              hlSamples.push(performance.now() - t0);
            }

            const tBv0 = performance.now();
            let bvOk = true;
            const bvSess = await bv.open(st.artifact, {
              id: `S2.1-BV-${st.name}`,
              ac: 'S2.1',
              route: st.route,
              storage: st.storage,
              mocks: st.mocks,
              steps: []
            });
            try {
              const v = await st.verify(bvSess);
              const ux = await bvSess.runUxAudit();
              if (!v.ok || typeof ux?.score !== 'number') bvOk = false;
              results[st.name] = {
                hlOk,
                bvOk,
                hlLatency: summarizeLatency(hlSamples),
                bvMs: Math.round((performance.now() - tBv0) * 100) / 100,
                uxScore: ux?.score ?? null
              };
            } finally {
              await bvSess.close();
            }
          }
        } finally {
          await hl.dispose();
          await bv.dispose();
        }

        const allOk = Object.values(results).every((r) => r.hlOk && r.bvOk);
        return {
          pass: allOk,
          summary: allOk
            ? `Native (${results.native.hlLatency.p50Ms}ms), Taro (${results.taro.hlLatency.p50Ms}ms), UniApp Vue3 (${results['uniapp-vue3'].hlLatency.p50Ms}ms) all passed HL+BV`
            : `Stack failure: ${JSON.stringify(results)}`,
          metrics: results
        };
      }
    })
  );

  // S2.2: WXS Semantic Fidelity (Baseline + Edge Probes)
  cases.push(
    await runBenchCase({
      id: 'S2.2',
      name: 'WXS Constructor & getRegExp Semantics (8 Types, Escapes, Comments, Numbers)',
      kind: 'baseline',
      severity: 'P0',
      category: 'wxs-fidelity',
      fn: async () =>
        withTempDir('mp-bench-s2-wxs-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxs': `
              function inspect(arr, obj, s, n, b) {
                var r1 = getRegExp('^\\d+-([a-z]+)-\\1$', 'i');
                var r2 = getRegExp('\\\\w+\\\\.png');
                var d = getDate(1700000000000);
                return [
                  arr.constructor,
                  obj['constructor'],
                  s.constructor,
                  (123).constructor,
                  b.constructor,
                  d.constructor,
                  r1.constructor,
                  r1.test('42-foo-foo') ? 'M1' : 'F1',
                  r2.test('hero.png') ? 'M2' : 'F2'
                ].join('|');
              }
              module.exports = { inspect: inspect };
            `,
            'pages/index/index.wxml': `
              <wxs src="./index.wxs" module="u" />
              <view id="out">{{u.inspect(arr, obj, str, num, bool)}}</view>
            `,
            'pages/index/index.js': 'Page({ data: { arr: [1], obj: { a: 1 }, str: "hi", num: 7, bool: true } });'
          });

          const provider = createHeadlessLogicProvider();
          try {
            const sess = await provider.open(rootDir, { id: 'S2.2', ac: 'S2.2', route: '/pages/index/index', steps: [] });
            try {
              const target = await sess.resolveTarget({ id: 'out' });
              const expected = 'Array|Object|String|Number|Boolean|Date|RegExp|M1|M2';
              const actual = target.textContent.trim();
              const pass = actual === expected;
              return {
                pass,
                summary: pass ? `WXS evaluated exact: ${actual}` : `Expected ${expected}, got ${actual}`,
                metrics: { actual, expected }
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

  // S2.3 PROBE: WXS Advanced Syntax Edge Cases (optional chaining, delete/++, ternary getRegExp)
  cases.push(
    await runBenchCase({
      id: 'S2.3',
      name: '[Probe] WXS Transform Edge Cases (optional chaining, delete .constructor, ternary getRegExp)',
      kind: 'probe',
      severity: 'P2',
      category: 'wxs-fidelity',
      fn: async () => {
        const samples = [
          { label: 'optional-chain-member', code: 'var x = a?.b.constructor;' },
          { label: 'delete-constructor', code: 'delete obj.constructor;' },
          { label: 'ternary-getRegExp', code: "var r = getRegExp(mode === 'a\\b' ? '\\d+' : '\\w+');" }
        ];
        const results = {};
        let allValid = true;
        for (const s of samples) {
          const out = transformWxsSemantics(s.code);
          let syntaxOk = true;
          let runtimeOk = true;
          let errMsg = null;
          try {
            const { Script } = await import('node:vm');
            if (s.label === 'optional-chain-member') {
              const ctx = { a: { b: [1, 2] }, x: null };
              new Script(out).runInNewContext(ctx);
              if (ctx.x !== 'Array') {
                runtimeOk = false;
                errMsg = `Expected x === 'Array', got ${ctx.x}`;
              }
            } else if (s.label === 'delete-constructor') {
              const ctx = { obj: { constructor: 42 } };
              new Script(`'use strict';\n${out}`).runInNewContext(ctx);
              if ('constructor' in ctx.obj && Object.prototype.hasOwnProperty.call(ctx.obj, 'constructor')) {
                runtimeOk = false;
                errMsg = 'delete obj.constructor failed to remove own property';
              }
            } else {
              new Script(out);
            }
          } catch (e) {
            syntaxOk = !(e instanceof SyntaxError);
            runtimeOk = false;
            errMsg = e.message;
          }
          let semanticOk = syntaxOk && runtimeOk;
          if (s.label === 'ternary-getRegExp' && out.includes("'a\\\\b'")) {
            semanticOk = false;
            errMsg = "Non-pattern condition literal 'a\\b' was corrupted to 'a\\\\b'";
          }
          if (!semanticOk) allValid = false;
          results[s.label] = { input: s.code, output: out.slice(0, 140), syntaxOk, runtimeOk, semanticOk, errMsg };
        }
        return {
          pass: allValid,
          summary: allValid
            ? 'All WXS edge syntax transforms produced valid JS without corruption'
            : `Failed WXS cases: ${Object.entries(results).filter(([, v]) => !v.semanticOk).map(([k]) => k).join(', ')}`,
          metrics: results,
          finding: {
            rootCause: 'wxs-shim.mjs:496,625,589-610 breaks on ?.b.constructor, delete x.constructor, and non-pattern string literals in getRegExp arg 1',
            observed: results
          }
        };
      }
    })
  );

  // S2.4: Virtual miniprogram_npm, Bare/Root-Relative JS, JSONC & Virtual custom-tab-bar
  cases.push(
    await runBenchCase({
      id: 'S2.4',
      name: 'Virtual miniprogram_npm (Scoped + Unscoped), Bare/Root JS, JSONC & Virtual custom-tab-bar',
      kind: 'baseline',
      severity: 'P0',
      category: 'module-overlay',
      fn: async () =>
        withTempDir('mp-bench-s2-npm-', async (rootDir) => {
          await writeTree(rootDir, {
            'package.json': JSON.stringify({
              name: 'bench-npm',
              dependencies: { '@demo/ui': '1.0.0', 'mini-util': '1.0.0' }
            }),
            'project.config.json': `\uFEFF{\n  // JSONC comment\n  "appid": "touristappid",\n  "miniprogramRoot": ".",\n}`,
            'app.json': `{\n  /* block comment */\n  "pages": ["pages/index/index"],\n  "tabBar": { "custom": true, "list": [{ "pagePath": "pages/index/index", "text": "首页" }] },\n  "usingComponents": { "ui-tag": "@demo/ui/tag/index" },\n}`,
            'app.js': 'App({});\n',
            'utils/greet.js': 'module.exports = { hi: (x) => "HELLO_" + x };\n',
            'node_modules/mini-util/package.json': JSON.stringify({ name: 'mini-util', main: 'index.js' }),
            'node_modules/mini-util/index.js': 'module.exports = { double: (n) => n * 2 };\n',
            'node_modules/@demo/ui/package.json': JSON.stringify({ name: '@demo/ui', miniprogram: 'dist' }),
            'node_modules/@demo/ui/dist/tag/index.json': JSON.stringify({ component: true }),
            'node_modules/@demo/ui/dist/tag/index.wxml': '<view class="tag-pill">{{label}}</view>',
            'node_modules/@demo/ui/dist/tag/index.js': 'Component({ properties: { label: { type: String, value: "" } } });',
            'pages/index/index.json': `{\n  // trailing comma\n  "navigationBarTitleText": "JSONC_OK",\n}`,
            'pages/index/index.wxml': '<view><!-- comment between if/else --><view wx:if="{{false}}">NO</view><!-- mid comment --><view wx:else id="msg">{{msg}}</view><ui-tag label="{{tag}}" /></view>',
            'pages/index/index.js': `
              const greet = require('/utils/greet');
              const util = require('mini-util');
              Page({
                data: { msg: greet.hi(util.double(21)), tag: 'SCOPED_NPM_OK' }
              });
            `
          });

          const provider = createHeadlessLogicProvider();
          try {
            const sess = await provider.open(rootDir, { id: 'S2.4', ac: 'S2.4', route: '/pages/index/index', steps: [] });
            try {
              const hasMsg = await sess.hasText('HELLO_42');
              const hasTag = await sess.hasText('SCOPED_NPM_OK');
              const navTitle = await sess.navTitle();
              const tplShorthand = rewriteTemplateDataShorthand('{{ title, ...rest }}');
              const arrClass = rewriteWxmlClassArrayValue("{{['a', ok && 'b', ['c']]}}");
              const jsoncOk = parseJsonLenient('\uFEFF{ /* c */ "k": [1, 2,], }').k.length === 2;
              const pass =
                hasMsg &&
                hasTag &&
                navTitle === 'JSONC_OK' &&
                tplShorthand === '{{title: title, ...rest}}' &&
                arrClass?.includes('a') &&
                jsoncOk;
              return {
                pass,
                summary: pass
                  ? 'Virtual scoped/unscoped npm, root-relative require, JSONC+BOM, wx:if comment strip & virtual custom-tab-bar all passed'
                  : `hasMsg=${hasMsg} hasTag=${hasTag} navTitle=${navTitle}`,
                metrics: { hasMsg, hasTag, navTitle, tplShorthand, arrClass, jsoncOk }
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

  // S2.5 PROBE: WXML/Overlay Edge Bugs (pages/theme/theme.json skipped by ROOT_CONFIG_JSON_NAMES, indexed class array, native MapContext bugs)
  cases.push(
    await runBenchCase({
      id: 'S2.5',
      name: '[Probe] Native Shims & Overlay Edge Bugs (MapContext null fn, WXML map prop binding, theme.json global component, class array index)',
      kind: 'probe',
      severity: 'P1',
      category: 'runtime-shims',
      fn: async () =>
        withTempDir('mp-bench-s2-edge-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({
              pages: ['pages/theme/theme'],
              usingComponents: { 'g-badge': '/components/g-badge/index' }
            }),
            'app.js': 'App({});\n',
            'components/g-badge/index.json': JSON.stringify({ component: true }),
            'components/g-badge/index.wxml': '<view id="gBadge">GLOBAL_BADGE_OK</view>',
            'components/g-badge/index.js': 'Component({});',
            'pages/theme/theme.json': JSON.stringify({}),
            'pages/theme/theme.wxml': `
              <view>
                <g-badge />
                <map id="m1" latitude="39.9" longitude="116.4" markers="{{customPins}}" />
              </view>
            `,
            'pages/theme/theme.js': `Page({
              data: {
                customPins: [{ id: 7, latitude: 39.91, longitude: 116.41, title: 'PIN_A' }],
                mapApiErr: null,
                markerCount: -1
              },
              onReady() {
                const ctx = wx.createMapContext('m1');
                ctx.setCenterOffset({
                  offset: [0.5, 0.5],
                  success: () => { this.setData({ mapApiErr: 'NONE' }); },
                  fail: (err) => { this.setData({ mapApiErr: String(err && err.errMsg || err) }); }
                });
              }
            });`
          });

          const provider = createHeadlessLogicProvider();
          try {
            const sess = await provider.open(rootDir, { id: 'S2.5', ac: 'S2.5', route: '/pages/theme/theme', steps: [] });
            try {
              await sess.wait(80);
              const d = (await sess.pageDataSnapshot())?.data || {};
              const hasGlobalBadge = await sess.hasText('GLOBAL_BADGE_OK');
              const mapSnap = sess.session.__getMapSnapshot?.('m1') || null;
              const mapMarkersBound = (mapSnap?.markers?.length || 0) === 1;
              const mapSetCenterOk = d.mapApiErr === 'NONE';
              const indexedCls = rewriteWxmlClassArrayValue("{{[[a, b][0], 'fixed']}}");
              const indexedClsOk = indexedCls === "{{([a, b][0])||''}} fixed";

              const pass = hasGlobalBadge && mapMarkersBound && mapSetCenterOk && indexedClsOk;
              return {
                pass,
                summary: pass
                  ? 'All 4 shim/overlay edge probes passed'
                  : `Gaps: themePageGlobalComp=${hasGlobalBadge}, mapWxmlMarkersBound=${mapMarkersBound}, mapSetCenterOffsetOk=${mapSetCenterOk} (${d.mapApiErr}), indexedClassOk=${indexedClsOk}`,
                metrics: {
                  hasGlobalBadge,
                  mapMarkersBound,
                  mapMarkerCount: mapSnap?.markers?.length ?? 0,
                  mapSetCenterOk,
                  mapApiErr: d.mapApiErr,
                  indexedCls,
                  indexedClsOk
                },
                finding: {
                  rootCause: 'wxml-overlay.mjs:851 (basename check skips pages/theme/theme.json), native-shims/common.mjs:210 (missing path/fs imports), map-shim.mjs:295 (passes null fn to invokeWxAsync), wxml-overlay.mjs:75 (naive [..] check breaks [a,b][0])',
                  observed: { hasGlobalBadge, mapMarkersBound, mapSetCenterOk, indexedClsOk }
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

  // S2.6 PROBE: Frozen Component(Object.freeze(...)) & WXML normalizeWxmlFidelity quote-in-mustache edge
  cases.push(
    await runBenchCase({
      id: 'S2.6',
      name: '[Probe] Frozen Component Definition & Mustache Inner Quotes in WXML',
      kind: 'probe',
      severity: 'P2',
      category: 'runtime-shims',
      fn: async () =>
        withTempDir('mp-bench-s2-frozen-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({ usingComponents: { 'f-comp': '/components/f-comp/index' } }),
            'pages/index/index.wxml': '<view><f-comp /></view>',
            'pages/index/index.js': 'Page({});',
            'components/f-comp/index.json': JSON.stringify({ component: true }),
            'components/f-comp/index.wxml': '<view id="fOut">FROZEN_OK</view>',
            'components/f-comp/index.js': 'Component(Object.freeze({ data: {}, methods: {} }));'
          });

          const rawTag = `<view data-a="{{ fmt('}}') }}" data-a="override">X</view>`;
          const normTag = normalizeWxmlFidelity(rawTag);
          const mustachePreserved = normTag.includes('data-a="override"') && !normTag.includes("fmt('}}')");

          let frozenBootOk = false;
          let frozenErr = null;
          const provider = createHeadlessLogicProvider();
          try {
            const sess = await provider.open(rootDir, { id: 'S2.6', ac: 'S2.6', route: '/pages/index/index', steps: [] });
            try {
              frozenBootOk = await sess.hasText('FROZEN_OK');
            } finally {
              await sess.close();
            }
          } catch (e) {
            frozenErr = String(e?.message || e);
          } finally {
            await provider.dispose();
          }

          const pass = frozenBootOk && mustachePreserved;
          return {
            pass,
            summary: pass
              ? 'Frozen Component() booted cleanly and mustache quotes parsed accurately'
              : `Gaps: frozenBootOk=${frozenBootOk} (${frozenErr || 'ok'}), mustachePreserved=${mustachePreserved}`,
            metrics: { frozenBootOk, frozenErr, mustachePreserved, normTag },
            finding: {
              rootCause: 'framework-shims.mjs:592 mutates def.created directly on frozen object; wxml-overlay.mjs:418 ignores inner quotes inside {{...}}',
              observed: { frozenBootOk, frozenErr, mustachePreserved }
            }
          };
        })
    })
  );

  return summarizeSuite(
    'S2',
    'Multi-Stack Compilation Fidelity (Native/Taro/UniApp), WXS, Virtual NPM & Native Shims',
    cases,
    performance.now() - tSuite0
  );
}
