import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  resolveDeviceProfile,
  runContract,
  runProgrammaticTests,
  evaluateGate,
  createHeadlessLogicProvider,
  createBrowserVisualProvider,
  createOfficialIdeProvider,
  analyzeArtifactRisk,
  analyzeArtifactRiskByRoute,
  matchOfficialRoutePattern,
  mergeHandoffRun,
  mergeShardRuns
} from '../src/sdk.mjs';
import { evaluatePolicyGate } from '../src/core/ci-export.mjs';
import { computeStructuredDiff } from '../src/core/diff.mjs';
import { createMcpToolset } from '../src/mcp/tools.mjs';
import { sha256, stableJson } from '../src/core/evidence.mjs';

async function withTmpDir(prefix, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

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

function makeMockOfficialProvider(routeText = 'OFFICIAL_OK', pagePath = 'pages/index/index') {
  const mockMp = {
    async callWxMethod() {
      return { keys: [] };
    },
    async evaluate(fn, ...args) {
      return fn(...args);
    },
    async mockWxMethod() {},
    async restoreWxMethod() {},
    async reLaunch() {},
    async currentPage() {
      return {
        path: pagePath,
        async data() {
          return {};
        },
        async size() {
          return { width: 375, height: 812 };
        },
        async $() {
          return {
            id: '',
            tagName: 'page',
            async text() {
              return routeText;
            },
            async wxml() {
              return `<page><text>${routeText}</text></page>`;
            }
          };
        },
        async $$() {
          return [];
        }
      };
    },
    async pageStack() {
      return [{ path: pagePath }];
    },
    async systemInfo() {
      return { windowWidth: 375, windowHeight: 812, pixelRatio: 1 };
    },
    async close() {}
  };
  return createOfficialIdeProvider({
    automator: {
      async launch() {
        return mockMp;
      },
      async connect() {
        return mockMp;
      }
    },
    assumeAvailable: true
  });
}

test('v144-P0-S3.2: resolveDeviceProfile is strictly idempotent across repeated invocations', () => {
  const first = resolveDeviceProfile('iphone-15-pro');
  const second = resolveDeviceProfile(first);
  const third = resolveDeviceProfile(second);

  assert.deepEqual(first.safeAreaInsets, { top: 59, bottom: 34, left: 0, right: 0 });
  assert.equal(first.systemInfo.statusBarHeight, 59);
  assert.deepEqual(second.safeAreaInsets, first.safeAreaInsets);
  assert.equal(second.systemInfo.statusBarHeight, first.systemInfo.statusBarHeight);
  assert.equal(second.deviceScaleFactor, first.deviceScaleFactor);
  assert.deepEqual(second.viewport, first.viewport);
  assert.deepEqual(third, second);

  const derived = resolveDeviceProfile({ preset: 'iphone-15-pro', viewport: { height: 800 } });
  assert.deepEqual(derived.safeAreaInsets, { top: 59, bottom: 34, left: 0, right: 0 });
  assert.equal(derived.systemInfo.statusBarHeight, 59);
  assert.equal(derived.viewport.height, 800);
});

test('v144-P0-S7.4: hybrid ** globstar matches multi-segment paths and analyzeArtifactRisk catches uni.<api>', async () => {
  assert.equal(matchOfficialRoutePattern('/pages/pay/checkout', ['/pages/pay/*']), '/pages/pay/*');
  assert.equal(matchOfficialRoutePattern('/pages/pay/a/b', ['/pages/pay/*']), null);
  assert.equal(matchOfficialRoutePattern('/subpkg/pay/detail/index', ['/subpkg/pay/**']), '/subpkg/pay/**');
  assert.equal(matchOfficialRoutePattern('/subpkg/pay', ['/subpkg/pay/**']), '/subpkg/pay/**');
  assert.equal(matchOfficialRoutePattern('/subpkg/payment/index', ['/subpkg/pay/**']), null);

  await withTmpDir('mp-v144-uni-', async (tmp) => {
    const appDir = path.join(tmp, 'uni-app');
    await writeFiles(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/pay/index'] }),
      'app.js': 'App({});\n',
      'pages/pay/index.json': JSON.stringify({}),
      'pages/pay/index.wxml': '<view><button bindtap="pay">PAY</button></view>',
      'pages/pay/index.js': 'Page({ pay() { uni.requestPayment({ timeStamp: "1" }); } });'
    });

    const topRisk = await analyzeArtifactRisk(appDir);
    const routeRisk = await analyzeArtifactRiskByRoute(appDir);

    assert.equal(topRisk.requiresOfficialVerify, true);
    assert.ok(topRisk.nativeApisFound.some((a) => a.api === 'requestPayment'));
    assert.ok(routeRisk.routes['/pages/pay/index']?.strictNativeReasons.some((r) => r.includes('requestPayment')));
  });
});

test('v144-P0-S6.4: MCP warm pool deduplicates concurrent cold browser-visual launches without leaking processes', async () => {
  await withTmpDir('mp-v144-warm-', async (tmp) => {
    const appDir = path.join(tmp, 'app');
    await writeFiles(appDir, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});\n',
      'pages/index/index.json': JSON.stringify({}),
      'pages/index/index.wxml': '<view class="box">CONCURRENT_OK</view>',
      'pages/index/index.wxss': '.box { color: #0f172a; font-size: 16px; }',
      'pages/index/index.js': 'Page({});'
    });

    const toolset = createMcpToolset({ maxSessions: 8, warmPoolMaxSize: 4 });
    try {
      const results = await Promise.all(
        Array.from({ length: 4 }, () =>
          toolset
            .callTool('mp_launch', {
              artifact: appDir,
              provider: 'browser-visual',
              route: '/pages/index/index',
              skipInitialSnapshot: true
            })
            .then(parseToolJson)
        )
      );

      const coldMisses = results.filter((r) => r.warmPoolHit === false).length;
      const warmHits = results.filter((r) => r.warmPoolHit === true).length;
      const stats = toolset.getStats();

      assert.equal(coldMisses, 1, `expected exactly 1 cold launch, got ${coldMisses}`);
      assert.equal(warmHits, 3, `expected 3 warm pool hits from single-flight, got ${warmHits}`);
      assert.equal(stats.warmProviders, 1);
      assert.equal(stats.activeSessions, 4);
    } finally {
      await toolset.closeAll();
    }

    const postStats = toolset.getStats();
    assert.equal(postStats.activeSessions, 0);
    assert.equal(postStats.warmProviders, 0);
  });
});

test('v144-P0-S7.3: handoff merge rejects forgery/self-merge, blocks partial official coverage, preserves uxAudit & deduplicates repeat CSV', async () => {
  await withTmpDir('mp-v144-handoff-', async (tmp) => {
    const appDir = path.join(tmp, 'app');
    const runsDir = path.join(tmp, 'runs');
    await writeFiles(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index', 'pages/cam/index'] }),
      'app.js': 'App({});\n',
      'pages/index/index.json': JSON.stringify({}),
      'pages/index/index.wxml': '<view style="color:#0f172a;background:#fff;font-size:16px;">HOME_OK</view>',
      'pages/index/index.js': 'Page({});',
      'pages/cam/index.json': JSON.stringify({}),
      'pages/cam/index.wxml': '<view><camera /></view>',
      'pages/cam/index.js': 'Page({});'
    });

    const contract = {
      schemaVersion: 2,
      name: 'v144-handoff',
      requirements: ['AC-1'],
      cases: [{ id: 'TC-HOME', ac: 'AC-1', route: '/pages/index/index', steps: [{ op: 'text', expected: 'HOME_OK' }] }]
    };

    const bvProvider = createBrowserVisualProvider();
    let bvRun;
    try {
      bvRun = await runContract({
        artifact: appDir,
        outDir: runsDir,
        provider: bvProvider,
        contract,
        uxAudit: true,
        repeat: 2
      });
    } finally {
      await bvProvider.dispose();
    }

    const hlRun = await runContract({
      artifact: appDir,
      outDir: runsDir,
      provider: createHeadlessLogicProvider(),
      contract,
      repeat: 2
    });

    // 1. Forgery rejection: passing headless-logic run as officialRunDir MUST throw
    await assert.rejects(
      () => mergeHandoffRun({ headlessRunDir: bvRun.dir, officialRunDir: hlRun.dir, outDir: runsDir }),
      /HANDOFF_INVALID_OFFICIAL_RUN/
    );

    // 2. Partial official run (covers only /pages/index/index, leaving /pages/cam/index unverified)
    const partialOfficial = await runContract({
      artifact: appDir,
      outDir: runsDir,
      provider: makeMockOfficialProvider('HOME_OK', 'pages/index/index'),
      contract,
      repeat: 2
    });

    // Self-merge rejection
    await assert.rejects(
      () => mergeHandoffRun({ headlessRunDir: partialOfficial.dir, officialRunDir: partialOfficial.dir, outDir: runsDir }),
      /HANDOFF_SELF_MERGE_REJECTED/
    );

    const partialMerged = await mergeHandoffRun({
      headlessRunDir: bvRun.dir,
      officialRunDir: partialOfficial.dir,
      outDir: runsDir
    });
    assert.notEqual(partialMerged.releasePolicy.policyVerdict, 'RELEASE_GATE_PASS_HYBRID');
    assert.equal(partialMerged.releasePolicy.ok, false);
    assert.ok(partialMerged.manifest.handoff.summary.requiredCount > 0);

    // Risk-routing gate must also reject partial hybrid run
    const strictGate = await evaluateGate(partialMerged.dir, { enforceRiskRouting: true });
    assert.equal(strictGate.ok, false);
    assert.ok(strictGate.reasons.some((r) => r.startsWith('RISK_ROUTING_REQUIRES_OFFICIAL_VERIFY')));

    // UX audit summary preserved from browser-visual run
    assert.equal(partialMerged.manifest.uxSummary.auditedCases, 2);
    assert.equal(typeof partialMerged.manifest.uxSummary.avgScore, 'number');

    // CSV has exact non-duplicated rows (1 case * 1 assertion * repeat 2 = 2 data rows)
    const csvLines = (await fs.readFile(path.join(partialMerged.dir, 'assertions.csv'), 'utf8'))
      .trim()
      .split(/\r?\n/);
    assert.equal(csvLines.length - 1, 2);
  });
});

test('v144-P0-S8.3: gate, shard merge & policy gate reject repeat=0, asset path traversal, missing uxAudit & unbound diffReport', async () => {
  await withTmpDir('mp-v144-gate-', async (tmp) => {
    const appDir = path.join(tmp, 'app');
    const runsDir = path.join(tmp, 'runs');
    await writeFiles(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index', 'pages/cam/index'] }),
      'app.js': 'App({});\n',
      'pages/index/index.json': JSON.stringify({}),
      'pages/index/index.wxml': '<view>OK</view>',
      'pages/index/index.js': 'Page({});',
      'pages/cam/index.json': JSON.stringify({}),
      'pages/cam/index.wxml': '<view><camera /></view>',
      'pages/cam/index.js': 'Page({});'
    });

    const contract = {
      schemaVersion: 2,
      name: 'v144-gate',
      requirements: ['AC-1'],
      cases: [{ id: 'TC-1', ac: 'AC-1', route: '/pages/index/index', steps: [{ op: 'text', expected: 'OK' }] }]
    };

    const baseRun = await runContract({
      artifact: appDir,
      outDir: runsDir,
      provider: createHeadlessLogicProvider(),
      contract
    });

    // Vector A: Self-sealed repeat=0 with results=[]
    const dirA = path.join(tmp, 'vecA');
    await fs.cp(baseRun.dir, dirA, { recursive: true });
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
    const gateA = await evaluateGate(dirA);
    assert.equal(gateA.ok, false);
    assert.ok(gateA.reasons.includes('INVALID_REPEAT:0'));

    // Vector B: Self-sealed evidence-index.json path traversal (../outside.txt)
    await fs.writeFile(path.join(tmp, 'outside.txt'), 'SECRET_OUTSIDE', 'utf8');
    const dirB = path.join(tmp, 'vecB');
    await fs.cp(baseRun.dir, dirB, { recursive: true });
    const idxB = [{ type: 'trace', path: '../outside.txt', sha256: sha256('SECRET_OUTSIDE') }];
    await fs.writeFile(path.join(dirB, 'evidence-index.json'), stableJson(idxB), 'utf8');
    const sealB = JSON.parse(await fs.readFile(path.join(dirB, 'seal.json'), 'utf8'));
    sealB['evidence-index.json'] = sha256(stableJson(idxB));
    await fs.writeFile(path.join(dirB, 'seal.json'), stableJson(sealB), 'utf8');
    const gateB = await evaluateGate(dirB);
    assert.equal(gateB.ok, false);
    assert.ok(gateB.reasons.some((r) => r.startsWith('ASSET_PATH_TRAVERSAL:')));

    // Shard merge must also reject path traversal in evidence-index.json
    await assert.rejects(
      () => mergeShardRuns({ shardDirs: [dirB], outDir: runsDir }),
      /SHARD_ASSET_PATH_TRAVERSAL/
    );

    // Vector C: failOnPerfWarnings requires uxAudit to have executed
    const gateC = await evaluateGate(baseRun.dir, { failOnPerfWarnings: true });
    assert.equal(gateC.ok, false);
    assert.ok(gateC.reasons.includes('UX_AUDIT_REQUIRED_FOR_THRESHOLD:failOnPerfWarnings'));

    // Vector D: Policy gate rejects unbound diffReport (wrong artifactSha256) and accepts bound diffReport
    const fakeDiffPath = path.join(tmp, 'fake-diff.json');
    await fs.writeFile(
      fakeDiffPath,
      stableJson({
        status: 'MATCH',
        left: { artifactSha256: 'deadbeef_other_artifact', evidenceLevel: 'HEADLESS_LOGIC' },
        right: { artifactSha256: 'deadbeef_other_artifact', evidenceLevel: 'OFFICIAL_SIMULATOR' }
      }),
      'utf8'
    );
    const polBlocked = await evaluatePolicyGate({ runDir: baseRun.dir, mode: 'release', diffReportPath: fakeDiffPath });
    assert.equal(polBlocked.ok, false);
    assert.equal(polBlocked.policyVerdict, 'RELEASE_GATE_BLOCKED_UNBOUND_OFFICIAL_DIFF');
    assert.ok(polBlocked.reasons.includes('POLICY_DIFF_REPORT_ARTIFACT_MISMATCH'));

    // Genuine official diff for the same artifact succeeds
    const officialRun = await runContract({
      artifact: appDir,
      outDir: runsDir,
      provider: makeMockOfficialProvider('OK'),
      contract
    });
    const realDiff = await computeStructuredDiff(baseRun.dir, officialRun.dir);
    assert.equal(realDiff.left.artifactSha256, baseRun.manifest.artifactBefore.sha256);
    assert.equal(realDiff.right.artifactSha256, officialRun.manifest.artifactBefore.sha256);
    const realDiffPath = path.join(tmp, 'real-diff.json');
    await fs.writeFile(realDiffPath, stableJson(realDiff), 'utf8');
    const polAllowed = await evaluatePolicyGate({ runDir: baseRun.dir, mode: 'release', diffReportPath: realDiffPath });
    assert.equal(polAllowed.ok, true);
    assert.equal(polAllowed.policyVerdict, 'RELEASE_GATE_PASS_WITH_OFFICIAL_DIFF');
  });
});

test('v144-P0-S9.3: cross-surface secret redaction protects contract.json, MCP snapshots/rawWxml & mutes host console stdout', async () => {
  await withTmpDir('mp-v144-redact-', async (tmp) => {
    const appDir = path.join(tmp, 'app');
    const runsDir = path.join(tmp, 'runs');
    const S_CONTRACT = 'sec_contract_v144_9911';
    const S_QUERY = 'sec_query_v144_8822';
    const S_CONSOLE = 'sec_console_v144_7733';

    await writeFiles(appDir, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});\n',
      'pages/index/index.json': JSON.stringify({}),
      'pages/index/index.wxml': '<view><input id="pwd" value="{{token}}" /><text>READY</text></view>',
      'pages/index/index.js': `Page({
        data: { token: '' },
        onLoad(opts) {
          const t = opts.token || wx.getStorageSync('token') || '';
          this.setData({ token: t });
          console.log('BOOT_LOG token=' + '${S_CONSOLE}');
          console.warn('WARN_LOG token=' + '${S_CONSOLE}');
        }
      });`
    });

    // 1. Sealed contract.json in runContract is redacted AND still passes evaluateGate()
    const run = await runContract({
      artifact: appDir,
      outDir: runsDir,
      provider: createHeadlessLogicProvider(),
      contract: {
        schemaVersion: 2,
        name: 'v144-redact',
        requirements: ['AC-1'],
        cases: [
          {
            id: 'TC-1',
            ac: 'AC-1',
            route: `/pages/index/index?token=${S_CONTRACT}`,
            storage: { token: S_CONTRACT },
            steps: [{ op: 'text', expected: 'READY' }]
          }
        ]
      }
    });
    const contractJsonTxt = await fs.readFile(path.join(run.dir, 'contract.json'), 'utf8');
    assert.equal(contractJsonTxt.includes(S_CONTRACT), false, 'contract.json must not contain plaintext secret');
    const gate = await evaluateGate(run.dir);
    assert.equal(gate.ok, true, `gate must still pass after contract.json redaction: ${JSON.stringify(gate.reasons)}`);

    // 2. Programmatic runner also redacts sealed contract.json and passes gate
    const progRun = await runProgrammaticTests({
      artifact: appDir,
      outDir: runsDir,
      provider: createHeadlessLogicProvider(),
      defineSuite(t, exp) {
        t('redacted prog test', { id: 'TC-PROG', route: `/pages/index/index?token=${S_CONTRACT}`, storage: { token: S_CONTRACT } }, async ({ page }) => {
          await exp(page).toHaveText('READY');
        });
      }
    });
    const progContractTxt = await fs.readFile(path.join(progRun.dir, 'contract.json'), 'utf8');
    assert.equal(progContractTxt.includes(S_CONTRACT), false);
    assert.equal((await evaluateGate(progRun.dir)).ok, true);

    // 3. MCP launch/snapshot/inspect_state redact route query secret & mute host console passthrough while preserving consoleLogs & diagnostics
    const origLog = console.log;
    const origWarn = console.warn;
    const capturedHost = [];
    console.log = (...args) => capturedHost.push(args.map(String).join(' '));
    console.warn = (...args) => capturedHost.push(args.map(String).join(' '));
    const toolset = createMcpToolset();
    try {
      const launched = parseToolJson(
        await toolset.callTool('mp_launch', {
          artifact: appDir,
          provider: 'headless-logic',
          route: `/pages/index/index?token=${S_QUERY}`
        })
      );
      assert.equal(JSON.stringify(launched.query || {}).includes(S_QUERY), false);
      assert.equal(String(launched.snapshot || '').includes(S_QUERY), false);
      assert.ok(launched.consoleLogs.some((c) => String(c.text || '').includes('BOOT_LOG')), 'consoleLogs should still capture mini-program logs');
      assert.equal(JSON.stringify(launched.consoleLogs).includes(S_CONSOLE), false, 'consoleLogs must redact inline token=');

      const snap = parseToolJson(
        await toolset.callTool('mp_snapshot', {
          sessionId: launched.sessionId,
          includeRawWxml: true
        })
      );
      assert.equal(JSON.stringify(snap.query || {}).includes(S_QUERY), false);
      assert.equal(String(snap.snapshot || '').includes(S_QUERY), false);
      assert.equal(String(snap.rawWxml || '').includes(S_QUERY), false);

      const state = parseToolJson(
        await toolset.callTool('mp_inspect_state', {
          sessionId: launched.sessionId,
          includeRawWxml: true
        })
      );
      assert.equal(JSON.stringify(state.pageData || {}).includes(S_QUERY), false);
      assert.equal(String(state.rawWxml || '').includes(S_QUERY), false);
      assert.ok(state.diagnostics.some((d) => String(d.args?.join(' ') || '').includes('WARN_LOG')), 'diagnostics should still capture warn entries');

      assert.equal(capturedHost.join('\n').includes(S_CONSOLE), false, 'host console stdout/stderr must not receive raw mini-program secrets');
      assert.equal(capturedHost.join('\n').includes(S_QUERY), false, 'host console stdout/stderr must not receive route query secrets');
      assert.ok(capturedHost.join('\n').includes('BOOT_LOG token=[REDACTED]'), 'host console should preserve redacted log context for debugging');
    } finally {
      console.log = origLog;
      console.warn = origWarn;
      await toolset.closeAll();
    }
  });
});
