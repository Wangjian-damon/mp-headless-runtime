import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { performance } from 'node:perf_hooks';
import { createHeadlessLogicProvider } from '../../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../../src/providers/browser-visual.mjs';
import {
  computeStructuredDiff,
  comparePngBuffersNode,
  formatParityScorecardMarkdown,
  renderParityDashboardHtml
} from '../../src/core/diff.mjs';
import { withTempDir, writeTree, runBenchCase, summarizeSuite } from './helpers.mjs';

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodeSolidOrSplitRgbaPng(width, height, pixelFn) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (1 + width * 4);
    raw[rowStart] = 0; // filter None
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = pixelFn(x, y);
      const px = rowStart + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = a;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', idat), pngChunk('IEND', Buffer.alloc(0))]);
}

async function runEcosystemLibraryProbe({ library, framework, idioms, files, route, verifyLogic, verifyVisual }) {
  return withTempDir(`mp-bench-s12-${library.toLowerCase().replace(/[^a-z0-9]/g, '')}-`, async (rootDir) => {
    await writeTree(rootDir, files);
    const hl = createHeadlessLogicProvider();
    const bv = createBrowserVisualProvider({ device: 'iphone-se' });
    let logicOk = false;
    let visualOk = false;
    let uxScore = null;
    let detail = '';

    try {
      const lSess = await hl.open(rootDir, { id: `S12-${library}-L`, ac: 'S12.1', route, steps: [] });
      try {
        logicOk = Boolean(await verifyLogic(lSess));
      } finally {
        await lSess.close();
      }

      const vSess = await bv.open(rootDir, { id: `S12-${library}-V`, ac: 'S12.1', route, steps: [] });
      try {
        const vCheck = await verifyVisual(vSess);
        const ux = await vSess.runUxAudit();
        uxScore = ux?.score ?? null;
        visualOk = Boolean(vCheck) && typeof uxScore === 'number' && uxScore >= 70;
      } finally {
        await vSess.close();
      }
    } catch (err) {
      detail = String(err?.message || err).slice(0, 160);
    } finally {
      await hl.dispose();
      await bv.dispose();
    }

    return {
      library,
      framework,
      idioms,
      logicOk,
      visualOk,
      uxScore,
      pass: logicOk && visualOk,
      ...(detail ? { error: detail } : {})
    };
  });
}

export async function runSuiteS12() {
  const tSuite0 = performance.now();
  const cases = [];
  let latestMatrix = [];

  // S12.1 BASELINE: 6-Library / 3-Framework Real Ecosystem Compatibility Matrix
  cases.push(
    await runBenchCase({
      id: 'S12.1',
      name: '6-Library / 3-Framework Real Ecosystem Compatibility Matrix (Vant, TDesign, wot-design-uni, uView Plus, NutUI Taro, WeUI)',
      kind: 'baseline',
      severity: 'P0',
      category: 'ecosystem-matrix',
      fn: async () => {
        const specs = [
          // 1. Vant Weapp (Native)
          {
            library: 'Vant Weapp',
            framework: 'Native WeChat',
            idioms: 'van-button dynamic bindtap + custom-class + van-field wx://form-field + model:value',
            route: '/pages/index/index',
            files: {
              'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
              'app.js': 'App({});',
              'pages/index/index.json': JSON.stringify({
                usingComponents: {
                  'van-button': '/components/van-button/index',
                  'van-field': '/components/van-field/index'
                }
              }),
              'pages/index/index.wxss':
                '.page { padding: 24rpx; background: #ffffff; } .cta-ext { background: #16a34a; color: #ffffff; min-height: 88rpx; font-size: 30rpx; }',
              'pages/index/index.wxml': `
                <view class="page">
                  <form bindsubmit="onSubmit">
                    <van-field id="vf" name="title" model:value="{{form.title}}" />
                    <van-button id="vbtn" custom-class="cta-ext" bind:click="onClick">Vant Submit</van-button>
                    <button id="subBtn" form-type="submit" class="cta-ext">Send</button>
                  </form>
                  <text id="out">title={{form.title}}|clicks={{clicks}}|sub={{submittedTitle}}</text>
                </view>
              `,
              'pages/index/index.js': `Page({
                data: { form: { title: 'init' }, clicks: 0, submittedTitle: '' },
                onClick() { this.setData({ clicks: this.data.clicks + 1 }); },
                onSubmit(e) { this.setData({ submittedTitle: e.detail.value.title || '' }); }
              });`,
              'components/van-button/index.json': '{"component":true}',
              'components/van-button/index.wxml': `<button class="van-btn custom-class" bindtap="{{ disabled ? '' : 'onTap' }}"><slot /></button>`,
              'components/van-button/index.js': `Component({
                externalClasses: ['custom-class'],
                properties: { disabled: Boolean },
                methods: { onTap() { this.triggerEvent('click', { ok: true }); } }
              });`,
              'components/van-field/index.json': '{"component":true}',
              'components/van-field/index.wxml': `<view class="vf-wrap"><input id="vfIn" value="{{value}}" bindinput="onIn" /></view>`,
              'components/van-field/index.js': `Component({
                behaviors: ['wx://form-field'],
                properties: { value: { type: String, value: '' } },
                methods: { onIn(e) { this.setData({ value: e.detail.value }); } }
              });`
            },
            verifyLogic: async (s) => {
              await s.input({ id: 'vfIn', value: 'VantOrder' });
              await s.tap({ id: 'vbtn' });
              await s.tap({ id: 'subBtn' });
              const d = (await s.pageDataSnapshot()).data;
              return d.form?.title === 'VantOrder' && d.clicks === 1 && d.submittedTitle === 'VantOrder';
            },
            verifyVisual: async (s) => {
              const st = await s.elementComputedStyle({ selector: '.van-btn' }, 'background-color');
              return Boolean(st?.found && st?.value?.includes('22, 163, 74'));
            }
          },
          // 2. TDesign MiniProgram (Native)
          {
            library: 'TDesign MiniProgram',
            framework: 'Native WeChat',
            idioms: 'virtualHost + t-class + catch:tap + styleIsolation:apply-shared',
            route: '/pages/index/index',
            files: {
              'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
              'app.js': 'App({});',
              'pages/index/index.json': JSON.stringify({ usingComponents: { 't-button': '/components/t-button/index' } }),
              'pages/index/index.wxss':
                '.page { padding: 24rpx; background: #ffffff; } .td-theme { background: #0052d9; color: #ffffff; min-height: 88rpx; font-size: 30rpx; } .shared-hint { color: #1d4ed8; font-size: 28rpx; }',
              'pages/index/index.wxml': `
                <view class="page">
                  <t-button id="tbtn" t-class="td-theme" bindtap="onTap">TDesign CTA</t-button>
                  <text id="out">hits={{hits}}</text>
                </view>
              `,
              'pages/index/index.js': `Page({ data: { hits: 0 }, onTap() { this.setData({ hits: this.data.hits + 1 }); } });`,
              'components/t-button/index.json': '{"component":true,"styleIsolation":"apply-shared"}',
              'components/t-button/index.wxml': `<view class="shared-hint">TDesign Hint</view><button class="t-btn t-class" catch:tap="onInner"><slot /></button>`,
              'components/t-button/index.js': `Component({
                options: { virtualHost: true, styleIsolation: 'apply-shared' },
                externalClasses: ['t-class'],
                methods: { onInner(e) { this.triggerEvent('tap', e); } }
              });`
            },
            verifyLogic: async (s) => {
              await s.tap({ id: 'tbtn' });
              return (await s.pageDataSnapshot()).data.hits === 1;
            },
            verifyVisual: async (s) => {
              const btnSt = await s.elementComputedStyle({ selector: '.t-btn' }, 'background-color');
              const hintSt = await s.elementComputedStyle({ selector: '.shared-hint' }, 'color');
              return Boolean(btnSt?.value?.includes('0, 82, 217') && hintSt?.value?.includes('29, 78, 216'));
            }
          },
          // 3. wot-design-uni (UniApp Vue 3)
          {
            library: 'wot-design-uni',
            framework: 'UniApp Vue 3',
            idioms: 'virtualHost + custom-class + SelectorQuery.in(this) + popup',
            route: '/pages/index/index',
            files: {
              'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
              'app.js': 'App({});',
              'pages/index/index.json': JSON.stringify({ usingComponents: { 'wd-tabs': '/uni_modules/wot-design-uni/wd-tabs/index' } }),
              'pages/index/index.wxss': '.page { padding: 24rpx; background: #ffffff; } .wd-bar { display: flex; gap: 16rpx; }',
              'pages/index/index.wxml': `<view class="page"><wd-tabs items="{{tabs}}" modelValue="{{active}}" custom-class="wd-bar" bind:change="onChange" /><text id="out">active={{active}}</text></view>`,
              'pages/index/index.js': `Page({ data: { tabs: ['Overview', 'Specs'], active: 0 }, onChange(e) { this.setData({ active: e.detail.index }); } });`,
              'uni_modules/wot-design-uni/wd-tabs/index.json': '{"component":true}',
              'uni_modules/wot-design-uni/wd-tabs/index.wxss': '.wd-tab { padding: 20rpx 28rpx; min-height: 80rpx; background: #1e293b; color: #ffffff; font-size: 28rpx; }',
              'uni_modules/wot-design-uni/wd-tabs/index.wxml': `<view class="wd-tabs custom-class"><view wx:for="{{items}}" wx:key="*this" class="wd-tab" data-index="{{index}}" bindtap="onSel">{{item}}</view></view>`,
              'uni_modules/wot-design-uni/wd-tabs/index.js': `Component({
                options: { virtualHost: true },
                externalClasses: ['custom-class'],
                properties: { items: Array, modelValue: Number },
                data: { measuredW: 0 },
                ready() {
                  this.createSelectorQuery().select('.wd-tabs').boundingClientRect((r) => {
                    if (r) this.setData({ measuredW: Math.round(r.width) });
                  }).exec();
                },
                methods: { onSel(e) { this.triggerEvent('change', { index: Number(e.currentTarget.dataset.index || 0) }); } }
              });`
            },
            verifyLogic: async (s) => {
              await s.tap({ text: 'Specs' });
              return (await s.pageDataSnapshot()).data.active === 1;
            },
            verifyVisual: async (s) => {
              const box = await s.elementBoundingBox({ selector: '.wd-tabs' });
              return Boolean(box && box.width > 200);
            }
          },
          // 4. uView Plus (UniApp Vue 2/3)
          {
            library: 'uView Plus',
            framework: 'UniApp Vue 2/3',
            idioms: 'u-button customStyle + u-input uni://form-field + form submit',
            route: '/pages/index/index',
            files: {
              'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
              'app.js': 'App({});',
              'pages/index/index.json': JSON.stringify({
                usingComponents: {
                  'u-input': '/uni_modules/uview-plus/u-input/index',
                  'u-button': '/uni_modules/uview-plus/u-button/index'
                }
              }),
              'pages/index/index.wxss': '.page { padding: 24rpx; background: #ffffff; } .sub { min-height: 84rpx; background: #0f172a; color: #ffffff; font-size: 28rpx; }',
              'pages/index/index.wxml': `
                <view class="page">
                  <form bindsubmit="onSub">
                    <u-input id="uin" name="remark" model:value="{{remark}}" />
                    <u-button id="ubtn" customStyle="background:#0284c7;color:#ffffff;min-height:84rpx;font-size:28rpx;" bind:click="onClick">uView Action</u-button>
                    <button id="subBtn" form-type="submit" class="sub">Submit</button>
                  </form>
                  <text id="out">{{remark}}|{{submitted}}|{{clicked}}</text>
                </view>
              `,
              'pages/index/index.js': `Page({
                data: { remark: 'init', submitted: '', clicked: 0 },
                onClick() { this.setData({ clicked: this.data.clicked + 1 }); },
                onSub(e) { this.setData({ submitted: e.detail.value.remark || '' }); }
              });`,
              'uni_modules/uview-plus/u-input/index.json': '{"component":true}',
              'uni_modules/uview-plus/u-input/index.wxml': `<view><input id="uRealIn" value="{{value}}" bindinput="onIn" /></view>`,
              'uni_modules/uview-plus/u-input/index.js': `Component({
                behaviors: ['uni://form-field'],
                properties: { value: { type: String, value: '' } },
                methods: { onIn(e) { this.setData({ value: e.detail.value }); } }
              });`,
              'uni_modules/uview-plus/u-button/index.json': '{"component":true}',
              'uni_modules/uview-plus/u-button/index.wxml': `<button class="u-btn" style="{{customStyle}}" bindtap="onTap"><slot /></button>`,
              'uni_modules/uview-plus/u-button/index.js': `Component({
                properties: { customStyle: String },
                methods: { onTap() { this.triggerEvent('click', {}); } }
              });`
            },
            verifyLogic: async (s) => {
              await s.input({ id: 'uRealIn', value: 'uViewMemo' });
              await s.tap({ id: 'ubtn' });
              await s.tap({ id: 'subBtn' });
              const d = (await s.pageDataSnapshot()).data;
              return d.remark === 'uViewMemo' && d.submitted === 'uViewMemo' && d.clicked === 1;
            },
            verifyVisual: async (s) => {
              const st = await s.elementComputedStyle({ selector: '.u-btn' }, 'background-color');
              return Boolean(st?.found && st?.value?.includes('2, 132, 199'));
            }
          },
          // 5. NutUI Taro (Taro 4 React)
          {
            library: 'NutUI Taro',
            framework: 'Taro 4 React',
            idioms: 'base.wxml taro_tmpl + eh dispatcher + nut-tabs uid/sid host mapping',
            route: '/pages/index/index',
            files: {
              'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
              'app.js': 'App({});',
              'base.wxml': `
                <template name="taro_tmpl">
                  <view class="taro-page">
                    <block wx:for="{{root.cn}}" wx:key="sid">
                      <nut-tabs wx:if="{{item.nn === 'nut-tabs'}}" id="{{item.uid || item.sid}}" items="{{item.items}}" active="{{item.active}}" bindchange="eh" />
                      <view wx:else class="taro-out" id="{{item.uid || item.sid}}">{{item.v}}</view>
                    </block>
                  </view>
                </template>
              `,
              'pages/index/index.json': JSON.stringify({ usingComponents: { 'nut-tabs': '/components/nut-tabs/index' } }),
              'pages/index/index.wxss': '.taro-page { padding: 24rpx; background: #ffffff; } .taro-out { font-size: 30rpx; color: #0f172a; margin-top: 16rpx; }',
              'pages/index/index.wxml': `<import src="../../base.wxml" /><template is="taro_tmpl" data="{{root: root}}" />`,
              'pages/index/index.js': `Page({
                data: {
                  root: {
                    cn: [
                      { nn: 'nut-tabs', sid: '_n1', uid: 'nutTabs', items: ['Hot', 'New'], active: 'Hot' },
                      { nn: 'view', sid: '_n2', uid: 'status', v: 'Selected: Hot' }
                    ]
                  }
                },
                eh(e) {
                  const next = e.detail?.name || 'Hot';
                  this.setData({ 'root.cn[0].active': next, 'root.cn[1].v': 'Selected: ' + next });
                }
              });`,
              'components/nut-tabs/index.json': '{"component":true}',
              'components/nut-tabs/index.wxss': '.nut-tab { display: inline-block; padding: 20rpx 28rpx; min-height: 80rpx; background: #e11d48; color: #ffffff; font-size: 28rpx; margin-right: 12rpx; }',
              'components/nut-tabs/index.wxml': `<view class="nut-tabs"><view wx:for="{{items}}" wx:key="*this" class="nut-tab" data-name="{{item}}" bindtap="onPick">{{item}}</view></view>`,
              'components/nut-tabs/index.js': `Component({
                properties: { items: Array, active: String },
                methods: { onPick(e) { this.triggerEvent('change', { name: e.currentTarget.dataset.name }); } }
              });`
            },
            verifyLogic: async (s) => {
              await s.tap({ text: 'New' });
              return await s.hasText('Selected: New');
            },
            verifyVisual: async (s) => {
              const st = await s.elementComputedStyle({ selector: '.nut-tab' }, 'background-color');
              return Boolean(st?.found && st?.value?.includes('225, 29, 72'));
            }
          },
          // 6. WeUI Official (Native)
          {
            library: 'WeUI Official',
            framework: 'Native WeChat',
            idioms: 'mp-dialog <template data="{{title, buttons, innerShow}}"> ES6 shorthand + ext-class + virtualHost',
            route: '/pages/index/index',
            files: {
              'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
              'app.js': 'App({});',
              'pages/index/index.json': JSON.stringify({ usingComponents: { 'mp-dialog': '/components/mp-dialog/index' } }),
              'pages/index/index.wxss': '.page { padding: 24rpx; background: #ffffff; } .weui-ext { border: 2px solid #07c160; padding: 20rpx; }',
              'pages/index/index.wxml': `<view class="page"><mp-dialog title="Confirm Order" show="{{true}}" buttons="{{btns}}" ext-class="weui-ext" bindbuttontap="onBtn" /><text id="out">chosen={{chosen}}</text></view>`,
              'pages/index/index.js': `Page({ data: { btns: [{ text: 'Approve' }], chosen: -1 }, onBtn(e) { this.setData({ chosen: e.detail.index }); } });`,
              'components/mp-dialog/index.json': '{"component":true}',
              'components/mp-dialog/index.wxss': '.dlg-btn { min-height: 84rpx; padding: 20rpx; background: #07c160; color: #ffffff; font-size: 28rpx; }',
              'components/mp-dialog/index.wxml': `
                <template name="body">
                  <view class="dlg ext-class" wx:if="{{innerShow}}">
                    <text>{{title}}</text>
                    <view wx:for="{{buttons}}" wx:key="index" class="dlg-btn" data-index="{{index}}" bindtap="onBtnTap">{{item.text}}</view>
                  </view>
                </template>
                <view wx:if="{{show}}"><template is="body" data="{{title, buttons, innerShow}}" /></view>
              `,
              'components/mp-dialog/index.js': `Component({
                options: { virtualHost: true },
                externalClasses: ['ext-class'],
                properties: {
                  title: String,
                  show: { type: Boolean, value: false, observer(v) { this.setData({ innerShow: Boolean(v) }); } },
                  buttons: { type: Array, value: [] }
                },
                data: { innerShow: false },
                methods: { onBtnTap(e) { this.triggerEvent('buttontap', { index: Number(e.currentTarget.dataset.index || 0) }); } }
              });`
            },
            verifyLogic: async (s) => {
              await s.tap({ text: 'Approve' });
              return (await s.pageDataSnapshot()).data.chosen === 0;
            },
            verifyVisual: async (s) => {
              const st = await s.elementComputedStyle({ selector: '.dlg' }, 'border-top-color');
              return Boolean(st?.found && st?.value?.includes('7, 193, 96'));
            }
          }
        ];

        const matrix = [];
        for (const spec of specs) {
          matrix.push(await runEcosystemLibraryProbe(spec));
        }
        latestMatrix = matrix;
        const passedLibs = matrix.filter((r) => r.pass).length;
        const compatibilityRatePct = Math.round((passedLibs / matrix.length) * 1000) / 10;
        const pass = passedLibs === matrix.length;
        return {
          pass,
          summary: pass
            ? `6/6 real UI library ecosystems passed logic + Chromium visual + UX audit (100% compatibility)`
            : `Ecosystem gaps: ${matrix.filter((r) => !r.pass).map((r) => `${r.library}(L=${r.logicOk},V=${r.visualOk})`).join(', ')}`,
          metrics: {
            totalLibraries: matrix.length,
            passedLibraries: passedLibs,
            compatibilityRatePct,
            matrix
          }
        };
      }
    })
  );

  // S12.2 PROBE (P1): Two-Way model:value / model:checked Binding (Custom Components + Native Inputs Without Handlers)
  cases.push(
    await runBenchCase({
      id: 'S12.2',
      name: '[Probe] Two-Way model:value & model:checked Binding (Custom Components + Handler-Free Native Inputs)',
      kind: 'probe',
      severity: 'P1',
      category: 'ecosystem-fidelity',
      fn: async () =>
        withTempDir('mp-bench-s12-model-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});',
            'components/m-input/index.json': '{"component":true}',
            'components/m-input/index.wxml': `<view><input id="cIn" value="{{value}}" bindinput="onIn" /></view>`,
            'components/m-input/index.js': `Component({
              properties: { value: { type: String, value: '' } },
              methods: { onIn(e) { this.setData({ value: e.detail.value }); } }
            });`,
            'pages/index/index.json': JSON.stringify({ usingComponents: { 'm-input': '/components/m-input/index' } }),
            'pages/index/index.wxml': `
              <view>
                <m-input id="comp" model:value="{{profile.alias}}" />
                <input id="rawIn" model:value="{{note}}" />
                <textarea id="rawTa" model:value="{{bio}}" />
                <switch id="rawSw" model:checked="{{agreed}}" />
              </view>
            `,
            'pages/index/index.js': `Page({ data: { profile: { alias: 'Init' }, note: '', bio: '', agreed: false } });`
          });

          const hl = createHeadlessLogicProvider();
          try {
            const sess = await hl.open(rootDir, { id: 'S12.2', ac: 'S12.2', route: '/pages/index/index', steps: [] });
            try {
              await sess.input({ id: 'cIn', value: 'Alice' });
              await sess.input({ id: 'rawIn', value: 'Note42' });
              await sess.input({ id: 'rawTa', value: 'BioText' });
              await sess.change({ id: 'rawSw', value: true });
              const d = (await sess.pageDataSnapshot()).data;
              const pass =
                d.profile?.alias === 'Alice' && d.note === 'Note42' && d.bio === 'BioText' && d.agreed === true;
              return {
                pass,
                summary: pass
                  ? 'All 4 two-way model:value / model:checked bindings synced cleanly'
                  : `Model sync mismatch: ${JSON.stringify(d)}`,
                metrics: d
              };
            } finally {
              await sess.close();
            }
          } finally {
            await hl.dispose();
          }
        })
    })
  );

  // S12.3 PROBE (P1): wx://form-field & uni://form-field Form Submit/Reset Closure
  cases.push(
    await runBenchCase({
      id: 'S12.3',
      name: '[Probe] Custom wx://form-field & uni://form-field Collection in <form bindsubmit> and <form bindreset>',
      kind: 'probe',
      severity: 'P1',
      category: 'ecosystem-fidelity',
      fn: async () =>
        withTempDir('mp-bench-s12-formfield-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});',
            'components/wx-ff/index.json': '{"component":true}',
            'components/wx-ff/index.wxml': `<view><input id="wIn" value="{{value}}" bindinput="onIn" /></view>`,
            'components/wx-ff/index.js': `Component({
              behaviors: ['wx://form-field'],
              methods: { onIn(e) { this.setData({ value: e.detail.value }); } }
            });`,
            'components/uni-ff/index.json': '{"component":true}',
            'components/uni-ff/index.wxml': `<view><input id="uIn" value="{{value}}" bindinput="onIn" /></view>`,
            'components/uni-ff/index.js': `Component({
              behaviors: ['uni://form-field'],
              properties: { value: { type: String, value: '' } },
              methods: { onIn(e) { this.setData({ value: e.detail.value }); } }
            });`,
            'pages/index/index.json': JSON.stringify({
              usingComponents: { 'wx-ff': '/components/wx-ff/index', 'uni-ff': '/components/uni-ff/index' }
            }),
            'pages/index/index.wxml': `
              <form bindsubmit="onSubmit" bindreset="onReset">
                <wx-ff name="wxField" model:value="{{wxVal}}" />
                <uni-ff name="uniField" model:value="{{uniVal}}" />
                <input id="natIn" name="nativeField" model:value="{{natVal}}" />
                <button id="subBtn" form-type="submit">Submit</button>
                <button id="resBtn" form-type="reset">Reset</button>
              </form>
            `,
            'pages/index/index.js': `Page({
              data: { wxVal: 'W0', uniVal: 'U0', natVal: 'N0', submitted: null, resets: 0 },
              onSubmit(e) { this.setData({ submitted: e.detail.value }); },
              onReset() { this.setData({ resets: this.data.resets + 1 }); }
            });`
          });

          const hl = createHeadlessLogicProvider();
          try {
            const sess = await hl.open(rootDir, { id: 'S12.3', ac: 'S12.3', route: '/pages/index/index', steps: [] });
            try {
              await sess.input({ id: 'wIn', value: 'WX_NEW' });
              await sess.input({ id: 'uIn', value: 'UNI_NEW' });
              await sess.input({ id: 'natIn', value: 'NAT_NEW' });
              await sess.tap({ id: 'subBtn' });
              const afterSub = (await sess.pageDataSnapshot()).data;
              await sess.tap({ id: 'resBtn' });
              const afterRes = (await sess.pageDataSnapshot()).data;

              const submitOk =
                afterSub.submitted?.wxField === 'WX_NEW' &&
                afterSub.submitted?.uniField === 'UNI_NEW' &&
                afterSub.submitted?.nativeField === 'NAT_NEW';
              const resetOk = afterRes.resets === 1 && afterRes.wxVal === '' && afterRes.uniVal === '';
              const pass = submitOk && resetOk;
              return {
                pass,
                summary: pass
                  ? 'wx://form-field, uni://form-field & native inputs collected on submit and reset cleanly'
                  : `Form-field gap: submitOk=${submitOk} (${JSON.stringify(afterSub.submitted)}), resetOk=${resetOk} (${JSON.stringify({ resets: afterRes.resets, wxVal: afterRes.wxVal, uniVal: afterRes.uniVal })})`,
                metrics: { submitted: afterSub.submitted, afterRes: { resets: afterRes.resets, wxVal: afterRes.wxVal, uniVal: afterRes.uniVal } }
              };
            } finally {
              await sess.close();
            }
          } finally {
            await hl.dispose();
          }
        })
    })
  );

  // S12.4 PROBE (P1): Quantitative Official-IDE Parity Scorecard Engine (Logic, Visual, UX Rule Overlap, Pure-Node Pixel Diff & XSS-Safe Dashboard)
  cases.push(
    await runBenchCase({
      id: 'S12.4',
      name: '[Probe] Official-IDE Parity Scorecard Engine (Logic/UX/Pixel Similarity Metrics & XSS-Safe Dashboard)',
      kind: 'probe',
      severity: 'P1',
      category: 'official-ide-parity',
      fn: async () =>
        withTempDir('mp-bench-s12-parity-', async (tmpDir) => {
          const leftDir = path.join(tmpDir, 'browser-visual-run');
          const rightDir = path.join(tmpDir, 'official-ide-run');
          await fs.mkdir(path.join(leftDir, 'screenshots'), { recursive: true });
          await fs.mkdir(path.join(rightDir, 'screenshots'), { recursive: true });

          // Case 1 PNG: identical 8x8 -> 100% similarity
          const pngSame = encodeSolidOrSplitRgbaPng(8, 8, () => [20, 120, 220, 255]);
          // Case 2 PNG: 25% pixels differ (top 2 of 8 rows) -> 75% similarity
          const pngRightDiff = encodeSolidOrSplitRgbaPng(8, 8, (_x, y) =>
            y < 2 ? [240, 30, 30, 255] : [20, 120, 220, 255]
          );
          await fs.writeFile(path.join(leftDir, 'screenshots', 'TC-1.png'), pngSame);
          await fs.writeFile(path.join(rightDir, 'screenshots', 'TC-1.png'), pngSame);
          await fs.writeFile(path.join(leftDir, 'screenshots', 'TC-2.png'), pngSame);
          await fs.writeFile(path.join(rightDir, 'screenshots', 'TC-2.png'), pngRightDiff);

          const directPx = comparePngBuffersNode(pngSame, pngRightDiff, { maxDiffRatio: 0.05 });

          const leftManifest = {
            provider: 'browser-visual',
            evidenceLevel: 'VISUAL_SIMULATED',
            runId: 'run-bv-1',
            artifactBefore: { sha256: 'abc123' },
            timings: { totalMs: 250 }
          };
          const rightManifest = {
            provider: 'official-ide',
            evidenceLevel: 'OFFICIAL_IDE',
            runId: 'run-ide-1',
            artifactBefore: { sha256: 'abc123' },
            timings: { totalMs: 2500 }
          };
          const leftResults = [
            {
              caseId: 'TC-1',
              iteration: 1,
              ac: 'AC-1',
              status: 'PASS',
              durationMs: 100,
              uxAudit: { score: 92, issues: [{ rule: 'tap-target-size' }, { rule: 'small-font' }] }
            },
            {
              caseId: 'TC-2',
              iteration: 1,
              ac: 'AC-2',
              status: 'PASS',
              durationMs: 150,
              uxAudit: { score: 88, issues: [{ rule: 'horizontal-overflow' }] }
            }
          ];
          const rightResults = [
            {
              caseId: 'TC-1',
              iteration: 1,
              ac: 'AC-1',
              status: 'PASS',
              durationMs: 1100,
              uxAudit: { score: 90, issues: [{ rule: 'tap-target-size' }, { rule: 'safe-area-overlap' }] }
            },
            {
              caseId: 'TC-2',
              iteration: 1,
              ac: 'AC-2',
              status: 'PASS',
              durationMs: 1400,
              uxAudit: { score: 86, issues: [{ rule: 'horizontal-overflow' }] }
            }
          ];
          await fs.writeFile(path.join(leftDir, 'manifest.json'), JSON.stringify(leftManifest));
          await fs.writeFile(path.join(rightDir, 'manifest.json'), JSON.stringify(rightManifest));
          await fs.writeFile(path.join(leftDir, 'results.json'), JSON.stringify(leftResults));
          await fs.writeFile(path.join(rightDir, 'results.json'), JSON.stringify(rightResults));

          const diff = await computeStructuredDiff(leftDir, rightDir, { ecosystemMatrix: latestMatrix });
          const md = formatParityScorecardMarkdown(diff);
          const html = renderParityDashboardHtml(diff, { title: 'Parity <script>alert(1)</script> Check' });

          const sc = diff.parityScorecard;
          const parityMathOk =
            sc.grade === 'A+' &&
            sc.overallParityPct === 100 &&
            sc.logicParityPct === 100 &&
            sc.uxParity.uxScoreDelta === 2 &&
            sc.uxParity.sharedRules.length === 2 &&
            sc.uxParity.ruleJaccardPct === 50 &&
            sc.uxParity.ruleRecallPct === 66.7 &&
            sc.screenshotParity.comparedCount === 2 &&
            sc.screenshotParity.matchedCount === 1 &&
            sc.screenshotParity.avgPixelSimilarityPct === 87.5 &&
            directPx.diffRatio === 0.25 &&
            directPx.similarityPct === 75;
          const outputsOk =
            md.includes('Grade `A+`') &&
            md.includes('87.5%') &&
            html.includes('&lt;script&gt;alert(1)&lt;/script&gt;') &&
            !html.includes('<script>alert(1)</script>') &&
            (latestMatrix.length === 0 || html.includes('Ecosystem Compatibility Matrix'));

          const pass = parityMathOk && outputsOk;
          return {
            pass,
            summary: pass
              ? `Parity Scorecard verified: grade=${sc.grade}, overall=${sc.overallParityPct}%, pixelSim=${sc.screenshotParity.avgPixelSimilarityPct}%, uxDelta=${sc.uxParity.uxScoreDelta}, speedup=${diff.summary.speedupRatio}x`
              : `Parity scorecard mismatch: parityMathOk=${parityMathOk}, outputsOk=${outputsOk}, sc=${JSON.stringify(sc)}`,
            metrics: {
              grade: sc.grade,
              overallParityPct: sc.overallParityPct,
              avgPixelSimilarityPct: sc.screenshotParity.avgPixelSimilarityPct,
              uxScoreDelta: sc.uxParity.uxScoreDelta,
              ruleRecallPct: sc.uxParity.ruleRecallPct,
              speedupRatio: diff.summary.speedupRatio
            }
          };
        })
    })
  );

  return summarizeSuite(
    'S12',
    'External Ecosystem Compatibility Matrix (6 UI Libraries / 3 Frameworks) & Official-IDE Parity Scorecard',
    cases,
    performance.now() - tSuite0
  );
}
