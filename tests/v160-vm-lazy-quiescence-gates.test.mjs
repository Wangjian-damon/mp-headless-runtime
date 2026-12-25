import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  runContract,
  evaluateGate,
  createHeadlessLogicProvider,
  createBrowserVisualProvider
} from '../src/sdk.mjs';
import { loadVirtualFilesAndAssets, collectComponentStyles } from '../src/providers/visual/wxss-projector.mjs';
import { createMcpToolset } from '../src/mcp/tools.mjs';
import { clearCompiledScriptCache } from '../src/core/shims/cached-module-loader.mjs';
import { transpileEsmToCjs } from '../src/core/shims/esm-to-cjs.mjs';
import { installSessionInterceptors } from '../src/core/network-mocks.mjs';
import { sha256, stableJson } from '../src/core/evidence.mjs';

const execFileAsync = promisify(execFile);
const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=',
  'base64'
);

async function writeProject(root, files) {
  await fs.mkdir(root, { recursive: true });
  if (!files['project.config.json']) {
    files['project.config.json'] = JSON.stringify({
      appid: 'wxv160test',
      projectname: 'v160-test',
      miniprogramRoot: '.'
    });
  }
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    if (Buffer.isBuffer(content)) await fs.writeFile(abs, content);
    else await fs.writeFile(abs, String(content), 'utf8');
  }
}

function parseMcpJson(res) {
  const txt = res?.content?.find((c) => c.type === 'text')?.text || '{}';
  return JSON.parse(txt);
}

test('v160-1: Single-Realm VM preserves cross-module instanceof, hits vm.Script cache across sessions, and isolates closures', async () => {
  clearCompiledScriptCache();
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v160-vm-'));
  try {
    const appDir = path.join(tmp, 'app');
    await writeProject(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'shared/state.js': `
        let hits = 0;
        module.exports = {
          inc() { hits += 1; return hits; },
          makeProtos() {
            return {
              arr: [1, 2],
              dt: new Date(0),
              err: new Error('boom'),
              re: /abc/,
              pr: Promise.resolve(1)
            };
          }
        };
      `,
      'app.js': `const s = require('./shared/state.js'); App({ globalData: { appHits: s.inc() } });`,
      'pages/index/index.json': '{}',
      'pages/index/index.wxml': '<view><text>{{summary}}</text></view>',
      'pages/index/index.js': `
        const s = require('../../shared/state.js');
        Page({
          data: { summary: '' },
          onLoad() {
            const p = s.makeProtos();
            const out = {
              hits: s.inc(),
              arr: p.arr instanceof Array,
              dt: p.dt instanceof Date,
              err: p.err instanceof Error,
              re: p.re instanceof RegExp,
              pr: p.pr instanceof Promise
            };
            this.setData({ summary: JSON.stringify(out) });
          }
        });
      `
    });

    const provider = createHeadlessLogicProvider();
    try {
      await provider.beginRun(appDir);
      const statsPerSession = [];
      for (let i = 0; i < 4; i += 1) {
        const sess = await provider.open(appDir, {
          id: `VM-${i}`,
          ac: 'AC-VM',
          route: '/pages/index/index',
          bootMode: 'direct',
          initialSettleMs: 0,
          steps: []
        });
        try {
          const pd = await sess.pageDataSnapshot();
          const parsed = JSON.parse(pd.data.summary);
          assert.equal(parsed.hits, 2, `session ${i} must have fresh isolated closure count === 2`);
          assert.equal(parsed.arr, true);
          assert.equal(parsed.dt, true);
          assert.equal(parsed.err, true);
          assert.equal(parsed.re, true);
          assert.equal(parsed.pr, true);
          const telem = await sess.renderTelemetry();
          statsPerSession.push(telem.vmModuleStats);
        } finally {
          await sess.close();
        }
      }
      assert.equal(statsPerSession[0].singleRealm, true);
      assert.equal(statsPerSession[0].scriptCompiles >= 3, true);
      assert.equal(statsPerSession[1].scriptCacheHits >= 3, true);
      assert.equal(statsPerSession[1].scriptCompiles, 0);
      assert.equal(statsPerSession[3].scriptCacheHits >= 3, true);
    } finally {
      await provider.dispose();
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v160-2: loadVirtualFilesAndAssets skips JS/WXS bodies, lazily encodes images on demand, and preserves styleIsolation + JS change detection', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v160-lazy-'));
  try {
    const appDir = path.join(tmp, 'app');
    const files = {
      'app.json': JSON.stringify({ pages: ['pages/home/index'] }),
      'app.js': 'App({});',
      'pages/home/index.json': JSON.stringify({
        usingComponents: {
          'my-badge': '/components/badge/index',
          'my-shared': '/components/shared/index'
        }
      }),
      'pages/home/index.wxml': '<view><my-badge /><my-shared /><image src="/assets/used.png" /></view>',
      'pages/home/index.wxss': '.hero { background-image: url("/assets/used.png"); }',
      'pages/home/index.js': 'Page({});',
      'components/badge/index.json': JSON.stringify({ component: true }),
      'components/badge/index.wxml': '<view class="badge">OK</view>',
      'components/badge/index.wxss': '.badge { color: red; }',
      'components/badge/index.js': "Component({ options: { styleIsolation: 'apply-shared' } });",
      'components/shared/index.json': JSON.stringify({ component: true }),
      'components/shared/index.wxml': '<view class="shared-box">SH</view>',
      'components/shared/index.wxss': '.shared-box { color: blue; }',
      'components/shared/index.js': "Component({ options: { styleIsolation: 'shared' } });",
      'assets/used.png': TINY_PNG
    };
    for (let i = 0; i < 30; i += 1) {
      files[`assets/unused-${i}.png`] = TINY_PNG;
      files[`lib/mod-${i}.js`] = `module.exports = ${i};`;
    }
    await writeProject(appDir, files);

    const loaded = await loadVirtualFilesAndAssets(appDir);
    const jsKeys = [...loaded.virtualFiles.keys()].filter((k) => k.endsWith('.js') || k.endsWith('.wxs'));
    assert.equal(jsKeys.length, 0, 'JS/WXS files must not be eagerly loaded into virtualFiles');
    assert.equal(loaded.assetDataUris.size, 31);
    assert.equal(loaded.assetDataUris.getLoadedCount(), 0, 'no assets should be Base64-encoded during cold scan');

    // Demand-load a single image
    const uri = loaded.assetDataUris.get('assets/used.png');
    assert.ok(uri && uri.startsWith('data:image/png;base64,'));
    assert.equal(loaded.assetDataUris.getLoadedCount(), 1, 'only the requested asset should be encoded');

    // styleIsolation declared in component .js still works on demand and populates styleDeps
    const depsOut = new Set();
    const compCss = collectComponentStyles(loaded.virtualFiles, 'pages/home/index', 375, loaded.assetDataUris, depsOut);
    assert.ok(compCss.includes('isolation=apply-shared'), 'apply-shared must be read lazily from badge/index.js');
    assert.ok(compCss.includes('isolation=shared'), 'shared must be read lazily from shared/index.js');
    assert.ok(!compCss.includes('[data-sim-component="my-shared"] .shared-box'), 'shared isolation must remain unscoped');
    assert.ok(depsOut.has('components/badge/index.js'), 'depsOut must track component .js for incremental styleCache invalidation');

    // Incremental change detection still catches edits to .js files
    await fs.writeFile(path.join(appDir, 'lib/mod-0.js'), 'module.exports = 99999;\n', 'utf8');
    const reloaded = await loadVirtualFilesAndAssets(appDir, loaded.fileCache);
    assert.deepEqual(reloaded.stats.changedFiles, ['lib/mod-0.js']);
    assert.equal(reloaded.stats.reloadedFiles, 1);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v160-3: settleStrategy="adaptive" converges multi-stage cascading requests + short timers without stalling on heartbeats', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v160-quiesce-'));
  const toolset = createMcpToolset();
  try {
    const appDir = path.join(tmp, 'app');
    await writeProject(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/form/index'] }),
      'app.js': 'App({});',
      'pages/form/index.json': '{}',
      'pages/form/index.wxml': '<view><text id="status">{{status}}</text></view>',
      'pages/form/index.js': `Page({
        data: { status: 'INIT' },
        onLoad() {
          this._hb = setInterval(() => {}, 4000);
          this._long = setTimeout(() => {}, 10000);
          wx.request({
            url: 'https://api.test/step1',
            success: () => {
              this.setData({ status: 'STEP1' });
              wx.request({
                url: 'https://api.test/step2',
                success: () => {
                  setTimeout(() => {
                    this.setData({ status: 'DONE_ADAPTIVE' });
                  }, 30);
                }
              });
            }
          });
        },
        onUnload() {
          clearInterval(this._hb);
          clearTimeout(this._long);
        }
      });`
    });

    const launched = parseMcpJson(
      await toolset.callTool('mp_launch', {
        artifact: appDir,
        provider: 'headless-logic',
        route: '/pages/form/index',
        settleStrategy: 'adaptive',
        skipRiskScan: true,
        mocks: [
          { urlRegex: '/step1', delay: 50, response: { ok: 1 } },
          { urlRegex: '/step2', delay: 50, response: { ok: 2 } }
        ]
      })
    );
    assert.ok(launched.sessionId);
    assert.ok(launched.snapshot.includes('DONE_ADAPTIVE'), `expected adaptive snapshot to contain DONE_ADAPTIVE, got: ${launched.snapshot}`);
    assert.ok(launched.timings.providerOpenMs < 1500, `adaptive settle must not stall on heartbeat/long timer, got ${launched.timings.providerOpenMs}ms`);
    assert.equal(typeof launched.renderTelemetry?.fastRenderCount, 'number');
    assert.equal(launched.renderTelemetry?.fallbackCount, 0);

    const diag = parseMcpJson(await toolset.callTool('mp_diagnose', { sessionId: launched.sessionId }));
    assert.equal(typeof diag.renderTelemetry?.maxSingleRenderMs, 'number');
  } finally {
    await toolset.closeAll();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v160-4: L2 render gates (maxFastRendererFallbacks, maxSingleRenderMs) & L3 hygiene gates (failOnDeadMocks, maxUnmatchedEndpoints + unmatchedAllowlist)', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v160-gates-'));
  try {
    const appDir = path.join(tmp, 'app');
    const runsDir = path.join(tmp, 'runs');
    await writeProject(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/index.wxml': '<view><text>{{label}}</text></view>',
      'pages/index/index.js': `Page({
        data: { label: 'BOOT' },
        onLoad() {
          wx.request({ url: 'https://telemetry.local/error_track', fail() {} });
          wx.request({ url: 'https://telemetry.local/analytics/ping', fail() {} });
          wx.request({ url: 'https://api.local/v2/profile', success: (r) => this.setData({ label: r.data.name }) });
        }
      });`
    });

    const run = await runContract({
      artifact: appDir,
      outDir: runsDir,
      provider: createHeadlessLogicProvider(),
      contract: {
        schemaVersion: 2,
        name: 'v160-gates-test',
        requirements: ['AC-1'],
        cases: [
          {
            id: 'TC-GATE',
            ac: 'AC-1',
            route: '/pages/index/index',
            settleStrategy: 'adaptive',
            mocks: {
              request: [
                { urlRegex: '/v2/profile', delay: 20, response: { name: 'PROFILE_READY' } },
                { urlRegex: '/v1/unused-zombie-mock', response: { dead: true } }
              ]
            },
            steps: [{ op: 'text', expected: 'PROFILE_READY' }]
          }
        ]
      }
    });

    // Render telemetry present in manifest & results
    assert.equal(run.manifest.renderTelemetry.totalFallbackCount, 0);
    assert.ok(run.manifest.renderTelemetry.totalFastRenderCount >= 1);
    assert.ok(run.manifest.renderTelemetry.maxSingleRenderMs >= 0);
    assert.equal(run.manifest.deadMockRules.length, 1);
    assert.equal(run.manifest.deadMockRules[0].pattern, '/v1/unused-zombie-mock');

    // L2 pass + fail
    const gRenderOk = await evaluateGate(run.dir, { maxFastRendererFallbacks: 0, maxSingleRenderMs: 5000 });
    assert.equal(gRenderOk.ok, true);
    const gRenderSlow = await evaluateGate(run.dir, { maxSingleRenderMs: 0.0001 });
    assert.equal(gRenderSlow.ok, false);
    assert.ok(gRenderSlow.reasons.some((r) => r.startsWith('RENDER_LATENCY_EXCEEDED:')));

    // L3 failOnDeadMocks
    const gDead = await evaluateGate(run.dir, { failOnDeadMocks: true });
    assert.equal(gDead.ok, false);
    assert.ok(gDead.reasons.some((r) => r.includes('DEAD_MOCK_RULE:TC-GATE:/v1/unused-zombie-mock')));

    // L3 maxUnmatchedEndpoints + unmatchedAllowlist (substring + glob + regex)
    const gUnmatchedFail = await evaluateGate(run.dir, { maxUnmatchedEndpoints: 0 });
    assert.equal(gUnmatchedFail.ok, false);
    assert.ok(gUnmatchedFail.reasons.some((r) => r.startsWith('UNMATCHED_ENDPOINTS_EXCEEDED:2>0:')));

    const gPartialAllow = await evaluateGate(run.dir, {
      maxUnmatchedEndpoints: 1,
      unmatchedAllowlist: ['/error_track']
    });
    assert.equal(gPartialAllow.ok, true);
    assert.equal(gPartialAllow.summary.qualityThresholds.maxUnmatchedEndpoints.allowlistedCount, 1);

    const gFullAllow = await evaluateGate(run.dir, {
      maxUnmatchedEndpoints: 0,
      unmatchedAllowlist: ['/error_track', '/analytics/*']
    });
    assert.equal(gFullAllow.ok, true);
    assert.equal(gFullAllow.summary.qualityThresholds.maxUnmatchedEndpoints.actual, 0);

    // Verify maxFastRendererFallbacks fails when manifest.renderTelemetry.totalFallbackCount > allowed
    const manifestPath = path.join(run.dir, 'manifest.json');
    const sealPath = path.join(run.dir, 'seal.json');
    const clonedManifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    clonedManifest.renderTelemetry.totalFallbackCount = 2;
    const mutatedRaw = stableJson(clonedManifest);
    await fs.writeFile(manifestPath, mutatedRaw, 'utf8');
    const clonedSeal = JSON.parse(await fs.readFile(sealPath, 'utf8'));
    clonedSeal['manifest.json'] = sha256(mutatedRaw);
    await fs.writeFile(sealPath, stableJson(clonedSeal), 'utf8');

    const gFallbackFail = await evaluateGate(run.dir, { maxFastRendererFallbacks: 0 });
    assert.equal(gFallbackFail.ok, false);
    assert.ok(gFallbackFail.reasons.includes('FAST_RENDERER_FALLBACK_DETECTED:2>0'));
    const gFallbackAllowed = await evaluateGate(run.dir, { maxFastRendererFallbacks: 2 });
    assert.equal(gFallbackAllowed.ok, true);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v160-6: MCP mp_verify_gate wires L2/L3 hygiene options end-to-end', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v160-mcp-gate-'));
  const toolset = createMcpToolset();
  try {
    const appDir = path.join(tmp, 'app');
    await writeProject(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/index.wxml': '<view><text>{{v}}</text></view>',
      'pages/index/index.js': `Page({
        data: { v: 'X' },
        onLoad() {
          wx.request({ url: 'https://track.local/ping', fail() {} });
          wx.request({ url: 'https://api.local/data', success: (r) => this.setData({ v: r.data.v }) });
        }
      });`
    });
    const contract = {
      schemaVersion: 2,
      name: 'mcp-hygiene',
      requirements: ['AC-1'],
      cases: [
        {
          id: 'TC-1',
          ac: 'AC-1',
          route: '/pages/index/index',
          settleStrategy: 'adaptive',
          mocks: {
            request: [
              { urlRegex: '/data', response: { v: 'OK_DATA' } },
              { urlRegex: '/dead-endpoint', response: { ok: false } }
            ]
          },
          steps: [{ op: 'text', expected: 'OK_DATA' }]
        }
      ]
    };

    const failDead = parseMcpJson(
      await toolset.callTool('mp_verify_gate', {
        artifact: appDir,
        contract,
        provider: 'headless-logic',
        failOnDeadMocks: true,
        maxFastRendererFallbacks: 0,
        maxUnmatchedEndpoints: 0,
        unmatchedAllowlist: ['/ping']
      })
    );
    assert.equal(failDead.ok, false);
    assert.ok(failDead.reasons.some((r) => r.includes('DEAD_MOCK_RULE')));

    contract.cases[0].mocks.request = [{ urlRegex: '/data', response: { v: 'OK_DATA' } }];
    const passClean = parseMcpJson(
      await toolset.callTool('mp_verify_gate', {
        artifact: appDir,
        contract,
        provider: 'headless-logic',
        failOnDeadMocks: true,
        maxFastRendererFallbacks: 0,
        maxSingleRenderMs: 5000,
        maxUnmatchedEndpoints: 0,
        unmatchedAllowlist: ['/ping']
      })
    );
    assert.equal(passClean.ok, true);
  } finally {
    await toolset.closeAll();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v160-7: Gate hardening (URL path allowlist safety, >30 unmatched scan, sharedMocks scope, fail-closed telemetry, URL userinfo redaction & ESM rewriter)', async () => {
  // 1) Lexically-aware ESM -> CJS rewriter handles destructuring, multi-declarator, namespace re-export, named default fn & multiline template/comments
  const esmSrc = [
    'import * as nsA from "./a.js";',
    'export * as reNs from "./b.js";',
    'export { lateVal };',
    'const strip = (s) => s.replace(/\'/g, "");',
    'const hasBrace = /\\{/.test("a");',
    'const doc = `',
    'export const FAKE_INSIDE_TEMPLATE = 1;',
    'import fake from "nope";',
    '`;',
    '/* export const FAKE_IN_COMMENT = 2; */',
    'export const { alpha, beta: renamedBeta = 10 } = { alpha: 1, beta: 2 };',
    'export const m1 =\n  11,\n  m2 = 22;',
    'export const fnArrow = (x) =>\n  x + 1,\n  afterArrow = 33;',
    'const lateVal = strip("\'ok\'") + ":" + hasBrace;',
    'export default function selfRef(n) { return n <= 1 ? 1 : n * selfRef(n - 1); }'
  ].join('\n');
  const cjsOut = transpileEsmToCjs(esmSrc);
  const exportsObj = {};
  const fn = new Function('exports', 'require', cjsOut);
  fn(exportsObj, (spec) => ({ from: spec }));
  assert.equal(exportsObj.__esModule, true);
  assert.deepEqual(exportsObj.reNs, { from: './b.js' });
  assert.equal(exportsObj.alpha, 1);
  assert.equal(exportsObj.renamedBeta, 2);
  assert.equal(exportsObj.m1, 11);
  assert.equal(exportsObj.m2, 22);
  assert.equal(exportsObj.fnArrow(5), 6);
  assert.equal(exportsObj.afterArrow, 33);
  assert.equal(exportsObj.lateVal, 'ok:false');
  assert.equal(exportsObj.default(4), 24);
  assert.equal(exportsObj.FAKE_INSIDE_TEMPLATE, undefined);
  assert.equal(exportsObj.FAKE_IN_COMMENT, undefined);

  // Regex default export after ASI line + malformed destructuring must never hang
  const regexDefCjs = transpileEsmToCjs("const x = 1\nexport default /'/\nexport const y = 2\n");
  const regexDefExp = {};
  new Function('exports', regexDefCjs)(regexDefExp);
  assert.ok(regexDefExp.default instanceof RegExp);
  assert.equal(regexDefExp.y, 2);
  assert.equal(typeof transpileEsmToCjs('export const [1] = x; export const { = } = y;'), 'string');

  // Regex declarator followed by ASI newline + comma declaration must NOT leak unexported bindings
  const reAsiCjs = transpileEsmToCjs('export const re = /foo/g\nconst a = 1, secret = 2\n');
  const reAsiExp = {};
  new Function('exports', reAsiCjs)(reAsiExp);
  assert.ok(reAsiExp.re instanceof RegExp);
  assert.equal(reAsiExp.secret, undefined);

  // Delayed mock-error abort(): idempotent settled guard, logEntry update, and zero inFlightRequests leak
  const fakeWx = { request: () => ({ abort() {} }) };
  const fakeSession = { getWx: () => fakeWx };
  const passthroughLogs = [];
  installSessionInterceptors(fakeSession, {
    explicitRules: [{ urlRegex: '/fail-slow', error: 'timeout', delay: 80 }],
    passthroughLogs
  });
  let failCalls = 0;
  let completeCalls = 0;
  let lastErrMsg = '';
  const reqTask = fakeWx.request({
    url: 'https://api.local/fail-slow',
    fail(e) {
      failCalls += 1;
      lastErrMsg = e.errMsg;
    },
    complete() {
      completeCalls += 1;
    }
  });
  assert.equal(fakeSession.__getInFlightRequestCount(), 1);
  reqTask.abort();
  reqTask.abort(); // second abort must be a no-op
  assert.equal(fakeSession.__getInFlightRequestCount(), 0);
  await new Promise((r) => setTimeout(r, 110)); // wait past original 80ms delay
  assert.equal(failCalls, 1);
  assert.equal(completeCalls, 1);
  assert.equal(lastErrMsg, 'request:fail abort');
  assert.equal(passthroughLogs[0].error, 'request:fail abort');
  assert.ok(passthroughLogs[0].durationMs >= 0);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v160-harden-'));
  try {
    const appDir = path.join(tmp, 'app');
    const runsDir = path.join(tmp, 'runs');
    const pingCalls = [];
    for (let i = 0; i < 32; i += 1) {
      pingCalls.push(`wx.request({ url: 'https://t.local/telemetry/p${i}', fail() {} });`);
      pingCalls.push(`wx.request({ url: 'https://t.local/telemetry/p${i}', fail() {} });`);
    }
    await writeProject(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/a/index', 'pages/b/index'] }),
      'app.js': 'App({});',
      'pages/a/index.json': '{}',
      'pages/a/index.wxml': '<view><text>{{v}}</text></view>',
      'pages/a/index.js': `Page({
        data: { v: '' },
        onLoad() {
          ${pingCalls.join('\n          ')}
          wx.request({ url: 'https://api.local/api/msg', fail() {} });
          wx.request({ url: 'https://api.local/api/orders', fail() {} });
          wx.request({ url: 'https://api.local/shared-a', success: (r) => this.setData({ v: r.data.v }) });
        }
      });`,
      'pages/b/index.json': '{}',
      'pages/b/index.wxml': '<view><text>{{v}}</text></view>',
      'pages/b/index.js': `Page({
        data: { v: '' },
        onLoad() {
          wx.request({ url: 'https://api.local/shared-b', success: (r) => this.setData({ v: r.data.v }) });
        }
      });`
    });

    // Multi-case run with sharedMocks: Case A hits /shared-a, Case B hits /shared-b -> ZERO dead shared mocks!
    const runSharedOk = await runContract({
      artifact: appDir,
      outDir: runsDir,
      provider: createHeadlessLogicProvider(),
      contract: {
        schemaVersion: 2,
        name: 'shared-ok',
        requirements: ['AC-1'],
        sharedMocks: {
          request: [
            { urlRegex: '/shared-a', response: { v: 'OK_A' } },
            { urlRegex: '/shared-b', response: { v: 'OK_B' } }
          ]
        },
        cases: [
          { id: 'TC-A', ac: 'AC-1', route: '/pages/a/index', settleStrategy: 'adaptive', steps: [{ op: 'text', expected: 'OK_A' }] },
          { id: 'TC-B', ac: 'AC-1', route: '/pages/b/index', settleStrategy: 'adaptive', steps: [{ op: 'text', expected: 'OK_B' }] }
        ]
      }
    });
    assert.deepEqual(runSharedOk.manifest.deadMockRules, []);
    const gSharedOk = await evaluateGate(runSharedOk.dir, { failOnDeadMocks: true });
    assert.equal(gSharedOk.ok, true);

    // Critical #1 + #2:
    //  - Allowlisting `/telemetry/*` + `/api/msg` MUST NOT misparse `/api/msg` as regex `/api/msg` matching `/api/orders`!
    //  - `/api/orders` (endpoint #34 beyond top-30!) MUST STILL BE CAUGHT and fail `maxUnmatchedEndpoints: 0`!
    const gPathSafety = await evaluateGate(runSharedOk.dir, {
      maxUnmatchedEndpoints: 0,
      unmatchedAllowlist: ['/telemetry/*', '/api/msg']
    });
    assert.equal(gPathSafety.ok, false, '/api/orders must NOT be allowlisted by /api/msg or truncated past top-30');
    assert.ok(gPathSafety.reasons.some((r) => r.includes('/api/orders')));

    // Explicit `regex:` syntax matches `/api/orders` cleanly
    const gRegexExplicit = await evaluateGate(runSharedOk.dir, {
      maxUnmatchedEndpoints: 0,
      unmatchedAllowlist: ['/telemetry/*', '/api/msg', 'regex:^/api/orders$']
    });
    assert.equal(gRegexExplicit.ok, true);

    // Required #3: Dead mock rule with URL userinfo must be redacted in manifest.json
    const runUserinfo = await runContract({
      artifact: appDir,
      outDir: runsDir,
      provider: createHeadlessLogicProvider(),
      contract: {
        schemaVersion: 2,
        name: 'userinfo-dead',
        requirements: ['AC-1'],
        cases: [
          {
            id: 'TC-UI',
            ac: 'AC-1',
            route: '/pages/b/index',
            settleStrategy: 'adaptive',
            mocks: {
              request: [
                { urlRegex: '/shared-b', response: { v: 'OK_B' } },
                { url: 'https://alice:superSecretPass@internal.local/dead', response: { ok: 1 } }
              ]
            },
            steps: [{ op: 'text', expected: 'OK_B' }]
          }
        ]
      }
    });
    const manifestTxt = await fs.readFile(path.join(runUserinfo.dir, 'manifest.json'), 'utf8');
    assert.equal(manifestTxt.includes('superSecretPass'), false, 'deadMockRules must redact URL userinfo secrets');
    assert.equal(runUserinfo.manifest.deadMockRules.length, 1);

    // Required #6: Missing renderTelemetry fails CLOSED with RENDER_TELEMETRY_UNAVAILABLE
    const mPath = path.join(runSharedOk.dir, 'manifest.json');
    const rPath = path.join(runSharedOk.dir, 'results.json');
    const sPath = path.join(runSharedOk.dir, 'seal.json');
    const mObj = JSON.parse(await fs.readFile(mPath, 'utf8'));
    const rArr = JSON.parse(await fs.readFile(rPath, 'utf8'));
    mObj.renderTelemetry = { casesWithTelemetry: 0, totalFallbackCount: 0, maxSingleRenderMs: 0 };
    for (const item of rArr) item.renderTelemetry = null;
    const mStr = stableJson(mObj);
    const rStr = stableJson(rArr);
    await fs.writeFile(mPath, mStr, 'utf8');
    await fs.writeFile(rPath, rStr, 'utf8');
    const sObj = JSON.parse(await fs.readFile(sPath, 'utf8'));
    sObj['manifest.json'] = sha256(mStr);
    sObj['results.json'] = sha256(rStr);
    await fs.writeFile(sPath, stableJson(sObj), 'utf8');

    const gNoTelem = await evaluateGate(runSharedOk.dir, { maxFastRendererFallbacks: 0, maxSingleRenderMs: 5000 });
    assert.equal(gNoTelem.ok, false);
    assert.ok(gNoTelem.reasons.includes('RENDER_TELEMETRY_UNAVAILABLE:maxFastRendererFallbacks=0'));
    assert.ok(gNoTelem.reasons.includes('RENDER_TELEMETRY_UNAVAILABLE:maxSingleRenderMs=5000'));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v160-5: L1 static engineering gate (MCP_SCHEMA_HANDLER_PARITY + FORBIDDEN_BARE_RUN_IN_NEW_CONTEXT) passes cleanly', async () => {
  const { stdout } = await execFileAsync(process.execPath, ['scripts/check-engineering.mjs'], {
    cwd: path.resolve(import.meta.dirname, '..'),
    timeout: 30000
  });
  const parsed = JSON.parse(stdout);
  assert.equal(parsed.ok, true, `check-engineering failed: ${JSON.stringify(parsed.errors)}`);
  assert.deepEqual(parsed.errors, []);
});
