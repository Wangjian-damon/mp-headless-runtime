import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { generateSignoffPack } from '../src/core/signoff.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'src/cli.mjs');

async function makeTempMiniapp(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v164-'));
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
  return dir;
}

function runCli(args) {
  const res = spawnSync(process.execPath, [CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      MP_HEADLESS_TEST_ENTRY: path.join(REPO_ROOT, 'src/test.mjs')
    },
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  });
  const stdout = String(res.stdout || '').trim();
  const parsed = stdout.startsWith('{') ? JSON.parse(stdout) : null;
  return { status: res.status ?? 1, stdout, stderr: String(res.stderr || ''), parsed };
}

test('v164-1: CLI --no-report (--ai-only) works on test & run, honors explicit --junit/--pr-summary, reads sealed manifest handoff, and rejects corrupt/empty seal.json', async () => {
  const appDir = await makeTempMiniapp({
    'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
    'app.js': 'App({});',
    'pages/index/index.json': '{}',
    'pages/index/index.js': `Page({
      data: { label: 'READY' },
      onRecord() {
        const rm = wx.getRecorderManager();
        rm.start();
      }
    });`,
    'pages/index/index.wxss': `.wrap { padding: 24rpx; background: #fff; color: #0f172a; }`,
    'pages/index/index.wxml': `<view class="wrap"><view id="lbl">{{label}}</view></view>`
  });
  const specDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v164-spec-'));
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v164-out-'));
  const specFile = path.join(specDir, 'smoke.spec.mjs');
  const contractFile = path.join(specDir, 'smoke.contract.json');
  const explicitJunit = path.join(outDir, 'exports/custom-junit.xml');
  const explicitPr = path.join(outDir, 'exports/custom-pr.md');

  await fs.writeFile(
    specFile,
    `import { test, expect } from ${JSON.stringify(path.join(REPO_ROOT, 'src/test.mjs'))};
test('smoke keyframe', { route: '/pages/index/index', bootMode: 'direct' }, async ({ page }) => {
  await expect(page).toContainText('READY');
  await page.screenshot('hero');
});
test.skip('intentionally skipped', { route: '/pages/index/index', bootMode: 'direct' }, async () => {});
`,
    'utf8'
  );
  await fs.writeFile(
    contractFile,
    JSON.stringify({
      schemaVersion: 1,
      name: 'v164-contract',
      requirements: ['AC-1'],
      cases: [
        {
          id: 'C1',
          ac: 'AC-1',
          route: '/pages/index/index',
          bootMode: 'direct',
          steps: [{ op: 'text', expected: 'READY' }]
        }
      ]
    }),
    'utf8'
  );

  try {
    // 1. CLI `test --ai-only` with explicit --junit & --pr-summary
    const run = runCli([
      'test',
      '--artifact', appDir,
      '--spec', specFile,
      '--provider', 'browser-visual',
      '--ux-audit',
      '--trace', 'retain-on-failure',
      '--ai-only',
      '--junit', explicitJunit,
      '--pr-summary', explicitPr,
      '--out', path.join(outDir, 'prog')
    ]);
    assert.equal(run.status, 0, `expected exit 0, stderr=${run.stderr}`);
    assert.equal(run.parsed?.ok, true);
    assert.equal(run.parsed?.htmlReport, null);
    assert.equal(run.parsed?.junitXml, explicitJunit);
    assert.equal(run.parsed?.prSummary, explicitPr);

    const entries = await fs.readdir(run.parsed.dir);
    assert.ok(!entries.includes('report.html'));
    assert.ok(!entries.includes('report.md'));
    assert.ok(!entries.includes('junit.xml'));
    assert.ok(!entries.includes('pr-summary.md'));
    assert.ok(entries.includes('gate.json'));
    assert.ok(entries.includes('ai-summary.json'));
    assert.ok(entries.includes('seal.json'));
    assert.ok((await fs.readFile(explicitJunit, 'utf8')).includes('<testsuite '));
    assert.ok((await fs.readFile(explicitPr, 'utf8')).length > 20);

    // 2. CLI `run --no-report` (contract runner)
    const cRun = runCli([
      'run',
      '--artifact', appDir,
      '--contract', contractFile,
      '--provider', 'headless-logic',
      '--no-report',
      '--out', path.join(outDir, 'contract')
    ]);
    assert.equal(cRun.status, 0, `contract run failed: ${cRun.stderr}`);
    assert.equal(cRun.parsed?.htmlReport, null);
    assert.ok(!(await fs.readdir(cRun.parsed.dir)).includes('report.html'));

    // 3. Bare `--run` / `--matrix-dir` / `--official-run` on signoff fail closed with usage error
    const badCli = runCli(['signoff', '--run']);
    assert.equal(badCli.status, 2);
    assert.ok(badCli.stderr.includes('signoff requires --run DIR'));
    const badMxFlag = runCli(['signoff', '--run', run.parsed.dir, '--matrix-dir']);
    assert.equal(badMxFlag.status, 2);
    assert.ok(badMxFlag.stderr.includes('signoff --matrix-dir requires DIR'));
    const badOffFlag = runCli(['signoff', '--run', run.parsed.dir, '--official-run', '']);
    assert.equal(badOffFlag.status, 2);
    assert.ok(badOffFlag.stderr.includes('signoff --official-run requires DIR'));

    // 4. Deleting unsealed ai-summary.json MUST NOT drop required handoff items (loaded from sealed manifest.json)
    await fs.rm(path.join(run.parsed.dir, 'ai-summary.json'), { force: true });
    const sign = runCli([
      'signoff',
      '--run', run.parsed.dir,
      '--title', 'Smoke <script>alert(1)</script> Signoff',
      '--out', path.join(outDir, 'human-signoff')
    ]);
    assert.equal(sign.status, 0, `signoff CLI failed: ${sign.stderr}`);
    assert.equal(sign.parsed?.ok, true);
    assert.equal(sign.parsed?.summary?.sealVerified, true);
    assert.ok(sign.parsed?.summary?.checklistRequired >= 1, 'sealed manifest handoffRequired must survive deleted ai-summary.json');

    const signMeta = JSON.parse(await fs.readFile(sign.parsed.metaPath, 'utf8'));
    assert.equal(signMeta.failures.length, 0, 'SKIPPED case must not be reported as a failure');

    const html = await fs.readFile(sign.parsed.htmlPath, 'utf8');
    const prMd = await fs.readFile(sign.parsed.prMarkdownPath, 'utf8');
    assert.ok(html.includes('data:image/png;base64,'));
    assert.ok(!html.includes('<script>alert(1)</script>'));
    assert.ok(html.includes('wx.getRecorderManager'));
    assert.ok(prMd.includes('PASS (Ready for Sign-Off)'));

    // 5. Empty / corrupt seal.json must mark sealVerified=false, ok=false, and render blockReasons in HTML & PR md
    const corruptCopy = path.join(outDir, 'corrupt-seal-run');
    await fs.cp(run.parsed.dir, corruptCopy, { recursive: true });
    await fs.writeFile(path.join(corruptCopy, 'seal.json'), '', 'utf8');
    const corruptPack = await generateSignoffPack({ runDir: corruptCopy, outDir: path.join(outDir, 'corrupt-signoff') });
    assert.equal(corruptPack.ok, false);
    assert.equal(corruptPack.summary.sealVerified, false);
    const corruptHtml = await fs.readFile(corruptPack.htmlPath, 'utf8');
    const corruptPr = await fs.readFile(corruptPack.prMarkdownPath, 'utf8');
    assert.ok(corruptHtml.includes('PRIMARY_SEAL_INVALID'));
    assert.ok(corruptPr.includes('PRIMARY_SEAL_INVALID'));
  } finally {
    await fs.rm(appDir, { recursive: true, force: true });
    await fs.rm(specDir, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('v164-2: signoff blocks matrix path traversal, escapes matrix XSS, validates device/official seals, and avoids false-green 100%/A+ fallback', async () => {
  const appDir = await makeTempMiniapp({
    'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
    'app.js': 'App({});',
    'pages/index/index.json': '{}',
    'pages/index/index.js': `Page({ data: { msg: 'MATRIX_OK' } });`,
    'pages/index/index.wxss': `.box { padding: 24rpx; color: #0f172a; background: #fff; }`,
    'pages/index/index.wxml': `<view class="box">{{msg}}</view>`
  });
  const specDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v164-mspec-'));
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v164-mout-'));
  const specFile = path.join(specDir, 'mx.spec.mjs');
  await fs.writeFile(
    specFile,
    `import { test, expect } from ${JSON.stringify(path.join(REPO_ROOT, 'src/test.mjs'))};
test('mx check', { route: '/pages/index/index', bootMode: 'direct' }, async ({ page }) => {
  await expect(page).toContainText('MATRIX_OK');
  await page.screenshot('mx-hero');
});
`,
    'utf8'
  );

  try {
    const mx = runCli([
      'test',
      '--artifact', appDir,
      '--spec', specFile,
      '--devices', 'iphone-se,wechat-dark',
      '--ux-audit',
      '--trace', 'retain-on-failure',
      '--no-report',
      '--out', path.join(outDir, 'matrix')
    ]);
    assert.equal(mx.status, 0, `matrix failed: ${mx.stderr}`);
    assert.equal(mx.parsed?.ok, true);
    assert.equal(mx.parsed?.htmlReport, null);
    const mxEntries = await fs.readdir(mx.parsed.dir);
    assert.ok(!mxEntries.includes('matrix-report.html'));
    assert.ok(mxEntries.includes('matrix-summary.json'));

    const primaryDir = mx.parsed.devices[0].dir;
    const okPack = await generateSignoffPack({
      runDir: primaryDir,
      matrixDir: mx.parsed.dir,
      outDir: path.join(outDir, 'signoff-ok')
    });
    assert.equal(okPack.ok, true);
    assert.equal(okPack.summary.matrixPassed, '2/2');

    // 1. Missing --matrix-dir must fail readyForSignoff (never silently pass)
    const missingMxPack = await generateSignoffPack({
      runDir: primaryDir,
      matrixDir: path.join(outDir, 'does-not-exist'),
      outDir: path.join(outDir, 'signoff-missing-mx')
    });
    assert.equal(missingMxPack.ok, false);
    assert.ok((await fs.readFile(missingMxPack.htmlPath, 'utf8')).includes('MATRIX_INVALID'));

    // 2. Malicious matrix-summary.json with path traversal (`dev.dir: '/etc'`) + XSS payloads
    const evilMatrixDir = path.join(outDir, 'evil-matrix');
    await fs.mkdir(evilMatrixDir, { recursive: true });
    await fs.writeFile(
      path.join(evilMatrixDir, 'matrix-summary.json'),
      JSON.stringify({
        ok: true,
        devices: [
          {
            device: { id: 'evil', label: '<img src=x onerror=alert(9)>' },
            dir: '/etc',
            gateOk: true,
            passedCases: '<script>xss()</script>',
            totalCases: '<svg onload=alert(1)>',
            cases: [{ caseId: 'c1', status: 'PASS', heroScreenshot: 'passwd', uxScore: '<script>u()</script>' }]
          }
        ]
      }),
      'utf8'
    );
    const evilPack = await generateSignoffPack({
      runDir: primaryDir,
      matrixDir: evilMatrixDir,
      outDir: path.join(outDir, 'signoff-evil')
    });
    assert.equal(evilPack.ok, false);
    const evilHtml = await fs.readFile(evilPack.htmlPath, 'utf8');
    assert.ok(evilHtml.includes('MATRIX_PATH_ESCAPE'));
    assert.ok(!evilHtml.includes('<img src=x onerror=alert(9)>'));
    assert.ok(!evilHtml.includes('<script>xss()</script>'));
    assert.ok(!evilHtml.includes('<svg onload=alert(1)>'));

    // 3. Tampered official-run (both non-array results AND valid results with broken seal) must never show 100%/A+
    const badOffDir = path.join(outDir, 'bad-official');
    await fs.cp(primaryDir, badOffDir, { recursive: true });
    await fs.writeFile(path.join(badOffDir, 'seal.json'), '{broken', 'utf8');
    const badSealOffPack = await generateSignoffPack({
      runDir: primaryDir,
      officialRunDir: badOffDir,
      outDir: path.join(outDir, 'signoff-bad-seal-off')
    });
    assert.equal(badSealOffPack.ok, false);
    const badSealHtml = await fs.readFile(badSealOffPack.htmlPath, 'utf8');
    assert.ok(badSealHtml.includes('OFFICIAL_SEAL_INVALID'));
    assert.ok(!badSealHtml.includes('100% · A+'), 'valid results with broken seal must show N/A instead of 100% · A+');

    await fs.writeFile(path.join(badOffDir, 'results.json'), '{}', 'utf8');
    const badOffPack = await generateSignoffPack({
      runDir: primaryDir,
      officialRunDir: badOffDir,
      outDir: path.join(outDir, 'signoff-bad-off')
    });
    assert.equal(badOffPack.ok, false);
    const badOffHtml = await fs.readFile(badOffPack.htmlPath, 'utf8');
    const badOffPr = await fs.readFile(badOffPack.prMarkdownPath, 'utf8');
    assert.ok(badOffHtml.includes('OFFICIAL_SEAL_INVALID'));
    assert.ok(badOffPr.includes('OFFICIAL_SEAL_INVALID'));
    assert.ok(!badOffHtml.includes('100% · A+'), 'must not display false-green 100% · A+ on broken official run');
    assert.ok(!badOffPr.includes('**100%**'), 'PR markdown must not display false-green 100% parity on broken official run');
  } finally {
    await fs.rm(appDir, { recursive: true, force: true });
    await fs.rm(specDir, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  }
});
