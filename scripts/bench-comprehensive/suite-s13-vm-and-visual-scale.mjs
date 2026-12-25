import { performance } from 'node:perf_hooks';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createHeadlessLogicProvider } from '../../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../../src/providers/browser-visual.mjs';
import { loadVirtualFilesAndAssets } from '../../src/providers/visual/wxss-projector.mjs';
import { withTempDir, writeTree, runBenchCase, summarizeSuite, memorySnapshotMb } from './helpers.mjs';

// Valid 1x1 PNG buffer for visual asset scale tests
const TINY_PNG_BUF = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64'
);

/**
 * Generates a realistic ~1.2MB synthetic vendors bundle + N modular components with
 * module-closure state to test both V8 compilation caching and cross-case isolation.
 */
function buildLargeModularFiles({ compCount = 60, vendorPaddingKb = 900 } = {}) {
  const fnCount = Math.max(100, Math.floor((vendorPaddingKb * 1024) / 140));
  const vendorChunks = ['let __vendorCalls = 0;\n'];
  for (let i = 0; i < fnCount; i += 1) {
    vendorChunks.push(
      `function _v_${i}(a, b) { const x = (a || 0) + (b || ${i}); return x > 0 ? x : -x; }\n`
    );
  }
  vendorChunks.push(
    `module.exports = { bump() { __vendorCalls += 1; return __vendorCalls; }, sum(a, b) { return _v_0(a, b) + _v_${fnCount - 1}(a, b); } };\n`
  );

  const files = {
    'app.js': `const v = require('./vendors.js'); App({ globalData: { initCalls: v.bump() } });\n`,
    'vendors.js': vendorChunks.join(''),
    'utils/proto-factory.js': `
      module.exports = {
        makeObjects() {
          return {
            arr: [1, 2, 3],
            date: new Date('2026-12-19T00:00:00Z'),
            err: new Error('cross-module-err'),
            re: /^1[3-9]\\d{9}$/,
            promise: Promise.resolve('ok')
          };
        }
      };
    `
  };

  const usingComponents = {};
  const compTags = [];
  for (let i = 0; i < compCount; i += 1) {
    const alias = `c-field-${i}`;
    usingComponents[alias] = `/components/field-${i}/index`;
    compTags.push(`<${alias} wx:if="{{expanded}}" label="F${i}"></${alias}>`);
    files[`components/field-${i}/index.json`] = JSON.stringify({ component: true });
    files[`components/field-${i}/index.wxml`] = `<view class="f-${i}"><text>{{label}}:{{tick}}</text></view>`;
    files[`components/field-${i}/index.js`] = `
      const v = require('../../vendors.js');
      const h = require('./helper.js');
      Component({
        properties: { label: { type: String, value: '' } },
        data: { tick: 0 },
        attached() { this.setData({ tick: h.compute(${i}) + v.sum(1, 0) * 0 }); }
      });
    `;
    files[`components/field-${i}/helper.js`] = `
      let localRuns = 0;
      module.exports = { compute(n) { localRuns += 1; return n + localRuns; } };
    `;
  }

  files['app.json'] = JSON.stringify({ pages: ['pages/index/index'] });
  files['pages/index/index.json'] = JSON.stringify({ usingComponents });
  files['pages/index/index.wxml'] = `<view id="root"><text id="meta">{{meta}}</text>${compTags.join('')}</view>`;
  files['pages/index/index.js'] = `
    const v = require('../../vendors.js');
    const factory = require('../../utils/proto-factory.js');
    Page({
      data: { expanded: false, meta: 'INIT' },
      onLoad() {
        const objs = factory.makeObjects();
        const checks = {
          arr: objs.arr instanceof Array,
          date: objs.date instanceof Date,
          err: objs.err instanceof Error,
          re: objs.re instanceof RegExp,
          promise: objs.promise instanceof Promise
        };
        const vendorCount = v.bump();
        this.setData({
          meta: JSON.stringify({ vendorCount, checks }),
          expanded: true
        });
      }
    });
  `;
  return files;
}

export async function runSuiteS13({ quick = false } = {}) {
  const tSuite0 = performance.now();
  const cases = [];

  // S13.1 PROBE: Cross-Module instanceof Realm Integrity
  cases.push(
    await runBenchCase({
      id: 'S13.1',
      name: '[Probe] Single-Realm VM Fidelity: Cross-Module instanceof (Array/Date/Error/RegExp/Promise)',
      kind: 'probe',
      severity: 'P0',
      category: 'vm-fidelity',
      fn: async () =>
        withTempDir('mp-bench-s13-realm-', async (tmp) => {
          const appDir = path.join(tmp, 'app');
          await writeTree(appDir, buildLargeModularFiles({ compCount: 2, vendorPaddingKb: 8 }));
          const provider = createHeadlessLogicProvider();
          try {
            await provider.beginRun(appDir);
            const sess = await provider.open(appDir, {
              id: 'S13-1',
              ac: 'AC-VM',
              route: '/pages/index/index',
              bootMode: 'direct',
              steps: []
            });
            try {
              const pd = await sess.pageDataSnapshot();
              const parsed = JSON.parse(pd?.data?.meta || '{}');
              const checks = parsed.checks || {};
              const passedTypes = Object.entries(checks)
                .filter(([, ok]) => ok === true)
                .map(([k]) => k);
              const failedTypes = Object.entries(checks)
                .filter(([, ok]) => ok !== true)
                .map(([k]) => k);
              const pass = failedTypes.length === 0 && passedTypes.length === 5;
              return {
                pass,
                summary: pass
                  ? `All 5 cross-module instanceof checks passed (${passedTypes.join(', ')})`
                  : `Cross-realm instanceof broken for: ${failedTypes.join(', ')} (passed: ${passedTypes.join(', ') || 'none'})`,
                metrics: { checks, passedCount: passedTypes.length },
                finding: {
                  rootCause:
                    'Upstream @mpcore/simulator createModuleLoader runs each module with script.runInNewContext(plainObj), allocating a fresh V8 Realm per require() and breaking cross-module instanceof prototypes.',
                  observed: checks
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

  // S13.2 PROBE: Multi-Case Large-Bundle VM Script Cache Speedup & Zero Cross-Case Leakage
  cases.push(
    await runBenchCase({
      id: 'S13.2',
      name: '[Probe] Multi-Case Large-Bundle Cold-Boot & Lazy Component Mount Performance + Zero Isolation Leakage',
      kind: 'probe',
      severity: 'P1',
      category: 'vm-perf',
      timeoutMs: 60000,
      fn: async () =>
        withTempDir('mp-bench-s13-perf-', async (tmp) => {
          const compCount = quick ? 50 : 120;
          const iterations = quick ? 5 : 10;
          const vendorPaddingKb = quick ? 600 : 1800;
          const appDir = path.join(tmp, 'app');
          await writeTree(appDir, buildLargeModularFiles({ compCount, vendorPaddingKb }));

          const provider = createHeadlessLogicProvider();
          const openTimes = [];
          const vendorCounts = [];
          let vmLoaderCacheHits = 0;
          const memStart = memorySnapshotMb();
          try {
            await provider.beginRun(appDir);
            for (let i = 0; i < iterations; i += 1) {
              const t0 = performance.now();
              const sess = await provider.open(appDir, {
                id: `S13-2-${i}`,
                ac: 'AC-PERF',
                route: '/pages/index/index',
                bootMode: 'direct',
                steps: []
              });
              const openMs = Math.round((performance.now() - t0) * 100) / 100;
              openTimes.push(openMs);
              try {
                const pd = await sess.pageDataSnapshot();
                const parsed = JSON.parse(pd?.data?.meta || '{}');
                vendorCounts.push(parsed.vendorCount);
                vmLoaderCacheHits += sess.session?.__getVmModuleStats?.()?.scriptCacheHits || 0;
              } finally {
                await sess.close();
              }
            }
          } finally {
            await provider.dispose();
          }
          const memEnd = memorySnapshotMb();
          const coldFirstMs = openTimes[0] ?? 0;
          const warmSamples = openTimes.slice(1);
          const warmAvgMs =
            warmSamples.length > 0
              ? Math.round((warmSamples.reduce((a, b) => a + b, 0) / warmSamples.length) * 100) / 100
              : coldFirstMs;
          // Each isolated session calls v.bump() once in app.js + once in page onLoad -> must ALWAYS equal 2!
          const zeroCrossCaseLeak = vendorCounts.length === iterations && vendorCounts.every((c) => c === 2);
          const rssDeltaMb = Math.round((memEnd.rssMb - memStart.rssMb) * 100) / 100;
          const budgetMs = quick ? 90 : 140;
          const pass = zeroCrossCaseLeak && vmLoaderCacheHits > 0 && warmAvgMs <= budgetMs;
          return {
            pass,
            summary: `coldFirst=${coldFirstMs}ms, warmAvg(${warmSamples.length}x)=${warmAvgMs}ms (budget<=${budgetMs}ms), scriptCacheHits=${vmLoaderCacheHits}, zeroLeak=${zeroCrossCaseLeak}, rssDelta=${rssDeltaMb}MB`,
            metrics: {
              compCount,
              vendorPaddingKb,
              iterations,
              coldFirstMs,
              warmAvgMs,
              vmLoaderCacheHits,
              openTimes,
              zeroCrossCaseLeak,
              rssDeltaMb
            },
            finding: {
              rootCause:
                'Every session re-transforms and re-compiles vendors.js + component modules from scratch with per-module vm.runInNewContext instead of sharing compiled vm.Script templates across per-session single realms.',
              observed: { coldFirstMs, warmAvgMs, budgetMs, vmLoaderCacheHits, zeroCrossCaseLeak, vendorCounts }
            }
          };
        })
    })
  );

  // S13.3 PROBE: 2,000-File browser-visual Lazy Asset & Style Loading
  cases.push(
    await runBenchCase({
      id: 'S13.3',
      name: '[Probe] browser-visual Scale: Skip Unused JS/WXS & Lazy-Encode Image/Font Assets on 1,500+ File Artifact',
      kind: 'probe',
      severity: 'P1',
      category: 'visual-scale',
      timeoutMs: 60000,
      fn: async () =>
        withTempDir('mp-bench-s13-visual-', async (tmp) => {
          const appDir = path.join(tmp, 'app');
          const routeCount = quick ? 120 : 250;
          const unusedImgCount = quick ? 60 : 120;
          const pages = ['pages/home/index'];
          const files = {
            'app.js': 'App({});\n',
            'app.wxss': 'page { background: #ffffff; font-size: 14px; }\n',
            'pages/home/index.json': '{}',
            'pages/home/index.wxml':
              '<view class="hero"><image class="logo" src="/assets/used-logo.png" /><text>LAZY_VISUAL_OK</text></view>',
            'pages/home/index.wxss':
              '.hero { padding: 16px; background-image: url("/assets/used-bg.png"); } .logo { width: 32px; height: 32px; }',
            'pages/home/index.js': 'Page({});',
            'assets/used-logo.png': TINY_PNG_BUF,
            'assets/used-bg.png': TINY_PNG_BUF
          };
          const jsPad = `/* filler */\nmodule.exports = { data: "${'x'.repeat(2048)}" };\n`;
          for (let i = 0; i < routeCount; i += 1) {
            const r = `subpkg/pages/p${i}/index`;
            pages.push(r);
            files[`${r}.json`] = '{}';
            files[`${r}.wxml`] = `<view>page ${i}</view>`;
            files[`${r}.wxss`] = `.p-${i} { color: #333; }\n`;
            files[`${r}.js`] = `Page({ data: { idx: ${i} } });\n${jsPad}`;
          }
          for (let j = 0; j < unusedImgCount; j += 1) {
            files[`subpkg/assets/unused-${j}.png`] = Buffer.concat([TINY_PNG_BUF, Buffer.alloc(1024, j % 255)]);
          }
          files['app.json'] = JSON.stringify({ pages });
          await writeTree(appDir, files);

          const tLoad0 = performance.now();
          const loaded = await loadVirtualFilesAndAssets(appDir);
          const loadMs = Math.round((performance.now() - tLoad0) * 100) / 100;

          // Check whether .js files were unnecessarily loaded into virtualFiles or unused images pre-encoded
          let jsFilesInVirtual = 0;
          for (const key of loaded.virtualFiles.keys()) {
            if (key.endsWith('.js') || key.endsWith('.wxs')) jsFilesInVirtual += 1;
          }
          const eagerEncodedAssets =
            typeof loaded.assetDataUris?.getLoadedCount === 'function'
              ? loaded.assetDataUris.getLoadedCount()
              : loaded.assetDataUris.size;

          // Verify actual screenshot still resolves used images & renders cleanly
          const provider = createBrowserVisualProvider();
          let shotBytes = 0;
          let beginRunMs = 0;
          try {
            const tBegin0 = performance.now();
            await provider.beginRun(appDir);
            beginRunMs = Math.round((performance.now() - tBegin0) * 100) / 100;
            const sess = await provider.open(appDir, {
              id: 'S13-3',
              ac: 'AC-VIS',
              route: '/pages/home/index',
              bootMode: 'direct',
              steps: []
            });
            try {
              const shotPath = path.join(tmp, 'home.png');
              const meta = await sess.screenshot(shotPath);
              shotBytes = meta.bytes || (await fs.stat(shotPath)).size;
            } finally {
              await sess.close();
            }
          } finally {
            await provider.dispose();
          }

          const pass = jsFilesInVirtual === 0 && eagerEncodedAssets === 0 && shotBytes > 100;
          return {
            pass,
            summary: `loadMs=${loadMs}ms, beginRunMs=${beginRunMs}ms, jsInVirtual=${jsFilesInVirtual}, eagerEncodedAssets=${eagerEncodedAssets}, shotBytes=${shotBytes}`,
            metrics: {
              totalFiles: Object.keys(files).length,
              loadMs,
              beginRunMs,
              jsFilesInVirtual,
              eagerEncodedAssets,
              shotBytes
            },
            finding: {
              rootCause:
                'loadVirtualFilesAndAssets() eagerly reads every .js/.wxs file and base64-encodes every unused image/font across all subpackages serially on cold boot.',
              observed: { jsFilesInVirtual, eagerEncodedAssets, loadMs, beginRunMs }
            }
          };
        })
    })
  );

  return summarizeSuite(
    'S13',
    'VM Execution Engine (Single-Realm + Script Cache) & Visual Asset Scale',
    cases,
    performance.now() - tSuite0
  );
}
