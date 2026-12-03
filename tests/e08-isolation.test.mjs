import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runContract } from '../src/core/runner.mjs';
import { evaluateGate } from '../src/core/gate.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';

const TARO_ARTIFACT = path.resolve('fixtures/taro-app/dist/weapp');

function makeWorkerContract(workerLabel, compactSeed, expectedViewMode, title) {
  return {
    schemaVersion: 2,
    requirements: ['ISO-01'],
    cases: [
      {
        id: `TC-ISO-${workerLabel}`,
        ac: 'ISO-01',
        route: '/pages/index/index',
        storage: { pref_compact: compactSeed },
        mocks: {
          request: [
            {
              urlRegex: 'tab=all&page=1',
              response: {
                code: 0,
                hasMore: false,
                items: [
                  { id: `WO-${workerLabel}`, title, status: 'pending', owner: `负责人${workerLabel}`, priority: 'high' }
                ]
              }
            }
          ]
        },
        steps: [
          { op: 'waitText', expected: title },
          { op: 'text', expected: title },
          { op: 'text', expected: expectedViewMode },
          { op: 'storageAssert', key: 'pref_compact', expected: compactSeed }
        ]
      }
    ]
  };
}

test('E08/M3: 2 concurrent workers with distinct storage & mocks have zero cross-contamination', async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-e08-iso-'));
  const contractA = makeWorkerContract('A', true, '精简视图', '工作区A专属工单');
  const contractB = makeWorkerContract('B', false, '标准视图', '工作区B专属工单');

  try {
    const [runA, runB] = await Promise.all([
      runContract({
        artifact: TARO_ARTIFACT,
        contract: contractA,
        outDir,
        provider: createHeadlessLogicProvider()
      }),
      runContract({
        artifact: TARO_ARTIFACT,
        contract: contractB,
        outDir,
        provider: createHeadlessLogicProvider()
      })
    ]);

    assert.notEqual(runA.runId, runB.runId);
    const [gateA, gateB] = await Promise.all([evaluateGate(runA.dir), evaluateGate(runB.dir)]);
    assert.equal(gateA.ok, true, JSON.stringify(gateA.reasons));
    assert.equal(gateB.ok, true, JSON.stringify(gateB.reasons));
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});
