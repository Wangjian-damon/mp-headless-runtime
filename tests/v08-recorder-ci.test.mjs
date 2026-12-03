import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { startInteractiveRecorder } from '../src/core/recorder.mjs';
import { runContract } from '../src/core/runner.mjs';
import { evaluateGate } from '../src/core/gate.mjs';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';
import { runPlatformAcceptance } from '../src/core/platform-acceptance.mjs';

const TARO_ARTIFACT = path.resolve('fixtures/taro-app/dist/weapp');

test('v0.8: interactive Chromium recorder captures user clicks/assertions and exports a runnable passing contract + JS spec', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v08-rec-'));
  const outContract = path.join(tmpDir, 'recorded-contract.json');
  const outSpec = path.join(tmpDir, 'recorded-spec.mjs');
  const runsDir = path.join(tmpDir, 'runs');

  try {
    const mocks = [
      {
        urlRegex: 'tab=all&page=1',
        response: {
          code: 0,
          hasMore: false,
          items: [
            { id: 'WO-101', title: '修复支付回调超时', status: 'pending', owner: '张工', priority: 'high' },
            { id: 'WO-102', title: '巡检日志归档', status: 'done', owner: '李工', priority: 'normal' }
          ]
        }
      },
      {
        urlRegex: 'tab=pending&page=1',
        response: {
          code: 0,
          hasMore: false,
          items: [
            { id: 'WO-101', title: '修复支付回调超时', status: 'pending', owner: '张工', priority: 'high' }
          ]
        }
      }
    ];

    const recorded = await startInteractiveRecorder({
      artifact: TARO_ARTIFACT,
      route: '/pages/index/index',
      outContractPath: outContract,
      outSpecPath: outSpec,
      title: '录制测试：筛选待处理工单',
      mocks,
      headless: true,
      async onReady({ page, frame }) {
        // 1. Click "待处理" button inside the rendered mini-program phone frame
        await frame.getByText('待处理').first().click();
        await page.waitForFunction(() => document.getElementById('step-list')?.textContent?.includes('tap'));

        // 2. Switch to Assert Text mode and click "共 1 条" in the updated frame
        await page.click('#mode-assert');
        await frame.getByText('共 1 条').first().click();
        await page.waitForFunction(() => document.getElementById('step-list')?.textContent?.includes('共 1 条'));

        // 3. Add overflow & route assertions via Studio quick buttons
        await page.click('#btn-overflow');
        await page.click('#btn-route');
        await page.waitForFunction(() => document.getElementById('step-list')?.textContent?.includes('routeAssert'));

        // 4. Save & export contract
        await page.click('#btn-save');
      }
    });

    assert.equal(recorded.contractPath, outContract);
    assert.equal(recorded.specPath, outSpec);
    assert.ok(recorded.stepsCount >= 4);

    const exportedContract = JSON.parse(await fs.readFile(outContract, 'utf8'));
    assert.equal(exportedContract.title, '录制测试：筛选待处理工单');
    assert.ok(exportedContract.cases[0].steps.some((s) => s.op === 'tap'));
    assert.ok(exportedContract.cases[0].steps.some((s) => s.op === 'text' && s.expected.includes('共 1 条')));
    assert.ok(exportedContract.cases[0].steps.some((s) => s.op === 'layoutAssert' && s.check === 'noHorizontalOverflow'));
    assert.ok(exportedContract.cases[0].steps.some((s) => s.op === 'routeAssert'));

    const specSrc = await fs.readFile(outSpec, 'utf8');
    assert.ok(specSrc.includes('createSuite'));
    assert.ok(specSrc.includes('.expectNoOverflow()'));

    // 5. Replay the exported contract through the real browser-visual runner + SHA-256 gate!
    const replayRes = await runContract({
      artifact: TARO_ARTIFACT,
      contract: exportedContract,
      outDir: runsDir,
      provider: createBrowserVisualProvider()
    });
    const gate = await evaluateGate(replayRes.dir);
    assert.equal(gate.ok, true, JSON.stringify(gate.reasons));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('v0.9: CI templates (GitLab, GitHub Actions, Jenkins) and Windows acceptance script are present and well-formed', async () => {
  const gitlab = await fs.readFile(path.resolve('ci-templates/gitlab-ci.yml'), 'utf8');
  assert.ok(gitlab.includes('SHADOW_MODE'));
  assert.ok(gitlab.includes('policy --run'));
  assert.ok(gitlab.includes('junit: mp-artifacts/junit.xml'));

  const gha = await fs.readFile(path.resolve('ci-templates/github-actions.yml'), 'utf8');
  assert.ok(gha.includes('pr-summary.md'));
  assert.ok(gha.includes('report.html'));

  const jenkins = await fs.readFile(path.resolve('ci-templates/Jenkinsfile'), 'utf8');
  assert.ok(jenkins.includes('SHADOW_MODE'));
  assert.ok(jenkins.includes('junit'));

  const winScript = await fs.readFile(path.resolve('scripts/verify-windows.ps1'), 'utf8');
  assert.ok(winScript.includes('OutputEncoding'));
  assert.ok(winScript.includes('accept-platform'));
  assert.ok(winScript.includes('OpenReport'));

  const pilotRules = await fs.readFile(path.resolve('pilot-kit/PILOT-RULES.md'), 'utf8');
  assert.ok(pilotRules.includes('Mutation Check'));
  assert.ok(pilotRules.includes('AI 编码 Agent'));
  const workflowPrompt = await fs.readFile(path.resolve('pilot-kit/AI-WORKFLOW-STAGE-PROMPT.md'), 'utf8');
  assert.ok(workflowPrompt.includes('阶段 5：微信小程序质量门禁验证'));
  const scorecard = await fs.readFile(path.resolve('pilot-kit/PILOT-SCORECARD.md'), 'utf8');
  assert.ok(scorecard.includes('PILOT-SCORECARD'));
});

test('v0.9: accept-platform generates self-contained reviewer HTML (with screenshots & sign-off checklist) + machine JSON', async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v09-accept-'));
  try {
    const res = await runPlatformAcceptance({ rootDir: path.resolve('.'), outDir });
    assert.equal(res.summary.overallOk, true, JSON.stringify(res.summary.checks));
    assert.equal(res.summary.verdict, 'PLATFORM_ACCEPTANCE_PASS');
    assert.equal(res.summary.stats.requiredPassed, 5);
    assert.ok(res.summary.stats.screenshotsCaptured >= 1);

    const html = await fs.readFile(res.htmlPath, 'utf8');
    assert.ok(html.includes('平台实机验收评测单'));
    assert.ok(html.includes('人工评测签核清单'));
    assert.ok(html.includes('data:image/png;base64,'));
    assert.ok(html.includes('防篡改封签反向自检'));
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});
