import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  registerCleanup,
  runCleanups,
  getActiveCleanupCount
} from '../src/core/lifecycle.mjs';
import { createMcpToolset } from '../src/mcp/tools.mjs';
import { launchChromiumWithGuidance } from '../src/providers/browser-visual.mjs';
import { renderReportClientScript, serializeJsonForScriptTag } from '../src/core/report/report-client-script.mjs';
import { generateHtmlReport } from '../src/core/html-report.mjs';
import { runProgrammaticTests } from '../src/core/test-runner.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';
import { getSimulatorAdapterInfo } from '../src/core/simulator-adapter.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const NATIVE_ARTIFACT = path.join(REPO_ROOT, 'fixtures/native-demo');

test('P0-1 Lifecycle cleanup registry runs LIFO, respects unregister(), and bounds slow teardowns', async () => {
  const before = getActiveCleanupCount();
  const order = [];

  const u1 = registerCleanup('first', async () => {
    order.push('first');
  });
  const u2 = registerCleanup('second-unregistered', async () => {
    order.push('should-not-run');
  });
  const u3 = registerCleanup('third', async () => {
    order.push('third');
  });

  assert.equal(getActiveCleanupCount(), before + 3);
  u2();
  assert.equal(getActiveCleanupCount(), before + 2);

  const res = await runCleanups('test-signal', { timeoutMs: 1000 });
  assert.equal(res.ran, 2);
  assert.deepEqual(res.errors, []);
  assert.deepEqual(order, ['third', 'first']);
  assert.equal(getActiveCleanupCount(), 0);
  // Idempotent unregister after cleanup
  u1();
  u3();

  // Timeout resilience: hanging cleanup does not stall shutdown
  registerCleanup('hanging', () => new Promise(() => {}));
  const t0 = Date.now();
  const res2 = await runCleanups('timeout-test', { timeoutMs: 260 });
  const elapsed = Date.now() - t0;
  assert.equal(res2.ran, 1);
  assert.ok(elapsed < 1500, `Expected bounded cleanup timeout, took ${elapsed}ms`);
});

test('P0-2 MCP session manager enforces maxSessions LRU eviction and idle TTL reaping', async () => {
  const toolset = createMcpToolset({
    maxSessions: 2,
    sessionIdleTtlMs: 250,
    warmPoolMaxSize: 2,
    warmPoolTtlMs: 500,
    reaperIntervalMs: 80
  });

  try {
    const launch = async () => {
      const res = await toolset.callTool('mp_launch', {
        artifact: NATIVE_ARTIFACT,
        provider: 'headless-logic',
        skipRiskScan: true,
        skipInitialSnapshot: true
      });
      assert.ok(!res.isError, `mp_launch failed: ${res.content[0].text}`);
      return JSON.parse(res.content[0].text);
    };

    const s1 = await launch();
    await new Promise((r) => setTimeout(r, 15));
    const s2 = await launch();

    // Touch s1 so s2 becomes the LRU victim
    await new Promise((r) => setTimeout(r, 15));
    const snap1 = await toolset.callTool('mp_snapshot', { sessionId: s1.sessionId });
    assert.ok(!snap1.isError);

    // Launching s3 with maxSessions=2 must evict s2 (LRU), keeping s1 + s3
    const s3 = await launch();
    assert.ok(Array.isArray(s3.evictedSessionIds) && s3.evictedSessionIds.includes(s2.sessionId),
      `Expected LRU eviction of ${s2.sessionId}, got ${JSON.stringify(s3.evictedSessionIds)}`);

    const stats1 = toolset.getStats();
    assert.equal(stats1.activeSessions, 2);
    assert.ok(stats1.totalEvictedLru >= 1);

    // Evicted s2 must reject cleanly
    const evictedCheck = await toolset.callTool('mp_snapshot', { sessionId: s2.sessionId });
    assert.equal(evictedCheck.isError, true);

    // Wait past idle TTL (250ms) and verify periodic reaper clears sessions
    await new Promise((r) => setTimeout(r, 420));
    const statsAfterTtl = toolset.getStats();
    assert.equal(statsAfterTtl.activeSessions, 0, `Expected idle TTL reaping to 0 sessions, got ${JSON.stringify(statsAfterTtl)}`);
    assert.ok(statsAfterTtl.totalEvictedTtl >= 2);
  } finally {
    await toolset.closeAll();
  }
});

test('P0-3 HTML Report 2.0 & script serialization neutralize XSS payloads and produce valid JS', async () => {
  const payload = `</script><img src=x onerror="alert('xss')" data-q='single'>`;
  const serialized = serializeJsonForScriptTag({ msg: payload, lineSep: 'a\u2028b\u2029c' });
  assert.equal(serialized.includes('</script'), false);
  assert.equal(serialized.includes('<img'), false);

  const clientJs = renderReportClientScript([
    [
      {
        step: 1,
        op: `tap'"><img src=x onerror=alert(1)>`,
        target: payload,
        status: 'PASS',
        durationMs: 12,
        screenshot: 'javascript:alert(1)',
        pageData: { evil: payload }
      }
    ]
  ]);
  // Must parse cleanly as valid JavaScript
  new Function(clientJs);
  assert.equal(clientJs.includes('</script'), false);

  // Full end-to-end report generation with XSS payloads in suite & case title
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v18-xss-'));
  try {
    const out = await runProgrammaticTests({
      artifact: NATIVE_ARTIFACT,
      outDir: tmpDir,
      provider: createHeadlessLogicProvider(),
      suiteName: `XSS-Suite ${payload}`,
      defineSuite(t, e) {
        t(`Case ${payload}`, async ({ page }) => {
          await e(page).toHaveRoute('/pages/index/index');
        });
      }
    });
    const html = await generateHtmlReport(out.dir);
    assert.equal(html.includes('<img src=x onerror='), false, 'Raw unescaped <img> tag leaked into report.html');
    assert.equal(html.includes(`</script><img`), false, 'Raw </script> breakout leaked into report.html');
    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    assert.equal(scriptMatches.length, 1);
    new Function(scriptMatches[0][1]);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('P0-4 Missing browser error gives actionable MP_BROWSER_NOT_FOUND remediation steps', async () => {
  await assert.rejects(
    () => launchChromiumWithGuidance({ executablePath: '/nonexistent/path/to/chrome-binary-12345', headless: true }),
    (err) => {
      assert.equal(err.code, 'MP_BROWSER_NOT_FOUND');
      assert.ok(err.message.includes('npx playwright-core install chromium'));
      assert.ok(err.message.includes('PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH'));
      assert.ok(err.message.includes('--provider headless-logic'));
      return true;
    }
  );
});

test('P1 Engineering Guardrails: SimulatorAdapter boundary & `npm run check` pass cleanly', async () => {
  const adapterInfo = getSimulatorAdapterInfo();
  assert.equal(adapterInfo.id, 'mpcore');
  assert.deepEqual(adapterInfo.packages, ['@mpcore/simulator', '@mpcore/test']);

  const { stdout } = await execFileAsync(process.execPath, [path.join(REPO_ROOT, 'scripts/check-engineering.mjs')], {
    cwd: REPO_ROOT,
    timeout: 30000
  });
  const report = JSON.parse(stdout);
  assert.equal(report.ok, true, `Engineering check failed: ${JSON.stringify(report.errors)}`);
  assert.deepEqual(report.errors, []);
  assert.ok(report.checkedFiles.src >= 30);
});

test('UX contrast exemption (placeholder/disabled), Report 2.0 failure triage card, ai-summary.json & MCP mp_ux_audit', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v18-ux-ai-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v18-ux-runs-'));
  try {
    await fs.mkdir(path.join(proj, 'pages/index'), { recursive: true });
    await fs.writeFile(path.join(proj, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }));
    await fs.writeFile(path.join(proj, 'app.js'), 'App({});');
    await fs.writeFile(path.join(proj, 'pages/index/index.json'), '{}');
    await fs.writeFile(
      path.join(proj, 'pages/index/index.wxss'),
      [
        '.page { padding: 24rpx; background: #ffffff; }',
        '.input-placeholder { color: #cccccc; font-size: 28rpx; }',
        '.disabled-btn { color: #cccccc; background: #f5f5f5; font-size: 28rpx; height: 24px; }',
        '.real-bad-contrast { color: #dddddd; background: #ffffff; font-size: 28rpx; }',
        '.real-ok { color: #111827; font-size: 32rpx; }'
      ].join('\n')
    );
    await fs.writeFile(
      path.join(proj, 'pages/index/index.wxml'),
      [
        '<view class="page">',
        '  <view class="real-ok">UX 降噪与 AI 闭环测试</view>',
        '  <view class="input-placeholder">请输入姓名占位符</view>',
        '  <button class="disabled-btn" disabled="true">禁用按钮占位</button>',
        '  <view class="real-bad-contrast">正式低对比正文</view>',
        '</view>'
      ].join('\n')
    );
    await fs.writeFile(
      path.join(proj, 'pages/index/index.js'),
      `Page({
        onLoad() {
          wx.request({ url: 'https://api.example.test/init?open_id=secret_openid_xyz', method: 'GET' });
        }
      });`
    );

    // 1. Failing programmatic run must emit ai-summary.json (redacted) and failure triage card in report.html
    const out = await runProgrammaticTests({
      artifact: proj,
      outDir: runsDir,
      provider: createBrowserVisualProvider(),
      uxAudit: true,
      trace: 'retain-on-failure',
      defineSuite(t, e) {
        t('intentional failure with UX audit', { id: 'TC-TRIAGE-1', ac: 'AC-TRIAGE' }, async ({ page }) => {
          await e(page).toHaveText('NEVER_PRESENT_TEXT', { timeout: 150 });
        });
      }
    });

    const aiSummaryPath = path.join(out.dir, 'ai-summary.json');
    const aiSummaryRaw = await fs.readFile(aiSummaryPath, 'utf8');
    assert.equal(aiSummaryRaw.includes('secret_openid_xyz'), false, 'ai-summary.json must never leak secrets');
    const aiSummary = JSON.parse(aiSummaryRaw);
    assert.equal(aiSummary.schemaVersion, 1);
    assert.equal(aiSummary.counts.failed, 1);
    assert.equal(aiSummary.failures[0].caseId, 'TC-TRIAGE-1');
    assert.ok(aiSummary.failures[0].failedStep);
    assert.ok(aiSummary.failures[0].unmatchedRequests.length >= 1);
    assert.ok(aiSummary.nextActions.length >= 1);

    // UX audit must exempt placeholder & disabled elements while still flagging real low-contrast text
    const contrastIssues = (out.results[0].uxAudit?.issues || []).filter((i) => i.rule === 'color-contrast');
    assert.equal(contrastIssues.some((i) => i.text.includes('占位符')), false, 'placeholder text must be exempt from color-contrast');
    assert.equal(contrastIssues.some((i) => i.text.includes('禁用按钮')), false, 'disabled button must be exempt from color-contrast');
    assert.equal(contrastIssues.some((i) => i.text.includes('正式低对比正文')), true, 'real low-contrast text must still be flagged');

    // Report 2.0 must include the one-stop failure triage card and valid JS
    const html = await generateHtmlReport(out.dir);
    assert.ok(html.includes('fail-triage-card'));
    assert.ok(html.includes('一站式失败根因诊断'));
    assert.ok(html.includes('ai-summary.json'));
    const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
    new Function(scriptMatches[0][1]);

    // 2. MCP tool #13 mp_ux_audit: honest error on headless-logic, full scorecard + PNG on browser-visual
    const toolset = createMcpToolset();
    try {
      const lRes = await toolset.callTool('mp_launch', { artifact: proj, provider: 'headless-logic', skipRiskScan: true });
      const lId = JSON.parse(lRes.content[0].text).sessionId;
      const logicUx = await toolset.callTool('mp_ux_audit', { sessionId: lId });
      assert.equal(logicUx.isError, true);
      assert.ok(logicUx.content[0].text.includes('UNSUPPORTED_CAPABILITY'));

      const vRes = await toolset.callTool('mp_launch', { artifact: proj, provider: 'browser-visual', skipRiskScan: true });
      const vId = JSON.parse(vRes.content[0].text).sessionId;
      const visualUx = await toolset.callTool('mp_ux_audit', { sessionId: vId, includeScreenshot: true });
      assert.ok(!visualUx.isError, `mp_ux_audit failed: ${visualUx.content[0].text}`);
      const uxPayload = JSON.parse(visualUx.content[0].text);
      assert.equal(typeof uxPayload.score, 'number');
      assert.ok(uxPayload.issues.some((i) => i.rule === 'color-contrast' && i.text.includes('正式低对比正文')));
      assert.equal(uxPayload.issues.some((i) => i.rule === 'color-contrast' && i.text.includes('占位符')), false);
      assert.ok(visualUx.content.some((c) => c.type === 'image' && c.mimeType === 'image/png'));

      // mp_verify_gate must return aiSummaryPath & inline aiSummary
      const gateRes = await toolset.callTool('mp_verify_gate', {
        artifact: proj,
        provider: 'headless-logic',
        contract: {
          schemaVersion: 2,
          name: 'mcp-ai-summary-check',
          requirements: ['AC-1'],
          cases: [
            {
              id: 'TC-1',
              ac: 'AC-1',
              route: '/pages/index/index',
              steps: [{ op: 'text', expected: 'UX 降噪与 AI 闭环测试' }]
            }
          ]
        }
      });
      assert.ok(!gateRes.isError);
      const gatePayload = JSON.parse(gateRes.content[0].text);
      assert.ok(gatePayload.aiSummaryPath && gatePayload.aiSummaryPath.endsWith('ai-summary.json'));
      assert.equal(gatePayload.aiSummary.ok, true);
    } finally {
      await toolset.closeAll();
    }
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});
