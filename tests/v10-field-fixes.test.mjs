import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { evaluateGate } from '../src/core/gate.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve('src/cli.mjs');

async function runCliRaw(args) {
  try {
    const { stdout, stderr } = await execFileAsync(process.execPath, [CLI_PATH, ...args], {
      timeout: 30000
    });
    return { code: 0, stdout, stderr };
  } catch (err) {
    return {
      code: typeof err.code === 'number' ? err.code : 1,
      stdout: err.stdout || '',
      stderr: err.stderr || ''
    };
  }
}

test('v0.10 P0-1 + P1-4 + P1-5: unhandled Promise rejection writes complete sealed ERROR evidence, stdout stays pure JSON, Error diagnostics serialized cleanly', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v10-repro-unhandled-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v10-runs-'));
  const contractPath = path.join(proj, 'contract.json');

  try {
    await fs.mkdir(path.join(proj, 'pages/index'), { recursive: true });
    await fs.writeFile(
      path.join(proj, 'project.config.json'),
      JSON.stringify({ appid: 'repro000000000000', projectname: 'repro', miniprogramRoot: '.', compileType: 'miniprogram' })
    );
    await fs.writeFile(path.join(proj, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }));
    await fs.writeFile(path.join(proj, 'app.js'), `App({ onLaunch() { console.log('app launch noisy log'); } });`);
    await fs.writeFile(path.join(proj, 'pages/index/index.json'), '{}');
    await fs.writeFile(path.join(proj, 'pages/index/index.wxml'), '<view class="root"><text>{{title}}</text></view>');
    await fs.writeFile(
      path.join(proj, 'pages/index/index.js'),
      `Page({
        data: { title: 'repro' },
        onLoad() {
          console.log('business log line 1');
          console.error(new Error('business error object'));
          Promise.reject(new Error('business async failure'));
        }
      });`
    );
    await fs.writeFile(
      contractPath,
      JSON.stringify({
        schemaVersion: 2,
        name: 'repro',
        requirements: ['AC01'],
        cases: [
          {
            id: 'TC-01',
            ac: 'AC01',
            route: '/pages/index/index',
            steps: [{ op: 'routeAssert', expectedRoute: '/pages/index/index' }]
          }
        ]
      })
    );

    // 1. P1-4: inspect stdout MUST be pure valid JSON even with noisy app/page console.log and unhandled rejection
    const insp = await runCliRaw(['inspect', '--artifact', proj]);
    assert.equal(insp.code, 0, insp.stderr);
    const inspJson = JSON.parse(insp.stdout); // must parse cleanly without stripping prefix!
    assert.equal(inspJson.inspectedRoute, '/pages/index/index');
    assert.ok(insp.stderr.includes('app launch noisy log'));

    // 2. P0-1: run under default Node rejection policy (NO NODE_OPTIONS=--unhandled-rejections=warn)
    const runRes = await runCliRaw([
      'run',
      '--artifact', proj,
      '--contract', contractPath,
      '--provider', 'headless-logic',
      '--out', runsDir
    ]);
    assert.equal(runRes.code, 1, 'Case with unhandled Promise rejection must honestly fail gate with exit 1');
    const parsedOut = JSON.parse(runRes.stdout); // P1-4: pure JSON on stdout!
    assert.equal(parsedOut.ok, false);
    assert.ok(parsedOut.dir, 'run dir must exist');

    // Verify evidence directory is NOT empty and contains complete sealed artifacts
    for (const file of ['manifest.json', 'results.json', 'events.jsonl', 'assertions.csv', 'seal.json', 'report.html', 'gate.json']) {
      const st = await fs.stat(path.join(parsedOut.dir, file));
      assert.ok(st.size > 0, `${file} must be non-empty`);
    }

    const results = JSON.parse(await fs.readFile(path.join(parsedOut.dir, 'results.json'), 'utf8'));
    assert.equal(results[0].status, 'ERROR');
    assert.ok(results[0].errorMessage.includes('business async failure'));
    assert.ok(results[0].unhandledRejections.length >= 1);

    // 3. P1-5: Error inside diagnostics must serialize message & stack (NOT `{}`)
    const errDiag = results[0].diagnostics.find((d) => d.level === 'error');
    assert.ok(errDiag, 'should record console.error diagnostic');
    assert.equal(errDiag.args[0].__type, 'Error');
    assert.equal(errDiag.args[0].message, 'business error object');
    assert.ok(typeof errDiag.args[0].stack === 'string' && errDiag.args[0].stack.includes('business error object'));

    // Gate re-check confirms seal is intact (not INVALID_OR_MISSING_EVIDENCE) and fails specifically due to CASE_NOT_PASS:ERROR
    const recheck = await evaluateGate(parsedOut.dir);
    assert.equal(recheck.ok, false);
    assert.ok(recheck.reasons.some((r) => r.includes('CASE_NOT_PASS:TC-01:1:ERROR')));
    assert.ok(!recheck.reasons.some((r) => r.includes('HASH_MISMATCH') || r.includes('INVALID_OR_MISSING_EVIDENCE')));
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.10 P0-3: standard Taro layout works read-only via dist/weapp (no project.config.json) AND via project root (without miniprogramRoot)', async () => {
  const taroRepo = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v10-taro-layout-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v10-taro-runs-'));
  const weappDir = path.join(taroRepo, 'dist', 'weapp');
  const contractPath = path.join(runsDir, 'contract.json');

  try {
    // Standard Taro layout: project.config.json at repo root WITHOUT miniprogramRoot; dist/weapp has app.json ONLY
    await fs.mkdir(path.join(weappDir, 'pages/index'), { recursive: true });
    await fs.writeFile(
      path.join(taroRepo, 'project.config.json'),
      JSON.stringify({ appid: 'touristappid', projectname: 'taro-real-layout', compileType: 'miniprogram' })
    );
    await fs.writeFile(path.join(weappDir, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }));
    await fs.writeFile(path.join(weappDir, 'app.js'), 'App({});');
    await fs.writeFile(path.join(weappDir, 'pages/index/index.json'), '{}');
    await fs.writeFile(path.join(weappDir, 'pages/index/index.wxml'), '<view><text>标准Taro产物</text></view>');
    await fs.writeFile(path.join(weappDir, 'pages/index/index.js'), 'Page({});');

    await fs.writeFile(
      contractPath,
      JSON.stringify({
        schemaVersion: 2,
        name: 'taro-layout-test',
        requirements: ['AC01'],
        cases: [
          {
            id: 'TC-TARO-LAYOUT',
            ac: 'AC01',
            route: '/pages/index/index',
            steps: [{ op: 'text', expected: '标准Taro产物' }]
          }
        ]
      })
    );

    // A. Point --artifact directly at dist/weapp (NO project.config.json inside dist/weapp!)
    const inspDirect = await runCliRaw(['inspect', '--artifact', weappDir]);
    assert.equal(inspDirect.code, 0, inspDirect.stderr);
    const inspDirectJson = JSON.parse(inspDirect.stdout);
    assert.equal(inspDirectJson.synthesizedProjectConfig, true);
    assert.equal(inspDirectJson.inspectedRoute, '/pages/index/index');

    const runDirect = await runCliRaw([
      'run', '--artifact', weappDir, '--contract', contractPath, '--provider', 'browser-visual', '--out', runsDir
    ]);
    assert.equal(runDirect.code, 0, runDirect.stderr);
    const runDirectJson = JSON.parse(runDirect.stdout);
    assert.equal(runDirectJson.ok, true);

    // Ensure dist/weapp was NEVER mutated (still no project.config.json written into it!)
    await assert.rejects(() => fs.access(path.join(weappDir, 'project.config.json')));

    // B. Point --artifact at Taro repo root (project.config.json omits miniprogramRoot)
    const inspRoot = await runCliRaw(['inspect', '--artifact', taroRepo]);
    assert.equal(inspRoot.code, 0, inspRoot.stderr);
    const inspRootJson = JSON.parse(inspRoot.stdout);
    assert.equal(inspRootJson.miniprogramRoot, weappDir);

    const runRoot = await runCliRaw([
      'run', '--artifact', taroRepo, '--contract', contractPath, '--provider', 'headless-logic', '--out', runsDir
    ]);
    assert.equal(runRoot.code, 0, runRoot.stderr);
    const runRootJson = JSON.parse(runRoot.stdout);
    assert.equal(runRootJson.ok, true);
  } finally {
    await fs.rm(taroRepo, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.10 P0-2: doctor stdout is pure JSON and reflects honest official-ide probe status', async () => {
  const doc = await runCliRaw(['doctor']);
  assert.equal(doc.code, 0, doc.stderr);
  const parsed = JSON.parse(doc.stdout);
  const ide = parsed.providers['official-ide'];
  assert.equal(ide.nativeFidelity, Boolean(ide.probe.available));
  assert.equal(ide.status, ide.probe.available ? 'AVAILABLE' : 'OFFICIAL_IDE_BLOCKED');
});
