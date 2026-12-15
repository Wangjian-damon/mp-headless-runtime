import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createMcpToolset } from '../src/mcp/tools.mjs';
import { createMcpSessionManager, buildWarmPoolKey } from '../src/mcp/session-manager.mjs';
import { startMcpStdioServer } from '../src/mcp/server.mjs';
import { runSafeBuildCommand } from '../src/mcp/build-runner.mjs';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';
import { computeArtifactFingerprint } from '../src/core/artifact-fingerprint.mjs';
import { loadVirtualFilesAndAssets } from '../src/providers/visual/wxss-projector.mjs';
import { parseJsonLenient, stripJsonCommentsAndTrailingCommas } from '../src/core/json-lenient.mjs';

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

function parseToolJson(res) {
  const txt = res?.content?.find((c) => c.type === 'text')?.text || '{}';
  return JSON.parse(txt);
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code !== 'ESRCH';
  }
}

test('v142-1: warm pool isolates wechatChrome and hybridFallback provider options', async () => {
  const k1 = buildWarmPoolKey('browser-visual', '/tmp/app', { wechatChrome: false });
  const k2 = buildWarmPoolKey('browser-visual', '/tmp/app', { wechatChrome: true });
  assert.notEqual(k1, k2);

  const k3 = buildWarmPoolKey('hybrid', '/tmp/app', { hybridFallback: false });
  const k4 = buildWarmPoolKey('hybrid', '/tmp/app', { hybridFallback: true });
  assert.notEqual(k3, k4);

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v142-pool-'));
  const toolset = createMcpToolset();
  try {
    await writeFiles(tmp, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/index.js': 'Page({ data: { title: "Pool Isolation" } });',
      'pages/index/index.wxml': '<view><text>{{title}}</text></view>',
      'pages/index/index.wxss': 'view { padding: 24rpx; font-size: 28rpx; }'
    });

    const l1 = parseToolJson(await toolset.callTool('mp_launch', {
      artifact: tmp,
      provider: 'browser-visual',
      wechatChrome: false
    }));
    assert.equal(l1.warmPoolHit, false);

    const l2 = parseToolJson(await toolset.callTool('mp_launch', {
      artifact: tmp,
      provider: 'browser-visual',
      wechatChrome: true
    }));
    assert.equal(l2.warmPoolHit, false, 'different wechatChrome option must not reuse warm pool entry');
    assert.equal(toolset.getStats().warmProviders, 2);

    const l3 = parseToolJson(await toolset.callTool('mp_launch', {
      artifact: tmp,
      provider: 'browser-visual',
      wechatChrome: true
    }));
    assert.equal(l3.warmPoolHit, true);
  } finally {
    await toolset.closeAll();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v142-2: browser-visual self-heals when Chromium disconnects/crashes mid-pool', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v142-heal-'));
  const shot1 = path.join(tmp, 'shot1.png');
  const shot2 = path.join(tmp, 'shot2.png');
  const provider = createBrowserVisualProvider();

  try {
    await writeFiles(tmp, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/index.js': 'Page({ data: { label: "Self Heal OK" } });',
      'pages/index/index.wxml': '<view class="box"><text>{{label}}</text></view>',
      'pages/index/index.wxss': '.box { padding: 24rpx; color: #111827; font-size: 30rpx; }'
    });

    await provider.beginRun(tmp);
    assert.equal(provider.isBrowserConnected(), true);
    const sess1 = await provider.open(tmp, { id: 'c1', ac: 'AC1', route: '/pages/index/index', steps: [] });
    await sess1.screenshot(shot1);
    await sess1.close();

    // Simulate external Chromium process termination / disconnect
    const activeBrowser = provider._getActiveBrowser();
    assert.ok(activeBrowser);
    await activeBrowser.close();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(provider.isBrowserConnected(), false);

    // Next open() and refreshArtifact() must automatically launch a fresh browser and capture valid PNG
    const sess2 = await provider.open(tmp, { id: 'c2', ac: 'AC2', route: '/pages/index/index', steps: [] });
    assert.equal(provider.isBrowserConnected(), true);
    const meta = await sess2.screenshot(shot2);
    assert.ok(meta.bytes > 100);
    await sess2.close();

    // Also simulate crash before refreshArtifact()
    await provider._getActiveBrowser().close();
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(provider.isBrowserConnected(), false);
    await provider.refreshArtifact(tmp);
    assert.equal(provider.isBrowserConnected(), true);
  } finally {
    await provider.dispose().catch(() => {});
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v142-3: runSafeBuildCommand terminates child and grandchild process tree on timeout', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v142-tree-'));
  const pidFile = path.join(tmp, 'grandchild.pid');
  const scriptPath = path.join(tmp, 'spawn-tree.mjs');

  try {
    await fs.writeFile(
      scriptPath,
      `import fs from 'node:fs';
import { spawn } from 'node:child_process';

const pidFile = process.argv[2];
const grand = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
  stdio: 'ignore'
});
fs.writeFileSync(pidFile, String(grand.pid), 'utf8');
setInterval(() => {}, 1000);
`,
      'utf8'
    );

    const res = await runSafeBuildCommand({
      command: `${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} ${JSON.stringify(pidFile)}`,
      cwd: tmp,
      timeoutMs: 250
    });

    assert.equal(res.ok, false);
    assert.equal(res.timedOut, true);
    assert.equal(res.error, 'BUILD_TIMEOUT');

    const grandPid = Number((await fs.readFile(pidFile, 'utf8')).trim());
    assert.ok(Number.isInteger(grandPid) && grandPid > 0);

    // Poll briefly for OS process-table cleanup after group signal
    let alive = true;
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline) {
      alive = isPidAlive(grandPid);
      if (!alive) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(alive, false, `grandchild pid ${grandPid} survived BUILD_TIMEOUT`);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v142-4: MCP stdio server survives EPIPE, rejects oversized frames, and bounds shutdown', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on('data', (c) => chunks.push(c.toString('utf8')));

  const server = await startMcpStdioServer({
    input,
    output,
    maxFrameBytes: 256,
    shutdownTimeoutMs: 300
  });

  try {
    // 1) Oversized Content-Length frame must be rejected cleanly with -32600
    input.write('Content-Length: 999999\r\n\r\n{}');
    await new Promise((r) => setTimeout(r, 40));

    // 2) Oversized unterminated NDJSON line must be rejected with -32600
    input.write('x'.repeat(300));
    await new Promise((r) => setTimeout(r, 40));

    // 3) Valid ping still succeeds after buffer reset
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'ping' })}\n`);
    await new Promise((r) => setTimeout(r, 40));

    const lines = chunks.join('').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
    assert.ok(lines.filter((m) => m.error?.code === -32600).length >= 2);
    assert.ok(lines.some((m) => m.id === 7 && m.result !== undefined));

    // 4) Emitted EPIPE on output must shut down gracefully without throwing
    output.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
    const t0 = Date.now();
    await server.shutdown();
    assert.ok(Date.now() - t0 < 2000);
  } finally {
    await server.shutdown();
  }
});

test('v142-5: temp inline PNGs are cleaned immediately, shot files cleaned on mp_close, and busy sessions resist reaper/concurrency races', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v142-lock-'));
  const toolset = createMcpToolset();

  try {
    await writeFiles(tmp, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/index.js': 'Page({ data: { count: 0 }, onInc() { this.setData({ count: this.data.count + 1 }); } });',
      'pages/index/index.wxml': '<view><button id="inc-btn" bindtap="onInc">Count={{count}}</button></view>',
      'pages/index/index.wxss': 'button { min-height: 88rpx; background: #1d4ed8; color: #fff; font-size: 28rpx; }'
    });

    const launchRes = parseToolJson(await toolset.callTool('mp_launch', {
      artifact: tmp,
      provider: 'browser-visual'
    }));
    const sid = launchRes.sessionId;

    // Concurrent mp_act calls on same session serialize deterministically via withSessionLock
    const [r1, r2] = await Promise.all([
      toolset.callTool('mp_act', { sessionId: sid, action: 'tap', id: 'inc-btn' }),
      toolset.callTool('mp_act', { sessionId: sid, action: 'tap', id: 'inc-btn' })
    ]);
    assert.notEqual(r1.isError, true);
    assert.notEqual(r2.isError, true);
    const st = parseToolJson(await toolset.callTool('mp_inspect_state', { sessionId: sid }));
    assert.equal(st.pageData.data.count, 2);

    // Inline screenshots in mp_reload & mp_ux_audit must leave zero temp files
    const uxRes = await toolset.callTool('mp_ux_audit', { sessionId: sid, includeScreenshot: true });
    assert.ok(uxRes.content.some((c) => c.type === 'image'));
    const reloadRes = await toolset.callTool('mp_reload', { sessionId: sid, includeScreenshot: true });
    assert.ok(reloadRes.content.some((c) => c.type === 'image'));

    const tmpEntries = await fs.readdir(os.tmpdir());
    assert.equal(tmpEntries.some((f) => f.startsWith(`mp-mcp-ux-${sid}-`)), false);
    assert.equal(tmpEntries.some((f) => f.startsWith(`mp-mcp-reload-${sid}-`)), false);

    // mp_screenshot temp path exists while open, and is removed on mp_close
    const shotMeta = parseToolJson(await toolset.callTool('mp_screenshot', { sessionId: sid }));
    await fs.access(shotMeta.path);
    await toolset.callTool('mp_close', { sessionId: sid });
    await assert.rejects(() => fs.access(shotMeta.path));

    // Busy session protection in createMcpSessionManager
    const als = new AsyncLocalStorage();
    const mgr = createMcpSessionManager({
      getProviderInstance: () => ({ capabilities: () => ({}), dispose: async () => {} }),
      analyzeArtifactRisk: async () => ({}),
      activeSessionStorage: als,
      maxSessions: 1,
      sessionIdleTtlMs: 40,
      reaperIntervalMs: 5000
    });
    const busyEntry = {
      sessionId: 's_busy',
      artifactRoot: tmp,
      providerName: 'mock',
      provider: {},
      session: { close: async () => {} }
    };
    mgr.registerSession('s_busy', busyEntry);
    await mgr.withSessionLock('s_busy', async () => {
      await new Promise((r) => setTimeout(r, 70));
      const reaped = await mgr.reapExpired(Date.now());
      assert.deepEqual(reaped.evictedSessions, [], 'in-flight session must never be reaped mid-operation');
      const lru = await mgr.ensureSessionCapacity(Date.now());
      assert.deepEqual(lru, [], 'in-flight session must never be LRU-evicted mid-operation');
    });
    await mgr.disposeAll();
  } finally {
    await toolset.closeAll();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v142-6: lenient JSONC comments, trailing commas, and UTF-8 BOM load read-only in browser-visual and inspect', async () => {
  const sample = '\uFEFF{\n  // URL inside string must stay intact\n  "url": "https://api.example.com/v1//test/*keep*/",\n  /* block comment */\n  "arr": [1, 2,],\n}';
  const parsedSample = parseJsonLenient(sample);
  assert.equal(parsedSample.url, 'https://api.example.com/v1//test/*keep*/');
  assert.deepEqual(parsedSample.arr, [1, 2]);
  assert.ok(!stripJsonCommentsAndTrailingCommas(sample).includes('block comment'));

  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v142-jsonc-'));
  const toolset = createMcpToolset();
  try {
    const rawProjectConfig = '\uFEFF{\n  // WeChat DevTools config with comments & trailing comma\n  "miniprogramRoot": "miniprogram/",\n  "appid": "touristappid",\n}\n';
    const rawAppJson = '\uFEFF{\n  /* Pages list */\n  "pages": ["pages/index/index",],\n  "window": { "navigationBarTitleText": "JSONC Demo", },\n}\n';
    const rawPageJson = '// Page config comment\n{\n  "navigationBarTitleText": "Home JSONC",\n}\n';

    await writeFiles(tmp, {
      'project.config.json': rawProjectConfig,
      'miniprogram/app.json': rawAppJson,
      'miniprogram/app.js': 'App({});',
      'miniprogram/pages/index/index.json': rawPageJson,
      'miniprogram/pages/index/index.js': 'Page({ data: { status: "BOM_JSONC_READY" } });',
      'miniprogram/pages/index/index.wxml': '<view><text>{{status}}</text></view>',
      'miniprogram/pages/index/index.wxss': 'view { padding: 24rpx; font-size: 30rpx; }'
    });

    const inspectRes = parseToolJson(await toolset.callTool('mp_inspect_artifact', { artifact: tmp }));
    assert.deepEqual(inspectRes.pages, ['/pages/index/index']);
    assert.match(inspectRes.snapshot, /BOM_JSONC_READY/);

    const launchRes = parseToolJson(await toolset.callTool('mp_launch', {
      artifact: tmp,
      provider: 'browser-visual'
    }));
    assert.match(launchRes.snapshot, /BOM_JSONC_READY/);

    // Original files remain 100% unmodified
    assert.equal(await fs.readFile(path.join(tmp, 'project.config.json'), 'utf8'), rawProjectConfig);
    assert.equal(await fs.readFile(path.join(tmp, 'miniprogram/app.json'), 'utf8'), rawAppJson);
    assert.equal(await fs.readFile(path.join(tmp, 'miniprogram/pages/index/index.json'), 'utf8'), rawPageJson);
  } finally {
    await toolset.closeAll();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v142-7: forceRefresh reloads equal-length rapid edits and symlink cycles do not hang fingerprint/projector', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v142-sym-'));
  const toolset = createMcpToolset();

  try {
    await writeFiles(tmp, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/index.js': 'Page({ data: { tag: "VAL_A" } });',
      'pages/index/index.wxml': '<view><text>{{tag}}</text></view>',
      'pages/index/index.wxss': 'view { padding: 24rpx; }'
    });

    // Create a symlink cycle and a dangling symlink inside pages/index
    await fs.symlink(path.join(tmp, 'pages'), path.join(tmp, 'pages/index/loop-dir'), process.platform === 'win32' ? 'junction' : 'dir');
    await fs.symlink(path.join(tmp, 'does-not-exist.wxml'), path.join(tmp, 'pages/index/broken.wxml'), 'file').catch(() => {});

    const fp = await computeArtifactFingerprint(tmp);
    assert.ok(fp.fileCount >= 5);
    const vf = await loadVirtualFilesAndAssets(tmp);
    assert.ok(vf.virtualFiles.has('app.json'));

    const launchRes = parseToolJson(await toolset.callTool('mp_launch', {
      artifact: tmp,
      provider: 'browser-visual'
    }));
    assert.match(launchRes.snapshot, /VAL_A/);

    // Overwrite equal-length value AND forceRefresh guarantees cache invalidation
    await fs.writeFile(path.join(tmp, 'pages/index/index.js'), 'Page({ data: { tag: "VAL_B" } });', 'utf8');
    const reloadRes = parseToolJson(await toolset.callTool('mp_reload', {
      sessionId: launchRes.sessionId,
      forceRefresh: true,
      snapshotMode: 'diff'
    }));
    assert.equal(reloadRes.ok, true);
    assert.equal(reloadRes.artifactChanged, true);
    assert.match(reloadRes.snapshotDiff.diffText, /VAL_B/);
  } finally {
    await toolset.closeAll();
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
