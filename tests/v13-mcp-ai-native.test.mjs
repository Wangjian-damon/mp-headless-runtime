import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { createSuite, evaluateGate } from '../src/sdk.mjs';
import { createMcpToolset } from '../src/mcp/tools.mjs';

const MCP_ENTRY = path.resolve('src/mcp/index.mjs');
const TARO_ARTIFACT = path.resolve('fixtures/taro-app/dist/weapp');
const UNIAPP_ROOT = path.resolve('fixtures/uniapp-demo');
const UNIAPP_DIST = path.resolve('fixtures/uniapp-demo/dist/build/mp-weixin');

function createStdioMcpClient({ framing = 'ndjson' } = {}) {
  const proc = spawn(process.execPath, [MCP_ENTRY], {
    stdio: ['pipe', 'pipe', 'pipe']
  });
  let stdoutBuf = Buffer.alloc(0);
  let stderrText = '';
  const pending = new Map();
  let nextId = 1;

  proc.stderr.on('data', (chunk) => {
    stderrText += chunk.toString('utf8');
  });

  function dispatchMessage(rawJson) {
    const msg = JSON.parse(rawJson);
    if (msg.id !== undefined && pending.has(msg.id)) {
      const { resolve, reject } = pending.get(msg.id);
      pending.delete(msg.id);
      if (msg.error) reject(new Error(`RPC ${msg.error.code}: ${msg.error.message}`));
      else resolve(msg.result);
    }
  }

  proc.stdout.on('data', (chunk) => {
    stdoutBuf = Buffer.concat([stdoutBuf, chunk]);
    while (stdoutBuf.length > 0) {
      if (framing === 'lsp') {
        const sep = stdoutBuf.indexOf('\r\n\r\n');
        if (sep === -1) break;
        const header = stdoutBuf.subarray(0, sep).toString('ascii');
        const m = /content-length:\s*(\d+)/i.exec(header);
        if (!m) break;
        const len = Number(m[1]);
        if (stdoutBuf.length < sep + 4 + len) break;
        const body = stdoutBuf.subarray(sep + 4, sep + 4 + len).toString('utf8');
        stdoutBuf = stdoutBuf.subarray(sep + 4 + len);
        dispatchMessage(body);
      } else {
        const nl = stdoutBuf.indexOf(0x0a);
        if (nl === -1) break;
        const line = stdoutBuf.subarray(0, nl).toString('utf8').trim();
        stdoutBuf = stdoutBuf.subarray(nl + 1);
        if (line) dispatchMessage(line);
      }
    }
  });

  function sendRaw(obj) {
    const json = JSON.stringify(obj);
    if (framing === 'lsp') {
      proc.stdin.write(`Content-Length: ${Buffer.byteLength(json, 'utf8')}\r\n\r\n${json}`);
    } else {
      proc.stdin.write(`${json}\n`);
    }
  }

  function request(method, params) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP RPC timeout on ${method} (stderr: ${stderrText.slice(0, 400)})`));
      }, 25000);
      pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        }
      });
      sendRaw({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
    });
  }

  function notify(method, params) {
    sendRaw({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
  }

  async function close() {
    proc.stdin.end();
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        proc.kill('SIGTERM');
        resolve();
      }, 4000);
      proc.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  }

  return { request, notify, close, getStderr: () => stderrText };
}

test('v0.13 MCP Server (stdio JSON-RPC NDJSON + Content-Length): initialize, tools/list, mp_launch, semantic snapshot refs, mp_act, mp_inspect_state, mp_network, mp_mock, mp_close', async () => {
  // 1. Full interactive AI agent session over standard NDJSON stdio transport
  const client = createStdioMcpClient({ framing: 'ndjson' });
  try {
    const init = await client.request('initialize', {
      protocolVersion: '2025-03-26',
      clientInfo: { name: 'test-coding-agent', version: '1.0.0' },
      capabilities: {}
    });
    assert.equal(init.protocolVersion, '2025-03-26');
    assert.equal(init.serverInfo.name, 'mp-headless-runtime');
    client.notify('notifications/initialized', {});

    const pong = await client.request('ping');
    assert.deepEqual(pong, {});

    const { tools } = await client.request('tools/list');
    const names = tools.map((t) => t.name);
    for (const expected of [
      'mp_launch',
      'mp_snapshot',
      'mp_act',
      'mp_inspect_state',
      'mp_network',
      'mp_screenshot',
      'mp_mock',
      'mp_verify_gate',
      'mp_inspect_artifact',
      'mp_close'
    ]) {
      assert.ok(names.includes(expected), `missing MCP tool: ${expected}`);
    }

    // Launch real compiled Taro app over MCP
    const launchRes = await client.request('tools/call', {
      name: 'mp_launch',
      arguments: {
        artifact: TARO_ARTIFACT,
        provider: 'headless-logic',
        mocks: [
          {
            urlRegex: 'tab=all',
            response: {
              code: 0,
              hasMore: false,
              items: [
                { id: 'WO-1', title: '修复支付超时', status: 'pending', owner: '张工', priority: 'high' },
                { id: 'WO-2', title: '归档日志', status: 'done', owner: '李工', priority: 'normal' }
              ]
            }
          },
          {
            urlRegex: 'tab=pending',
            response: {
              code: 0,
              hasMore: false,
              items: [{ id: 'WO-1', title: '修复支付超时', status: 'pending', owner: '张工', priority: 'high' }]
            }
          }
        ]
      }
    });
    assert.ok(!launchRes.isError, launchRes.content[0].text);
    const launched = JSON.parse(launchRes.content[0].text);
    assert.ok(launched.sessionId.startsWith('mp_'));
    assert.equal(launched.route, '/pages/index/index');
    assert.ok(launched.snapshotStats.compressionRatio > 90, `expected >90% token compression, got ${launched.snapshotStats.compressionRatio}%`);
    assert.ok(launched.snapshot.includes('修复支付超时'));

    // Find ref ID for the "待处理" filter button directly in the semantic snapshot tree!
    const pendingBtnMatch = /button \[ref=(e\d+)\] "待处理"/.exec(launched.snapshot);
    assert.ok(pendingBtnMatch, `could not find ref for 待处理 button in:\n${launched.snapshot}`);
    const pendingRef = pendingBtnMatch[1];

    // Click by semantic ref ID via mp_act
    const actRes = await client.request('tools/call', {
      name: 'mp_act',
      arguments: { sessionId: launched.sessionId, action: 'tap', ref: pendingRef }
    });
    assert.ok(!actRes.isError, actRes.content[0].text);
    const acted = JSON.parse(actRes.content[0].text);
    assert.equal(acted.ok, true);
    assert.ok(acted.snapshot.includes('共 1 条'), `expected filtered list in snapshot:\n${acted.snapshot}`);
    assert.ok(!acted.snapshot.includes('归档日志'));
    assert.ok(acted.newRequests.some((r) => r.url.includes('tab=pending')));

    // Inspect state, network, dynamic mock, and honest UNSUPPORTED screenshot on headless-logic
    const stateRes = await client.request('tools/call', {
      name: 'mp_inspect_state',
      arguments: { sessionId: launched.sessionId }
    });
    const state = JSON.parse(stateRes.content[0].text);
    assert.equal(state.routeInfo.route, '/pages/index/index');

    const netRes = await client.request('tools/call', {
      name: 'mp_network',
      arguments: { sessionId: launched.sessionId, urlIncludes: 'tab=pending' }
    });
    const net = JSON.parse(netRes.content[0].text);
    assert.ok(net.total >= 1);

    const mockRes = await client.request('tools/call', {
      name: 'mp_mock',
      arguments: { sessionId: launched.sessionId, storage: { aiProbe: 'yes' } }
    });
    assert.equal(JSON.parse(mockRes.content[0].text).ok, true);

    const shotErrRes = await client.request('tools/call', {
      name: 'mp_screenshot',
      arguments: { sessionId: launched.sessionId }
    });
    assert.equal(shotErrRes.isError, true, 'headless-logic mp_screenshot must return honest UNSUPPORTED error');
    assert.ok(shotErrRes.content[0].text.includes('UNSUPPORTED'));

    const closeRes = await client.request('tools/call', {
      name: 'mp_close',
      arguments: { sessionId: launched.sessionId }
    });
    assert.equal(JSON.parse(closeRes.content[0].text).ok, true);
  } finally {
    await client.close();
  }

  // 2. Verify Content-Length (LSP-style) framing auto-detection for legacy MCP hosts
  const lspClient = createStdioMcpClient({ framing: 'lsp' });
  try {
    const init = await lspClient.request('initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.protocolVersion, '2024-11-05');
    const pong = await lspClient.request('ping');
    assert.deepEqual(pong, {});
  } finally {
    await lspClient.close();
  }
});

test('v0.13 MCP Visual + Quality Gate Tools: mp_screenshot returns inline PNG image + layoutCheck, mp_verify_gate seals run, mp_inspect_artifact discovers riskProfile', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v13-mcp-vis-'));
  const toolset = createMcpToolset();
  try {
    // 1. Inspect compiled UniApp artifact
    const inspRes = await toolset.callTool('mp_inspect_artifact', { artifact: UNIAPP_ROOT });
    assert.ok(!inspRes.isError, inspRes.content[0].text);
    const insp = JSON.parse(inspRes.content[0].text);
    assert.ok(insp.pages.includes('/pages/index/index'));
    assert.ok(insp.pages.includes('/pages/detail/index'));
    assert.ok(insp.snapshot.includes('UniApp 订单中心'));
    assert.ok(insp.riskProfile.wxsFilesCount >= 1);

    // 2. Launch browser-visual session over MCP & capture inline PNG + layout check
    const launchRes = await toolset.callTool('mp_launch', {
      artifact: UNIAPP_DIST,
      provider: 'browser-visual',
      mocks: [
        {
          urlRegex: 'api\\.uniapp\\.test/orders',
          response: {
            items: [
              { id: 'U-1001', amount: '99.50', paid: true },
              { id: 'U-1002', amount: '240', paid: false }
            ]
          }
        }
      ]
    });
    assert.ok(!launchRes.isError, launchRes.content[0].text);
    const launched = JSON.parse(launchRes.content[0].text);
    assert.ok(launched.snapshot.includes('component<uni-badge>'));
    assert.ok(launched.snapshot.includes('U-1001 · ¥99.50'));

    const shotPath = path.join(tmpDir, 'uniapp.png');
    const shotRes = await toolset.callTool('mp_screenshot', {
      sessionId: launched.sessionId,
      outPath: shotPath,
      returnImage: true,
      layoutCheck: 'noHorizontalOverflow'
    });
    assert.ok(!shotRes.isError, shotRes.content[0].text);
    const meta = JSON.parse(shotRes.content[0].text);
    assert.equal(meta.layoutCheck.pass, true);
    const imgBlock = shotRes.content.find((c) => c.type === 'image');
    assert.ok(imgBlock && imgBlock.mimeType === 'image/png' && imgBlock.data.length > 500);

    await toolset.callTool('mp_close', { sessionId: launched.sessionId });

    // 3. Run full sealed quality gate via mp_verify_gate
    const gateRes = await toolset.callTool('mp_verify_gate', {
      artifact: UNIAPP_ROOT,
      provider: 'headless-logic',
      outDir: tmpDir,
      strictMocks: true,
      contract: {
        schemaVersion: 2,
        name: 'v13-mcp-uniapp-gate',
        requirements: ['AC-UNI-1'],
        cases: [
          {
            id: 'TC-UNI-1',
            ac: 'AC-UNI-1',
            route: '/pages/index/index',
            mocks: {
              request: [
                {
                  urlRegex: 'api\\.uniapp\\.test/orders',
                  response: {
                    items: [{ id: 'U-1001', amount: '99.50', paid: true }]
                  }
                }
              ]
            },
            steps: [
              { op: 'waitText', expected: 'U-1001 · ¥99.50' },
              { op: 'text', expected: '已支付' },
              { op: 'text', expected: '1笔' },
              { op: 'tap', text: '查看订单 U-1001' },
              { op: 'waitText', expected: '订单详情:U-1001' },
              { op: 'routeAssert', expectedRoute: '/pages/detail/index', expectedDepth: 2, expectedQueryContains: { id: 'U-1001' } }
            ]
          }
        ]
      }
    });
    assert.ok(!gateRes.isError, gateRes.content[0].text);
    const gateOut = JSON.parse(gateRes.content[0].text);
    assert.equal(gateOut.ok, true);
    assert.equal(gateOut.layerVerdict, 'PASS_HEADLESS_LOGIC');
    await fs.access(gateOut.htmlReport);
  } finally {
    await toolset.closeAll();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('v0.13 3-Stack Coverage (UniApp): __e event-opts, global uni-badge, WXS fmt.wxs, WXML comments, search filter, navigation & back on headless-logic & browser-visual', async () => {
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v13-uniapp-runs-'));
  try {
    const suite = createSuite('v13-uniapp-e2e')
      .sharedMockRequest('api\\.uniapp\\.test/orders', {
        items: [
          { id: 'U-1001', amount: '99.50', paid: true },
          { id: 'U-1002', amount: '240', paid: false }
        ]
      })
      .test('TC-UNI-FLOW', 'AC-UNI-FLOW', '/pages/index/index', (t) => {
        t.waitText('U-1001 · ¥99.50')
          .expectText('已支付')
          .expectText('待支付')
          .expectText('2笔')
          .fill('筛选订单号', '1002')
          .waitText('查看订单 U-1002')
          .expectAbsentText('U-1001 · ¥99.50')
          .tap('查看订单 U-1002')
          .waitText('订单详情:U-1002')
          .expectRoute('/pages/detail/index', { expectedDepth: 2, expectedQueryContains: { id: 'U-1002' } })
          .back(1)
          .waitText('UniApp 订单中心')
          .expectRoute('/pages/index/index', 1);
      });

    for (const prov of ['headless-logic', 'browser-visual']) {
      const res = await suite.run({
        artifact: UNIAPP_ROOT,
        outDir: runsDir,
        provider: prov,
        strictMocks: true
      });
      assert.equal(res.gate.ok, true, `${prov} failed: ${JSON.stringify(res.gate.reasons)}`);
      assert.equal(res.manifest.artifactBefore.sha256, res.manifest.artifactAfter.sha256);
    }
  } finally {
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});
