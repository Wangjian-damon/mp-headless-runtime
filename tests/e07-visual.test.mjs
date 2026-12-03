import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { runContract } from '../src/core/runner.mjs';
import { evaluateGate } from '../src/core/gate.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';

const TARO_ARTIFACT = path.resolve('fixtures/taro-app/dist/weapp');
const VISUAL_CONTRACT_PATH = path.resolve('fixtures/contracts/taro-visual.json');

test('E07/M2: headless-logic marks visual assertions UNSUPPORTED and never silently passes', async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-vis-unsup-'));
  const contract = JSON.parse(await fs.readFile(VISUAL_CONTRACT_PATH, 'utf8'));
  try {
    const { dir } = await runContract({
      artifact: TARO_ARTIFACT,
      contract,
      outDir,
      provider: createHeadlessLogicProvider()
    });
    const gate = await evaluateGate(dir);
    assert.equal(gate.ok, false);
    assert.equal(gate.layerVerdict, 'FAIL');
    assert.ok(gate.reasons.some((r) => r.includes('ASSERTION_UNSUPPORTED')));
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('E07/M2: browser-visual renders direct weapp WXML+WXSS(rpx->px), captures real PNGs, and detects intentional overflow defect', async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-vis-ok-'));
  const contract = JSON.parse(await fs.readFile(VISUAL_CONTRACT_PATH, 'utf8'));
  try {
    // 1. Clean visual run
    const cleanRun = await runContract({
      artifact: TARO_ARTIFACT,
      contract,
      outDir,
      provider: createBrowserVisualProvider()
    });
    const cleanGate = await evaluateGate(cleanRun.dir);
    assert.equal(cleanGate.ok, true, `Expected clean visual pass, got: ${JSON.stringify(cleanGate.reasons)}`);
    assert.equal(cleanGate.layerVerdict, 'PASS_BROWSER_VISUAL');
    assert.equal(cleanGate.evidenceLevel, 'BROWSER_VISUAL');

    const indexShot = path.join(cleanRun.dir, 'screenshots', 'TC-VIS01-INDEX-LAYOUT-iter1-step1.png');
    const stat = await fs.stat(indexShot);
    assert.ok(stat.size > 5000, `Expected real PNG > 5KB, got ${stat.size}`);

    // 2. Intentional layout defect counterexample: card width overflows 375px viewport
    const defectContract = structuredClone(contract);
    defectContract.cases[0].injectVisualCss = '.item-card { width: 520px !important; }';
    const defectRun = await runContract({
      artifact: TARO_ARTIFACT,
      contract: defectContract,
      outDir,
      provider: createBrowserVisualProvider()
    });
    const defectGate = await evaluateGate(defectRun.dir);
    assert.equal(defectGate.ok, false);
    assert.equal(defectGate.layerVerdict, 'FAIL');
    assert.ok(
      defectGate.reasons.some((r) => r.includes('ASSERTION_FAILED:TC-VIS01-INDEX-LAYOUT:1:2:layoutAssert')),
      `Expected overflow defect detection, got: ${JSON.stringify(defectGate.reasons)}`
    );
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});
