import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { pathToFileURL } from 'node:url';
import { runProgrammaticTests, discoverTestFiles } from '../src/test.mjs';
import { evaluateGate } from '../src/core/gate.mjs';
import { generateHtmlReport } from '../src/core/html-report.mjs';
import { generateJUnitXml, generatePrSummary } from '../src/core/ci-export.mjs';
import { mergeShardRuns } from '../src/core/shard.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve('src/cli.mjs');
const TARO_ARTIFACT = path.resolve('fixtures/taro-app/dist/weapp');
const UNIAPP_V3_ARTIFACT = path.resolve('fixtures/uniapp-vue3-app');
const BENCH_SCRIPT = path.resolve('scripts/run-benchmarks.mjs');

test('v0.15 Programmatic Runner: test/describe/beforeEach/afterEach/extend/step/Locator/expect on Taro & UniApp Vue 3 with sealed gate + HTML/JUnit/PR outputs', async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v15-prog-'));
  const hookLog = [];
  try {
    const res = await runProgrammaticTests({
      artifact: UNIAPP_V3_ARTIFACT,
      suiteName: 'uniapp-v3-programmatic',
      outDir,
      provider: 'browser-visual',
      strictMocks: true,
      trace: 'on',
      defineSuite(baseTest, expect) {
        const myTest = baseTest.extend({
          tenantFixture: async ({ mp }, use) => {
            hookLog.push('fixture:setup');
            await mp.setStorage({ tenant: 'prog' });
            await use('prog');
            hookLog.push('fixture:teardown');
          }
        });

        myTest.describe('UniApp Vue 3 Programmatic Suite', () => {
          myTest.use({ route: '/pages/index/index' });

          myTest.beforeEach(async ({ mp, tenantFixture }) => {
            hookLog.push(`beforeEach:${tenantFixture}`);
            await mp.mockRequest(/\/orders\?tenant=prog/, {
              items: [
                { id: 'WO-301', title: '编程式审批流', status: 'pending', priority: 'high', amount: 6600, owner: '周工' },
                { id: 'WO-302', title: '已归档工单', status: 'approved', priority: 'normal', amount: 900, owner: '吴工' }
              ]
            });
            await mp.mockRequest(/\/orders\/approve/, { ok: true }, { method: 'POST' });
            await mp.mockModal({ confirm: true, cancel: false });
          });

          myTest.afterEach(() => {
            hookLog.push('afterEach');
          });

          myTest(
            'supports dynamic branching, custom fixtures, steps, locators, and visual assertions',
            { id: 'TC-PROG-UNI3', ac: 'AC-PROG-UNI3' },
            async ({ page, tenantFixture }) => {
              expect(tenantFixture).toBe('prog');
              await expect(page).toHaveText('WO-301 · 编程式审批流');
              await expect(page.locator('.u-tag-pill')).toHaveCount(3);
              await expect(page.locator('.order-card').first()).toBeVisible();

              const count = await page.locator('.order-card').count();
              expect(count).toBeGreaterThanOrEqual(2);

              if (count === 2) {
                await myTest.step('Quick approve first urgent order', async () => {
                  await page.getByText('快速审批 WO-301').tap();
                  await expect(page).toHaveText('最近动作:APPROVED:WO-301');
                  await expect(page).toHaveToast('已快速审批 WO-301');
                  await expect(page).toHaveRequest('/orders/approve', {
                    method: 'POST',
                    bodyContains: { id: 'WO-301', source: 'quick' }
                  });
                });

                await myTest.step('Navigate to subpackage and back', async () => {
                  await page.getByText('查看详情 WO-302').tap();
                  await expect(page).toHaveRoute('/subpkg/detail/index', {
                    depth: 2,
                    query: { id: 'WO-302', from: 'index' }
                  });
                  await page.back();
                  await expect(page).toHaveRoute('/pages/index/index', { depth: 1 });
                });
              }

              await expect(page).toHaveNoOverflow();
              const shot = await page.screenshot('uni3-prog');
              expect(shot.sha256).toMatch(/^[a-f0-9]{64}$/);
            }
          );
        });
      }
    });

    assert.deepEqual(hookLog, ['fixture:setup', 'beforeEach:prog', 'afterEach', 'fixture:teardown']);
    assert.equal(res.manifest.runnerMode, 'programmatic');
    assert.equal(res.manifest.artifactBefore.sha256, res.manifest.artifactAfter.sha256);

    // Must pass strict read-only SHA-256 gate + generate HTML/JUnit/PR artifacts cleanly!
    const gate = await evaluateGate(res.dir, { strictMocks: true });
    assert.equal(gate.ok, true, JSON.stringify(gate.reasons));
    assert.equal(gate.layerVerdict, 'PASS_BROWSER_VISUAL');
    assert.ok(gate.summary.assertions >= 10);

    const html = await generateHtmlReport(res.dir);
    assert.ok(html.includes('TC-PROG-UNI3'));
    assert.ok(html.includes('页面语义摘要（UniApp Vue 状态自动提取）'));
    const junit = await generateJUnitXml(res.dir);
    assert.ok(junit.includes('TC-PROG-UNI3') && junit.includes('failures="0"'));
    const pr = await generatePrSummary(res.dir);
    assert.ok(pr.includes('PASS_BROWSER_VISUAL') && pr.includes('1/1'), pr);
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('v0.15 Programmatic Controls: retries (FLAKY), test.fail() (EXPECTED_FAIL & UNEXPECTED_PASS), test.skip(), UNSUPPORTED honesty, and --shard K/N + mergeShardRuns', async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v15-ctrl-'));
  try {
    let flakyAttempts = 0;

    // 1. Retries (FLAKY) + test.fail() (EXPECTED_FAIL) + test.skip()
    const run1 = await runProgrammaticTests({
      artifact: TARO_ARTIFACT,
      suiteName: 'ctrl-suite',
      outDir,
      provider: 'headless-logic',
      retries: 1,
      defineSuite(t, expect) {
        t.beforeEach(async ({ mp }) => {
          await mp.mockRequest(/tab=all/, {
            code: 0,
            hasMore: false,
            items: [{ id: 'W1', title: '控制项测试', status: 'pending', owner: '陈工', priority: 'high' }]
          });
        });

        t('flaky passes on retry', { id: 'TC-FLAKY', ac: 'AC-FLAKY' }, async ({ page }) => {
          await expect(page).toHaveText('控制项测试');
          flakyAttempts += 1;
          expect(flakyAttempts).toBe(2);
        });

        t.fail(
          'known product gap',
          { id: 'TC-XFAIL', ac: 'AC-XFAIL', reason: '已知缺口', expectedFail: { reason: '已知缺口', issue: 'ISS-15', expiresAt: '2099-12-31' } },
          async ({ page }) => {
            await expect(page).toHaveText('NEVER_EXISTS_TEXT', { timeout: 100 });
          }
        );

        t.skip('skipped case', { id: 'TC-SKIP', ac: 'AC-SKIP' }, async () => {
          throw new Error('must not run');
        });
      }
    });

    const stMap = Object.fromEntries(run1.results.map((r) => [r.caseId, r.status]));
    assert.equal(stMap['TC-FLAKY'], 'FLAKY');
    assert.equal(stMap['TC-XFAIL'], 'EXPECTED_FAIL');
    assert.equal(stMap['TC-SKIP'], 'SKIPPED');

    const gateAllow = await evaluateGate(run1.dir);
    assert.equal(gateAllow.ok, true, JSON.stringify(gateAllow.reasons));
    const gateStrictFlaky = await evaluateGate(run1.dir, { failOnFlaky: true });
    assert.equal(gateStrictFlaky.ok, false);
    assert.ok(gateStrictFlaky.reasons.some((r) => r.includes('FLAKY_CASE_REJECTED:TC-FLAKY')));

    // 2. Honest UNSUPPORTED on headless-logic when visual matcher is invoked
    const unsupRun = await runProgrammaticTests({
      artifact: TARO_ARTIFACT,
      suiteName: 'unsup-suite',
      outDir,
      provider: 'headless-logic',
      defineSuite(t, expect) {
        t('visual check on logic provider', { id: 'TC-UNSUP', ac: 'AC-UNSUP' }, async ({ page }) => {
          await expect(page).toHaveNoOverflow();
        });
      }
    });
    assert.equal(unsupRun.results[0].status, 'UNSUPPORTED');
    const unsupGate = await evaluateGate(unsupRun.dir);
    assert.equal(unsupGate.ok, false);
    assert.ok(unsupGate.reasons.some((r) => r.includes('ASSERTION_UNSUPPORTED:TC-UNSUP')));

    // 3. Sharding 1/2 + 2/2 and cryptographically verified mergeShardRuns
    const defineSharded = (t, expect) => {
      t.beforeEach(async ({ mp }) => {
        await mp.mockRequest(/tab=all/, {
          code: 0,
          hasMore: false,
          items: [{ id: 'W1', title: '分片验证', status: 'pending', owner: '李工', priority: 'normal' }]
        });
      });
      for (const n of [1, 2, 3, 4]) {
        t(`shard case ${n}`, { id: `TC-S${n}`, ac: `AC-S${n}` }, async ({ page }) => {
          await expect(page).toHaveText('分片验证');
          expect(n).toBeGreaterThan(0);
        });
      }
    };
    const s1 = await runProgrammaticTests({
      artifact: TARO_ARTIFACT,
      suiteName: 'shard-prog',
      outDir,
      provider: 'headless-logic',
      shard: '1/2',
      defineSuite: defineSharded
    });
    const s2 = await runProgrammaticTests({
      artifact: TARO_ARTIFACT,
      suiteName: 'shard-prog',
      outDir,
      provider: 'headless-logic',
      shard: '2/2',
      defineSuite: defineSharded
    });
    assert.equal(s1.results.length, 2);
    assert.equal(s2.results.length, 2);
    const merged = await mergeShardRuns({ shardDirs: [s1.dir, s2.dir], outDir });
    assert.equal(merged.gate.ok, true, JSON.stringify(merged.gate.reasons));
    assert.deepEqual(
      merged.results.map((r) => r.caseId),
      ['TC-S1', 'TC-S2', 'TC-S3', 'TC-S4']
    );
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('v0.15 CLI `mp-headless test`: discovers *.spec.mjs via --test-dir and mp-test.config.mjs, filters via --grep, and seals run', async () => {
  const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v15-cli-'));
  const specsDir = path.join(workDir, 'specs');
  const runsDir = path.join(workDir, 'runs');
  await fs.mkdir(specsDir, { recursive: true });
  try {
    const testApiUrl = pathToFileURL(path.resolve('src/test.mjs')).href;
    const specFile = path.join(specsDir, 'orders.spec.mjs');
    await fs.writeFile(
      specFile,
      `
import { test, expect } from ${JSON.stringify(testApiUrl)};

test.describe('Taro CLI Spec', () => {
  test.beforeEach(async ({ mp }) => {
    await mp.mockRequest(/tab=all/, {
      code: 0,
      hasMore: false,
      items: [
        { id: 'WO-1', title: 'CLI发现测试', status: 'pending', owner: '张工', priority: 'high' },
        { id: 'WO-2', title: '次要工单', status: 'done', owner: '王工', priority: 'normal' }
      ]
    });
    await mp.mockRequest(/tab=pending/, {
      code: 0,
      hasMore: false,
      items: [{ id: 'WO-1', title: 'CLI发现测试', status: 'pending', owner: '张工', priority: 'high' }]
    });
  });

  test('filters pending items [smoke]', { id: 'TC-CLI-1', ac: 'AC-CLI-1' }, async ({ page }) => {
    await expect(page).toHaveText('CLI发现测试');
    await page.getByText('待处理').tap();
    await expect(page).toHaveText('共 1 条');
    await expect(page).not.toHaveText('次要工单');
  });

  test('secondary check [nightly]', { id: 'TC-CLI-2', ac: 'AC-CLI-2' }, async ({ page }) => {
    await expect(page).toHaveText('次要工单');
  });
});
`
    );

    const cfgPath = path.join(workDir, 'mp-test.config.mjs');
    await fs.writeFile(
      cfgPath,
      `export default {
  artifact: ${JSON.stringify(TARO_ARTIFACT)},
  testDir: './specs',
  outDir: './runs',
  projects: [
    { name: 'smoke', provider: 'headless-logic', strictMocks: true }
  ]
};
`
    );

    const discovered = await discoverTestFiles({ testDir: specsDir });
    assert.deepEqual(discovered, [specFile]);

    const { stdout } = await execFileAsync(
      process.execPath,
      [CLI_PATH, 'test', '--config', cfgPath, '--project', 'smoke', '--grep', 'smoke'],
      { timeout: 30000 }
    );
    const out = JSON.parse(stdout);
    assert.equal(out.ok, true, JSON.stringify(out.reasons));
    assert.equal(out.summary.cases, 1);
    assert.equal(out.summary.passedCases, 1);
    assert.equal(out.discoveredFiles.length, 1);
    await fs.access(out.htmlReport);
    await fs.access(out.junitXml);
    await fs.access(out.prSummary);
  } finally {
    await fs.rm(workDir, { recursive: true, force: true });
  }
});

test('v0.15 3-Stack Benchmark (--quick --no-write) runs Native + Taro + UniApp Vue 3 cleanly', async () => {
  const { stdout } = await execFileAsync(process.execPath, [BENCH_SCRIPT, '--quick', '--no-write'], {
    cwd: path.resolve('.'),
    timeout: 60000
  });
  const report = JSON.parse(stdout);
  assert.equal(report.allPassed, true, JSON.stringify(report));
  assert.equal(report.stacks.native.headlessLogicWarm.pass, 2);
  assert.equal(report.stacks.taro.headlessLogicWarm.pass, 2);
  assert.equal(report.stacks.taro.browserVisualWarm.pass, 1);
  assert.equal(report.stacks.uniappVue3.headlessLogicWarm.pass, 2);
  assert.equal(report.stacks.uniappVue3.browserVisualWarm.pass, 1);
  assert.equal(report.stacks.taro.mcp.warmPoolHit, true);
  assert.equal(report.stacks.uniappVue3.mcp.warmPoolHit, true);
});
