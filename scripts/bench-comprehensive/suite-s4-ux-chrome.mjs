import { performance } from 'node:perf_hooks';
import { createBrowserVisualProvider } from '../../src/providers/browser-visual.mjs';
import { writeTree, withTempDir, runBenchCase, summarizeSuite } from './helpers.mjs';

const IMG_DARK =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="320" height="120"><rect width="320" height="120" fill="#0f172a"/></svg>');

export async function runSuiteS4() {
  const tSuite0 = performance.now();
  const cases = [];

  // S4.1: Full UX Defect Recall & Zero-FP Trap Calibration (F1 Scorecard)
  cases.push(
    await runBenchCase({
      id: 'S4.1',
      name: 'UX Audit Full Defect Recall & False-Positive Trap Calibration (Precision / Recall / F1)',
      kind: 'baseline',
      severity: 'P0',
      category: 'ux-calibration',
      fn: async () =>
        withTempDir('mp-bench-s4-cal-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/cal/index', 'pages/custom/index', 'pages/lf/index'] }),
            'app.js': 'App({});\n',
            'pages/cal/index.json': JSON.stringify({}),
            'pages/cal/index.js': 'Page({ onTap() {} });',
            'pages/cal/index.wxss': `
              .wrap { padding: 12px; background: #ffffff; }
              .grad-bg { background: linear-gradient(135deg, #0f172a, #1d4ed8); padding: 12px; margin-bottom: 8px; }
              .trap-grad { color: #ffffff; font-size: 15px; }
              .img-wrap { position: relative; width: 300px; height: 80px; margin-bottom: 8px; overflow: hidden; }
              .img-bg { position: absolute; inset: 0; width: 300px; height: 80px; }
              .trap-img { position: relative; z-index: 2; color: #ffffff; font-size: 15px; padding: 8px; display: block; }
              .clip-wrap { width: 100%; overflow: hidden; margin-bottom: 8px; }
              .trap-clip { width: 1100rpx; height: 24px; background: #e2e8f0; color: #0f172a; font-size: 14px; }
              .scroll-rail { width: 100%; white-space: nowrap; }
              .trap-scroll { display: inline-block; width: 900rpx; height: 24px; color: #0f172a; font-size: 14px; }
              .def-overflow { width: 920rpx; height: 24px; background: #fee2e2; color: #7f1d1d; font-size: 14px; }
              .def-low-box { background: #f8fafc; padding: 8px; }
              .def-low-cr { color: #cbd5e1; font-size: 14px; }
              .def-tiny-font { color: #0f172a; font-size: 9px; }
              .def-tiny-tap { width: 20px; height: 20px; background: #0f172a; color: #ffffff; font-size: 12px; }
              .def-no-name { width: 44px; height: 44px; padding: 0; }
              .def-distort { width: 300px; height: 24px; }
            `,
            'pages/cal/index.wxml': `<view class="wrap">
              <view class="grad-bg"><text class="trap-grad">Gradient Hero</text></view>
              <view class="img-wrap"><image class="img-bg" mode="aspectFill" src="${IMG_DARK}" /><text class="trap-img">Overlay</text></view>
              <view class="clip-wrap"><view class="trap-clip">Clipped Strip</view></view>
              <scroll-view scroll-x="true" class="scroll-rail"><view class="trap-scroll">Scrollable Rail</view></scroll-view>
              <view class="def-overflow">Real Overflow</view>
              <view class="def-low-box"><text class="def-low-cr">Low Contrast</text></view>
              <view><text class="def-tiny-font">Tiny 9px</text></view>
              <view class="def-tiny-tap" bindtap="onTap">X</view>
              <button class="def-no-name"></button>
              <image class="def-distort" mode="scaleToFill" src="${IMG_DARK}" />
            </view>`,
            'pages/custom/index.json': JSON.stringify({ navigationStyle: 'custom' }),
            'pages/custom/index.js': 'Page({ onTap() {} });',
            'pages/custom/index.wxss': `
              .cap-hit { position: fixed; top: 24px; right: 14px; width: 80px; height: 36px; background: #0f172a; color: #ffffff; font-size: 14px; }
            `,
            'pages/custom/index.wxml': '<view class="cap-hit" bindtap="onTap">Collide</view>',
            'pages/lf/index.json': JSON.stringify({}),
            'pages/lf/index.js': 'Page({});',
            'pages/lf/index.wxss': '.lf-box { width: 750rpx; box-sizing: border-box; padding: 24rpx; color: #0f172a; background: #fff; font-size: 16px; }',
            'pages/lf/index.wxml': '<view class="lf-box"><text>关怀大字模式无水平溢出</text></view>'
          });

          const bv = createBrowserVisualProvider({ device: 'iphone-se' });
          let calIssues = [];
          let customIssues = [];
          try {
            const s1 = await bv.open(rootDir, { id: 'S4.1-CAL', ac: 'S4.1', route: '/pages/cal/index', steps: [] });
            try {
              calIssues = (await s1.runUxAudit())?.issues || [];
            } finally {
              await s1.close();
            }
            const s2 = await bv.open(rootDir, { id: 'S4.1-CAP', ac: 'S4.1', route: '/pages/custom/index', steps: [] });
            try {
              customIssues = (await s2.runUxAudit())?.issues || [];
            } finally {
              await s2.close();
            }
          } finally {
            await bv.dispose();
          }

          const bvLf = createBrowserVisualProvider({ device: 'wechat-large-font' });
          let lfOverflow = 0;
          try {
            const s3 = await bvLf.open(rootDir, { id: 'S4.1-LF', ac: 'S4.1', route: '/pages/lf/index', steps: [] });
            try {
              lfOverflow = ((await s3.runUxAudit())?.issues || []).filter((i) => i.rule === 'horizontal-overflow').length;
            } finally {
              await s3.close();
            }
          } finally {
            await bvLf.dispose();
          }

          const caught = {
            overflow: calIssues.some((i) => i.rule === 'horizontal-overflow' && i.selector.includes('def-overflow')),
            lowContrast: calIssues.some((i) => i.rule === 'color-contrast' && i.selector.includes('def-low-cr')),
            tinyFont: calIssues.some((i) => i.rule === 'small-font' && i.selector.includes('def-tiny-font')),
            tinyTap: calIssues.some((i) => i.rule === 'tap-target-size' && i.selector.includes('def-tiny-tap')),
            missingA11yName: calIssues.some((i) => i.rule === 'missing-accessible-name' && i.selector.includes('def-no-name')),
            imageDistortion: calIssues.some((i) => i.rule === 'image-distortion' && i.selector.includes('def-distort')),
            capsuleOverlap: customIssues.some((i) => i.rule === 'capsule-overlap')
          };
          const traps = {
            gradFp: calIssues.some((i) => i.rule === 'color-contrast' && i.selector.includes('trap-grad')),
            imgFp: calIssues.some((i) => i.rule === 'color-contrast' && i.selector.includes('trap-img')),
            clipFp: calIssues.some((i) => i.rule === 'horizontal-overflow' && i.selector.includes('trap-clip')),
            scrollFp: calIssues.some((i) => i.rule === 'horizontal-overflow' && i.selector.includes('trap-scroll')),
            lfOverflowFp: lfOverflow > 0
          };

          const tp = Object.values(caught).filter(Boolean).length;
          const fn = Object.values(caught).length - tp;
          const fp = Object.values(traps).filter(Boolean).length;
          const recall = Math.round((tp / Object.values(caught).length) * 1000) / 1000;
          const precision = tp + fp > 0 ? Math.round((tp / (tp + fp)) * 1000) / 1000 : 1;
          const f1 = precision + recall > 0 ? Math.round(((2 * precision * recall) / (precision + recall)) * 1000) / 1000 : 0;
          const pass = fn === 0 && fp === 0;

          return {
            pass,
            summary: `UX Calibration: TP=${tp}/7, FP=${fp}/5, Recall=${recall}, Precision=${precision}, F1=${f1}`,
            metrics: { tp, fn, fp, recall, precision, f1, caught, traps }
          };
        })
    })
  );

  // S4.2 PROBE: layoutAssert(noHorizontalOverflow) vs runUxAudit(horizontal-overflow) Consistency
  cases.push(
    await runBenchCase({
      id: 'S4.2',
      name: '[Probe] layoutAssert(noHorizontalOverflow) vs runUxAudit Clipped/Scroll-X Parity',
      kind: 'probe',
      severity: 'P1',
      category: 'ux-consistency',
      fn: async () =>
        withTempDir('mp-bench-s4-parity-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.js': 'Page({});',
            'pages/index/index.wxss': `
              .clip-box { width: 100%; overflow: hidden; }
              .wide-child { width: 1000rpx; height: 32px; background: #e2e8f0; }
              .rail { width: 100%; white-space: nowrap; }
              .rail-item { display: inline-block; width: 900rpx; height: 32px; }
            `,
            'pages/index/index.wxml': `
              <view class="clip-box"><view class="wide-child">CLIPPED_OK</view></view>
              <scroll-view scroll-x="true" class="rail"><view class="rail-item">SCROLL_OK</view></scroll-view>
            `
          });

          const bv = createBrowserVisualProvider({ device: 'iphone-se' });
          try {
            const sess = await bv.open(rootDir, { id: 'S4.2', ac: 'S4.2', route: '/pages/index/index', steps: [] });
            try {
              const ux = await sess.runUxAudit();
              const uxOverflows = (ux?.issues || []).filter((i) => i.rule === 'horizontal-overflow').length;
              const layoutCheck = await sess.layoutCheck({ check: 'noHorizontalOverflow' });
              const pass = uxOverflows === 0 && layoutCheck.pass === true;
              return {
                pass,
                summary: pass
                  ? 'runUxAudit and layoutAssert(noHorizontalOverflow) agree (0 false positives)'
                  : `Divergence: runUxAudit reported ${uxOverflows} overflows, but layoutAssert(noHorizontalOverflow) FAILED (overflowing=${layoutCheck.metrics?.overflowing?.length})`,
                metrics: { uxOverflows, layoutCheckPass: layoutCheck.pass, overflowing: layoutCheck.metrics?.overflowing },
                finding: {
                  rootCause: 'dom-checks.mjs:221-237 checks raw getBoundingClientRect().right > viewportW without exempting scroll-view[scroll-x] or overflow:hidden clipped ancestors',
                  observed: { uxOverflows, layoutCheckPass: layoutCheck.pass }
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

  // S4.3 PROBE: UX Audit Critical Blind Spots (fixed bottom container safe-area, 0x0 broken image, 60-issue cap before ignoreRules)
  cases.push(
    await runBenchCase({
      id: 'S4.3',
      name: '[Probe] UX Audit Blind Spots (fixed bottom bar child safe-area, 0x0 broken img, 60-cap before ignoreRules)',
      kind: 'probe',
      severity: 'P1',
      category: 'ux-blindspots',
      fn: async () =>
        withTempDir('mp-bench-s4-blind-', async (rootDir) => {
          const tinyWarnItems = Array.from(
            { length: 65 },
            (_, i) => `<view class="mini-tag" bindtap="onTap">T${i}</view>`
          ).join('');
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/blind/index', 'pages/cap/index'] }),
            'app.js': 'App({});\n',
            'pages/blind/index.json': JSON.stringify({}),
            'pages/blind/index.js': 'Page({ onTap() {} });',
            'pages/blind/index.wxss': `
              .bottom-bar { position: fixed; left: 0; right: 0; bottom: 0; height: 48px; background: #fff; display: flex; align-items: center; justify-content: center; }
              .buy-btn { width: 200px; height: 40px; }
            `,
            'pages/blind/index.wxml': `
              <view>
                <image id="brokenNoSize" src="/missing-file-404.png" />
                <view class="bottom-bar"><button class="buy-btn" type="primary" bindtap="onTap">立即支付</button></view>
              </view>
            `,
            'pages/cap/index.json': JSON.stringify({}),
            'pages/cap/index.js': 'Page({ onTap() {} });',
            'pages/cap/index.wxss': `
              .mini-tag { display: inline-block; width: 30px; height: 30px; font-size: 12px; color: #0f172a; background: #fff; }
              .late-overflow { width: 950rpx; height: 30px; background: #fee2e2; color: #7f1d1d; font-size: 14px; }
            `,
            'pages/cap/index.wxml': `<view>${tinyWarnItems}<view class="late-overflow">OVERFLOW_AFTER_65</view></view>`
          });

          const bv = createBrowserVisualProvider({ device: 'iphone-15-pro' });
          try {
            const s1 = await bv.open(rootDir, { id: 'S4.3-1', ac: 'S4.3', route: '/pages/blind/index', steps: [] });
            let blindIssues = [];
            try {
              blindIssues = (await s1.runUxAudit())?.issues || [];
            } finally {
              await s1.close();
            }
            const s2 = await bv.open(rootDir, { id: 'S4.3-2', ac: 'S4.3', route: '/pages/cap/index', steps: [] });
            let capCard = null;
            try {
              capCard = await s2.runUxAudit({ ignoreRules: ['tap-target-size'] });
            } finally {
              await s2.close();
            }

            const caughtFixedBarSafeArea = blindIssues.some((i) => i.rule === 'safe-area-overlap');
            const caughtZeroSizeBrokenImg = blindIssues.some((i) => i.rule === 'broken-image');
            const caughtOverflowAfterIgnore = (capCard?.issues || []).some((i) => i.rule === 'horizontal-overflow');
            const pass = caughtFixedBarSafeArea && caughtZeroSizeBrokenImg && caughtOverflowAfterIgnore;

            return {
              pass,
              summary: pass
                ? 'All 3 UX audit blind spots caught'
                : `Blind spots missed: fixedBarChildSafeArea=${caughtFixedBarSafeArea}, zeroSizeBrokenImg=${caughtZeroSizeBrokenImg}, overflowAfterIgnore=${caughtOverflowAfterIgnore} (score=${capCard?.score})`,
              metrics: {
                caughtFixedBarSafeArea,
                caughtZeroSizeBrokenImg,
                caughtOverflowAfterIgnore,
                capScore: capCard?.score,
                capIssueCount: capCard?.issues?.length ?? 0
              },
              finding: {
                rootCause: 'ux-audit.mjs:287 checks position:fixed only on button itself (misses fixed parent bar); line 140 filters 0x0 broken img before line 402; line 445 slices issues to 60 before ignoreRules filtering',
                observed: { caughtFixedBarSafeArea, caughtZeroSizeBrokenImg, caughtOverflowAfterIgnore }
              }
            };
          } finally {
            await bv.dispose();
          }
        })
    })
  );

  // S4.4 PROBE: Dark-mode & WeChat Chrome capsule-overlap false positive on default navbar scroll + opacity:0 parent
  cases.push(
    await runBenchCase({
      id: 'S4.4',
      name: '[Probe] UX False Positives (opacity:0 Hidden Modal Ancestor & Default Navbar Chrome)',
      kind: 'probe',
      severity: 'P2',
      category: 'ux-calibration',
      fn: async () =>
        withTempDir('mp-bench-s4-fp-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({ navigationBarTitleText: '首页' }),
            'pages/index/index.js': 'Page({ onTap() {} });',
            'pages/index/index.wxss': `
              .hidden-modal { opacity: 0; pointer-events: none; position: fixed; inset: 0; }
              .ghost-tiny { width: 16px; height: 16px; color: #cbd5e1; background: #fff; font-size: 8px; }
              .ok-text { color: #0f172a; background: #ffffff; font-size: 16px; padding: 12px; }
            `,
            'pages/index/index.wxml': `
              <view class="ok-text">Visible Content</view>
              <view class="hidden-modal"><view class="ghost-tiny" bindtap="onTap">Hidden</view></view>
            `
          });

          const bv = createBrowserVisualProvider({ device: 'iphone-se', wechatChrome: true });
          try {
            const sess = await bv.open(rootDir, { id: 'S4.4', ac: 'S4.4', route: '/pages/index/index', steps: [] });
            try {
              const ux = await sess.runUxAudit();
              const ghostFlagged = (ux?.issues || []).some((i) => i.selector.includes('ghost-tiny'));
              const pass = !ghostFlagged;
              return {
                pass,
                summary: pass
                  ? 'Opacity:0 ancestor subtree properly skipped in UX audit'
                  : `False positive: child inside opacity:0 ancestor flagged (${(ux?.issues || []).filter((i) => i.selector.includes('ghost-tiny')).map((i) => i.rule).join(', ')})`,
                metrics: { ghostFlagged, issues: ux?.issues || [] },
                finding: {
                  rootCause: 'ux-audit.mjs:139 checks Number(cs.opacity) === 0 only on el itself, not ancestor opacity:0',
                  observed: { ghostFlagged }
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

  return summarizeSuite(
    'S4',
    'UX Audit Calibration (Precision/Recall/F1), WeChat Chrome & Layout Check Consistency',
    cases,
    performance.now() - tSuite0
  );
}
