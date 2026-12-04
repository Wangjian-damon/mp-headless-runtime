import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import * as sdk from '../src/sdk.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'src/cli.mjs');

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

function runCli(args, { expectFailure = false, env = {} } = {}) {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    if (!expectFailure) {
      throw new Error(
        `CLI failed unexpectedly (code=${err.status}): ${args.join(' ')}\nSTDOUT: ${err.stdout}\nSTDERR: ${err.stderr}`
      );
    }
    return {
      status: err.status ?? 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || '')
    };
  }
}

async function createVisualMiniApp(appDir, { homeBg = '#0f172a', homeTitle = 'HOME_V1', aboutBg = '#1e293b' } = {}) {
  await writeFiles(appDir, {
    'app.json': JSON.stringify({
      pages: ['pages/home/home', 'pages/about/about'],
      window: { navigationBarTitleText: 'SnapDemo' }
    }),
    'app.js': 'App({});',
    'pages/home/home.wxml': `<view class="hero" style="background:${homeBg};color:#fff;padding:48px 24px;min-height:320px;"><text class="badge">HOME_PANEL</text><text class="title">${homeTitle}</text></view>`,
    'pages/home/home.js': 'Page({});',
    'pages/about/about.wxml': `<view class="about" style="background:${aboutBg};color:#fff;padding:48px 24px;min-height:320px;"><text class="title">ABOUT_STATIC</text></view>`,
    'pages/about/about.js': 'Page({});'
  });
}

test('v110-1: --update-snapshots (missing|none|changed|all & -u) + snapshots review HTML + approve CLI preserves seal.json', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v110-snap-'));
  const appDir = path.join(tmp, 'app');
  const baseDir = path.join(tmp, 'baselines');
  const outDir = path.join(tmp, 'runs');
  const specFile = path.join(tmp, 'visual.spec.mjs');

  const homeBase = path.join(baseDir, 'home.png');
  const aboutBase = path.join(baseDir, 'about.png');
  const testImportUrl = new URL('../src/test.mjs', import.meta.url).href;

  try {
    await createVisualMiniApp(appDir, { homeBg: '#0f172a', homeTitle: 'HOME_V1' });
    await fs.writeFile(
      specFile,
      `import { test, expect } from ${JSON.stringify(testImportUrl)};

test('home visual', { id: 'TC-HOME', ac: 'AC-VIS-1', route: '/pages/home/home' }, async ({ page }) => {
  await expect(page).toHaveText('HOME_PANEL');
  await expect(page).toMatchScreenshot(${JSON.stringify(homeBase)}, { maxDiffRatio: 0.005 });
});

test('about visual', { id: 'TC-ABOUT', ac: 'AC-VIS-2', route: '/pages/about/about' }, async ({ page }) => {
  await expect(page).toHaveText('ABOUT_STATIC');
  await expect(page).toMatchScreenshot(${JSON.stringify(aboutBase)}, { maxDiffRatio: 0.005 });
});
`,
      'utf8'
    );

    // 1. `--update-snapshots missing` creates missing baselines cleanly
    const rMissing = runCli([
      'test',
      '--artifact',
      appDir,
      '--spec',
      specFile,
      '--provider',
      'browser-visual',
      '--update-snapshots=missing',
      '--out',
      outDir
    ]);
    const jMissing = JSON.parse(rMissing.stdout);
    assert.equal(jMissing.ok, true, `expected missing mode to create baselines and pass: ${rMissing.stdout}`);
    const snapMissing = await sdk.collectVisualSnapshotsFromRun(jMissing.dir);
    assert.equal(snapMissing.total, 2);
    assert.equal(snapMissing.created, 2);
    assert.equal(snapMissing.needsReview, 0);

    // Record initial baseline bytes
    const homeV1Bytes = await fs.readFile(homeBase);
    const aboutV1Bytes = await fs.readFile(aboutBase);

    // 2. Unchanged UI passes in default (none) mode
    const rMatch = runCli([
      'test',
      '--artifact',
      appDir,
      '--spec',
      specFile,
      '--provider',
      'browser-visual',
      '--out',
      outDir
    ]);
    const jMatch = JSON.parse(rMatch.stdout);
    assert.equal(jMatch.ok, true);
    const snapMatch = await sdk.collectVisualSnapshotsFromRun(jMatch.dir);
    assert.equal(snapMatch.matched, 2);
    assert.equal(snapMatch.needsReview, 0);

    // 3. Mutate ONLY home page UI -> home fails (CHANGED), about stays MATCH
    await createVisualMiniApp(appDir, { homeBg: '#dc2626', homeTitle: 'HOME_V2_REDESIGN' });
    const rChanged = runCli(
      [
        'test',
        '--artifact',
        appDir,
        '--spec',
        specFile,
        '--provider',
        'browser-visual',
        '--out',
        outDir
      ],
      { expectFailure: true }
    );
    assert.equal(rChanged.status, 1, 'visual regression must exit 1');
    const jChanged = JSON.parse(rChanged.stdout);
    assert.equal(jChanged.ok, false);

    // 4. `snapshots review` generates XSS-safe interactive review HTML without breaking seal.json
    const reviewHtmlPath = path.join(jChanged.dir, 'snapshots-review.html');
    const rReview = runCli([
      'snapshots',
      'review',
      '--run',
      jChanged.dir,
      '--title',
      'Review <script>alert(1)</script>',
      '--out',
      reviewHtmlPath
    ]);
    assert.equal(rReview.status, 0);
    const jReview = JSON.parse(rReview.stdout);
    assert.equal(jReview.total, 2);
    assert.equal(jReview.changed, 1);
    assert.equal(jReview.matched, 1);
    assert.equal(jReview.needsReview, 1);
    const changedItem = jReview.items.find((i) => i.status === 'CHANGED');
    assert.ok(changedItem, 'expected one CHANGED snapshot');
    assert.equal(changedItem.baselineTargetPath, path.resolve(homeBase));
    assert.ok(changedItem.diffRatio > 0.01, `expected visible diffRatio, got ${changedItem.diffRatio}`);

    const html = await fs.readFile(reviewHtmlPath, 'utf8');
    assert.ok(html.includes('3-Up Trio'));
    assert.ok(html.includes('Curtain Slider'));
    assert.ok(html.includes('Blink Toggle'));
    assert.ok(html.includes('snapshots approve'));
    assert.ok(!html.includes('<script>alert(1)</script>'), 'title must be HTML-escaped');
    assert.ok(html.includes('&lt;script&gt;alert(1)&lt;/script&gt;'));

    // Verify writing snapshots-review.html did NOT corrupt seal.json
    const gateAfterReview = await sdk.evaluateGate(jChanged.dir);
    assert.equal(
      gateAfterReview.reasons.some((r) => /SEAL/i.test(r)),
      false,
      `seal.json must remain intact after generating snapshots-review.html: ${JSON.stringify(gateAfterReview.reasons)}`
    );

    // 5. `snapshots approve --dry-run` does NOT overwrite baseline on disk
    const rDry = runCli(['snapshots', 'approve', '--run', jChanged.dir, '--all', '--dry-run']);
    const jDry = JSON.parse(rDry.stdout);
    assert.equal(jDry.dryRun, true);
    assert.equal(jDry.approvedCount, 1);
    assert.equal(jDry.approved[0].written, false);
    assert.deepEqual(await fs.readFile(homeBase), homeV1Bytes, 'dry-run must not modify baseline PNG');

    // 6. `snapshots approve --id <id>` promotes the changed baseline, and re-run PASSES!
    const rApprove = runCli(['snapshots', 'approve', '--run', jChanged.dir, '--id', changedItem.id]);
    const jApprove = JSON.parse(rApprove.stdout);
    assert.equal(jApprove.approvedCount, 1);
    assert.equal(jApprove.approved[0].written, true);
    assert.notEqual(jApprove.approved[0].beforeSha256, jApprove.approved[0].afterSha256);

    const rAfterApprove = runCli([
      'test',
      '--artifact',
      appDir,
      '--spec',
      specFile,
      '--provider',
      'browser-visual',
      '--out',
      outDir
    ]);
    assert.equal(JSON.parse(rAfterApprove.stdout).ok, true, 're-run after approve must PASS');

    // 7. Mutate home again and test `-u` (`--update-snapshots changed`): updates ONLY home, leaves about untouched!
    await createVisualMiniApp(appDir, { homeBg: '#16a34a', homeTitle: 'HOME_V3_GREEN' });
    const aboutStatBefore = await fs.stat(aboutBase);
    await new Promise((r) => setTimeout(r, 30));
    const rChangedMode = runCli([
      'test',
      '--artifact',
      appDir,
      '--spec',
      specFile,
      '--provider',
      'browser-visual',
      '-u',
      '--out',
      outDir
    ]);
    const jChangedMode = JSON.parse(rChangedMode.stdout);
    assert.equal(jChangedMode.ok, true);
    const snapChangedMode = await sdk.collectVisualSnapshotsFromRun(jChangedMode.dir);
    assert.equal(snapChangedMode.updated, 1, 'only the mutated home snapshot should be UPDATED');
    assert.equal(snapChangedMode.matched, 1, 'unchanged about snapshot should stay MATCH');
    const aboutStatAfter = await fs.stat(aboutBase);
    assert.equal(aboutStatAfter.mtimeMs, aboutStatBefore.mtimeMs, 'changed mode must not rewrite matching baseline');
    assert.deepEqual(await fs.readFile(aboutBase), aboutV1Bytes);

    // 8. Verify `--update-snapshots all` overwrites both baselines
    const rAllMode = runCli([
      'test',
      '--artifact',
      appDir,
      '--spec',
      specFile,
      '--provider',
      'browser-visual',
      '--update-snapshots',
      'all',
      '--out',
      outDir
    ]);
    const jAllMode = JSON.parse(rAllMode.stdout);
    assert.equal(jAllMode.ok, true);
    const snapAllMode = await sdk.collectVisualSnapshotsFromRun(jAllMode.dir);
    assert.equal(snapAllMode.updated, 2, 'all mode should mark both baselines UPDATED');
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v110-2: formatStickyPrComment + zero-plaintext redaction + sticky upsertGitHubPrComment (POST then PATCH) + CLI pr-comment', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v110-pr-'));
  const appDir = path.join(tmp, 'app');
  const outDir = path.join(tmp, 'runs');
  const basePng = path.join(tmp, 'baselines/home.png');

  try {
    await createVisualMiniApp(appDir, { homeBg: '#0f172a', homeTitle: 'PR_CARD_V1' });
    const suite = sdk.createSuite('v110-pr-suite').test('TC-PR-1', 'AC-PR-1', '/pages/home/home', (t) =>
      t
        .expectText('PR_CARD_V1')
        .expectVisualDiff(basePng, { maxDiffRatio: 0.005 })
    );

    // Run once with missing baseline so it fails with MISSING snapshot + low route coverage (1/2 = 50%)
    const res = await suite.run({
      artifact: appDir,
      outDir,
      provider: 'browser-visual',
      uxAudit: true,
      updateSnapshots: 'none'
    });
    assert.equal(res.gate.ok, false);

    // Format sticky PR comment with quality gate thresholds + secret string in title to test redaction
    const formatted = await sdk.formatStickyPrComment(res.dir, {
      title: 'PR Check Bearer sk_live_secret_token_1234567890',
      markerKey: 'e2e-visual',
      reportUrl: 'https://example.com/report',
      gateOptions: { minRouteCoverage: 80, minUxScore: 70 }
    });
    assert.equal(formatted.ok, false);
    assert.equal(formatted.marker, '<!-- mp-headless-runtime-pr-comment:e2e-visual -->');
    assert.ok(formatted.markdown.startsWith(formatted.marker));
    assert.ok(formatted.markdown.includes('WeChat Mini Program Quality Gate'));
    assert.ok(formatted.markdown.includes('Route Coverage'));
    assert.ok(formatted.markdown.includes('UX Scorecard'));
    assert.ok(formatted.markdown.includes('Quality Thresholds'));
    assert.ok(formatted.markdown.includes('Visual Snapshots Needing Review'));
    assert.ok(formatted.markdown.includes('snapshots approve'));
    assert.ok(formatted.markdown.includes('Open Interactive Report 3.0'));
    assert.ok(!formatted.markdown.includes('sk_live_secret_token_1234567890'), 'secrets must be redacted from PR comment');

    // Mock GitHub REST API to verify sticky POST -> PATCH in place
    const calls = [];
    const existingComments = [];
    const mockFetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      const bodyObj = init.body ? JSON.parse(init.body) : null;
      calls.push({ method, url, body: bodyObj });

      if (method === 'GET' && url.includes('/issues/42/comments')) {
        return { ok: true, status: 200, json: async () => [...existingComments], text: async () => '' };
      }
      if (method === 'POST' && url.endsWith('/issues/42/comments')) {
        const created = { id: 9001, body: bodyObj.body, html_url: 'https://github.com/acme/mp/pull/42#issuecomment-9001' };
        existingComments.push(created);
        return { ok: true, status: 201, json: async () => created, text: async () => '' };
      }
      if (method === 'PATCH' && url.endsWith('/issues/comments/9001')) {
        existingComments[0].body = bodyObj.body;
        return { ok: true, status: 200, json: async () => existingComments[0], text: async () => '' };
      }
      return { ok: false, status: 404, text: async () => 'not found' };
    };

    const firstPost = await sdk.upsertGitHubPrComment({
      body: formatted.markdown,
      marker: formatted.marker,
      repo: 'acme/mp',
      prNumber: 42,
      token: 'ghs_fake_test_token',
      fetchImpl: mockFetch
    });
    assert.equal(firstPost.action, 'created');
    assert.equal(firstPost.commentId, 9001);

    const secondPost = await sdk.upsertGitHubPrComment({
      body: `${formatted.markdown}\n<!-- updated -->`,
      marker: formatted.marker,
      repo: 'acme/mp',
      prNumber: 42,
      token: 'ghs_fake_test_token',
      fetchImpl: mockFetch
    });
    assert.equal(secondPost.action, 'updated');
    assert.equal(secondPost.commentId, 9001);
    assert.equal(existingComments.length, 1, 'sticky upsert must update existing comment instead of creating duplicates');
    assert.deepEqual(
      calls.map((c) => c.method),
      ['GET', 'POST', 'GET', 'PATCH']
    );

    // Verify CLI `pr-comment --run ... --out ...`
    const mdOut = path.join(tmp, 'comment.md');
    const cliRes = runCli([
      'pr-comment',
      '--run',
      res.dir,
      '--marker-key',
      'nightly-job',
      '--min-route-coverage',
      '80',
      '--out',
      mdOut
    ]);
    assert.equal(cliRes.status, 0);
    const parsed = JSON.parse(cliRes.stdout);
    assert.equal(parsed.marker, '<!-- mp-headless-runtime-pr-comment:nightly-job -->');
    assert.equal(parsed.outFile, mdOut);
    const writtenMd = await fs.readFile(mdOut, 'utf8');
    assert.ok(writtenMd.includes('<!-- mp-headless-runtime-pr-comment:nightly-job -->'));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v110-3: Official Composite GitHub Action (action.yml) contract & SDK export parity', async () => {
  const actionYml = await fs.readFile(path.join(REPO_ROOT, 'action.yml'), 'utf8');
  assert.ok(actionYml.includes("using: 'composite'"), 'action.yml must be a composite GitHub Action');
  for (const requiredInput of [
    'artifact:',
    'test-dir:',
    'contract:',
    'provider:',
    'device:',
    'devices:',
    'ux-audit:',
    'min-route-coverage:',
    'min-ux-score:',
    'max-ux-errors:',
    'fail-on-perf-warnings:',
    'comment-pr:',
    'comment-key:',
    'upload-artifacts:'
  ]) {
    assert.ok(actionYml.includes(requiredInput), `action.yml missing input ${requiredInput}`);
  }
  for (const requiredOutput of ['ok:', 'verdict:', 'run-dir:', 'report-html:', 'ux-score:', 'route-coverage:']) {
    assert.ok(actionYml.includes(requiredOutput), `action.yml missing output ${requiredOutput}`);
  }
  assert.ok(actionYml.includes('OUT_JSON="$OUT_JSON" node -e'), 'OUT_JSON must be passed as env var before node -e');
  assert.ok(actionYml.includes('snapshots --run "$RUN_DIR"'), 'action.yml must generate snapshots-review.html');
  assert.ok(actionYml.includes('pr-comment --run "$RUN_DIR"'), 'action.yml must generate/post sticky PR comment');
  assert.ok(actionYml.includes('GITHUB_STEP_SUMMARY'), 'action.yml must write GITHUB_STEP_SUMMARY');
  assert.ok(actionYml.includes('actions/upload-artifact@v4'), 'action.yml must upload report artifact');

  // Verify SDK export parity for v1.1.0 APIs
  for (const fnName of [
    'normalizeUpdateSnapshotsMode',
    'collectVisualSnapshotsFromRun',
    'generateSnapshotsReviewHtml',
    'approveVisualSnapshots',
    'buildStickyPrMarker',
    'formatStickyPrComment',
    'upsertGitHubPrComment'
  ]) {
    assert.equal(typeof sdk[fnName], 'function', `src/sdk.mjs must export ${fnName}()`);
  }
  assert.equal(sdk.normalizeUpdateSnapshotsMode({ updateSnapshots: 'changed' }), 'changed');
  assert.equal(sdk.normalizeUpdateSnapshotsMode({ updateBaselines: true }), 'all');
  assert.equal(sdk.normalizeUpdateSnapshotsMode({}), 'none');
  assert.throws(() => sdk.normalizeUpdateSnapshotsMode({ updateSnapshots: 'bogus' }), /invalid updateSnapshots mode/);
});
