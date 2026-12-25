import { performance } from 'node:perf_hooks';
import fs from 'node:fs/promises';
import path from 'node:path';
import { runContract, evaluateGate, createHeadlessLogicProvider } from '../../src/sdk.mjs';
import { createMcpToolset } from '../../src/mcp/tools.mjs';
import { withTempDir, writeTree, parseToolJson, runBenchCase, summarizeSuite } from './helpers.mjs';

export async function runSuiteS14({ quick = false } = {}) {
  const tSuite0 = performance.now();
  const cases = [];

  // S14.1 PROBE: Adaptive Quiescence Engine on 4-Stage Async Dynamic Form (with Background Heartbeat)
  cases.push(
    await runBenchCase({
      id: 'S14.1',
      name: '[Probe] Adaptive Quiescence: Converges 4-Stage Cascading Async Form Without initialSettleMs or Heartbeat Deadlock',
      kind: 'probe',
      severity: 'P1',
      category: 'quiescence',
      fn: async () =>
        withTempDir('mp-bench-s14-quiesce-', async (tmp) => {
          const appDir = path.join(tmp, 'app');
          await writeTree(appDir, {
            'app.json': JSON.stringify({ pages: ['pages/form/index'] }),
            'app.js': 'App({});\n',
            'pages/form/index.json': '{}',
            'pages/form/index.wxml': '<view><text id="stage">{{stageText}}</text></view>',
            'pages/form/index.js': `Page({
              data: { stageText: 'LOADING_STAGE_0' },
              onLoad() {
                // Background long heartbeat that must NEVER stall adaptive settle
                this._hb = setInterval(() => {}, 5000);
                wx.request({
                  url: 'https://api.local/v1/auth',
                  success: () => {
                    this.setData({ stageText: 'STAGE_1_AUTH' });
                    wx.request({
                      url: 'https://api.local/v1/schema',
                      success: () => {
                        this.setData({ stageText: 'STAGE_2_SCHEMA' });
                        wx.request({
                          url: 'https://api.local/v1/dict',
                          success: () => {
                            setTimeout(() => {
                              this.setData({ stageText: 'CONVERGED_FIELD_OK' });
                            }, 35);
                          }
                        });
                      }
                    });
                  }
                });
              },
              onUnload() { if (this._hb) clearInterval(this._hb); }
            });`
          });

          const mocks = [
            { urlRegex: '/v1/auth', delay: 60, response: { ok: true } },
            { urlRegex: '/v1/schema', delay: 75, response: { fields: ['account', 'bank'] } },
            { urlRegex: '/v1/dict', delay: 60, response: { banks: ['CCB'] } }
          ];

          const provider = createHeadlessLogicProvider();
          const tries = quick ? 2 : 3;
          let convergedCount = 0;
          const settleDurations = [];
          try {
            await provider.beginRun(appDir);
            for (let i = 0; i < tries; i += 1) {
              const t0 = performance.now();
              const sess = await provider.open(appDir, {
                id: `S14-1-${i}`,
                ac: 'AC-QUIESCE',
                route: '/pages/form/index',
                bootMode: 'direct',
                settleStrategy: 'adaptive',
                mocks: { request: mocks },
                steps: []
              });
              const openMs = Math.round((performance.now() - t0) * 100) / 100;
              settleDurations.push(openMs);
              try {
                const pd = await sess.pageDataSnapshot();
                if (pd?.data?.stageText === 'CONVERGED_FIELD_OK') convergedCount += 1;
              } finally {
                await sess.close();
              }
            }
          } finally {
            await provider.dispose();
          }

          const avgMs = Math.round((settleDurations.reduce((a, b) => a + b, 0) / settleDurations.length) * 100) / 100;
          const pass = convergedCount === tries && avgMs < 1500;
          return {
            pass,
            summary: `converged=${convergedCount}/${tries}, avgAdaptiveOpenMs=${avgMs}ms (expected <1500ms, no manual initialSettleMs)`,
            metrics: { convergedCount, tries, avgMs, settleDurations },
            finding: {
              rootCause:
                'waitForStable() only polls renderEpoch over ~40ms and ignores in-flight wx.request calls and short timers, returning premature half-rendered snapshots unless callers hardcode initialSettleMs.',
              observed: { convergedCount, tries, avgMs, settleDurations }
            }
          };
        })
    })
  );

  // S14.2 PROBE: Render Telemetry Transparency & Zero-Fallback Gate
  cases.push(
    await runBenchCase({
      id: 'S14.2',
      name: '[Probe] Render Telemetry & Zero-Fallback Gate (manifest/results/MCP telemetry + maxFastRendererFallbacks)',
      kind: 'probe',
      severity: 'P1',
      category: 'observability-gate',
      fn: async () =>
        withTempDir('mp-bench-s14-telem-', async (tmp) => {
          const appDir = path.join(tmp, 'app');
          const runsDir = path.join(tmp, 'runs');
          await writeTree(appDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': '{}',
            'pages/index/index.wxml': '<view><text>TELEMETRY_OK</text></view>',
            'pages/index/index.js': 'Page({});'
          });

          const run = await runContract({
            artifact: appDir,
            outDir: runsDir,
            provider: createHeadlessLogicProvider(),
            contract: {
              schemaVersion: 2,
              name: 's14-telemetry',
              requirements: ['AC-1'],
              cases: [
                {
                  id: 'TC-1',
                  ac: 'AC-1',
                  route: '/pages/index/index',
                  steps: [{ op: 'text', expected: 'TELEMETRY_OK' }]
                }
              ]
            }
          });

          const manifest = JSON.parse(await fs.readFile(path.join(run.dir, 'manifest.json'), 'utf8'));
          const results = JSON.parse(await fs.readFile(path.join(run.dir, 'results.json'), 'utf8'));

          const hasCaseTelemetry =
            results[0]?.renderTelemetry &&
            typeof results[0].renderTelemetry.fastRenderCount === 'number' &&
            typeof results[0].renderTelemetry.fallbackCount === 'number' &&
            typeof results[0].renderTelemetry.maxSingleRenderMs === 'number';
          const hasManifestTelemetry =
            manifest?.renderTelemetry &&
            typeof manifest.renderTelemetry.totalFallbackCount === 'number' &&
            typeof manifest.renderTelemetry.maxSingleRenderMs === 'number';

          const gateClean = await evaluateGate(run.dir, { maxFastRendererFallbacks: 0, maxSingleRenderMs: 5000 });
          const gateBudgetFail = await evaluateGate(run.dir, { maxSingleRenderMs: 0.0001 });
          const enforcesRenderBudget =
            gateClean.ok === true &&
            gateBudgetFail.ok === false &&
            gateBudgetFail.reasons.some((r) => r.includes('RENDER_LATENCY_EXCEEDED'));

          const toolset = createMcpToolset();
          let hasMcpTelemetry = false;
          try {
            const launched = parseToolJson(
              await toolset.callTool('mp_launch', {
                artifact: appDir,
                provider: 'headless-logic',
                route: '/pages/index/index',
                skipRiskScan: true
              })
            );
            const diag = parseToolJson(await toolset.callTool('mp_diagnose', { sessionId: launched.sessionId }));
            hasMcpTelemetry =
              typeof launched.renderTelemetry?.fallbackCount === 'number' &&
              typeof diag.renderTelemetry?.maxSingleRenderMs === 'number';
          } finally {
            await toolset.closeAll();
          }

          const pass = Boolean(hasCaseTelemetry && hasManifestTelemetry && enforcesRenderBudget && hasMcpTelemetry);
          return {
            pass,
            summary: `caseTelemetry=${Boolean(hasCaseTelemetry)}, manifestTelemetry=${Boolean(hasManifestTelemetry)}, gateEnforced=${enforcesRenderBudget}, mcpTelemetry=${hasMcpTelemetry}`,
            metrics: {
              hasCaseTelemetry: Boolean(hasCaseTelemetry),
              hasManifestTelemetry: Boolean(hasManifestTelemetry),
              enforcesRenderBudget,
              hasMcpTelemetry,
              manifestTelemetry: manifest.renderTelemetry || null
            },
            finding: {
              rootCause:
                'fast-renderer fallback counts and per-render latency peaks are not surfaced in results/manifest/MCP or enforced by evaluateGate().',
              observed: { hasCaseTelemetry, hasManifestTelemetry, enforcesRenderBudget, hasMcpTelemetry }
            }
          };
        })
    })
  );

  // S14.3 PROBE: Anti-False-Green Contract Hygiene Gate (deadMockRules + allowlisted unmatched endpoint budget)
  cases.push(
    await runBenchCase({
      id: 'S14.3',
      name: '[Probe] Anti-False-Green Contract Hygiene Gate (failOnDeadMocks & maxUnmatchedEndpoints + unmatchedAllowlist)',
      kind: 'probe',
      severity: 'P1',
      category: 'anti-false-green-gate',
      fn: async () =>
        withTempDir('mp-bench-s14-hygiene-', async (tmp) => {
          const appDir = path.join(tmp, 'app');
          const runsDir = path.join(tmp, 'runs');
          await writeTree(appDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': '{}',
            'pages/index/index.wxml': '<view><text>{{msg}}</text></view>',
            'pages/index/index.js': `Page({
              data: { msg: 'INIT' },
              onLoad() {
                wx.request({ url: 'https://track.local/error_track', fail() {} });
                wx.request({ url: 'https://api.local/v2/active', success: (r) => this.setData({ msg: r.data.ok || 'OK' }) });
              }
            });`
          });

          const run = await runContract({
            artifact: appDir,
            outDir: runsDir,
            provider: createHeadlessLogicProvider(),
            contract: {
              schemaVersion: 2,
              name: 's14-hygiene',
              requirements: ['AC-1'],
              cases: [
                {
                  id: 'TC-1',
                  ac: 'AC-1',
                  route: '/pages/index/index',
                  mocks: {
                    request: [
                      { urlRegex: '/v2/active', response: { ok: 'ACTIVE_OK' } },
                      { urlRegex: '/v1/deprecated-stale-mock', response: { ok: 'STALE' } }
                    ]
                  },
                  steps: [{ op: 'waitText', expected: 'ACTIVE_OK' }, { op: 'text', expected: 'ACTIVE_OK' }]
                }
              ]
            }
          });

          const manifest = JSON.parse(await fs.readFile(path.join(run.dir, 'manifest.json'), 'utf8'));
          const deadDetected =
            Array.isArray(manifest.deadMockRules) &&
            manifest.deadMockRules.some((d) => String(d.pattern || d.urlRegex || '').includes('deprecated-stale-mock'));

          const gateDeadFail = await evaluateGate(run.dir, { failOnDeadMocks: true });
          const deadGateWorked =
            gateDeadFail.ok === false && gateDeadFail.reasons.some((r) => r.includes('DEAD_MOCK_RULE'));

          // Telemetry endpoint /error_track allowlisted -> passes maxUnmatchedEndpoints: 0
          const gateAllowlistPass = await evaluateGate(run.dir, {
            maxUnmatchedEndpoints: 0,
            unmatchedAllowlist: ['/error_track']
          });
          // Without allowlist -> fails maxUnmatchedEndpoints: 0
          const gateUnmatchedFail = await evaluateGate(run.dir, {
            maxUnmatchedEndpoints: 0
          });
          const allowlistGateWorked =
            gateAllowlistPass.ok === true &&
            gateUnmatchedFail.ok === false &&
            gateUnmatchedFail.reasons.some((r) => r.includes('UNMATCHED_ENDPOINTS_EXCEEDED'));

          const pass = Boolean(deadDetected && deadGateWorked && allowlistGateWorked);
          return {
            pass,
            summary: `deadDetected=${deadDetected}, deadGateWorked=${deadGateWorked}, allowlistGateWorked=${allowlistGateWorked}`,
            metrics: {
              deadDetected,
              deadGateWorked,
              allowlistGateWorked,
              deadMockRules: manifest.deadMockRules || null
            },
            finding: {
              rootCause:
                'Runner does not track zero-hit dead mock rules, and evaluateGate lacks failOnDeadMocks and allowlist-aware maxUnmatchedEndpoints thresholds.',
              observed: { deadDetected, deadGateWorked, allowlistGateWorked }
            }
          };
        })
    })
  );

  return summarizeSuite(
    'S14',
    'Adaptive Quiescence, Render Telemetry & Anti-False-Green Gates',
    cases,
    performance.now() - tSuite0
  );
}
