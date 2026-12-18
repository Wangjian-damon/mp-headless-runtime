import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { runProgrammaticTests } from '../../src/core/test-runner.mjs';
import { runContract } from '../../src/core/runner.mjs';
import { evaluateGate } from '../../src/core/gate.mjs';
import { generateHtmlReport } from '../../src/core/html-report.mjs';
import { generateJUnitXml } from '../../src/core/ci-export.mjs';
import { formatStickyPrComment } from '../../src/core/pr-comment.mjs';
import { generateSnapshotsReviewHtml, approveVisualSnapshots } from '../../src/core/snapshots.mjs';
import { buildRecordedMocksFixture } from '../../src/core/network-mocks.mjs';
import { computeArtifactFingerprint } from '../../src/core/artifact-fingerprint.mjs';
import { loadVirtualFilesAndAssets } from '../../src/providers/visual/wxss-projector.mjs';
import { createHeadlessLogicProvider } from '../../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../../src/providers/browser-visual.mjs';
import { writeTree, withTempDir, runBenchCase, summarizeSuite } from './helpers.mjs';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));

export async function runSuiteS10() {
  const tSuite0 = performance.now();
  const cases = [];

  // S10.1: Programmatic test()/expect() Runner, Visual Snapshot Approval & Seal Preservation
  cases.push(
    await runBenchCase({
      id: 'S10.1',
      name: 'Programmatic test()/expect() Runner, Snapshots Review/Approve & Seal Immutability',
      kind: 'baseline',
      severity: 'P0',
      category: 'programmatic-runner',
      timeoutMs: 45000,
      fn: async () =>
        withTempDir('mp-bench-s10-prog-', async (tmp) => {
          const appDir = path.join(tmp, 'app');
          const runsDir = path.join(tmp, 'runs');
          const specPath = path.join(tmp, 'smoke.spec.mjs');
          const baselineShotPath = path.join(tmp, 'baselines', 'home-card.png');
          const testModUrl = new URL('../../src/test.mjs', import.meta.url).href;

          await writeTree(appDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxss': '.hero { padding: 16px; background: #ffffff; color: #0f172a; font-size: 16px; }',
            'pages/index/index.wxml': '<view class="hero"><text id="cnt">{{cnt}}</text><button id="inc" bindtap="onInc">INC</button></view>',
            'pages/index/index.js': 'Page({ data: { cnt: 0 }, onInc() { this.setData({ cnt: this.data.cnt + 1 }); } });'
          });

          await fs.writeFile(
            specPath,
            `import { test, expect } from ${JSON.stringify(testModUrl)};
             test.describe('Bench Suite', () => {
               test('counter and snapshot', { ac: 'AC-P1', route: '/pages/index/index' }, async ({ page }) => {
                 await expect(page).toHaveRoute('/pages/index/index');
                 await page.locator('#inc').tap();
                 await expect(page).toHaveText('1');
                 await expect(page).toMatchScreenshot(${JSON.stringify(baselineShotPath)});
               });
               test.skip('skipped case', { ac: 'AC-P2', route: '/pages/index/index' }, async () => {});
               test.fail('known fail', { ac: 'AC-P3', route: '/pages/index/index', reason: 'known' }, async ({ page }) => {
                 await expect(page).toHaveText('IMPOSSIBLE_TEXT');
               });
             });`,
            'utf8'
          );

          const res = await runProgrammaticTests({
            artifact: appDir,
            files: [specPath],
            outDir: runsDir,
            provider: createBrowserVisualProvider(),
            updateSnapshots: 'missing',
            uxAudit: true
          });

          const gateBefore = await evaluateGate(res.dir);
          const review = await generateSnapshotsReviewHtml(res.dir);
          const approve = await approveVisualSnapshots(res.dir, { all: true, dryRun: true });
          const reportHtml = await generateHtmlReport(res.dir);
          const junitXml = await generateJUnitXml(res.dir);
          const prRes = await formatStickyPrComment(res.dir);
          const prMd = prRes?.markdown || '';
          const gateAfter = await evaluateGate(res.dir);

          const pass =
            gateBefore.ok &&
            gateAfter.ok &&
            reportHtml.includes('<!DOCTYPE html>') &&
            junitXml.includes('<testsuite') &&
            prMd.includes('mp-headless-runtime') &&
            typeof review === 'string' &&
            review.toLowerCase().includes('<!doctype html>') &&
            approve.dryRun === true;

          return {
            pass,
            summary: pass
              ? 'Programmatic test/expect, skip/fail, snapshot review/approve, Report 3.0, JUnit & PR card passed with intact seal'
              : `gateBefore=${gateBefore.ok} gateAfter=${gateAfter.ok}`,
            metrics: {
              cases: res.results.length,
              gateBeforeOk: gateBefore.ok,
              gateAfterOk: gateAfter.ok,
              reportBytes: reportHtml.length
            }
          };
        })
    })
  );

  // S10.2: Network Mocks, SSE Streaming (enableChunked), Passthrough allowHosts Guardrail & Replay Round-Trip
  cases.push(
    await runBenchCase({
      id: 'S10.2',
      name: 'Network Engine (SSE Chunked Streaming, Local HTTP Passthrough + allowHosts Guardrail & Replay Fixture)',
      kind: 'baseline',
      severity: 'P0',
      category: 'network-engine',
      fn: async () =>
        withTempDir('mp-bench-s10-net-', async (tmp) => {
          const server = http.createServer((req, res) => {
            if (req.url === '/sse') {
              res.writeHead(200, { 'content-type': 'text/event-stream' });
              res.write('data: CHUNK_A\n\n');
              setTimeout(() => {
                res.write('data: CHUNK_B\n\n');
                res.end();
              }, 20);
              return;
            }
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: true, src: 'REAL_LOCAL_HTTP' }));
          });
          await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
          const port = server.address().port;

          try {
            const appDir = path.join(tmp, 'app');
            const runsDir = path.join(tmp, 'runs');
            await writeTree(appDir, {
              'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
              'app.js': 'App({});\n',
              'pages/index/index.json': JSON.stringify({}),
              'pages/index/index.wxml': '<view><text id="http">{{httpSrc}}</text><text id="sse">{{sseDone}}</text><text id="blk">{{blocked}}</text></view>',
              'pages/index/index.js': `Page({
                data: { httpSrc: '', sseDone: '', blocked: '' },
                onLoad() {
                  wx.request({
                    url: 'http://127.0.0.1:${port}/json',
                    success: (r) => this.setData({ httpSrc: r.data.src || '' })
                  });
                  let acc = '';
                  const task = wx.request({
                    url: 'http://127.0.0.1:${port}/sse',
                    enableChunked: true,
                    success: () => {
                      if (acc.includes('CHUNK_A') && acc.includes('CHUNK_B')) {
                        this.setData({ sseDone: 'SSE_BOTH_CHUNKS_OK' });
                      }
                    }
                  });
                  if (task && task.onChunkReceived) {
                    task.onChunkReceived((res) => {
                      const bytes = new Uint8Array(res.data);
                      let str = '';
                      for (let i = 0; i < bytes.length; i++) str += String.fromCharCode(bytes[i]);
                      acc += str;
                    });
                  }
                  wx.request({
                    url: 'https://blocked.evil.invalid/steal',
                    fail: (e) => {
                      const msg = String(e.errMsg || '');
                      this.setData({ blocked: msg.includes('PASSTHROUGH_HOST_BLOCKED') ? 'PASSTHROUGH_HOST_BLOCKED' : msg });
                    }
                  });
                }
              });`
            });

            const run = await runContract({
              artifact: appDir,
              outDir: runsDir,
              provider: createHeadlessLogicProvider(),
              networkMode: 'passthrough',
              allowHosts: [`127.0.0.1:${port}`],
              contract: {
                schemaVersion: 2,
                name: 's102-net',
                requirements: ['AC-N1'],
                cases: [
                  {
                    id: 'TC-NET',
                    ac: 'AC-N1',
                    route: '/pages/index/index',
                    steps: [
                      { op: 'waitText', expected: 'REAL_LOCAL_HTTP', timeoutMs: 2500 },
                      { op: 'waitText', expected: 'SSE_BOTH_CHUNKS_OK', timeoutMs: 2500 },
                      { op: 'text', expected: 'PASSTHROUGH_HOST_BLOCKED' }
                    ]
                  }
                ]
              }
            });

            const recorded = buildRecordedMocksFixture(run.results);
            const pass = run.results[0]?.status === 'PASS' && recorded.ruleCount >= 2;
            return {
              pass,
              summary: pass
                ? `Real HTTP passthrough, SSE chunk streaming, SSRF allowHosts block & ${recorded.ruleCount} recorded replay rules verified`
                : `status=${run.results[0]?.status}, rules=${recorded.ruleCount}`,
              metrics: { status: run.results[0]?.status, recordedRules: recorded.ruleCount }
            };
          } finally {
            await new Promise((resolve) => server.close(resolve));
          }
        })
    })
  );

  // S10.3: Symlink Cycle Safety in Fingerprinting & Virtual File Loader
  cases.push(
    await runBenchCase({
      id: 'S10.3',
      name: 'Symlink Cycle Termination Safety (computeArtifactFingerprint & loadVirtualFilesAndAssets)',
      kind: 'baseline',
      severity: 'P0',
      category: 'filesystem-safety',
      fn: async () =>
        withTempDir('mp-bench-s10-sym-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxml': '<view>SYM_OK</view>',
            'pages/index/index.js': 'Page({});'
          });
          await fs.symlink(rootDir, path.join(rootDir, 'loop-link'), 'dir');
          await fs.symlink(path.join(rootDir, 'does-not-exist'), path.join(rootDir, 'broken-link'));

          const fp = await computeArtifactFingerprint(rootDir);
          const vfs = await loadVirtualFilesAndAssets(rootDir);
          const pass = Boolean(fp.fingerprint) && fp.fileCount >= 5 && vfs.stats.totalFiles >= 5;
          return {
            pass,
            summary: pass
              ? `Terminated cleanly on circular & broken symlinks (fp=${fp.computedMs}ms, files=${fp.fileCount})`
              : `Failed symlink traversal: files=${fp.fileCount}`,
            metrics: { fpMs: fp.computedMs, fpFiles: fp.fileCount, vfsFiles: vfs.stats.totalFiles }
          };
        })
    })
  );

  // S10.4 PROBE: Programmatic Runner & Network Mock Fidelity Gaps
  // (fixture post-use teardown, failed test lastWxmlSnippet, passthrough string rule.url, non-chunked mock.error)
  cases.push(
    await runBenchCase({
      id: 'S10.4',
      name: '[Probe] Programmatic Fixture Teardown, lastWxmlSnippet, Passthrough String Mock & Non-Chunked mock.error',
      kind: 'probe',
      severity: 'P1',
      category: 'runner-network-fidelity',
      fn: async () =>
        withTempDir('mp-bench-s10-probes-', async (tmp) => {
          const appDir = path.join(tmp, 'app');
          const runsDir = path.join(tmp, 'runs');
          const specPath = path.join(tmp, 'probe.spec.mjs');
          const markerFile = path.join(tmp, 'teardown-ran.txt');
          const testModUrl = new URL('../../src/test.mjs', import.meta.url).href;

          await writeTree(appDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxml': '<view id="marker">WXML_VISIBLE_SNIPPET</view><text>{{errHit}}|{{strHit}}</text>',
            'pages/index/index.js': `Page({
              data: { errHit: 'NONE', strHit: 'NONE' },
              triggerErrReq() {
                try {
                  wx.request({
                    url: 'https://err.local/fail-me',
                    success: () => this.setData({ errHit: 'WRONG_SUCCESS' }),
                    fail: () => this.setData({ errHit: 'PROPER_FAIL' })
                  });
                } catch (e) {
                  this.setData({ errHit: 'SYNC_THROW' });
                }
              },
              triggerStrMock() {
                wx.request({
                  url: 'https://api.str.local/v1/items?x=1',
                  success: (r) => this.setData({ strHit: r.data.ok || 'EMPTY' }),
                  fail: (e) => this.setData({ strHit: 'FAIL:' + (e.errMsg || '') })
                });
              }
            });`
          });

          await fs.writeFile(
            specPath,
            `import fs from 'node:fs/promises';
             import { test as base, expect } from ${JSON.stringify(testModUrl)};
             const test = base.extend({
               async customRes({}, use) {
                 await use('VAL');
                 await new Promise((r) => setTimeout(r, 80));
                 await fs.writeFile(${JSON.stringify(markerFile)}, 'TEARDOWN_COMPLETED', 'utf8');
               }
             });
             test('fixture teardown awaited', { ac: 'AC-T1', route: '/pages/index/index' }, async ({ page, customRes }) => {
               expect(customRes).toBe('VAL');
               await expect(page).toHaveText('WXML_VISIBLE_SNIPPET');
             });
             test('failing test captures wxmlSnippet', { ac: 'AC-T2', route: '/pages/index/index' }, async ({ page }) => {
               await expect(page).toHaveText('WILL_NOT_EXIST');
             });`,
            'utf8'
          );

          const progRes = await runProgrammaticTests({
            artifact: appDir,
            files: [specPath],
            outDir: runsDir,
            provider: createHeadlessLogicProvider()
          });

          // Immediately check if teardown finished BEFORE runProgrammaticTests returned!
          const teardownAwaited = await fs
            .readFile(markerFile, 'utf8')
            .then((s) => s.trim() === 'TEARDOWN_COMPLETED')
            .catch(() => false);
          // Wait briefly to clean up any late background write before tmp cleanup
          await new Promise((r) => setTimeout(r, 120));

          const failedCase = progRes.results.find((r) => r.ac === 'AC-T2');
          const wxmlSnippetCaptured = Boolean(failedCase?.lastWxmlSnippet && failedCase.lastWxmlSnippet.includes('WXML_VISIBLE_SNIPPET'));

          // Check non-chunked mock.error & passthrough substring string-URL rule
          const hl = createHeadlessLogicProvider();
          let mockErrorHandled = false;
          let passthroughStringMockOk = false;
          let errObserved = null;
          let strObserved = null;
          try {
            const sess = await hl.open(
              appDir,
              {
                id: 'S10.4-NET',
                ac: 'S10.4',
                route: '/pages/index/index',
                mocks: {
                  request: [
                    { urlRegex: '/fail-me', error: 'simulated offline' },
                    { url: '/v1/items', response: { ok: 'STR_MATCH_OK' } }
                  ]
                },
                steps: []
              },
              { networkMode: 'passthrough', allowHosts: [] }
            );
            try {
              sess.session.currentPageInstance.triggerErrReq();
              sess.session.currentPageInstance.triggerStrMock();
              await sess.wait(80);
              const d = (await sess.pageDataSnapshot())?.data || {};
              errObserved = d.errHit;
              strObserved = d.strHit;
              mockErrorHandled = d.errHit === 'PROPER_FAIL';
              passthroughStringMockOk = d.strHit === 'STR_MATCH_OK';
            } finally {
              await sess.close();
            }
          } finally {
            await hl.dispose();
          }

          const pass = teardownAwaited && wxmlSnippetCaptured && mockErrorHandled && passthroughStringMockOk;
          return {
            pass,
            summary: pass
              ? 'All 4 programmatic runner & network fidelity probes passed'
              : `Gaps: fixtureTeardownAwaited=${teardownAwaited}, wxmlSnippetCaptured=${wxmlSnippetCaptured}, nonChunkedMockError=${mockErrorHandled} (${errObserved}), passthroughStrUrlMock=${passthroughStringMockOk} (${strObserved})`,
            metrics: {
              teardownAwaited,
              wxmlSnippetCaptured,
              mockErrorHandled,
              errObserved,
              passthroughStringMockOk,
              strObserved
            },
            finding: {
              rootCause: 'test-runner.mjs:1035-1057 does not await post-use() fixture teardown; line 1147 calls non-existent session.wxmlSnippet(); headless-logic.mjs:37 non-chunked mock.error ignored by simulator; network-mocks.mjs:52 matches substring rule.url while simulator requires exact equality',
              observed: { teardownAwaited, wxmlSnippetCaptured, mockErrorHandled, passthroughStringMockOk }
            }
          };
        })
    })
  );

  return summarizeSuite(
    'S10',
    'Programmatic test()/expect() Runner, Network/SSE/Passthrough Engine & Report 3.0 Pipeline',
    cases,
    performance.now() - tSuite0
  );
}
