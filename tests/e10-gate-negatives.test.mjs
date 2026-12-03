import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runContract } from '../src/core/runner.mjs';
import { evaluateGate } from '../src/core/gate.mjs';
import { validateContract } from '../src/core/contract.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';

const TARO_ARTIFACT = path.resolve('fixtures/taro-app/dist/weapp');

const MINI_CONTRACT = {
  schemaVersion: 2,
  requirements: ['AC01'],
  cases: [
    {
      id: 'TC-GATE-01',
      ac: 'AC01',
      route: '/pages/index/index',
      mocks: {
        request: [
          {
            urlRegex: 'tab=all&page=1',
            response: {
              code: 0,
              hasMore: false,
              items: [
                { id: 'WO-1', title: '门禁校验工单', status: 'pending', owner: '测试员', priority: 'normal' }
              ]
            }
          }
        ]
      },
      steps: [
        { op: 'waitText', expected: '门禁校验工单' },
        { op: 'text', expected: '门禁校验工单' }
      ]
    }
  ]
};

test('E10: gate positive passes; tampered results, missing events, wrong runId, wrong nonce, unmapped AC all rejected', async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-e10-gate-'));
  try {
    // 1. Positive
    const run = await runContract({
      artifact: TARO_ARTIFACT,
      contract: MINI_CONTRACT,
      outDir,
      provider: createHeadlessLogicProvider()
    });
    const okGate = await evaluateGate(run.dir, { requireRuntimeIdentity: true, expectedNonce: 'taro-clean-v1' });
    assert.equal(okGate.ok, true);
    assert.equal(okGate.layerVerdict, 'PASS_HEADLESS_LOGIC');
    assert.equal(okGate.releaseVerdict, 'NOT_EVALUATED');

    // 2. Wrong runtime identity nonce
    const wrongNonceGate = await evaluateGate(run.dir, { requireRuntimeIdentity: true, expectedNonce: 'wrong-nonce-999' });
    assert.equal(wrongNonceGate.ok, false);
    assert.ok(wrongNonceGate.reasons.some((r) => r.startsWith('RUNTIME_IDENTITY_NONCE_MISMATCH')));

    // 3. Unmapped requirement rejected at contract validation
    assert.throws(() => validateContract({ ...MINI_CONTRACT, requirements: ['AC01', 'AC99'] }), /unmapped requirement/);

    // 4. Archived / renamed unmodified evidence directory STILL passes seal verification (P2-7)
    const archivedDir = path.join(outDir, 'archived-evidence');
    await fs.cp(run.dir, archivedDir, { recursive: true });
    const archivedGate = await evaluateGate(archivedDir);
    assert.equal(archivedGate.ok, true, JSON.stringify(archivedGate.reasons));
    assert.equal(archivedGate.summary.archivedDirectoryName, 'archived-evidence');
    // Strict dir name mode rejects mismatching directory name
    const strictNameGate = await evaluateGate(archivedDir, { strictDirName: true });
    assert.equal(strictNameGate.ok, false);
    assert.ok(strictNameGate.reasons.includes('RUN_ID_MISMATCH'));

    // 5. Tampered results.json detected by seal
    const tamperDir = path.join(outDir, `tamper-${run.runId}`);
    await fs.cp(run.dir, tamperDir, { recursive: true });
    await fs.appendFile(path.join(tamperDir, 'results.json'), ' ');
    const tamperGate = await evaluateGate(tamperDir);
    assert.equal(tamperGate.ok, false);
    assert.ok(tamperGate.reasons.includes('HASH_MISMATCH:results.json'));

    // 6. Missing events.jsonl detected
    const missingDir = path.join(outDir, `missing-${run.runId}`);
    await fs.cp(run.dir, missingDir, { recursive: true });
    await fs.unlink(path.join(missingDir, 'events.jsonl'));
    const missingGate = await evaluateGate(missingDir);
    assert.equal(missingGate.ok, false);
    assert.ok(missingGate.reasons.some((r) => r.startsWith('INVALID_OR_MISSING_EVIDENCE')));
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});
