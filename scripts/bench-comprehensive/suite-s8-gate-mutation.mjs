import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { runContract } from '../../src/core/runner.mjs';
import { evaluateGate } from '../../src/core/gate.mjs';
import { evaluatePolicyGate } from '../../src/core/ci-export.mjs';
import { sha256, stableJson } from '../../src/core/evidence.mjs';
import { createHeadlessLogicProvider } from '../../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../../src/providers/browser-visual.mjs';
import { writeTree, withTempDir, runBenchCase, summarizeSuite } from './helpers.mjs';

async function copyDir(src, dst) {
  await fs.mkdir(dst, { recursive: true });
  const entries = await fs.readdir(src, { withFileTypes: true });
  for (const e of entries) {
    const s = path.join(src, e.name);
    const d = path.join(dst, e.name);
    if (e.isDirectory()) await copyDir(s, d);
    else await fs.copyFile(s, d);
  }
}

export async function runSuiteS8() {
  const tSuite0 = performance.now();
  const cases = [];

  // S8.1: Cryptographic Tamper Rejection Matrix (6 Attack Vectors)
  cases.push(
    await runBenchCase({
      id: 'S8.1',
      name: 'Cryptographic Tamper Rejection Matrix (6 Sealed Evidence & Policy Vectors)',
      kind: 'baseline',
      severity: 'P0',
      category: 'quality-gate',
      fn: async () =>
        withTempDir('mp-bench-s8-tamper-', async (tmp) => {
          const appDir = path.join(tmp, 'app');
          const runsDir = path.join(tmp, 'runs');
          await writeTree(appDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index', 'pages/unvisited/index'] }),
            'app.js': `App({
              __runtimeIdentity: { buildNonce: 'NONCE_CLEAN_1', sentinelCheck: (s) => 'SN:' + (s * 3) }
            });\n`,
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxss': '.ok { padding: 12px; color: #0f172a; background: #fff; font-size: 16px; }',
            'pages/index/index.wxml': '<view class="ok">SEAL_OK</view>',
            'pages/index/index.js': 'Page({});',
            'pages/unvisited/index.json': JSON.stringify({}),
            'pages/unvisited/index.wxml': '<view>UNVISITED</view>',
            'pages/unvisited/index.js': 'Page({});'
          });

          const run = await runContract({
            artifact: appDir,
            outDir: runsDir,
            provider: createBrowserVisualProvider(),
            contract: {
              schemaVersion: 2,
              name: 's81-seal',
              requirements: ['AC-1'],
              cases: [
                {
                  id: 'TC-1',
                  ac: 'AC-1',
                  route: '/pages/index/index',
                  steps: [
                    { op: 'text', expected: 'SEAL_OK' },
                    { op: 'screenshot', name: 'home' }
                  ]
                }
              ]
            }
          });

          const cleanGate = await evaluateGate(run.dir, {
            requireRuntimeIdentity: true,
            expectedNonce: 'NONCE_CLEAN_1'
          });

          const checks = {};
          // 1. Tamper results.json
          const t1 = path.join(tmp, 't1');
          await copyDir(run.dir, t1);
          await fs.appendFile(path.join(t1, 'results.json'), ' ');
          checks.resultsTamper = !(await evaluateGate(t1)).ok;

          // 2. Tamper manifest.json
          const t2 = path.join(tmp, 't2');
          await copyDir(run.dir, t2);
          await fs.appendFile(path.join(t2, 'manifest.json'), ' ');
          checks.manifestTamper = !(await evaluateGate(t2)).ok;

          // 3. Tamper screenshot binary
          const t3 = path.join(tmp, 't3');
          await copyDir(run.dir, t3);
          const evIdx = JSON.parse(await fs.readFile(path.join(t3, 'evidence-index.json'), 'utf8'));
          const shotItem = evIdx.find((x) => x.type === 'screenshot');
          await fs.appendFile(path.join(t3, shotItem.path), Buffer.from([0x00]));
          checks.screenshotTamper = !(await evaluateGate(t3)).ok;

          // 4. Tamper events.jsonl
          const t4 = path.join(tmp, 't4');
          await copyDir(run.dir, t4);
          await fs.appendFile(path.join(t4, 'events.jsonl'), ' ');
          checks.eventsTamper = !(await evaluateGate(t4)).ok;

          // 5. Wrong expectedNonce
          checks.wrongNonce = !(await evaluateGate(run.dir, { requireRuntimeIdentity: true, expectedNonce: 'WRONG_NONCE' })).ok;

          // 6. minRouteCoverage threshold failure (50% < 80%)
          checks.lowRouteCoverage = !(await evaluateGate(run.dir, { minRouteCoverage: 80 })).ok;

          const rejectedCount = Object.values(checks).filter(Boolean).length;
          const pass = cleanGate.ok && rejectedCount === 6;
          return {
            pass,
            summary: pass
              ? 'Clean run passed with runtime identity; 6/6 tamper & policy violation vectors rejected'
              : `cleanOk=${cleanGate.ok}, rejected=${rejectedCount}/6 (${JSON.stringify(checks)})`,
            metrics: { cleanOk: cleanGate.ok, rejectedCount, checks }
          };
        })
    })
  );

  // S8.2: 4-Mutation Detection Challenge (3 Logic + 1 Visual Overflow; Clean -> Mutate -> Restore)
  cases.push(
    await runBenchCase({
      id: 'S8.2',
      name: '4-Mutation Detection Challenge (3 Logic + 1 Visual Regression; Clean -> Mutate -> Restore)',
      kind: 'baseline',
      severity: 'P0',
      category: 'mutation-challenge',
      fn: async () =>
        withTempDir('mp-bench-s8-mut-', async (tmp) => {
          const appDir = path.join(tmp, 'app');
          const runsDir = path.join(tmp, 'runs');

          const writeVariant = async ({ filterBug = false, appendBug = false, emptyBug = false, overflowBug = false } = {}) => {
            await writeTree(appDir, {
              'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
              'app.js': 'App({});\n',
              'pages/index/index.json': JSON.stringify({}),
              'pages/index/index.wxss': `.card { width: ${overflowBug ? '920rpx' : '700rpx'}; padding: 12rpx; color: #0f172a; background: #fff; font-size: 14px; }`,
              'pages/index/index.wxml': `
                <view class="card">
                  <button id="tabPending" bindtap="onPending">待办</button>
                  <button id="btnMore" bindtap="onMore">加载更多</button>
                  <button id="btnEmpty" bindtap="onEmpty">空态</button>
                  <view wx:if="{{status == 'error'}}">ERROR_STATE</view>
                  <view wx:elif="{{items.length == 0}}">EMPTY_STATE</view>
                  <view wx:else>
                    <view wx:for="{{items}}" wx:key="id">{{item.title}}</view>
                  </view>
                </view>
              `,
              'pages/index/index.js': `Page({
                data: { items: [{ id: '1', title: 'ITEM_1' }], status: 'ok' },
                onPending() {
                  wx.request({
                    url: 'https://mut.local/list?tab=' + (${filterBug ? "'all'" : "'pending'"}),
                    success: (r) => this.setData({ items: r.data.items || [], status: 'ok' })
                  });
                },
                onMore() {
                  const next = [{ id: '2', title: 'ITEM_2' }];
                  this.setData({ items: ${appendBug ? 'next' : '[...this.data.items, ...next]'} });
                },
                onEmpty() {
                  const list = [];
                  this.setData({ items: list, status: ${emptyBug ? "'error'" : "'ok'"} });
                }
              });`
            });
          };

          const contract = {
            schemaVersion: 2,
            name: 'mut-4',
            requirements: ['AC-M1', 'AC-M2', 'AC-M3', 'AC-M4'],
            cases: [
              {
                id: 'TC-M1',
                ac: 'AC-M1',
                route: '/pages/index/index',
                mocks: {
                  request: [
                    { urlRegex: 'tab=pending', response: { items: [{ id: 'P1', title: 'PENDING_ONLY' }] } },
                    { urlRegex: 'tab=all', response: { items: [{ id: 'A1', title: 'ALL_ITEMS' }] } }
                  ]
                },
                steps: [
                  { op: 'tap', id: 'tabPending' },
                  { op: 'requestAssert', urlIncludes: 'tab=pending' },
                  { op: 'text', expected: 'PENDING_ONLY' }
                ]
              },
              {
                id: 'TC-M2',
                ac: 'AC-M2',
                route: '/pages/index/index',
                steps: [
                  { op: 'tap', id: 'btnMore' },
                  { op: 'text', expected: 'ITEM_1' },
                  { op: 'text', expected: 'ITEM_2' }
                ]
              },
              {
                id: 'TC-M3',
                ac: 'AC-M3',
                route: '/pages/index/index',
                steps: [
                  { op: 'tap', id: 'btnEmpty' },
                  { op: 'text', expected: 'EMPTY_STATE' },
                  { op: 'absentText', expected: 'ERROR_STATE' }
                ]
              },
              {
                id: 'TC-M4',
                ac: 'AC-M4',
                route: '/pages/index/index',
                steps: [{ op: 'layoutAssert', check: 'noHorizontalOverflow' }]
              }
            ]
          };

          const runOnce = async () => {
            const p = createBrowserVisualProvider({ device: 'iphone-se' });
            try {
              const r = await runContract({ artifact: appDir, contract, outDir: runsDir, provider: p, trace: 'off' });
              const g = await evaluateGate(r.dir);
              return g.ok;
            } finally {
              await p.dispose();
            }
          };

          await writeVariant();
          const cleanOk = await runOnce();

          const muts = [
            { name: 'M1_filterParam', opts: { filterBug: true } },
            { name: 'M2_paginationReplace', opts: { appendBug: true } },
            { name: 'M3_emptyAsError', opts: { emptyBug: true } },
            { name: 'M4_visualOverflow', opts: { overflowBug: true } }
          ];
          const detected = {};
          for (const m of muts) {
            await writeVariant(m.opts);
            detected[m.name] = !(await runOnce());
          }
          await writeVariant();
          const restoredOk = await runOnce();

          const detectedCount = Object.values(detected).filter(Boolean).length;
          const pass = cleanOk && restoredOk && detectedCount === 4;
          return {
            pass,
            summary: pass
              ? 'Clean PASS -> 4/4 mutations (3 logic + 1 visual) detected -> Restored PASS'
              : `clean=${cleanOk}, restored=${restoredOk}, detected=${detectedCount}/4 (${JSON.stringify(detected)})`,
            metrics: { cleanOk, restoredOk, detectedCount, detected }
          };
        })
    })
  );

  // S8.3 PROBE: Quality Gate & Policy Gate Bypass Vectors (repeat:0, path traversal, failOnPerfWarnings, unbound diffReport)
  cases.push(
    await runBenchCase({
      id: 'S8.3',
      name: '[Probe] Quality Gate Hardening (repeat=0 Bypass, evidence-index Traversal, failOnPerfWarnings & Unbound diffReport)',
      kind: 'probe',
      severity: 'P0',
      category: 'security-integrity',
      fn: async () =>
        withTempDir('mp-bench-s8-bypass-', async (tmp) => {
          const appDir = path.join(tmp, 'app');
          const runsDir = path.join(tmp, 'runs');
          await writeTree(appDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index', 'pages/cam/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxml': '<view>OK</view>',
            'pages/index/index.js': 'Page({});',
            'pages/cam/index.json': JSON.stringify({}),
            'pages/cam/index.wxml': '<view><camera /></view>',
            'pages/cam/index.js': 'Page({});'
          });
          const baseRun = await runContract({
            artifact: appDir,
            outDir: runsDir,
            provider: createHeadlessLogicProvider(),
            contract: {
              schemaVersion: 2,
              name: 's83',
              requirements: ['AC-1'],
              cases: [{ id: 'TC-1', ac: 'AC-1', route: '/pages/index/index', steps: [{ op: 'text', expected: 'OK' }] }]
            }
          });

          // Vector A: Self-sealed repeat=0 with results=[]
          const dirA = path.join(tmp, 'vecA');
          await copyDir(baseRun.dir, dirA);
          const manA = JSON.parse(await fs.readFile(path.join(dirA, 'manifest.json'), 'utf8'));
          manA.repeat = 0;
          const filesA = {
            'contract.json': await fs.readFile(path.join(dirA, 'contract.json'), 'utf8'),
            'manifest.json': stableJson(manA),
            'results.json': stableJson([]),
            'events.jsonl': '',
            'assertions.csv': 'run_id,ac_id,case_id,assertion_id,expected,actual,status,provider,runtime_identity,evidence_id,evidence_path\n',
            'evidence-index.json': stableJson([])
          };
          for (const [k, v] of Object.entries(filesA)) await fs.writeFile(path.join(dirA, k), v, 'utf8');
          await fs.writeFile(
            path.join(dirA, 'seal.json'),
            stableJson(Object.fromEntries(Object.entries(filesA).map(([k, v]) => [k, sha256(v)]))),
            'utf8'
          );
          const repeat0Rejected = !(await evaluateGate(dirA)).ok;

          // Vector B: Self-sealed evidence-index.json pointing outside runDir via ../
          const outsideFile = path.join(tmp, 'outside-secret.txt');
          await fs.writeFile(outsideFile, 'OUTSIDE_DATA', 'utf8');
          const dirB = path.join(tmp, 'vecB');
          await copyDir(baseRun.dir, dirB);
          const idxB = [{ type: 'trace', path: '../outside-secret.txt', sha256: sha256('OUTSIDE_DATA') }];
          await fs.writeFile(path.join(dirB, 'evidence-index.json'), stableJson(idxB), 'utf8');
          const sealB = JSON.parse(await fs.readFile(path.join(dirB, 'seal.json'), 'utf8'));
          sealB['evidence-index.json'] = sha256(stableJson(idxB));
          await fs.writeFile(path.join(dirB, 'seal.json'), stableJson(sealB), 'utf8');
          const traversalRejected = !(await evaluateGate(dirB)).ok;

          // Vector C: failOnPerfWarnings: true when uxAudit was NOT executed (headless-logic)
          const perfGateRequiresAudit = !(await evaluateGate(baseRun.dir, { failOnPerfWarnings: true })).ok;

          // Vector D: evaluatePolicyGate(release) accepting an unrelated diffReportPath from a DIFFERENT artifact!
          const fakeDiff = {
            status: 'MATCH',
            left: { artifactSha256: 'deadbeef_other_app', evidenceLevel: 'HEADLESS_LOGIC' },
            right: { artifactSha256: 'deadbeef_other_app', evidenceLevel: 'OFFICIAL_SIMULATOR' }
          };
          const fakeDiffPath = path.join(tmp, 'fake-other-app-diff.json');
          await fs.writeFile(fakeDiffPath, stableJson(fakeDiff), 'utf8');
          const pol = await evaluatePolicyGate({ runDir: baseRun.dir, mode: 'release', diffReportPath: fakeDiffPath });
          const unboundDiffRejected = pol.policyVerdict !== 'RELEASE_GATE_PASS_WITH_OFFICIAL_DIFF';

          const pass = repeat0Rejected && traversalRejected && perfGateRequiresAudit && unboundDiffRejected;
          return {
            pass,
            summary: pass
              ? 'All 4 cryptographic/policy bypass vectors rejected'
              : `Bypasses succeeded: repeat0Rejected=${repeat0Rejected}, traversalRejected=${traversalRejected}, perfGateRequiresAudit=${perfGateRequiresAudit}, unboundDiffRejected=${unboundDiffRejected} (verdict=${pol.policyVerdict})`,
            metrics: { repeat0Rejected, traversalRejected, perfGateRequiresAudit, unboundDiffRejected, policyVerdict: pol.policyVerdict },
            finding: {
              rootCause: 'gate.mjs:128/144 accepts repeat=0 with 0 results; gate.mjs:111 lacks path containment on evidence-index.json; gate.mjs:283 passes failOnPerfWarnings without uxAudit; ci-export.mjs:231-262 ignores artifactSha256 on diffReport',
              observed: { repeat0Rejected, traversalRejected, perfGateRequiresAudit, unboundDiffRejected }
            }
          };
        })
    })
  );

  return summarizeSuite(
    'S8',
    'Tamper-Evident Quality Gate, Mutation Challenge & Cryptographic Policy Enforcement',
    cases,
    performance.now() - tSuite0
  );
}
