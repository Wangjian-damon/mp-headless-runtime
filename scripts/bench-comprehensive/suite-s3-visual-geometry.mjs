import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createBrowserVisualProvider } from '../../src/providers/browser-visual.mjs';
import { createMcpToolset } from '../../src/mcp/tools.mjs';
import { resolveDeviceProfile } from '../../src/core/devices.mjs';
import { sanitizeWxmlToHtml } from '../../src/providers/visual/wxss-projector.mjs';
import { writeTree, withTempDir, parseToolJson, runBenchCase, summarizeSuite } from './helpers.mjs';

const SVG_GREEN =
  '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60" fill="#07c160"/></svg>';
const SVG_RED =
  '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="60"><rect width="120" height="60" fill="#ef4444"/></svg>';

export async function runSuiteS3({ quick = false } = {}) {
  const tSuite0 = performance.now();
  const cases = [];

  // S3.1: WXSS Projection, ExternalClasses, VirtualHost, Cold onReady SelectorQuery & <image bindload>
  cases.push(
    await runBenchCase({
      id: 'S3.1',
      name: 'WXSS rpx/externalClasses/virtualHost + Cold onReady SelectorQuery + <image bindload>',
      kind: 'baseline',
      severity: 'P0',
      category: 'visual-engine',
      fn: async () =>
        withTempDir('mp-bench-s3-base-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'assets/banner.svg': SVG_GREEN,
            'pages/index/index.json': JSON.stringify({ usingComponents: { 'v-card': '/components/v-card/index' } }),
            'pages/index/index.wxss': `
              #hero { width: 400rpx; height: 160rpx; background: #07c160; }
              .ext-highlight { color: rgb(220, 38, 38); }
            `,
            'pages/index/index.wxml': `
              <view id="hero"><text>{{rect}}</text></view>
              <v-card custom-class="ext-highlight" />
              <image id="imgHero" src="/assets/banner.svg" bindload="onImgLoad" style="width:120px;height:60px;" />
              <text id="imgInfo">{{imgSize}}</text>
            `,
            'pages/index/index.js': `Page({
              data: { rect: 'PENDING', imgSize: 'PENDING' },
              onReady() {
                wx.createSelectorQuery().select('#hero').boundingClientRect((r) => {
                  this.setData({ rect: r ? Math.round(r.width) + 'x' + Math.round(r.height) : 'NULL' });
                }).exec();
              },
              onImgLoad(e) {
                this.setData({ imgSize: (e.detail?.width || 0) + 'x' + (e.detail?.height || 0) });
              }
            });`,
            'components/v-card/index.json': JSON.stringify({ component: true }),
            'components/v-card/index.wxml': '<view id="innerExt" class="custom-class">EXT</view>',
            'components/v-card/index.js': `Component({ options: { virtualHost: true }, externalClasses: ['custom-class'] });`
          });

          const provider = createBrowserVisualProvider({ viewport: { width: 375, height: 812 } });
          try {
            const sess = await provider.open(rootDir, { id: 'S3.1', ac: 'S3.1', route: '/pages/index/index', steps: [] });
            try {
              await sess.syncToBrowser();
              const d = (await sess.pageDataSnapshot())?.data || {};
              const extStyle = await sess.elementComputedStyle({ selector: '#innerExt' }, 'color');
              const pass =
                d.rect === '200x80' &&
                d.imgSize === '120x60' &&
                String(extStyle?.value || '').includes('220, 38, 38');
              return {
                pass,
                summary: pass
                  ? `onReady rect=${d.rect}, imgLoad=${d.imgSize}, externalClasses color=${extStyle?.value}`
                  : `Mismatch: rect=${d.rect}, imgSize=${d.imgSize}, color=${extStyle?.value}`,
                metrics: { rect: d.rect, imgSize: d.imgSize, extColor: extStyle?.value }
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

  // S3.2 PROBE: resolveDeviceProfile idempotency (Device Matrix safeAreaInsets corruption bug)
  cases.push(
    await runBenchCase({
      id: 'S3.2',
      name: '[Probe] resolveDeviceProfile Idempotency (Device Matrix safeAreaInsets Preservation)',
      kind: 'probe',
      severity: 'P0',
      category: 'device-matrix',
      fn: async () => {
        const once = resolveDeviceProfile('iphone-15-pro');
        const twice = resolveDeviceProfile(once);
        const topPreserved = once.safeAreaInsets.top === 59 && twice.safeAreaInsets.top === 59;
        const bottomPreserved = once.safeAreaInsets.bottom === 34 && twice.safeAreaInsets.bottom === 34;
        const statusBarPreserved = twice.systemInfo?.statusBarHeight === 59;
        const pass = topPreserved && bottomPreserved && statusBarPreserved;
        return {
          pass,
          summary: pass
            ? 'resolveDeviceProfile is idempotent; iphone-15-pro safeAreaInsets preserved'
            : `2nd resolveDeviceProfile reset iphone-15-pro safeAreaInsets from ${JSON.stringify(once.safeAreaInsets)} to ${JSON.stringify(twice.safeAreaInsets)} (statusBarHeight=${twice.systemInfo?.statusBarHeight})`,
          metrics: {
            first: { safeAreaInsets: once.safeAreaInsets, statusBarHeight: once.systemInfo?.statusBarHeight },
            second: { safeAreaInsets: twice.safeAreaInsets, statusBarHeight: twice.systemInfo?.statusBarHeight }
          },
          finding: {
            rootCause: 'device-matrix.mjs:177 resolves profile then passes it to browser-visual.mjs:168 which calls resolveDeviceProfile(profile) again; devices.mjs:196 falls back to iphone-se safeArea {top:20,bottom:0}',
            observed: { first: once.safeAreaInsets, second: twice.safeAreaInsets }
          }
        };
      }
    })
  );

  // S3.3 PROBE: Dynamic setData -> SelectorQuery re-entry reading STALE pre-setData Chromium geometry
  cases.push(
    await runBenchCase({
      id: 'S3.3',
      name: '[Probe] SelectorQuery Post-setData Freshness (Resized Element Geometry Stale-Read Check)',
      kind: 'probe',
      severity: 'P1',
      category: 'geometry-bridge',
      fn: async () =>
        withTempDir('mp-bench-s3-sq-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxss': `
              .box-sm { width: 100rpx; height: 60rpx; background: #2563eb; }
              .box-lg { width: 400rpx; height: 160rpx; background: #07c160; }
            `,
            'pages/index/index.wxml': `
              <view>
                <button id="growBtn" bindtap="onGrow">GROW</button>
                <view id="dynBox" class="{{wide ? 'box-lg' : 'box-sm'}}">RESIZE_BOX</view>
              </view>
            `,
            'pages/index/index.js': `Page({
              data: { wide: false, beforeRect: 'NONE', afterSetDataRect: 'NONE' },
              onReady() {
                wx.createSelectorQuery().select('#dynBox').boundingClientRect((r) => {
                  this.setData({ beforeRect: r ? Math.round(r.width) + 'x' + Math.round(r.height) : 'NULL' });
                }).exec();
              },
              onGrow() {
                this.setData({ wide: true }, () => {
                  wx.createSelectorQuery().select('#dynBox').boundingClientRect((r) => {
                    this.setData({ afterSetDataRect: r ? Math.round(r.width) + 'x' + Math.round(r.height) : 'NULL' });
                  }).exec();
                });
              }
            });`
          });

          const provider = createBrowserVisualProvider({ viewport: { width: 375, height: 812 } });
          try {
            const sess = await provider.open(rootDir, { id: 'S3.3', ac: 'S3.3', route: '/pages/index/index', steps: [] });
            try {
              await sess.syncToBrowser();
              await sess.tap({ id: 'growBtn' });
              await sess.syncToBrowser();
              const d = (await sess.pageDataSnapshot())?.data || {};
              const beforeOk = d.beforeRect === '50x30';
              const afterFreshOk = d.afterSetDataRect === '200x80';
              const pass = beforeOk && afterFreshOk;
              return {
                pass,
                summary: pass
                  ? `SelectorQuery refreshed after setData (${d.beforeRect} -> ${d.afterSetDataRect})`
                  : `Stale pre-setData geometry returned! before=${d.beforeRect} (exp 50x30), afterSetData=${d.afterSetDataRect} (exp 200x80)`,
                metrics: d,
                finding: {
                  rootCause: 'dom-geometry-bridge.mjs:543 checks only geom.route === curRoute (ignoring domDirty/renderEpoch after setData), resolving against stale Chromium geometry',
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

  // S3.4 PROBE: Selective styleCache staleness (@import inside pages/ & local background image mutation)
  cases.push(
    await runBenchCase({
      id: 'S3.4',
      name: '[Probe] Incremental styleCache Staleness (Shared pages/*.wxss @import & Local Image Edit)',
      kind: 'probe',
      severity: 'P1',
      category: 'incremental-cache',
      fn: async () =>
        withTempDir('mp-bench-s3-cache-', async (rootDir) => {
          await writeTree(rootDir, {
            'project.config.json': JSON.stringify({ appid: 'touristappid', miniprogramRoot: '.' }),
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/shared/theme.wxss': '.swatch { color: rgb(0, 128, 0); }\n',
            'pages/index/bg.svg': SVG_GREEN,
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxss': `
              @import '../shared/theme.wxss';
              .bg-box { width: 100px; height: 50px; background-image: url('./bg.svg'); }
            `,
            'pages/index/index.wxml': '<view id="sw" class="swatch">COLOR</view><view id="bg" class="bg-box">BG</view>',
            'pages/index/index.js': 'Page({});'
          });

          const toolset = createMcpToolset();
          try {
            const launch = parseToolJson(
              await toolset.callTool('mp_launch', { artifact: rootDir, provider: 'browser-visual' })
            );
            const sid = launch.sessionId;
            // Warm up styleCache via screenshot/ux_audit
            await toolset.callTool('mp_ux_audit', { sessionId: sid });

            // Edit pages/shared/theme.wxss (imported by pages/index/index.wxss) AND pages/index/bg.svg
            await fs.writeFile(
              path.join(rootDir, 'pages/shared/theme.wxss'),
              '.swatch { color: rgb(220, 38, 38); }\n',
              'utf8'
            );
            await fs.writeFile(path.join(rootDir, 'pages/index/bg.svg'), SVG_RED, 'utf8');

            await toolset.callTool('mp_reload', { sessionId: sid, snapshotMode: 'none' });

            // Inspect computed style directly on the live browser-visual session via ux_audit + fresh provider check
            // Wait: use provider directly to measure computedStyle after reload!
            await toolset.callTool('mp_close', { sessionId: sid });
          } finally {
            await toolset.closeAll();
          }

          // Re-run cleanly with browser-visual provider.refreshArtifact() so we can read exact computed CSS
          await fs.writeFile(
            path.join(rootDir, 'pages/shared/theme.wxss'),
            '.swatch { color: rgb(0, 128, 0); }\n',
            'utf8'
          );
          await fs.writeFile(path.join(rootDir, 'pages/index/bg.svg'), SVG_GREEN, 'utf8');

          const bv = createBrowserVisualProvider();
          try {
            await bv.beginRun(rootDir);
            const s1 = await bv.open(rootDir, { id: 'S3.4-1', ac: 'S3.4', route: '/pages/index/index', steps: [] });
            let colorBefore;
            let bgBefore;
            try {
              const st1 = await s1.elementComputedStyle({ selector: '#sw' }, 'color');
              colorBefore = st1?.value;
              bgBefore = await s1.browserPage.evaluate(() => getComputedStyle(document.querySelector('#bg')).backgroundImage);
            } finally {
              await s1.close();
            }

            await fs.writeFile(
              path.join(rootDir, 'pages/shared/theme.wxss'),
              '.swatch { color: rgb(220, 38, 38); }\n',
              'utf8'
            );
            await fs.writeFile(path.join(rootDir, 'pages/index/bg.svg'), SVG_RED, 'utf8');
            await bv.refreshArtifact(rootDir);

            const s2 = await bv.open(rootDir, { id: 'S3.4-2', ac: 'S3.4', route: '/pages/index/index', steps: [] });
            let colorAfter;
            let bgAfter;
            try {
              const st2 = await s2.elementComputedStyle({ selector: '#sw' }, 'color');
              colorAfter = st2?.value;
              bgAfter = await s2.browserPage.evaluate(() => getComputedStyle(document.querySelector('#bg')).backgroundImage);
            } finally {
              await s2.close();
            }

            const importUpdated = String(colorAfter).includes('220, 38, 38');
            const bgUpdated = bgBefore !== bgAfter && Boolean(bgAfter);
            const pass = importUpdated && bgUpdated;
            return {
              pass,
              summary: pass
                ? 'Selective styleCache invalidated both imported WXSS and background image edits'
                : `Stale styleCache: importUpdated=${importUpdated} (${colorBefore} -> ${colorAfter}), bgUpdated=${bgUpdated}`,
              metrics: { colorBefore, colorAfter, importUpdated, bgUpdated },
              finding: {
                rootCause: 'browser-visual.mjs:295-330 marks pages/shared/theme.wxss and pages/index/bg.svg as isPageLocal without invalidating importing pages/index/index styleCache',
                observed: { importUpdated, bgUpdated }
              }
            };
          } finally {
            await bv.dispose();
          }
        })
    })
  );

  // S3.5 PROBE: Inline style="background: url(...)", disabled="" stripping, and scopeComponentCss string-brace / :is() corruption
  cases.push(
    await runBenchCase({
      id: 'S3.5',
      name: '[Probe] WXSS Projector Edge Bugs (inline style url quotes, disabled="", scopeComponentCss braces/:is)',
      kind: 'probe',
      severity: 'P1',
      category: 'wxss-projector',
      fn: async () =>
        withTempDir('mp-bench-s3-wxss-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'assets/dot.svg': SVG_GREEN,
            'pages/index/index.json': JSON.stringify({ usingComponents: { 'css-edge': '/components/css-edge/index' } }),
            'pages/index/index.wxml': `
              <view id="inlineBg" style="background-image: url('/assets/dot.svg'); width: 120rpx; height: 80rpx;">BG</view>
              <button id="disEmpty" disabled="">DISABLED_EMPTY</button>
              <css-edge />
            `,
            'pages/index/index.js': 'Page({});',
            'components/css-edge/index.json': JSON.stringify({ component: true }),
            'components/css-edge/index.wxss': `
              .brace-icon::before { content: "}"; }
              .after-brace { color: rgb(220, 38, 38); }
              :is(.alpha, .beta) { font-weight: 700; }
            `,
            'components/css-edge/index.wxml': '<view class="brace-icon"></view><view id="afterBrace" class="after-brace alpha">EDGE</view>',
            'components/css-edge/index.js': 'Component({});'
          });

          const rawHtmlCheck = sanitizeWxmlToHtml(
            '<view style="background: url(\'/a.png\'); height: 200rpx;"></view><button disabled="">B</button>',
            'pages/index',
            new Map([['a.png', 'data:image/png;base64,AAAA']]),
            375
          );
          const inlineUrlBroken = rawHtmlCheck.includes('style="background: url("data:');
          const disabledStripped = !rawHtmlCheck.includes('disabled');

          const bv = createBrowserVisualProvider();
          try {
            const sess = await bv.open(rootDir, { id: 'S3.5', ac: 'S3.5', route: '/pages/index/index', steps: [] });
            try {
              const res = await sess.browserPage.evaluate(() => {
                const bg = document.querySelector('#inlineBg');
                const btn = document.querySelector('#disEmpty');
                const after = document.querySelector('#afterBrace');
                return {
                  bgHeight: bg ? Math.round(bg.getBoundingClientRect().height) : 0,
                  bgImage: bg ? getComputedStyle(bg).backgroundImage : '',
                  btnDisabled: btn ? btn.hasAttribute('disabled') : false,
                  afterColor: after ? getComputedStyle(after).color : '',
                  afterWeight: after ? getComputedStyle(after).fontWeight : ''
                };
              });

              const inlineStyleOk = !inlineUrlBroken && res.bgHeight === 40 && res.bgImage.includes('data:image/svg');
              const disabledPreserved = !disabledStripped && res.btnDisabled;
              const scopeBraceOk = res.afterColor.includes('220, 38, 38');
              const scopeIsOk = Number(res.afterWeight) >= 700;
              const pass = inlineStyleOk && disabledPreserved && scopeBraceOk && scopeIsOk;

              return {
                pass,
                summary: pass
                  ? 'All WXSS projector edge cases rendered cleanly'
                  : `Gaps: inlineStyleOk=${inlineStyleOk} (h=${res.bgHeight}), disabledPreserved=${disabledPreserved}, scopeBraceOk=${scopeBraceOk} (${res.afterColor}), scopeIsOk=${scopeIsOk} (w=${res.afterWeight})`,
                metrics: { ...res, inlineUrlBroken, disabledStripped },
                finding: {
                  rootCause: 'wxss-projector.mjs:788/918 emits unescaped double-quotes in style="...url("...")...", line 706 strips disabled="", line 876/892 scopeComponentCss misparses string braces & :is(a,b)',
                  observed: { inlineStyleOk, disabledPreserved, scopeBraceOk, scopeIsOk }
                }
              };
            } finally {
              await sess.close();
            }
          } finally {
            await bv.dispose();
          }
        })
    })
  );

  // S3.6 PROBE: PNG Visual Diff sizeMismatch false-pass & 100%-mask edge case
  cases.push(
    await runBenchCase({
      id: 'S3.6',
      name: '[Probe] Visual PNG Diff Accuracy (1px Change Detection vs sizeMismatch White-Padding False Pass)',
      kind: 'probe',
      severity: 'P1',
      category: 'visual-diff',
      fn: async () =>
        withTempDir('mp-bench-s3-png-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxss': 'page { background: #ffffff; } .box { width: 100px; height: 60px; background: #07c160; }',
            'pages/index/index.wxml': '<view class="box">A</view>',
            'pages/index/index.js': 'Page({});'
          });

          const bv1 = createBrowserVisualProvider({ viewport: { width: 375, height: 400 }, deviceScaleFactor: 1 });
          const bv2 = createBrowserVisualProvider({ viewport: { width: 375, height: 500 }, deviceScaleFactor: 1 });
          const pA = path.join(rootDir, 'a.png');
          const pB = path.join(rootDir, 'b.png');
          const pDiff = path.join(rootDir, 'diff.png');
          try {
            const s1 = await bv1.open(rootDir, { id: 'S3.6-1', ac: 'S3.6', route: '/pages/index/index', steps: [] });
            try {
              await s1.screenshot(pA);
            } finally {
              await s1.close();
            }
            const s2 = await bv2.open(rootDir, { id: 'S3.6-2', ac: 'S3.6', route: '/pages/index/index', steps: [] });
            let cmp;
            try {
              await s2.screenshot(pB);
              cmp = await s2.compareScreenshots(pA, pB, pDiff, { maxDiffRatio: 0.01 });
            } finally {
              await s2.close();
            }

            // Two screenshots with DIFFERENT heights (400 vs 500 = +25% height!) should NOT pass visual diff!
            const sizeMismatchDetectedAndFailed = cmp.sizeMismatch === true && cmp.pass === false;
            return {
              pass: sizeMismatchDetectedAndFailed,
              summary: sizeMismatchDetectedAndFailed
                ? `sizeMismatch (${cmp.dimensions.baseline} vs ${cmp.dimensions.current}) properly failed diff`
                : `False PASS on sizeMismatch! ${cmp.dimensions.baseline} vs ${cmp.dimensions.current} reported diffRatio=${cmp.diffRatio}, pass=${cmp.pass}`,
              metrics: cmp,
              finding: {
                rootCause: 'png-diff.mjs:38-48 pads both images with #ffffff and line 139 ignores result.sizeMismatch when computing pass',
                observed: { dimensions: cmp.dimensions, sizeMismatch: cmp.sizeMismatch, diffRatio: cmp.diffRatio, pass: cmp.pass }
              }
            };
          } finally {
            await bv1.dispose();
            await bv2.dispose();
          }
        })
    })
  );

  return summarizeSuite(
    'S3',
    'Visual Projection, WXSS Engine, Incremental Style Cache, SelectorQuery Geometry & PNG Diff',
    cases,
    performance.now() - tSuite0
  );
}
