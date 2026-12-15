import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import * as sdk from '../src/sdk.mjs';
import * as testApi from '../src/test.mjs';
import * as mcpApi from '../src/mcp/server.mjs';
import { createMcpToolset } from '../src/mcp/tools.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

test('v100-1: tabBar.custom=true without physical custom-tab-bar/ boots cleanly, suppresses synthetic tabbar, and keeps artifact read-only', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v100-ctb-missing-'));
  const appDir = path.join(tmp, 'dist/build/mp-weixin');
  const outDir = path.join(tmp, 'runs');
  try {
    await writeFiles(appDir, {
      'app.json': JSON.stringify({
        pages: ['pages/index/index', 'pages/me/me'],
        tabBar: {
          custom: true,
          list: [
            { pagePath: 'pages/index/index', text: '首页' },
            { pagePath: 'pages/me/me', text: '我的' }
          ]
        }
      }),
      'common/vendor.js': 'exports.createSSRApp = function(){};',
      'app.js': 'require("./common/vendor.js"); App({});',
      'pages/index/index.wxml': '<view class="vue-page">UNIBEST_HOME</view><view class="vue-tabbar">VUE_CUSTOM_TAB</view>',
      'pages/index/index.js': 'Page({});',
      'pages/me/me.wxml': '<view class="vue-page">UNIBEST_ME</view><view class="vue-tabbar">VUE_CUSTOM_TAB</view>',
      'pages/me/me.js': 'Page({});'
    });

    // 1. Multi-tab E2E passes without physical custom-tab-bar/index.js
    const suite = sdk.createSuite('v100-unibest-ctb').test('tabs', 'AC-V100-1', '/pages/index/index', (t) =>
      t
        .expectText('UNIBEST_HOME')
        .expectText('VUE_CUSTOM_TAB')
        .switchTab('/pages/me/me')
        .expectRoute('/pages/me/me')
        .expectText('UNIBEST_ME')
    );
    const res = await suite.run({ artifact: appDir, outDir, provider: 'browser-visual' });
    assert.equal(res.gate.ok, true, `expected gate ok, got: ${JSON.stringify(res.gate.reasons)}`);

    const manifest = JSON.parse(await fs.readFile(path.join(res.dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.artifactBefore.sha256, manifest.artifactAfter.sha256, 'artifact SHA-256 must not change');
    await assert.rejects(fs.access(path.join(appDir, 'custom-tab-bar')), /ENOENT/);

    // 2. Verify Chromium DOM suppresses .mp-simulated-tabbar
    const provider = sdk.createBrowserVisualProvider();
    try {
      const sess = await provider.open(appDir, { id: 'dom', ac: 'AC', route: '/pages/index/index', steps: [] });
      try {
        const hasSim = await sess.browserPage.evaluate(() => Boolean(document.querySelector('.mp-simulated-tabbar')));
        assert.equal(hasSim, false, '.mp-simulated-tabbar must stay suppressed when tabBar.custom=true');
      } finally {
        await sess.close();
      }
    } finally {
      await provider.dispose();
    }

    // 3. Verify initMiniProgramProject detects minified Vite mp-weixin dir as UniApp
    const initDir = path.join(tmp, 'init-out');
    await fs.mkdir(initDir, { recursive: true });
    const initRes = await sdk.initMiniProgramProject({
      cwd: initDir,
      artifact: appDir,
      skipPreview: true
    });
    assert.equal(initRes.ok, true);
    assert.equal(initRes.detectedStack, 'UniApp');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v100-2: Official MCP Registry server.json parity & modern MCP protocol version negotiation', async () => {
  const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const serverJson = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'server.json'), 'utf8'));

  assert.match(pkg.version, /^1\.\d+\.\d+$/);
  assert.equal(pkg.bin?.['mp-headless-runtime'], 'src/cli.mjs', 'default npx bin matching package name must exist');
  assert.equal(serverJson.name, pkg.mcpName, 'server.json name must match package.json mcpName');
  assert.equal(serverJson.version, pkg.version, 'server.json version must match package.json version');
  assert.ok(serverJson.description.length <= 100, 'MCP Registry requires description length <= 100');
  assert.equal(serverJson.packages?.[0]?.registryType, 'npm');
  assert.equal(serverJson.packages?.[0]?.identifier, pkg.name);
  assert.equal(serverJson.packages?.[0]?.version, pkg.version);
  assert.equal(serverJson.packages?.[0]?.transport?.type, 'stdio');

  // Verify stdio MCP server negotiates 2025-11-25 protocol cleanly
  const input = new PassThrough();
  const output = new PassThrough();
  const chunks = [];
  output.on('data', (c) => chunks.push(c.toString('utf8')));

  const srvPromise = mcpApi.startMcpStdioServer({ input, output });
  input.write(
    `${JSON.stringify({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: { protocolVersion: '2025-11-25', clientInfo: { name: 'v100-test', version: '1.0.0' } }
    })}\n`
  );
  await new Promise((r) => setTimeout(r, 80));
  input.end();
  await srvPromise;

  const lines = chunks.join('').trim().split('\n').filter(Boolean);
  assert.ok(lines.length >= 1, 'expected initialize response');
  const reply = JSON.parse(lines[0]);
  assert.equal(reply.result?.protocolVersion, '2025-11-25');
  assert.equal(reply.result?.serverInfo?.version, pkg.version);
});

test('v100-3: v1.0.0 public SDK, test runner, and 14-tool MCP API stability contract', async () => {
  const requiredSdkExports = [
    'defineConfig',
    'createSuite',
    'loadTestConfig',
    'resolveProjectRunConfig',
    'runContract',
    'evaluateGate',
    'mergeShardRuns',
    'test',
    'expect',
    'runProgrammaticTests',
    'discoverTestFiles',
    'createHeadlessLogicProvider',
    'createBrowserVisualProvider',
    'createOfficialIdeProvider',
    'createHybridProvider',
    'analyzeArtifactRisk',
    'analyzeArtifactRiskByRoute',
    'WECHAT_DEVICE_PRESETS',
    'resolveDeviceProfile',
    'listDevicePresets',
    'runDeviceMatrix',
    'generateDeviceMatrixHtml',
    'auditBrowserDomUx',
    'buildUxScorecard',
    'computeStateDiff',
    'buildAiRunSummary',
    'computeRouteCoverage',
    'buildPageFlowGraph',
    'buildTimelineWaterfall',
    'detectRedundantSetData',
    'detectNetworkAnomalies',
    'loadRouteWxmlBindings',
    'summarizeCpuProfile',
    'initMiniProgramProject',
    'detectMiniProgramArtifact'
  ];
  for (const name of requiredSdkExports) {
    assert.ok(name in sdk, `missing stable v1.0.0 SDK export: ${name}`);
  }
  assert.equal(typeof testApi.test, 'function');
  assert.equal(typeof testApi.expect, 'function');
  assert.equal(typeof mcpApi.startMcpStdioServer, 'function');

  const toolset = createMcpToolset();
  const toolNames = toolset.toolDefinitions.map((d) => d.name).sort();
  assert.deepEqual(toolNames, [
    'mp_act',
    'mp_close',
    'mp_diagnose',
    'mp_export_contract',
    'mp_inspect_artifact',
    'mp_inspect_state',
    'mp_launch',
    'mp_mock',
    'mp_network',
    'mp_reload',
    'mp_screenshot',
    'mp_snapshot',
    'mp_ux_audit',
    'mp_verify_gate'
  ]);
  await toolset.closeAll?.();
});

test('v100-4: all 3 runnable examples/ starter templates pass end-to-end via CLI', async () => {
  const tmpOut = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v100-examples-'));
  const cli = path.join(REPO_ROOT, 'src', 'cli.mjs');
  try {
    for (const relCfg of [
      'examples/native-weapp/mp-test.config.mjs',
      'examples/taro-weapp/mp-test.config.mjs',
      'examples/uniapp-vue3/mp-test.config.mjs'
    ]) {
      const subOut = path.join(tmpOut, path.basename(path.dirname(relCfg)));
      const raw = execFileSync(
        process.execPath,
        [cli, 'test', '--config', path.join(REPO_ROOT, relCfg), '--out', subOut],
        { cwd: REPO_ROOT, encoding: 'utf8' }
      );
      const parsed = JSON.parse(raw);
      assert.equal(parsed.ok, true, `${relCfg} must pass: ${JSON.stringify(parsed.reasons)}`);
      assert.equal(parsed.layerVerdict, 'PASS_BROWSER_VISUAL');
    }
  } finally {
    await fs.rm(tmpOut, { recursive: true, force: true });
  }
});
