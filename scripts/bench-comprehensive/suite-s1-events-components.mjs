import { performance } from 'node:perf_hooks';
import { createHeadlessLogicProvider } from '../../src/providers/headless-logic.mjs';
import { createMcpToolset } from '../../src/mcp/tools.mjs';
import { writeTree, withTempDir, parseToolJson, runBenchCase, summarizeSuite } from './helpers.mjs';

function buildDepthTree(depth) {
  let node = { type: 'leaf', label: `LEAF_D${depth}`, sourcePath: `src_${depth}` };
  for (let d = depth - 1; d >= 1; d -= 1) {
    node = { type: 'branch', title: `LVL_${d}`, children: [node] };
  }
  return [node];
}

export async function runSuiteS1({ quick = false } = {}) {
  const tSuite0 = performance.now();
  const cases = [];

  // S1.1: Deep Recursive Component Query Piercing & Direct Ref vs Selector Latency Curve
  cases.push(
    await runBenchCase({
      id: 'S1.1',
      name: 'Deep Recursive Component Tree Query Piercing & Ref/NodeId Latency Scaling',
      kind: 'baseline',
      severity: 'P0',
      category: 'component-query',
      fn: async () =>
        withTempDir('mp-bench-s1-depth-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({
              usingComponents: { 'rec-node': '/components/rec-node/index' }
            }),
            'pages/index/index.wxml':
              '<view id="page-root"><rec-node id="rootNode" nodes="{{nodes}}" bindleafhit="onLeafHit" /></view>',
            'pages/index/index.js': `Page({
              data: { nodes: [], hits: [] },
              setTree(nodes) { this.setData({ nodes }); },
              onLeafHit(e) {
                this.setData({ hits: [...this.data.hits, e.detail.sourcePath] });
              }
            });`,
            'components/rec-node/index.json': JSON.stringify({
              component: true,
              usingComponents: { 'rec-node': './index' }
            }),
            'components/rec-node/index.wxml': `
              <block wx:for="{{nodes}}" wx:key="title">
                <view wx:if="{{item.type == 'branch'}}" class="branch-box">
                  <rec-node nodes="{{item.children}}" />
                </view>
                <view wx:else class="leaf-host" catchtap="onLeafTap" data-source-path="{{item.sourcePath}}">
                  <view id="deepLeaf" class="leaf-label">{{item.label}}</view>
                </view>
              </block>
            `,
            'components/rec-node/index.js': `Component({
              properties: { nodes: { type: Array, value: [] } },
              methods: {
                onLeafTap(e) {
                  this.triggerEvent('leafHit', { sourcePath: e.currentTarget.dataset.sourcePath }, { bubbles: true, composed: true });
                }
              }
            });`
          });

          const depths = quick ? [1, 5, 10] : [1, 5, 10, 15];
          const curve = [];
          const toolset = createMcpToolset();
          try {
            const launch = parseToolJson(
              await toolset.callTool('mp_launch', {
                artifact: rootDir,
                provider: 'headless-logic'
              })
            );
            const entry = launch.sessionId;
            for (const d of depths) {
              // Update page tree directly via a fresh session per depth to measure exact cold query+ref tap
              const provider = createHeadlessLogicProvider();
              try {
                const sess = await provider.open(rootDir, {
                  id: `D-${d}`,
                  ac: 'S1.1',
                  route: '/pages/index/index',
                  steps: []
                });
                try {
                  const pg = sess.session.currentPageInstance;
                  pg.setTree(buildDepthTree(d));
                  await sess.waitForStable({ timeoutMs: 800, stableFrames: 2, pollMs: 15 });

                  const tSel0 = performance.now();
                  const resolved = await sess.resolveTarget({ selector: '#deepLeaf', timeoutMs: 2500 });
                  const queryMs = Math.round((performance.now() - tSel0) * 100) / 100;

                  const tRefTap0 = performance.now();
                  await sess.tap({ nodeId: resolved.nodeId });
                  const refTapMs = Math.round((performance.now() - tRefTap0) * 100) / 100;

                  const tCssTap0 = performance.now();
                  await sess.tap({ selector: '#deepLeaf' });
                  const cssTapMs = Math.round((performance.now() - tCssTap0) * 100) / 100;

                  const snap = await sess.pageDataSnapshot();
                  const hits = snap?.data?.hits || [];
                  const ok =
                    resolved.textContent.includes(`LEAF_D${d}`) &&
                    hits.length === 2 &&
                    hits[0] === `src_${d}` &&
                    hits[1] === `src_${d}`;
                  curve.push({ depth: d, ok, queryMs, refTapMs, cssTapMs, hitsCount: hits.length });
                } finally {
                  await sess.close();
                }
              } finally {
                await provider.dispose();
              }
            }
            await toolset.callTool('mp_close', { sessionId: entry });
          } finally {
            await toolset.closeAll();
          }

          const allOk = curve.every((c) => c.ok);
          return {
            pass: allOk,
            summary: allOk
              ? `All ${curve.length} recursion depths (${depths.join(',')}) pierced & bubbled cleanly`
              : `Depth failures: ${curve.filter((c) => !c.ok).map((c) => c.depth).join(',')}`,
            metrics: { curve }
          };
        })
    })
  );

  // S1.2: Full Tap Event Phase Matrix (capture-bind, capture-catch, mut-bind, catchtap="true", dynamic empty catchtap="", mark:*)
  cases.push(
    await runBenchCase({
      id: 'S1.2',
      name: 'Tap Event Phase Matrix (capture/catch/mut-bind/empty-catch/mark:*)',
      kind: 'baseline',
      severity: 'P0',
      category: 'event-fidelity',
      fn: async () =>
        withTempDir('mp-bench-s1-phases-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxml': `
              <view class="root" mark:outer="root" mark:shared="from-root" capture-bind:tap="onRootCap" mut-bind:tap="onRootMut" bindtap="onRootBub">
                <view class="mid" mark:mid="mid" mark:shared="from-mid" capture-bind:tap="onMidCap" mut-bind:tap="onMidMut" bindtap="onMidBub">
                  <view id="btnNormal" catchtap="{{isLocked ? 'noop' : ''}}" bindtap="onLeafBub" mark:leaf="leaf">NORMAL</view>
                </view>
                <view class="cap-stop" capture-catch:tap="onCapCatch">
                  <view id="btnBlocked" bindtap="onShouldNotFire">BLOCKED</view>
                </view>
                <view class="catch-true-outer" bindtap="onCatchTrueParent">
                  <view id="btnCatchTrue" catchtap="true">CATCH_TRUE</view>
                </view>
              </view>
            `,
            'pages/index/index.js': `Page({
              data: { isLocked: false, trace: [], lastMark: null, blockedFired: false, catchTrueLeaked: false },
              push(tag, e) {
                this.setData({ trace: [...this.data.trace, tag], lastMark: e.mark || null });
              },
              onRootCap(e) { this.push('root-cap', e); },
              onMidCap(e) { this.push('mid-cap', e); },
              onLeafBub(e) { this.push('leaf-bub', e); },
              onMidMut(e) { this.push('mid-mut', e); },
              onMidBub(e) { this.push('mid-bub', e); },
              onRootMut(e) { this.push('root-mut', e); },
              onRootBub(e) { this.push('root-bub', e); },
              onCapCatch(e) { this.push('cap-catch', e); },
              onShouldNotFire() { this.setData({ blockedFired: true }); },
              onCatchTrueParent() { this.setData({ catchTrueLeaked: true }); },
              noop() {}
            });`
          });

          const provider = createHeadlessLogicProvider();
          try {
            const sess = await provider.open(rootDir, {
              id: 'S1.2',
              ac: 'S1.2',
              route: '/pages/index/index',
              steps: []
            });
            try {
              await sess.tap({ id: 'btnNormal' });
              const d1 = (await sess.pageDataSnapshot())?.data || {};
              const expectedOrder = ['root-cap', 'mid-cap', 'leaf-bub', 'mid-mut', 'mid-bub', 'root-bub'];
              const orderOk = JSON.stringify(d1.trace) === JSON.stringify(expectedOrder);
              const markOk =
                d1.lastMark?.outer === 'root' &&
                d1.lastMark?.mid === 'mid' &&
                d1.lastMark?.leaf === 'leaf' &&
                d1.lastMark?.shared === 'from-mid';

              await sess.tap({ id: 'btnBlocked' });
              const d2 = (await sess.pageDataSnapshot())?.data || {};
              const capCatchOk = d2.blockedFired === false && d2.trace.includes('cap-catch');

              await sess.tap({ id: 'btnCatchTrue' });
              const d3 = (await sess.pageDataSnapshot())?.data || {};
              const catchTrueOk = d3.catchTrueLeaked === false;

              const pass = orderOk && markOk && capCatchOk && catchTrueOk;
              return {
                pass,
                summary: pass
                  ? 'capture/mut-bind/bubble order, empty dynamic catchtap="", mark:* merge, capture-catch & catchtap="true" all exact'
                  : `Mismatch: orderOk=${orderOk} markOk=${markOk} capCatchOk=${capCatchOk} catchTrueOk=${catchTrueOk}`,
                metrics: { trace: d1.trace, expectedOrder, lastMark: d1.lastMark, capCatchOk, catchTrueOk }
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

  // S1.3: Cross-Component triggerEvent & selectOwnerComponent Matrix (slotted !composed, composed, camel/hyphen)
  cases.push(
    await runBenchCase({
      id: 'S1.3',
      name: 'Cross-Component triggerEvent (camel/hyphen/!composed/composed) & selectOwnerComponent',
      kind: 'baseline',
      severity: 'P0',
      category: 'event-fidelity',
      fn: async () =>
        withTempDir('mp-bench-s1-trigger-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({
              usingComponents: {
                'outer-box': '/components/outer-box/index',
                'inner-btn': '/components/inner-btn/index'
              }
            }),
            'pages/index/index.wxml': `
              <view id="pgWrap" bindcustomtap="onPageCamel" bindcustom-tap="onPageHyphen" bindlocalonly="onPageLocal">
                <outer-box id="outer">
                  <inner-btn id="slottedBtn" />
                </outer-box>
              </view>
            `,
            'pages/index/index.js': `Page({
              data: { pageCamel: 0, pageHyphen: 0, pageLocal: 0, outerOwnerRoute: '', detailWasObj: false },
              onPageCamel(e) {
                this.setData({ pageCamel: this.data.pageCamel + 1, detailWasObj: e.detail !== undefined && typeof e.detail === 'object' });
              },
              onPageHyphen() { this.setData({ pageHyphen: this.data.pageHyphen + 1 }); },
              onPageLocal() { this.setData({ pageLocal: this.data.pageLocal + 1 }); }
            });`,
            'components/outer-box/index.json': JSON.stringify({ component: true }),
            'components/outer-box/index.wxml': `
              <view class="outer-shell" bindlocalonly="onOuterLocal" bindcustomtap="onOuterCamel">
                <slot />
              </view>
            `,
            'components/outer-box/index.js': `Component({
              data: { outerLocal: 0, outerCamel: 0, ownerRoute: '' },
              attached() {
                const o = this.selectOwnerComponent();
                this.setData({ ownerRoute: o && o.route ? o.route : '' });
              },
              methods: {
                onOuterLocal() { this.setData({ outerLocal: this.data.outerLocal + 1 }); },
                onOuterCamel() { this.setData({ outerCamel: this.data.outerCamel + 1 }); }
              }
            });`,
            'components/inner-btn/index.json': JSON.stringify({ component: true }),
            'components/inner-btn/index.wxml': '<view id="fireBtn" bindtap="fireAll">FIRE</view>',
            'components/inner-btn/index.js': `Component({
              methods: {
                fireAll() {
                  this.triggerEvent('customTap', undefined, { bubbles: true, composed: true });
                  this.triggerEvent('custom-tap', { ok: 1 }, { bubbles: true, composed: true });
                  this.triggerEvent('localOnly', { v: 1 }, { bubbles: true, composed: false });
                }
              }
            });`
          });

          const provider = createHeadlessLogicProvider();
          try {
            const sess = await provider.open(rootDir, {
              id: 'S1.3',
              ac: 'S1.3',
              route: '/pages/index/index',
              steps: []
            });
            try {
              await sess.tap({ id: 'fireBtn' });
              const d = (await sess.pageDataSnapshot())?.data || {};
              const outerInst = sess.session.currentPageInstance.selectComponent('#outer');
              const outerData = outerInst?.data || {};
              const pass =
                d.pageCamel === 1 &&
                d.detailWasObj === true &&
                d.pageHyphen === 1 &&
                d.pageLocal === 1 &&
                outerData.outerLocal === 0 &&
                outerData.outerCamel === 1 &&
                outerData.ownerRoute === 'pages/index/index';
              return {
                pass,
                summary: pass
                  ? 'camelCase, hyphenated, undefined detail normalization, slotted !composed boundary & page-owned selectOwnerComponent all passed'
                  : `Mismatch: page=${JSON.stringify(d)} outer=${JSON.stringify(outerData)}`,
                metrics: { pageData: d, outerData }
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

  // S1.4: Hidden Subtree Tap-Target Isolation (hidden="true" & display:none modal masks)
  cases.push(
    await runBenchCase({
      id: 'S1.4',
      name: 'Hidden Subtree Modal Mask Isolation on Component Host Tap',
      kind: 'baseline',
      severity: 'P0',
      category: 'component-tap',
      fn: async () =>
        withTempDir('mp-bench-s1-hidden-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({
              usingComponents: { 'my-picker': '/components/my-picker/index' }
            }),
            'pages/index/index.wxml': '<my-picker id="pickerHost" bindopened="onOpened" />',
            'pages/index/index.js': 'Page({ data: { opened: 0 }, onOpened() { this.setData({ opened: this.data.opened + 1 }); } });',
            'components/my-picker/index.json': JSON.stringify({ component: true }),
            'components/my-picker/index.wxml': `
              <view class="wrap">
                <view hidden="true" class="mask1" catchtap="onWrongMask">HIDDEN_MASK_1</view>
                <view style="display: none;" class="mask2" catchtap="onWrongMask">HIDDEN_MASK_2</view>
                <view class="trigger" bindtap="onOpen">OPEN_PICKER</view>
              </view>
            `,
            'components/my-picker/index.js': `Component({
              data: { wrongCalls: 0 },
              methods: {
                onWrongMask() { this.setData({ wrongCalls: this.data.wrongCalls + 1 }); },
                onOpen() { this.triggerEvent('opened', {}, { bubbles: true, composed: true }); }
              }
            });`
          });

          const provider = createHeadlessLogicProvider();
          try {
            const sess = await provider.open(rootDir, { id: 'S1.4', ac: 'S1.4', route: '/pages/index/index', steps: [] });
            try {
              await sess.tap({ id: 'pickerHost' });
              const d = (await sess.pageDataSnapshot())?.data || {};
              const comp = sess.session.currentPageInstance.selectComponent('#pickerHost');
              const wrongCalls = comp?.data?.wrongCalls ?? -1;
              const pass = d.opened === 1 && wrongCalls === 0;
              return {
                pass,
                summary: pass
                  ? 'Skipped hidden="true" & display:none catchtap masks and tapped visible trigger'
                  : `opened=${d.opened}, wrongCalls=${wrongCalls}`,
                metrics: { opened: d.opened, wrongCalls }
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

  // S1.5 PROBE: Multi-dynamic tap bindings on a single tag (wxml-overlay single data-mp-tap-handler bug)
  cases.push(
    await runBenchCase({
      id: 'S1.5',
      name: '[Probe] Multiple Dynamic Tap Bindings on Same Tag (bindtap + dynamic empty catchtap)',
      kind: 'probe',
      severity: 'P1',
      category: 'event-fidelity',
      fn: async () =>
        withTempDir('mp-bench-s1-multidyn-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxml': `
              <view bindtap="onParent">
                <view id="multiBtn" bindtap="{{primaryHandler}}" catchtap="{{locked ? 'noop' : ''}}">MULTI_DYN</view>
              </view>
            `,
            'pages/index/index.js': `Page({
              data: { primaryHandler: 'onPrimary', locked: false, primaryFired: 0, parentFired: 0 },
              onPrimary() { this.setData({ primaryFired: this.data.primaryFired + 1 }); },
              onParent() { this.setData({ parentFired: this.data.parentFired + 1 }); },
              noop() {}
            });`
          });

          const provider = createHeadlessLogicProvider();
          try {
            const sess = await provider.open(rootDir, { id: 'S1.5', ac: 'S1.5', route: '/pages/index/index', steps: [] });
            try {
              await sess.tap({ id: 'multiBtn' });
              const d = (await sess.pageDataSnapshot())?.data || {};
              const pass = d.primaryFired === 1 && d.parentFired === 1;
              return {
                pass,
                summary: pass
                  ? 'Both dynamic bindtap and empty dynamic catchtap resolved independently'
                  : `Dynamic bindtap clobbered by trailing empty catchtap: primaryFired=${d.primaryFired}, parentFired=${d.parentFired}`,
                metrics: d,
                finding: {
                  rootCause: 'src/core/shims/wxml-overlay.mjs:534-543 stores only one data-mp-tap-handler per tag; framework-shims.mjs:424-440 applies it to all dynamic tap attrs on that tag',
                  observed: d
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

  // S1.6 PROBE: Non-tap event fidelity (longpress mark:* / capture-bind:longpress / catchlongpress="true" / dynamic bindinput)
  cases.push(
    await runBenchCase({
      id: 'S1.6',
      name: '[Probe] Non-Tap Event Fidelity (longpress mark:*, capture-bind:longpress, dynamic bindinput)',
      kind: 'probe',
      severity: 'P1',
      category: 'event-fidelity',
      fn: async () =>
        withTempDir('mp-bench-s1-nontap-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxml': `
              <view mark:zone="lp-zone" capture-bind:longpress="onLpCap">
                <view id="lpBtn" bindlongpress="onLpLeaf">HOLD</view>
              </view>
              <input id="dynInp" bindinput="{{inpHandler}}" value="" />
            `,
            'pages/index/index.js': `Page({
              data: { inpHandler: 'onDynInput', lpCapFired: false, lpMark: null, inpVal: '' },
              onLpCap() { this.setData({ lpCapFired: true }); },
              onLpLeaf(e) { this.setData({ lpMark: e.mark || null }); },
              onDynInput(e) { this.setData({ inpVal: e.detail.value || '' }); }
            });`
          });

          const provider = createHeadlessLogicProvider();
          try {
            const sess = await provider.open(rootDir, { id: 'S1.6', ac: 'S1.6', route: '/pages/index/index', steps: [] });
            try {
              await sess.longpress({ id: 'lpBtn' });
              await sess.input({ id: 'dynInp', value: 'hello-dyn' });
              const d = (await sess.pageDataSnapshot())?.data || {};
              const lpMarkOk = d.lpMark?.zone === 'lp-zone';
              const lpCapOk = d.lpCapFired === true;
              const dynInpOk = d.inpVal === 'hello-dyn';
              const pass = lpMarkOk && lpCapOk && dynInpOk;
              return {
                pass,
                summary: pass
                  ? 'Non-tap events support mark:*, capture-bind, and dynamic handler bindings'
                  : `Gaps: lpMarkOk=${lpMarkOk}, lpCapOk=${lpCapOk}, dynInpOk=${dynInpOk}`,
                metrics: { lpMarkOk, lpCapOk, dynInpOk, data: d },
                finding: {
                  rootCause: 'event-fidelity-shim.mjs:611 early-returns for eventName !== "tap"; wxml-overlay.mjs:17 only tracks TAP_EVENT_ATTRS',
                  observed: { lpMarkOk, lpCapOk, dynInpOk }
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

  // S1.7 PROBE: <form bindsubmit> inside capture-bind:tap ancestor
  cases.push(
    await runBenchCase({
      id: 'S1.7',
      name: '[Probe] <form bindsubmit> Preserved Inside capture-bind:tap Ancestor',
      kind: 'probe',
      severity: 'P1',
      category: 'event-fidelity',
      fn: async () =>
        withTempDir('mp-bench-s1-form-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxml': `
              <view capture-bind:tap="onTrackTap">
                <form bindsubmit="onFormSubmit">
                  <input name="title" value="Order-99" />
                  <button id="submitBtn" form-type="submit">SUBMIT</button>
                </form>
              </view>
            `,
            'pages/index/index.js': `Page({
              data: { tracked: 0, submitted: false, submittedTitle: '' },
              onTrackTap() { this.setData({ tracked: this.data.tracked + 1 }); },
              onFormSubmit(e) { this.setData({ submitted: true, submittedTitle: e.detail?.value?.title || '' }); }
            });`
          });

          const provider = createHeadlessLogicProvider();
          try {
            const sess = await provider.open(rootDir, { id: 'S1.7', ac: 'S1.7', route: '/pages/index/index', steps: [] });
            try {
              await sess.tap({ id: 'submitBtn' });
              const d = (await sess.pageDataSnapshot())?.data || {};
              const pass = d.tracked === 1 && d.submitted === true && d.submittedTitle === 'Order-99';
              return {
                pass,
                summary: pass
                  ? '<form bindsubmit> fired alongside ancestor capture-bind:tap'
                  : `Form submit broken under enhanced tap dispatch: tracked=${d.tracked}, submitted=${d.submitted}`,
                metrics: d,
                finding: {
                  rootCause: 'event-fidelity-shim.mjs:645-702 handles <navigator> but omits <form> submit/reset delegation when needsEnhanced === true',
                  observed: d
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

  // S1.8 PROBE: Stale event.mark leakage across subsequent unmarked triggerEvent
  cases.push(
    await runBenchCase({
      id: 'S1.8',
      name: '[Probe] No Stale event.mark Leakage Across Subsequent Unmarked triggerEvent',
      kind: 'probe',
      severity: 'P2',
      category: 'event-fidelity',
      fn: async () =>
        withTempDir('mp-bench-s1-markleak-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({ usingComponents: { 'x-card': '/components/x-card/index' } }),
            'pages/index/index.wxml': '<x-card id="card" bindping="onPing" />',
            'pages/index/index.js': `Page({
              data: { marks: [] },
              onPing(e) { this.setData({ marks: [...this.data.marks, e.mark || null] }); }
            });`,
            'components/x-card/index.json': JSON.stringify({ component: true }),
            'components/x-card/index.wxml': `
              <view id="markedBtn" mark:tag="first" bindtap="onTap">A</view>
              <view id="plainBtn" bindtap="onTap">B</view>
            `,
            'components/x-card/index.js': `Component({
              methods: {
                onTap() { this.triggerEvent('ping', { ok: true }, { bubbles: true, composed: true }); },
                fireProgrammatically() { this.triggerEvent('ping', { prog: true }, { bubbles: true, composed: true }); }
              }
            });`
          });

          const provider = createHeadlessLogicProvider();
          try {
            const sess = await provider.open(rootDir, { id: 'S1.8', ac: 'S1.8', route: '/pages/index/index', steps: [] });
            try {
              await sess.tap({ id: 'markedBtn' });
              // Now call programmatic triggerEvent directly (no tap interaction)
              const card = sess.session.currentPageInstance.selectComponent('#card');
              card.fireProgrammatically();
              await sess.waitForStable({ timeoutMs: 400, stableFrames: 2, pollMs: 15 });
              const d = (await sess.pageDataSnapshot())?.data || {};
              const firstHadMark = d.marks?.[0]?.tag === 'first';
              const secondLeakedMark = Boolean(d.marks?.[1]?.tag);
              const pass = firstHadMark && !secondLeakedMark;
              return {
                pass,
                summary: pass
                  ? 'Programmatic triggerEvent carried no stale mark from previous tap'
                  : `Stale mark leaked onto later programmatic triggerEvent: marks=${JSON.stringify(d.marks)}`,
                metrics: { marks: d.marks },
                finding: {
                  rootCause: 'event-fidelity-shim.mjs:181-185 persists instance.__lastInteractionEvent__ without clearing it in finally',
                  observed: d.marks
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

  // S1.9: Sibling Component Scope Prefix Isolation (`c-1` vs `c-10`)
  cases.push(
    await runBenchCase({
      id: 'S1.9',
      name: 'Sibling Component Scope Isolation & Prefix Boundary Safety',
      kind: 'baseline',
      severity: 'P1',
      category: 'component-query',
      fn: async () =>
        withTempDir('mp-bench-s1-iso-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({ usingComponents: { 'item-box': '/components/item-box/index' } }),
            'pages/index/index.wxml': `
              <block wx:for="{{list}}" wx:key="id">
                <item-box id="box-{{item.id}}" label="{{item.label}}" />
              </block>
            `,
            'pages/index/index.js': `Page({
              data: {
                list: Array.from({ length: 12 }, (_, i) => ({ id: i + 1, label: 'ITEM_' + (i + 1) }))
              }
            });`,
            'components/item-box/index.json': JSON.stringify({ component: true }),
            'components/item-box/index.wxml': '<view class="inner-pill">{{label}}</view>',
            'components/item-box/index.js': 'Component({ properties: { label: { type: String, value: "" } } });'
          });

          const provider = createHeadlessLogicProvider();
          try {
            const sess = await provider.open(rootDir, { id: 'S1.9', ac: 'S1.9', route: '/pages/index/index', steps: [] });
            try {
              const page = await sess.handle.currentPage();
              const allPills = await page.$$('.inner-pill');
              const box1 = await page.$('#box-1');
              const box1Pills = box1 ? await box1.$$('.inner-pill') : [];
              const box1Text = box1Pills.length === 1 ? await box1Pills[0].text() : null;
              const pass = allPills.length === 12 && box1Pills.length === 1 && box1Text?.trim() === 'ITEM_1';
              return {
                pass,
                summary: pass
                  ? `Page pierced all 12 component pills; #box-1 stayed isolated (1 pill: ${box1Text?.trim()})`
                  : `Isolation error: allPills=${allPills.length}, box1Pills=${box1Pills.length}, box1Text=${box1Text}`,
                metrics: { allPills: allPills.length, box1Pills: box1Pills.length, box1Text }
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

  // S1.10 PROBE: Navigator fires despite capture-catch / inner catchtap, attached() triggerEvent & host bindtap vs child catchtap
  cases.push(
    await runBenchCase({
      id: 'S1.10',
      name: '[Probe] Event Edge Cases (navigator after stop, attached() triggerEvent, host bindtap vs child catchtap)',
      kind: 'probe',
      severity: 'P1',
      category: 'event-fidelity',
      fn: async () =>
        withTempDir('mp-bench-s1-edge3-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index', 'pages/other/index'] }),
            'app.js': 'App({});\n',
            'pages/other/index.json': JSON.stringify({}),
            'pages/other/index.wxml': '<view>OTHER</view>',
            'pages/other/index.js': 'Page({});',
            'pages/index/index.json': JSON.stringify({
              usingComponents: {
                'boot-emit': '/components/boot-emit/index',
                'card-del': '/components/card-del/index'
              }
            }),
            'pages/index/index.wxml': `
              <view>
                <boot-emit bindbootready="onBootReady" />
                <card-del id="cardHost" bindtap="onCardTap" binddel="onDel" />
                <view capture-catch:tap="onStopNav">
                  <navigator url="/pages/other/index">
                    <view id="navChild">GO_OTHER</view>
                  </navigator>
                </view>
              </view>
            `,
            'pages/index/index.js': `Page({
              data: { bootReady: false, cardTapped: 0, delTapped: 0, stopNavFired: 0 },
              onBootReady() { this.setData({ bootReady: true }); },
              onCardTap() { this.setData({ cardTapped: this.data.cardTapped + 1 }); },
              onDel() { this.setData({ delTapped: this.data.delTapped + 1 }); },
              onStopNav() { this.setData({ stopNavFired: this.data.stopNavFired + 1 }); }
            });`,
            'components/boot-emit/index.json': JSON.stringify({ component: true }),
            'components/boot-emit/index.wxml': '<view>BOOT</view>',
            'components/boot-emit/index.js': `Component({
              attached() {
                this.triggerEvent('bootReady', { ok: true }, { bubbles: true, composed: true });
              }
            });`,
            'components/card-del/index.json': JSON.stringify({ component: true }),
            'components/card-del/index.wxml': `
              <view class="card-body">
                <view class="del-btn" catchtap="onDeleteTap">DEL</view>
                <text>CARD_TITLE</text>
              </view>
            `,
            'components/card-del/index.js': `Component({
              methods: {
                onDeleteTap() { this.triggerEvent('del', {}, { bubbles: true, composed: true }); }
              }
            });`
          });

          const provider = createHeadlessLogicProvider();
          try {
            const sess = await provider.open(rootDir, { id: 'S1.10', ac: 'S1.10', route: '/pages/index/index', steps: [] });
            try {
              const dInit = (await sess.pageDataSnapshot())?.data || {};
              const attachedCamelOk = dInit.bootReady === true;

              await sess.tap({ id: 'cardHost' });
              const dCard = (await sess.pageDataSnapshot())?.data || {};
              const hostNotHijackedByDel = dCard.cardTapped === 1 && dCard.delTapped === 0;

              await sess.tap({ id: 'navChild' });
              const rtAfter = await sess.routeInfo();
              const navBlockedByCaptureCatch = rtAfter.route === '/pages/index/index';

              const pass = attachedCamelOk && hostNotHijackedByDel && navBlockedByCaptureCatch;
              return {
                pass,
                summary: pass
                  ? 'attached() camelCase triggerEvent, host bindtap isolation, and capture-catch blocking navigator all passed'
                  : `Gaps: attachedCamelOk=${attachedCamelOk}, hostNotHijackedByDel=${hostNotHijackedByDel}, navBlockedByCaptureCatch=${navBlockedByCaptureCatch} (route=${rtAfter.route})`,
                metrics: {
                  attachedCamelOk,
                  hostNotHijackedByDel,
                  navBlockedByCaptureCatch,
                  routeAfterNav: rtAfter.route,
                  cardTapped: dCard.cardTapped,
                  delTapped: dCard.delTapped
                },
                finding: {
                  rootCause: 'event-fidelity-shim.mjs:259 (originRoot missing during attached), headless-logic.mjs:216 (hostHasTap picks firstCatchChild), event-fidelity-shim.mjs:699 (triggerNavigatorIfPresent ignores stopped)',
                  observed: { attachedCamelOk, hostNotHijackedByDel, navBlockedByCaptureCatch }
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
    'S1',
    'Nested Component Query Piercing, Direct Ref Handles & Cross-Component Event Bubbling',
    cases,
    performance.now() - tSuite0
  );
}
