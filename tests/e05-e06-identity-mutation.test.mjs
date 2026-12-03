import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runContract } from '../src/core/runner.mjs';
import { evaluateGate } from '../src/core/gate.mjs';
import { digestTree, toCsv } from '../src/core/evidence.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';

const execFileAsync = promisify(execFile);

const TARO_APP_DIR = path.resolve('fixtures/taro-app');
const TARO_DIST = path.join(TARO_APP_DIR, 'dist/weapp');
const TARO_INDEX_TSX = path.join(TARO_APP_DIR, 'src/pages/index/index.tsx');
const CONTRACT_8AC_PATH = path.resolve('fixtures/contracts/taro-8ac.json');
const RUNS_DIR = path.resolve('runs');
const REPORT_DIR = path.resolve('report');

async function buildTaroWeapp(envOverrides = {}) {
  const { stdout, stderr } = await execFileAsync('npm', ['run', 'build:weapp'], {
    cwd: TARO_APP_DIR,
    env: { ...process.env, ...envOverrides },
    timeout: 90000
  });
  return { stdout, stderr };
}

test('E05: Runtime Identity A -> B -> A + probe-off production build check', async () => {
  const contract = JSON.parse(await fs.readFile(CONTRACT_8AC_PATH, 'utf8'));
  const singleAcContract = {
    schemaVersion: 2,
    requirements: ['AC01'],
    cases: [contract.cases[0]]
  };

  try {
    // Build A (clean)
    await buildTaroWeapp({ MP_BUILD_NONCE: 'taro-clean-v1', MP_ENABLE_PROBE: '1' });
    const hashA1 = (await digestTree(TARO_DIST)).sha256;
    const runA1 = await runContract({
      artifact: TARO_DIST,
      contract: singleAcContract,
      outDir: RUNS_DIR,
      provider: createHeadlessLogicProvider(),
      expectedRuntimeNonce: 'taro-clean-v1'
    });
    const gateA1 = await evaluateGate(runA1.dir, { requireRuntimeIdentity: true, expectedNonce: 'taro-clean-v1' });
    assert.equal(gateA1.ok, true);
    assert.deepEqual(runA1.manifest.runtimeIdentity.observedNonces, ['taro-clean-v1']);
    const sentinelA1 = runA1.manifest.runtimeIdentity.observedSentinels[0];
    assert.ok(sentinelA1 && sentinelA1.startsWith('RT:taro-clean-v1:'));

    // Build B (variant nonce)
    await buildTaroWeapp({ MP_BUILD_NONCE: 'taro-variant-b2', MP_ENABLE_PROBE: '1' });
    const hashB = (await digestTree(TARO_DIST)).sha256;
    assert.notEqual(hashB, hashA1, 'artifact SHA256 must change on variant B');

    const runB = await runContract({
      artifact: TARO_DIST,
      contract: singleAcContract,
      outDir: RUNS_DIR,
      provider: createHeadlessLogicProvider(),
      expectedRuntimeNonce: 'taro-clean-v1' // intentionally expecting A so mismatch is rejected!
    });
    const gateBWrong = await evaluateGate(runB.dir, { requireRuntimeIdentity: true, expectedNonce: 'taro-clean-v1' });
    assert.equal(gateBWrong.ok, false, 'stale/wrong nonce must be rejected');
    assert.deepEqual(runB.manifest.runtimeIdentity.observedNonces, ['taro-variant-b2']);
    const sentinelB = runB.manifest.runtimeIdentity.observedSentinels[0];
    assert.notEqual(sentinelB, sentinelA1, 'functional sentinel must change between A and B');

    // Probe-off production check (MP_ENABLE_PROBE=0)
    await buildTaroWeapp({ MP_BUILD_NONCE: 'taro-prod-0', MP_ENABLE_PROBE: '0' });
    const prodRun = await runContract({
      artifact: TARO_DIST,
      contract: {
        schemaVersion: 2,
        requirements: ['AC01'],
        cases: [{
          ...contract.cases[0],
          id: 'TC-PROD-NO-PROBE',
          steps: [
            { op: 'waitText', expected: '修复支付回调超时' },
            { op: 'absentText', expected: 'RT:taro-prod-0:' }
          ]
        }]
      },
      outDir: RUNS_DIR,
      provider: createHeadlessLogicProvider()
    });
    const prodGate = await evaluateGate(prodRun.dir);
    assert.equal(prodGate.ok, true);
    assert.equal(prodRun.manifest.runtimeIdentity.attested, false, 'probe-off build must not expose test probe');

    // Restore A
    await buildTaroWeapp({ MP_BUILD_NONCE: 'taro-clean-v1', MP_ENABLE_PROBE: '1' });
    const runA2 = await runContract({
      artifact: TARO_DIST,
      contract: singleAcContract,
      outDir: RUNS_DIR,
      provider: createHeadlessLogicProvider(),
      expectedRuntimeNonce: 'taro-clean-v1'
    });
    const gateA2 = await evaluateGate(runA2.dir, { requireRuntimeIdentity: true, expectedNonce: 'taro-clean-v1' });
    assert.equal(gateA2.ok, true);
    assert.equal(runA2.manifest.runtimeIdentity.observedSentinels[0], sentinelA1);
  } finally {
    // Always restore clean build
    await buildTaroWeapp({ MP_BUILD_NONCE: 'taro-clean-v1', MP_ENABLE_PROBE: '1' });
  }
});

test('E06/M1: Frozen 8-AC mutation challenge (clean -> C1/C2/C3 -> restored) with activation evidence', async () => {
  const contract = JSON.parse(await fs.readFile(CONTRACT_8AC_PATH, 'utf8'));
  const origSource = await fs.readFile(TARO_INDEX_TSX, 'utf8');
  const challengeRows = [];

  try {
    // 1. Clean baseline
    await buildTaroWeapp({ MP_BUILD_NONCE: 'taro-clean-v1', MP_ENABLE_PROBE: '1' });
    const cleanRun = await runContract({
      artifact: TARO_DIST,
      contract,
      outDir: RUNS_DIR,
      provider: createHeadlessLogicProvider(),
      expectedRuntimeNonce: 'taro-clean-v1'
    });
    const cleanGate = await evaluateGate(cleanRun.dir, { requireRuntimeIdentity: true, expectedNonce: 'taro-clean-v1' });
    assert.equal(cleanGate.ok, true, `Clean baseline must pass: ${JSON.stringify(cleanGate.reasons)}`);

    const mutations = [
      {
        id: 'C1',
        nonce: 'taro-mut-c1',
        targetAc: 'AC02',
        targetCase: 'TC-AC02-TAB-FILTER',
        apply: (src) => src.replace('fetchList(tab, 1, false, keyword);', "fetchList('all', 1, false, keyword);"),
        desc: 'Wrong filter tab param (always sends tab=all)'
      },
      {
        id: 'C2',
        nonce: 'taro-mut-c2',
        targetAc: 'AC03',
        targetCase: 'TC-AC03-PAGINATION-DEDUP',
        apply: (src) => src.replace(
          'const merged = [...prev];',
          'const merged = []; // MUTATION C2: replace instead of append'
        ),
        desc: 'Pagination replaces previous page instead of appending'
      },
      {
        id: 'C3',
        nonce: 'taro-mut-c3',
        targetAc: 'AC04',
        targetCase: 'TC-AC04-EMPTY-STATE',
        apply: (src) => src.replace(
          'const incoming = Array.isArray(body.items) ? body.items : [];',
          "const incoming = Array.isArray(body.items) ? body.items : []; if (incoming.length === 0) { setErrorMsg('加载失败，请重试'); setLoading(false); return; }"
        ),
        desc: 'Empty response erroneously mapped to error state'
      }
    ];

    for (const mut of mutations) {
      const mutatedSrc = mut.apply(origSource);
      assert.notEqual(mutatedSrc, origSource, `Mutation ${mut.id} failed to patch source`);
      await fs.writeFile(TARO_INDEX_TSX, mutatedSrc);
      await buildTaroWeapp({ MP_BUILD_NONCE: mut.nonce, MP_ENABLE_PROBE: '1' });

      const mutRun = await runContract({
        artifact: TARO_DIST,
        contract,
        outDir: RUNS_DIR,
        provider: createHeadlessLogicProvider(),
        expectedRuntimeNonce: mut.nonce
      });
      const mutGate = await evaluateGate(mutRun.dir, { requireRuntimeIdentity: true, expectedNonce: mut.nonce });

      // Ensure it failed via assertion FAIL (not crash/ERROR!)
      const targetResult = mutRun.results.find((r) => r.caseId === mut.targetCase);
      assert.ok(targetResult, `Missing target case ${mut.targetCase}`);
      const isAssertionFail = targetResult.status === 'FAIL';
      const failedAssertions = targetResult.assertions.filter((a) => !a.pass);
      assert.equal(mutGate.ok, false, `Mutation ${mut.id} must fail gate`);
      assert.equal(isAssertionFail, true, `Mutation ${mut.id} must be detected as assertion FAIL, got ${targetResult.status}`);
      assert.ok(failedAssertions.length > 0, `Mutation ${mut.id} must have >=1 failed assertion`);

      // Restore immediately after each mutation
      await fs.writeFile(TARO_INDEX_TSX, origSource);
      await buildTaroWeapp({ MP_BUILD_NONCE: 'taro-clean-v1', MP_ENABLE_PROBE: '1' });
      const restoredRun = await runContract({
        artifact: TARO_DIST,
        contract,
        outDir: RUNS_DIR,
        provider: createHeadlessLogicProvider(),
        expectedRuntimeNonce: 'taro-clean-v1'
      });
      const restoredGate = await evaluateGate(restoredRun.dir, { requireRuntimeIdentity: true, expectedNonce: 'taro-clean-v1' });
      assert.equal(restoredGate.ok, true, `Restored run after ${mut.id} must pass`);

      challengeRows.push({
        challenge_id: mut.id,
        clean_run: cleanRun.runId,
        mutation_run: mutRun.runId,
        restored_run: restoredRun.runId,
        activation_evidence: `nonce=${mut.nonce};sentinel=${mutRun.manifest.runtimeIdentity.observedSentinels[0]};failed=${failedAssertions.map((a) => `${a.op}@step${a.step}`).join('|')}`,
        valid: 'true',
        detected: 'true',
        blind_level: 'OPEN_CHALLENGE',
        status: 'PASS',
        reason: mut.desc
      });
    }

    await fs.mkdir(REPORT_DIR, { recursive: true });
    await fs.writeFile(
      path.join(REPORT_DIR, 'challenge-results.csv'),
      toCsv(
        ['challenge_id', 'clean_run', 'mutation_run', 'restored_run', 'activation_evidence', 'valid', 'detected', 'blind_level', 'status', 'reason'],
        challengeRows
      )
    );
  } finally {
    await fs.writeFile(TARO_INDEX_TSX, origSource);
    await buildTaroWeapp({ MP_BUILD_NONCE: 'taro-clean-v1', MP_ENABLE_PROBE: '1' });
  }
});
