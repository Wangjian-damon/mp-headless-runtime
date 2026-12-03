import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { sha256, stableJson } from '../src/core/evidence.mjs';
import { getRuntimeMetadata } from '../src/core/runtime-meta.mjs';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve('.');
const OUT_ROOT = path.join(ROOT, 'dist-offline');
const BUNDLE_DIR = path.join(OUT_ROOT, 'mp-headless-runtime-offline');

async function collectLicenses(nodeModulesDir) {
  const rows = [];
  async function scan(dir) {
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (!e.isDirectory() || e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.name.startsWith('@')) {
        await scan(full);
      } else {
        try {
          const pkg = JSON.parse(await fs.readFile(path.join(full, 'package.json'), 'utf8'));
          rows.push({
            name: pkg.name,
            version: pkg.version,
            license: typeof pkg.license === 'string' ? pkg.license : JSON.stringify(pkg.license || 'UNKNOWN')
          });
        } catch {
          // ignore
        }
      }
    }
  }
  await scan(nodeModulesDir);
  rows.sort((a, b) => a.name.localeCompare(b.name, 'en'));
  return rows;
}

async function runNpm(args, cwd, timeout = 120000) {
  if (process.platform === 'win32') {
    const comspec = process.env.ComSpec || 'cmd.exe';
    const quotedArgs = args.map((a) => (/[\s"&|<>^]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a)).join(' ');
    return execFileAsync(comspec, ['/d', '/s', '/c', `npm.cmd ${quotedArgs}`], {
      cwd,
      timeout,
      windowsVerbatimArguments: true
    });
  }
  return execFileAsync('npm', args, { cwd, timeout });
}

async function main() {
  await fs.rm(BUNDLE_DIR, { recursive: true, force: true });
  await fs.mkdir(BUNDLE_DIR, { recursive: true });

  // 1. Copy runtime source, lockfile, docs, skill, pilot-kit, scripts, offline-runnable tests & fixtures
  const copyItems = [
    ['package.json', 'package.json'],
    ['package-lock.json', 'package-lock.json'],
    ['LICENSE', 'LICENSE'],
    ['README.md', 'README.md'],
    ['README.en.md', 'README.en.md'],
    ['CHANGELOG.md', 'CHANGELOG.md'],
    ['src', 'src'],
    ['types', 'types'],
    ['skill', 'skill'],
    ['pilot-kit', 'pilot-kit'],
    ['ci-templates', 'ci-templates'],
    ['scripts', 'scripts'],
    ['scripts/verify-windows.ps1', 'verify-windows.ps1'],
    ['fixtures/native-demo', 'fixtures/native-demo'],
    ['fixtures/native-hybrid-demo', 'fixtures/native-hybrid-demo'],
    ['fixtures/uniapp-demo', 'fixtures/uniapp-demo'],
    ['fixtures/uniapp-vue3-app/dist/build/mp-weixin', 'fixtures/uniapp-vue3-app/dist/build/mp-weixin'],
    ['fixtures/contracts', 'fixtures/contracts'],
    ['fixtures/taro-app/dist/weapp', 'fixtures/taro-app/dist/weapp']
  ];
  for (const [srcRel, dstRel] of copyItems) {
    const srcAbs = path.join(ROOT, srcRel);
    const dstAbs = path.join(BUNDLE_DIR, dstRel);
    await fs.mkdir(path.dirname(dstAbs), { recursive: true });
    await fs.cp(srcAbs, dstAbs, { recursive: true });
  }

  // Freeze git commit & version metadata so git-less offline bundles stamp exact commit SHA into manifest.json & seal.json
  const rtMeta = await getRuntimeMetadata();
  await fs.writeFile(
    path.join(BUNDLE_DIR, 'runtime-build-meta.json'),
    stableJson({
      name: rtMeta.name,
      version: rtMeta.version,
      commit: rtMeta.commit,
      shortCommit: rtMeta.shortCommit,
      dirty: rtMeta.dirty,
      builtAt: new Date().toISOString()
    })
  );

  // P1-6: Include all self-contained automated tests that run offline (exclude e05-e06 which requires taro-app/node_modules rebuild)
  const testsDst = path.join(BUNDLE_DIR, 'tests');
  await fs.mkdir(testsDst, { recursive: true });
  const testEntries = (await fs.readdir(path.join(ROOT, 'tests'))).filter(
    (f) => f.endsWith('.test.mjs') && f !== 'e05-e06-identity-mutation.test.mjs'
  );
  for (const f of testEntries) {
    await fs.copyFile(path.join(ROOT, 'tests', f), path.join(testsDst, f));
  }

  // 2. Populate self-contained offline npm cache using a temporary staging install
  const cacheDir = path.join(BUNDLE_DIR, 'npm-cache');
  const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-offline-stage-'));
  try {
    await fs.copyFile(path.join(ROOT, 'package.json'), path.join(stageDir, 'package.json'));
    await fs.copyFile(path.join(ROOT, 'package-lock.json'), path.join(stageDir, 'package-lock.json'));
    await runNpm(['ci', '--no-audit', '--no-fund', '--cache', cacheDir], stageDir, 120000);
    const licenses = await collectLicenses(path.join(stageDir, 'node_modules'));
    await fs.writeFile(path.join(BUNDLE_DIR, 'LICENSES.json'), stableJson({ count: licenses.length, packages: licenses }));
  } finally {
    await fs.rm(stageDir, { recursive: true, force: true });
  }

  // 3. Write cross-platform offline install scripts (macOS / Linux / Windows Git Bash + PowerShell)
  const installSh = `#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"
echo "[mp-headless-runtime] Installing offline from ./npm-cache (0 network)..."
npm ci --offline --prefer-offline --no-audit --no-fund --cache "$DIR/npm-cache"
echo "[mp-headless-runtime] Verifying doctor..."
node src/cli.mjs doctor
echo "[mp-headless-runtime] Offline installation succeeded."
`;
  await fs.writeFile(path.join(BUNDLE_DIR, 'install-offline.sh'), installSh, { mode: 0o755 });

  const installPs1 = `$ErrorActionPreference = "Stop"
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$env:LANG = "C.UTF-8"

$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
Set-Location $Dir

# 1. Verify Node.js >= 22
$nodeVer = (node -v).Trim()
$major = [int]($nodeVer.TrimStart('v').Split('.')[0])
if ($major -lt 22) {
  throw "[mp-headless-runtime] Requires Node.js >= 22, found $nodeVer"
}
Write-Host "[mp-headless-runtime] Node.js $nodeVer detected."

# 2. Auto-detect Chrome / Edge for browser-visual offline rendering
$browserCandidates = @(
  "$env:PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH",
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "$env:LOCALAPPDATA\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
) | Where-Object { $_ -and (Test-Path $_) }

if ($browserCandidates.Count -gt 0) {
  $env:PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH = $browserCandidates[0]
  Write-Host "[mp-headless-runtime] Browser detected: $($browserCandidates[0])"
} else {
  Write-Warning "[mp-headless-runtime] Chrome/Edge not found at default paths. Set PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH before running browser-visual."
}

# 3. 0-network offline install
Write-Host "[mp-headless-runtime] Installing offline from .\\npm-cache (0 network)..."
npm.cmd ci --offline --prefer-offline --no-audit --no-fund --cache "$Dir\\npm-cache"

Write-Host "[mp-headless-runtime] Verifying doctor..."
node src/cli.mjs doctor
Write-Host "[mp-headless-runtime] Offline installation succeeded."
`;
  await fs.writeFile(path.join(BUNDLE_DIR, 'install-offline.ps1'), installPs1);

  // 4. Generate SHA256SUMS.txt for all non-cache bundle files
  const sums = [];
  async function hashDir(dir) {
    const entries = (await fs.readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const e of entries) {
      if (e.name === 'npm-cache' || e.name === 'SHA256SUMS.txt' || e.name === '.DS_Store') continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) await hashDir(abs);
      else if (e.isFile()) {
        const rel = path.relative(BUNDLE_DIR, abs).split(path.sep).join('/');
        sums.push(`${sha256(await fs.readFile(abs))}  ${rel}`);
      }
    }
  }
  await hashDir(BUNDLE_DIR);
  await fs.writeFile(path.join(BUNDLE_DIR, 'SHA256SUMS.txt'), `${sums.join('\n')}\n`);

  // 5. Verify 0-network offline install + real offline self-test (P1-6: must run >0 real tests)
  const verifyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-offline-verify-'));
  try {
    await fs.cp(BUNDLE_DIR, verifyDir, { recursive: true });
    await runNpm(
      [
        'ci',
        '--offline',
        '--prefer-offline',
        '--no-audit',
        '--no-fund',
        '--registry', 'http://127.0.0.1:1',
        '--cache', path.join(verifyDir, 'npm-cache')
      ],
      verifyDir,
      60000
    );
    // Verify offline bundle includes runnable tests across Native, Gate, and real UniApp Vue 3/2 (not 0 tests / fake green)
    const { stdout: selfTestOut } = await execFileAsync(
      process.execPath,
      [
        '--test',
        '--test-concurrency=1',
        'tests/m0-native.test.mjs',
        'tests/e10-gate-negatives.test.mjs',
        'tests/v14-uniapp-compat.test.mjs'
      ],
      { cwd: verifyDir, timeout: 60000 }
    );
    if (!/pass\s+[1-9]/.test(selfTestOut)) {
      throw new Error(`offline bundle self-test did not execute real tests: ${selfTestOut}`);
    }
    const { stdout: runOut } = await execFileAsync(
      process.execPath,
      [
        'src/cli.mjs',
        'run',
        '--artifact', 'fixtures/taro-app/dist/weapp',
        '--contract', 'fixtures/contracts/taro-8ac.json',
        '--provider', 'headless-logic',
        '--ac', 'AC01',
        '--out', path.join(verifyDir, 'runs')
      ],
      { cwd: verifyDir, timeout: 30000 }
    );
    const parsed = JSON.parse(runOut);
    if (!parsed.ok) throw new Error(`offline verification run failed: ${JSON.stringify(parsed)}`);

    // 6. Create single-file intranet transfer archives (.zip for Windows, .tar.gz for macOS/Linux)
    const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));
    const archiveBase = `mp-headless-runtime-offline-v${pkg.version}`;
    const zipPath = path.join(OUT_ROOT, `${archiveBase}.zip`);
    const tgzPath = path.join(OUT_ROOT, `${archiveBase}.tar.gz`);
    await fs.rm(zipPath, { force: true });
    await fs.rm(tgzPath, { force: true });

    let zipInfo = null;
    let tgzInfo = null;
    if (process.platform === 'win32') {
      try {
        await execFileAsync(
          'powershell',
          ['-NoProfile', '-Command', `Compress-Archive -Path "${BUNDLE_DIR}" -DestinationPath "${zipPath}" -Force`],
          { cwd: OUT_ROOT, timeout: 120000 }
        );
        const zBuf = await fs.readFile(zipPath);
        zipInfo = { path: zipPath, bytes: zBuf.length, sha256: sha256(zBuf) };
      } catch {
        // ignore archive failure if powershell restricted
      }
    } else {
      try {
        await execFileAsync('zip', ['-rq', zipPath, 'mp-headless-runtime-offline'], { cwd: OUT_ROOT, timeout: 120000 });
        const zBuf = await fs.readFile(zipPath);
        zipInfo = { path: zipPath, bytes: zBuf.length, sha256: sha256(zBuf) };
      } catch {
        // zip utility optional
      }
      try {
        await execFileAsync('tar', ['-czf', tgzPath, 'mp-headless-runtime-offline'], { cwd: OUT_ROOT, timeout: 120000 });
        const tBuf = await fs.readFile(tgzPath);
        tgzInfo = { path: tgzPath, bytes: tBuf.length, sha256: sha256(tBuf) };
      } catch {
        // tar optional
      }
    }

    console.log(stableJson({
      bundleDir: BUNDLE_DIR,
      zipArchive: zipInfo,
      tgzArchive: tgzInfo,
      manifestFilesHashed: sums.length,
      offlineZeroNetworkInstallVerified: true,
      verifyPlatform: `${process.platform}/${process.arch}`,
      windowsHostVerified: process.platform === 'win32',
      offlineSampleRunId: parsed.summary.runId,
      offlineSampleVerdict: parsed.layerVerdict
    }));
  } finally {
    await fs.rm(verifyDir, { recursive: true, force: true });
  }
}

main();
