import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { PassThrough } from 'node:stream';
import { Script } from 'node:vm';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';
import { transformWxsSemantics } from '../src/core/shims/wxs-shim.mjs';
import { evalWxmlExpression } from '../src/core/shims/fast-wxml-engine.mjs';
import { analyzeArtifactRisk, analyzeArtifactRiskByRoute } from '../src/core/risk-router.mjs';
import { startMcpStdioServer } from '../src/mcp/server.mjs';

const execFileAsync = promisify(execFile);

async function writeTree(rootDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(rootDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

test('v147-P2-S1.8: event.mark never leaks across subsequent programmatic triggerEvent', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v147-s18-'));
  try {
    await writeTree(rootDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});\n',
      'pages/index/index.json': JSON.stringify({ usingComponents: { 'x-card': '/components/x-card/index' } }),
      'pages/index/index.wxml': `
        <view capture-bind:tap="onCap">
          <x-card id="card" bindping="onPing" />
        </view>
      `,
      'pages/index/index.js': `Page({
        data: { marks: [] },
        onCap() {},
        onPing(e) { this.setData({ marks: [...this.data.marks, e.mark || null] }); }
      });`,
      'components/x-card/index.json': JSON.stringify({ component: true }),
      'components/x-card/index.wxml': `<view id="markedBtn" mark:tag="first" bindtap="onTap">A</view>`,
      'components/x-card/index.js': `Component({
        methods: {
          onTap() { this.triggerEvent('ping', { ok: true }, { bubbles: true, composed: true }); },
          fireProgrammatically() { this.triggerEvent('ping', { prog: true }, { bubbles: true, composed: true }); }
        }
      });`
    });

    const provider = createHeadlessLogicProvider();
    try {
      const sess = await provider.open(rootDir, { id: 'V147-S18', ac: 'S1.8', route: '/pages/index/index' });
      try {
        await sess.tap({ id: 'markedBtn' });
        const card = sess.session.currentPageInstance.selectComponent('#card');
        card.fireProgrammatically();
        await sess.waitForStable({ timeoutMs: 400, stableFrames: 2, pollMs: 15 });
        const d = (await sess.pageDataSnapshot())?.data || {};
        assert.equal(d.marks?.[0]?.tag, 'first');
        assert.equal(d.marks?.[1], null);
      } finally {
        await sess.close();
      }
    } finally {
      await provider.dispose();
    }
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('v147-P2-S2.3: transformWxsSemantics handles optional chaining, delete .constructor & ternary getRegExp', () => {
  // 1. Optional chaining `a?.b.constructor` and `a?.constructor`
  const optMember = transformWxsSemantics('var x = a?.b.constructor; var y = n?.constructor;');
  const ctx1 = { a: { b: [1, 2] }, n: null, x: null, y: 'sentinel' };
  new Script(optMember).runInNewContext(ctx1);
  assert.equal(ctx1.x, 'Array');
  assert.equal(ctx1.y, undefined);

  // 2. `delete obj.constructor` and `delete obj["constructor"]`
  const delCode = transformWxsSemantics("delete obj.constructor; delete obj2['constructor'];");
  const ctx2 = { obj: { constructor: 42 }, obj2: { constructor: 99 } };
  new Script(`'use strict';\n${delCode}`).runInNewContext(ctx2);
  assert.equal(Object.prototype.hasOwnProperty.call(ctx2.obj, 'constructor'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(ctx2.obj2, 'constructor'), false);

  // 3. Ternary `getRegExp(mode === 'a\\b' ? '\\d+' : '\\w+')` must NOT corrupt condition string
  const ternCode = transformWxsSemantics("var r = getRegExp(mode === 'a\\b' ? '\\d+' : '\\w+');");
  assert.ok(!ternCode.includes("'a\\\\b'"), `condition string was corrupted: ${ternCode}`);
  assert.ok(ternCode.includes("'\\\\d+'") && ternCode.includes("'\\\\w+'"), `pattern branches not normalized: ${ternCode}`);
});

test('v147-P2-S4.4: UX audit skips children inside opacity:0 ancestors while catching visible defects', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v147-s44-'));
  try {
    await writeTree(rootDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});\n',
      'pages/index/index.json': JSON.stringify({ navigationBarTitleText: '首页' }),
      'pages/index/index.js': 'Page({ onTap() {} });',
      'pages/index/index.wxss': `
        .hidden-modal { opacity: 0; pointer-events: none; position: fixed; inset: 0; }
        .ghost-tiny { width: 16px; height: 16px; color: #cbd5e1; background: #fff; font-size: 8px; }
        .visible-tiny { width: 18px; height: 18px; color: #0f172a; background: #ffffff; font-size: 14px; }
      `,
      'pages/index/index.wxml': `
        <view class="visible-tiny" bindtap="onTap">V</view>
        <view class="hidden-modal"><view class="ghost-tiny" bindtap="onTap">Hidden</view></view>
      `
    });

    const bv = createBrowserVisualProvider({ device: 'iphone-se', wechatChrome: true });
    try {
      const sess = await bv.open(rootDir, { id: 'V147-S44', ac: 'S4.4', route: '/pages/index/index' });
      try {
        const ux = await sess.runUxAudit();
        assert.equal(
          (ux.issues || []).some((i) => i.selector.includes('ghost-tiny')),
          false,
          'opacity:0 descendant should not be flagged'
        );
        assert.equal(
          (ux.issues || []).some((i) => i.selector.includes('visible-tiny') && i.rule === 'tap-target-size'),
          true,
          'visible tiny target must still be flagged'
        );
      } finally {
        await sess.close();
      }
    } finally {
      await bv.dispose();
    }
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('v147-P2-S5.5: MCP stdio server parses LSP framing with Content-Type before Content-Length', async () => {
  const inp = new PassThrough();
  const out = new PassThrough();
  const chunks = [];
  out.on('data', (c) => chunks.push(c.toString('utf8')));

  const srv = await startMcpStdioServer({ input: inp, output: out });
  try {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 91, method: 'ping' });
    const len = Buffer.byteLength(body, 'utf8');
    // Deliver split across chunks with Content-Type preceding Content-Length
    inp.write('Content-Type: application/vscode-jsonrpc; charset=utf-8\r\n');
    await new Promise((r) => setTimeout(r, 15));
    inp.write(`Content-Length: ${len}\r\n\r\n${body}`);
    await new Promise((r) => setTimeout(r, 120));
    const blob = chunks.join('');
    assert.ok(blob.includes('"id":91'), `expected ping response id=91, got: ${blob}`);
    assert.ok(!blob.includes('-32700'), `unexpected parse error in output: ${blob}`);
  } finally {
    await srv.shutdown();
  }
});

test('v147-P2-S7.5: risk-router catches bracket/destructuring/optional-chain APIs with zero comment/string false positives', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v147-s75-'));
  try {
    await writeTree(rootDir, {
      'app.json': JSON.stringify({ pages: ['pages/evade/index', 'pages/clean/index'] }),
      'app.js': 'App({});\n',
      'pages/evade/index.json': '{}',
      'pages/evade/index.wxml': '<view>EVADE</view>',
      'pages/evade/index.js': `Page({
        a() { wx['requestPayment']({}); },
        b() { const { scanCode: sc } = wx; sc(); },
        c() { wx?.openLocation?.({}); }
      });`,
      'pages/clean/index.json': '{}',
      'pages/clean/index.wxml': '<view>CLEAN</view>',
      'pages/clean/index.js': `Page({
        // wx.requestPayment() and wx.scanCode()
        /* Taro.openLocation() */
        info() { return "docs mention wx.requestPayment and wx['scanCode']"; }
      });`
    });

    const top = await analyzeArtifactRisk(rootDir);
    const byRoute = await analyzeArtifactRiskByRoute(rootDir);
    const evadeApis = byRoute.routes['/pages/evade/index']?.nativeApiSources?.map((s) => s.api) || [];
    assert.ok(evadeApis.includes('requestPayment'), `missed bracket requestPayment: ${evadeApis}`);
    assert.ok(evadeApis.includes('scanCode'), `missed destructured scanCode: ${evadeApis}`);
    assert.ok(evadeApis.includes('openLocation'), `missed optional-chain openLocation: ${evadeApis}`);
    assert.equal(Boolean(byRoute.routes['/pages/clean/index']?.requiresOfficialSmart), false);
    assert.equal(top.nativeApisFound.length, 3);
    assert.equal(
      top.nativeApisFound.every((entry) => !entry.files.includes('pages/clean/index.js')),
      true
    );
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('v147-P0-S11.2: fast WXS sandbox blocks VM escape, path traversal, infinite loops without falling back', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v147-s112-'));
  try {
    await writeTree(rootDir, {
      'app.json': JSON.stringify({
        pages: ['pages/escape/index', 'pages/callescape/index', 'pages/traversal/index', 'pages/loop/index']
      }),
      'app.js': 'App({});\n',
      'pages/escape/index.json': '{}',
      'pages/escape/index.wxml':
        '<wxs module="e">var c = "construc" + "tor"; var P = module[c][c]("return process")(); module.exports = { pid: P.pid };</wxs><view>{{e.pid}}</view>',
      'pages/escape/index.js': 'Page({});',
      'pages/callescape/index.json': '{}',
      'pages/callescape/index.wxml':
        '<wxs module="e">var c = "construc" + "tor"; module.exports = { f: function(x){ return x[c][c]("return process")().pid; } };</wxs><view>{{e.f(p)}}</view>',
      'pages/callescape/index.js': 'Page({ data: { p: { ok: 1 } } });',
      'pages/traversal/index.json': '{}',
      'pages/traversal/index.wxml': '<wxs module="e">module.exports = require("../../../outside.wxs");</wxs><view>{{e.x}}</view>',
      'pages/traversal/index.js': 'Page({});',
      'pages/loop/index.json': '{}',
      'pages/loop/index.wxml': '<wxs module="e">module.exports = { hang: function(){ while(true){} } };</wxs><view>{{e.hang()}}</view>',
      'pages/loop/index.js': 'Page({});'
    });

    const provider = createHeadlessLogicProvider();
    try {
      await assert.rejects(
        () => provider.open(rootDir, { id: 'T1', ac: 'SEC', route: '/pages/escape/index', bootMode: 'direct' }),
        (err) => err?.code === 'MP_WXS_SECURITY_ERROR'
      );
      await assert.rejects(
        () => provider.open(rootDir, { id: 'T2', ac: 'SEC', route: '/pages/callescape/index', bootMode: 'direct' }),
        (err) => err?.code === 'MP_WXS_SECURITY_ERROR'
      );
      await assert.rejects(
        () => provider.open(rootDir, { id: 'T3', ac: 'SEC', route: '/pages/traversal/index', bootMode: 'direct' }),
        (err) => err?.code === 'MP_WXS_SECURITY_ERROR'
      );
      await assert.rejects(
        () => provider.open(rootDir, { id: 'T4', ac: 'SEC', route: '/pages/loop/index', bootMode: 'direct' }),
        (err) => err?.code === 'MP_WXS_TIMEOUT_ERROR'
      );
    } finally {
      await provider.dispose();
    }

    assert.equal(evalWxmlExpression('o.constructor', { o: {} }), undefined);
    assert.equal(evalWxmlExpression('o.__proto__', { o: {} }), undefined);
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('v147-P1-S11.3+S11.4: fast-renderer wx:for string/number parity, simIdRegistry pruning & telemetry', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v147-s1134-'));
  try {
    await writeTree(rootDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index', 'pages/other/index'] }),
      'app.js': 'App({});\n',
      'pages/index/index.json': '{}',
      'pages/index/index.wxml': `
        <view>
          <view id="s"><text wx:for="abc" wx:key="*this">{{index}}:{{item}}|</text></view>
          <view id="n"><text wx:for="{{3}}" wx:key="*this">{{index}}:{{item}}|</text></view>
          <view wx:for="{{rows}}" wx:key="id" class="row">{{item.label}}</view>
        </view>
      `,
      'pages/index/index.js': `Page({
        data: { rows: [] },
        pushWave(w) {
          const rows = [];
          for (let i = 0; i < 100; i += 1) rows.push({ id: 'w' + w + '_' + i, label: 'R' + w + '_' + i });
          this.setData({ rows });
        }
      });`,
      'pages/other/index.json': '{}',
      'pages/other/index.wxml': '<view id="other">OTHER</view>',
      'pages/other/index.js': 'Page({});'
    });

    const provider = createHeadlessLogicProvider();
    try {
      const sess = await provider.open(rootDir, { id: 'T-MEM', ac: 'MEM', route: '/pages/index/index' });
      try {
        assert.equal((await sess.resolveTarget({ id: 's' })).textContent.trim(), '0:a|1:b|2:c|');
        assert.equal((await sess.resolveTarget({ id: 'n' })).textContent.trim(), '0:0|1:1|2:2|');

        for (let w = 1; w <= 30; w += 1) {
          sess.session.currentPageInstance.pushWave(w);
          void sess.session.renderCurrentPage().wxml;
        }
        const stats = sess.session.__getFastRendererStats();
        assert.equal(stats.fallbackCount, 0);
        assert.ok(stats.fastRenderCount >= 30);
        assert.ok(stats.simIdRegistrySize.nodes <= 2400, `registry grew unboundedly: ${stats.simIdRegistrySize.nodes}`);

        sess.session.reLaunch('/pages/other/index');
        void sess.session.renderCurrentPage().wxml;
        assert.ok(sess.session.__getFastRendererStats().simIdRegistrySize.nodes < 20);
      } finally {
        await sess.close();
      }
    } finally {
      await provider.dispose();
    }
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('v147-BENCH-CI: bench-comprehensive supports --strict-probes and --compare regression detection', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v147-bench-'));
  const scriptPath = fileURLToPath(new URL('../scripts/bench-comprehensive.mjs', import.meta.url));
  try {
    // 1. Run S11 with --strict-probes --json --no-write -> must exit 0 with 4/4
    const { stdout } = await execFileAsync(process.execPath, [
      scriptPath,
      '--suite',
      'S11',
      '--quick',
      '--strict-probes',
      '--no-write',
      '--json'
    ]);
    const report = JSON.parse(stdout);
    assert.equal(report.summary.totalCases, 4);
    assert.equal(report.summary.totalPassed, 4);
    assert.equal(report.summary.upgradeProbes.gapsDetected, 0);

    // 2. Compare against a synthetic impossible baseline (coldOpenMs=1ms, WXML=1000 chars) -> must detect perf regression and exit 1
    const syntheticBaseline = structuredClone(report);
    const s111 = syntheticBaseline.suites[0].cases.find((c) => c.id === 'S11.1');
    s111.metrics.coldOpenMs = 1;
    s111.metrics.compactWxmlChars = 1000;
    const baselineFile = path.join(tmpDir, 'baseline.json');
    await fs.writeFile(baselineFile, JSON.stringify(syntheticBaseline), 'utf8');

    let exitedNonZero = false;
    let compareReport = null;
    try {
      await execFileAsync(process.execPath, [
        scriptPath,
        '--suite',
        'S11',
        '--quick',
        '--no-write',
        '--json',
        '--compare',
        baselineFile
      ]);
    } catch (err) {
      exitedNonZero = err.code === 1;
      compareReport = JSON.parse(err.stdout);
    }
    assert.equal(exitedNonZero, true, 'expected exit code 1 on benchmark perf regression');
    assert.equal(compareReport?.comparison?.hasRegression, true);
    assert.ok(
      compareReport?.comparison?.perfRegressions?.some((r) => r.metric === 'S11.1.compactWxmlChars'),
      'expected compactWxmlChars regression to be reported'
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
