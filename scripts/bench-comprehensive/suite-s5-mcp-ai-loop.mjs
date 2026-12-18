import fs from 'node:fs/promises';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { createMcpToolset } from '../../src/mcp/tools.mjs';
import { startMcpStdioServer } from '../../src/mcp/server.mjs';
import { computeArtifactFingerprint } from '../../src/core/artifact-fingerprint.mjs';
import { diffSemanticSnapshots, buildSemanticSnapshot } from '../../src/mcp/snapshot.mjs';
import {
  writeTree,
  withTempDir,
  parseToolJson,
  memorySnapshotMb,
  runBenchCase,
  summarizeSuite
} from './helpers.mjs';

const SVG_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24"><rect width="24" height="24" fill="#07c160"/></svg>';

async function buildScaledApp(rootDir, pageCount, assetCount) {
  const pages = ['pages/index/index'];
  const files = {
    'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'bench-scale', miniprogramRoot: '.' }),
    'app.js': 'App({});\n',
    'pages/index/index.json': JSON.stringify({}),
    'pages/index/index.wxss': '.row { padding: 8px; font-size: 14px; color: #0f172a; background: #fff; }',
    'pages/index/index.js': 'Page({ data: { v: 0 }, onTap() { this.setData({ v: this.data.v + 1 }); } });',
    'pages/index/index.wxml': `<view><text id="hdr">SCALE_V0</text>${Array.from(
      { length: 25 },
      (_, i) => `<view class="row"><text>Row ${i}</text><button size="mini" bindtap="onTap">Go</button></view>`
    ).join('')}</view>`
  };
  for (let a = 0; a < assetCount; a += 1) {
    files[`assets/i-${a}.svg`] = `${SVG_ICON}<!-- ${a} -->`;
  }
  for (let p = 1; p < pageCount; p += 1) {
    const rt = `pages/p${p}/index`;
    pages.push(rt);
    files[`${rt}.json`] = JSON.stringify({});
    files[`${rt}.wxss`] = `.p${p} { color: #0f172a; }`;
    files[`${rt}.js`] = 'Page({});';
    files[`${rt}.wxml`] = `<view class="p${p}"><text>P${p}</text></view>`;
  }
  files['app.json'] = JSON.stringify({ pages });
  await writeTree(rootDir, files);
}

export async function runSuiteS5({ quick = false } = {}) {
  const tSuite0 = performance.now();
  const cases = [];

  // S5.1: Scale Curve Benchmark (20 / 200 / 1000 files) for Fingerprint, Cold Launch & Incremental Reload
  cases.push(
    await runBenchCase({
      id: 'S5.1',
      name: 'Incremental Reload & Fingerprint Scaling Curve (Small / Medium / Large Bundles)',
      kind: 'baseline',
      severity: 'P0',
      category: 'perf-scaling',
      timeoutMs: 60000,
      fn: async () => {
        const tiers = quick
          ? [
              { label: 'small(~25f)', pages: 5, assets: 4 },
              { label: 'medium(~220f)', pages: 50, assets: 20 }
            ]
          : [
              { label: 'small(~25f)', pages: 5, assets: 4 },
              { label: 'medium(~220f)', pages: 50, assets: 20 },
              { label: 'large(~1050f)', pages: 250, assets: 50 }
            ];
        const curve = [];

        for (const tier of tiers) {
          await withTempDir('mp-bench-s5-scale-', async (rootDir) => {
            await buildScaledApp(rootDir, tier.pages, tier.assets);
            const fp = await computeArtifactFingerprint(rootDir);
            const memStart = memorySnapshotMb();
            const toolset = createMcpToolset();
            try {
              const tLaunch0 = performance.now();
              const launch = parseToolJson(
                await toolset.callTool('mp_launch', {
                  artifact: rootDir,
                  provider: 'browser-visual'
                })
              );
              const coldLaunchMs = Math.round((performance.now() - tLaunch0) * 100) / 100;
              const fullChars = launch.snapshot?.length || 0;

              await fs.writeFile(
                path.join(rootDir, 'pages/index/index.wxml'),
                `<view><text id="hdr">SCALE_V1_EDITED</text>${Array.from(
                  { length: 25 },
                  (_, i) => `<view class="row"><text>Row ${i}</text><button size="mini" bindtap="onTap">Go</button></view>`
                ).join('')}</view>`,
                'utf8'
              );

              const tReload0 = performance.now();
              const reload = parseToolJson(
                await toolset.callTool('mp_reload', {
                  sessionId: launch.sessionId,
                  snapshotMode: 'diff'
                })
              );
              const reloadMs = Math.round((performance.now() - tReload0) * 100) / 100;
              const diffLen = (reload.snapshotDiff?.diffText || '').length;
              const diffReductionPct =
                fullChars > 0 ? Math.round(((fullChars - diffLen) / fullChars) * 1000) / 10 : 0;
              const rs = reload.refreshStats || {};
              const reuseRatioPct =
                rs.totalFiles > 0 ? Math.round((rs.reusedFiles / rs.totalFiles) * 1000) / 10 : 0;
              const memEnd = memorySnapshotMb();

              const ok =
                Boolean(reload.ok) &&
                Boolean(reload.artifactChanged) &&
                Boolean(reload.warmPoolHit) &&
                rs.reloadedFiles === 1 &&
                (reload.snapshotDiff?.diffText || '').includes('SCALE_V1_EDITED');

              curve.push({
                tier: tier.label,
                ok,
                fileCount: fp.fileCount,
                fingerprintMs: fp.computedMs,
                coldLaunchMs,
                reloadMs,
                reusedFiles: rs.reusedFiles,
                reloadedFiles: rs.reloadedFiles,
                reuseRatioPct,
                diffReductionPct,
                rssDeltaMb: Math.round((memEnd.rssMb - memStart.rssMb) * 100) / 100
              });
            } finally {
              await toolset.closeAll();
            }
          });
        }

        const allOk = curve.every((c) => c.ok);
        return {
          pass: allOk,
          summary: curve
            .map((c) => `${c.tier}: fp=${c.fingerprintMs}ms launch=${c.coldLaunchMs}ms reload=${c.reloadMs}ms reuse=${c.reuseRatioPct}%`)
            .join(' | '),
          metrics: { curve }
        };
      }
    })
  );

  // S5.2: All 14 MCP Tools End-to-End + Real Stdio NDJSON & Content-Length Framing
  cases.push(
    await runBenchCase({
      id: 'S5.2',
      name: 'All 14 MCP Tools Functional Coverage + Stdio NDJSON/LSP Framing & Error Codes',
      kind: 'baseline',
      severity: 'P0',
      category: 'mcp-protocol',
      timeoutMs: 45000,
      fn: async () =>
        withTempDir('mp-bench-s5-mcp14-', async (rootDir) => {
          await writeTree(rootDir, {
            'project.config.json': JSON.stringify({ appid: 'touristappid', miniprogramRoot: '.' }),
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({ navigationBarTitleText: 'MCP14' }),
            'pages/index/index.wxss': '.btn { padding: 12px; font-size: 15px; color: #0f172a; background: #fff; }',
            'pages/index/index.wxml':
              '<view><text id="val">{{label}}</text><button id="goBtn" class="btn" bindtap="onGo">GO</button></view>',
            'pages/index/index.js': `Page({
              data: { label: 'START' },
              onGo() {
                wx.request({
                  url: 'https://api.bench.local/v1/ping',
                  success: (r) => this.setData({ label: r.data.msg || 'ERR' })
                });
              }
            });`
          });

          const inp = new PassThrough();
          const out = new PassThrough();
          const responses = [];
          let buf = '';
          out.on('data', (c) => {
            buf += c.toString('utf8');
            // Parse NDJSON or LSP Content-Length frames
            while (buf.length > 0) {
              if (buf.startsWith('Content-Length:')) {
                const idx = buf.indexOf('\r\n\r\n');
                if (idx === -1) break;
                const len = Number(/Content-Length:\s*(\d+)/i.exec(buf.slice(0, idx))[1]);
                const bodyStart = idx + 4;
                if (Buffer.byteLength(buf.slice(bodyStart), 'utf8') < len) break;
                const rawBody = Buffer.from(buf.slice(bodyStart), 'utf8');
                const frame = rawBody.subarray(0, len).toString('utf8');
                buf = rawBody.subarray(len).toString('utf8');
                responses.push(JSON.parse(frame));
              } else {
                const nl = buf.indexOf('\n');
                if (nl === -1) break;
                const line = buf.slice(0, nl).trim();
                buf = buf.slice(nl + 1);
                if (line) responses.push(JSON.parse(line));
              }
            }
          });

          const srv = await startMcpStdioServer({ input: inp, output: out, maxFrameBytes: 4096 });
          let nextId = 1;
          const rpc = async (method, params, { lsp = false } = {}) => {
            const id = nextId++;
            const payload = JSON.stringify({ jsonrpc: '2.0', id, method, params });
            if (lsp) {
              const bytes = Buffer.byteLength(payload, 'utf8');
              // Fragment across 2 chunks to verify stream reassembly
              const full = `Content-Length: ${bytes}\r\n\r\n${payload}`;
              inp.write(full.slice(0, 12));
              inp.write(full.slice(12));
            } else {
              inp.write(`${payload}\n`);
            }
            const deadline = Date.now() + 15000;
            while (Date.now() < deadline) {
              const found = responses.find((r) => r.id === id);
              if (found) return found;
              await new Promise((r) => setTimeout(r, 15));
            }
            throw new Error(`RPC timeout for ${method}`);
          };

          try {
            const initRes = await rpc('initialize', { protocolVersion: '2025-11-25' });
            const listRes = await rpc('tools/list', {});
            const toolNames = (listRes.result?.tools || []).map((t) => t.name);

            // Parse error & oversized frame checks
            inp.write('{bad-json\n');
            inp.write(`${'x'.repeat(5000)}\n`);
            await new Promise((r) => setTimeout(r, 60));
            const parseErrSeen = responses.some((r) => r.error?.code === -32700);
            const oversizeErrSeen = responses.some((r) => r.error?.code === -32600);

            const call = async (name, args, opts) => {
              const r = await rpc('tools/call', { name, arguments: args }, opts);
              if (r.error) throw new Error(`${name} rpc error: ${r.error.message}`);
              return parseToolJson(r.result);
            };

            const inspected = await call('mp_inspect_artifact', { artifact: rootDir });
            const launched = await call('mp_launch', { artifact: rootDir, provider: 'browser-visual' });
            const sid = launched.sessionId;
            await call('mp_mock', { sessionId: sid, requestMocks: [{ urlRegex: '/v1/ping', response: { msg: 'PONG_14' } }] });
            const snap = await call('mp_snapshot', { sessionId: sid });
            const acted = await call('mp_act', { sessionId: sid, action: 'tap', id: 'goBtn' });
            const state = await call('mp_inspect_state', { sessionId: sid });
            const net = await call('mp_network', { sessionId: sid });
            const shot = await call('mp_screenshot', { sessionId: sid, returnImage: false });
            const ux = await call('mp_ux_audit', { sessionId: sid });
            const diag = await call('mp_diagnose', { sessionId: sid });
            const exported = await call('mp_export_contract', { sessionId: sid, format: 'json' });
            const reloaded = await call('mp_reload', { sessionId: sid, snapshotMode: 'diff' }, { lsp: true });
            const gate = await call(
              'mp_verify_gate',
              {
                artifact: rootDir,
                provider: 'headless-logic',
                contract: {
                  schemaVersion: 2,
                  name: 'mcp14-gate',
                  requirements: ['AC-1'],
                  cases: [{ id: 'TC-1', ac: 'AC-1', route: '/pages/index/index', steps: [{ op: 'text', expected: 'START' }] }]
                }
              },
              { lsp: true }
            );
            const closed = await call('mp_close', { sessionId: sid }, { lsp: true });

            const pass =
              initRes.result?.protocolVersion === '2025-11-25' &&
              toolNames.length === 14 &&
              parseErrSeen &&
              oversizeErrSeen &&
              Boolean(inspected.pages?.length) &&
              Boolean(snap.snapshot) &&
              acted.ok === true &&
              state.pageData?.data?.label === 'PONG_14' &&
              net.total >= 1 &&
              Boolean(shot.path) &&
              typeof ux.score === 'number' &&
              Array.isArray(diag.findings) &&
              Boolean(exported.contract?.cases?.length) &&
              reloaded.ok === true &&
              gate.ok === true &&
              Boolean(closed.closed);

            return {
              pass,
              summary: pass
                ? `All ${toolNames.length} MCP tools + NDJSON/LSP framing + error codes (-32700/-32600) passed`
                : `MCP14 check failed: tools=${toolNames.length}, label=${state.pageData?.data?.label}, gateOk=${gate.ok}`,
              metrics: {
                toolCount: toolNames.length,
                parseErrSeen,
                oversizeErrSeen,
                stateLabel: state.pageData?.data?.label,
                uxScore: ux.score,
                gateOk: gate.ok
              }
            };
          } finally {
            await srv.shutdown();
          }
        })
    })
  );

  // S5.3 PROBE: Semantic Snapshot Diff List Reorder + display:none & bare hidden Exposure
  cases.push(
    await runBenchCase({
      id: 'S5.3',
      name: '[Probe] Semantic Snapshot Diff Reorder Detection & display:none / Bare hidden Exclusion',
      kind: 'probe',
      severity: 'P1',
      category: 'mcp-snapshot',
      fn: async () => {
        const treeBefore = '- page /pages/list/index\n  - text "Alpha"\n  - text "Beta"\n  - text "Gamma"\n';
        const treeAfter = '- page /pages/list/index\n  - text "Gamma"\n  - text "Beta"\n  - text "Alpha"\n';
        const reorderDiff = diffSemanticSnapshots(treeBefore, treeAfter);

        const syntheticTree = {
          root: {
            type: 'tag',
            name: 'page',
            attribs: {},
            children: [
              {
                type: 'tag',
                name: 'button',
                attribs: { 'data-sim-node': 'n1', style: 'display: none;' },
                children: [{ type: 'text', data: 'HIDDEN_CSS_BTN' }]
              },
              {
                type: 'tag',
                name: 'button',
                attribs: { 'data-sim-node': 'n2', hidden: '' },
                children: [{ type: 'text', data: 'HIDDEN_BARE_BTN' }]
              },
              {
                type: 'tag',
                name: 'button',
                attribs: { 'data-sim-node': 'n3' },
                children: [{ type: 'text', data: 'VISIBLE_BTN' }]
              }
            ]
          },
          wxml: '<page/>'
        };
        const sem = buildSemanticSnapshot(syntheticTree, { route: '/pages/list/index' });
        const reorderDetected = reorderDiff.changed === true;
        const displayNoneHidden = !sem.tree.includes('HIDDEN_CSS_BTN');
        const bareHiddenExcluded = !sem.tree.includes('HIDDEN_BARE_BTN');
        const pass = reorderDetected && displayNoneHidden && bareHiddenExcluded;

        return {
          pass,
          summary: pass
            ? 'Snapshot diff detected list reorder and excluded display:none + bare hidden nodes'
            : `Gaps: reorderDetected=${reorderDetected}, displayNoneHidden=${displayNoneHidden}, bareHiddenExcluded=${bareHiddenExcluded}`,
          metrics: { reorderChanged: reorderDiff.changed, displayNoneHidden, bareHiddenExcluded, refs: Object.keys(sem.refs) },
          finding: {
            rootCause: 'snapshot.mjs:362-412 uses unordered bag-of-lines counts (blind to reordering); line 221 misses style="display:none" and bare hidden=""',
            observed: { reorderDetected, displayNoneHidden, bareHiddenExcluded }
          }
        };
      }
    })
  );

  // S5.4 PROBE: mp_reload Query Parameter Preservation & Virtual miniprogram_npm Fingerprint Detection
  cases.push(
    await runBenchCase({
      id: 'S5.4',
      name: '[Probe] mp_reload Route Query Preservation & Virtual miniprogram_npm Fingerprint Invalidation',
      kind: 'probe',
      severity: 'P1',
      category: 'mcp-reload',
      fn: async () =>
        withTempDir('mp-bench-s5-reload-', async (rootDir) => {
          await writeTree(rootDir, {
            'package.json': JSON.stringify({ name: 'bench-q', dependencies: { '@demo/kit': '1.0.0' } }),
            'project.config.json': JSON.stringify({ appid: 'touristappid', miniprogramRoot: '.' }),
            'app.json': JSON.stringify({ pages: ['pages/detail/index'] }),
            'app.js': 'App({});\n',
            'node_modules/@demo/kit/package.json': JSON.stringify({ name: '@demo/kit', miniprogram: 'dist' }),
            'node_modules/@demo/kit/dist/badge/index.json': JSON.stringify({ component: true }),
            'node_modules/@demo/kit/dist/badge/index.wxml': '<view>KIT_V0</view>',
            'node_modules/@demo/kit/dist/badge/index.js': 'Component({});',
            'pages/detail/index.json': JSON.stringify({ usingComponents: { 'k-badge': '@demo/kit/badge/index' } }),
            'pages/detail/index.wxml': '<view><text id="q">{{orderId}}-{{tab}}</text><k-badge /></view>',
            'pages/detail/index.js': `Page({
              data: { orderId: '', tab: '' },
              onLoad(opts) { this.setData({ orderId: opts.id || '', tab: opts.tab || '' }); }
            });`
          });

          const toolset = createMcpToolset();
          try {
            const launch = parseToolJson(
              await toolset.callTool('mp_launch', {
                artifact: rootDir,
                provider: 'headless-logic',
                route: '/pages/detail/index?id=ORD42&tab=spec'
              })
            );
            const beforeState = parseToolJson(await toolset.callTool('mp_inspect_state', { sessionId: launch.sessionId }));
            const queryBeforeOk = beforeState.pageData?.data?.orderId === 'ORD42' && beforeState.pageData?.data?.tab === 'spec';

            const fpBefore = await computeArtifactFingerprint(rootDir);
            await fs.writeFile(
              path.join(rootDir, 'node_modules/@demo/kit/dist/badge/index.wxml'),
              '<view>KIT_V1_UPDATED</view>',
              'utf8'
            );
            const fpAfter = await computeArtifactFingerprint(rootDir);
            const npmEditDetected = fpBefore.fingerprint !== fpAfter.fingerprint;

            await toolset.callTool('mp_reload', { sessionId: launch.sessionId, snapshotMode: 'full' });
            const afterState = parseToolJson(await toolset.callTool('mp_inspect_state', { sessionId: launch.sessionId }));
            const queryPreserved = afterState.pageData?.data?.orderId === 'ORD42' && afterState.pageData?.data?.tab === 'spec';

            const pass = queryBeforeOk && queryPreserved && npmEditDetected;
            return {
              pass,
              summary: pass
                ? 'mp_reload preserved query params and fingerprint detected virtual miniprogram_npm edit'
                : `Gaps: queryBeforeOk=${queryBeforeOk}, queryPreserved=${queryPreserved} (got ${JSON.stringify(afterState.pageData?.data)}), npmEditDetected=${npmEditDetected}`,
              metrics: { queryBeforeOk, queryPreserved, npmEditDetected, afterData: afterState.pageData?.data },
              finding: {
                rootCause: 'tools.mjs:404 drops prevRouteInfo.query when computing targetRoute for mp_reload; artifact-fingerprint.mjs:7 skips node_modules used by virtual miniprogram_npm',
                observed: { queryPreserved, npmEditDetected }
              }
            };
          } finally {
            await toolset.closeAll();
          }
        })
    })
  );

  // S5.5 PROBE: MCP Stdio Content-Type Before Content-Length Header & Head-of-Line Ping Latency
  cases.push(
    await runBenchCase({
      id: 'S5.5',
      name: '[Probe] MCP Stdio LSP Header Ordering (Content-Type Before Content-Length) & Head-of-Line Isolation',
      kind: 'probe',
      severity: 'P2',
      category: 'mcp-protocol',
      fn: async () => {
        const inp = new PassThrough();
        const out = new PassThrough();
        const frames = [];
        out.on('data', (c) => frames.push(c.toString('utf8')));

        const srv = await startMcpStdioServer({ input: inp, output: out });
        try {
          const body = JSON.stringify({ jsonrpc: '2.0', id: 77, method: 'ping' });
          const len = Buffer.byteLength(body, 'utf8');
          // Valid LSP framing where Content-Type precedes Content-Length
          inp.write(`Content-Type: application/vscode-jsonrpc; charset=utf-8\r\nContent-Length: ${len}\r\n\r\n${body}`);
          await new Promise((r) => setTimeout(r, 120));
          const blob = frames.join('');
          const handledHeaderOrder = blob.includes('"id":77') && !blob.includes('-32700');
          return {
            pass: handledHeaderOrder,
            summary: handledHeaderOrder
              ? 'LSP framing with Content-Type before Content-Length parsed cleanly'
              : `LSP framing failed when Content-Type preceded Content-Length: output=${blob.slice(0, 180)}`,
            metrics: { handledHeaderOrder, outputPreview: blob.slice(0, 180) },
            finding: {
              rootCause: 'mcp/server.mjs:158 only detects LSP headers when buffer starts with "content-length:"',
              observed: { handledHeaderOrder }
            }
          };
        } finally {
          await srv.shutdown();
        }
      }
    })
  );

  return summarizeSuite(
    'S5',
    'AI-Coding Fast Loop, Incremental Reload Scaling Curve, Semantic Snapshot & 14-Tool MCP Stdio',
    cases,
    performance.now() - tSuite0
  );
}
