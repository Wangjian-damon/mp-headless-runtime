import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  createHeadlessLogicProvider,
  createBrowserVisualProvider,
  runContract,
  evaluateGate,
  buildAiRunSummary
} from '../src/sdk.mjs';
import { generatePrSummary } from '../src/core/ci-export.mjs';
import { createMcpToolset } from '../src/mcp/tools.mjs';
import { isSensitiveKey, redactString, redactUrl } from '../src/core/redaction.mjs';
import { buildRouteWxmlBindingsFromVirtualFiles } from '../src/core/observability.mjs';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function createV20Fixture(rootDir) {
  await fs.mkdir(path.join(rootDir, 'pages/home'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'pages/detail'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'pkgA/pages/promo'), { recursive: true });

  await fs.writeFile(
    path.join(rootDir, 'app.json'),
    JSON.stringify(
      {
        pages: ['pages/home/index', 'pages/detail/index'],
        subPackages: [{ root: 'pkgA', pages: ['pages/promo/index'] }]
      },
      null,
      2
    )
  );
  await fs.writeFile(
    path.join(rootDir, 'app.js'),
    `App({ __runtimeIdentity: { buildNonce: 'v20-gate-test', sentinelCheck: (s) => 'V20:' + s } });`
  );
  await fs.writeFile(path.join(rootDir, 'app.wxss'), 'page { background: #ffffff; color: #111827; font-size: 16px; }\n');

  await fs.writeFile(
    path.join(rootDir, 'pages/home/index.wxml'),
    `<view class="wrap"><text class="title">{{title}}</text><button class="go-btn" bindtap="onGo">去详情</button></view>`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/home/index.wxss'),
    `.wrap { padding: 20px; } .title { font-size: 18px; color: #111827; } .go-btn { min-height: 48px; min-width: 140px; background: #1d4ed8; color: #ffffff; }`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/home/index.js'),
    `Page({
      data: { title: 'Init' },
      onLoad() {
        for (let i = 0; i < 3; i++) {
          wx.request({
            url: 'https://api.example.test/v20/feed',
            method: 'GET',
            success: (res) => {
              if (i === 0) {
                this.setData({
                  title: (res.data && res.data.title) || 'Ready',
                  unusedCacheBlob: 'Z'.repeat(2048)
                });
              }
            }
          });
        }
      },
      onGo() {
        wx.navigateTo({ url: '/pages/detail/index' });
      }
    });`
  );
  await fs.writeFile(path.join(rootDir, 'pages/home/index.json'), '{}');

  await fs.writeFile(path.join(rootDir, 'pages/detail/index.wxml'), '<view><text>Detail Ready</text></view>');
  await fs.writeFile(path.join(rootDir, 'pages/detail/index.js'), 'Page({ data: {} });');
  await fs.writeFile(path.join(rootDir, 'pages/detail/index.json'), '{}');

  await fs.writeFile(path.join(rootDir, 'pkgA/pages/promo/index.wxml'), '<view><text>Promo</text></view>');
  await fs.writeFile(path.join(rootDir, 'pkgA/pages/promo/index.js'), 'Page({ data: {} });');
  await fs.writeFile(path.join(rootDir, 'pkgA/pages/promo/index.json'), '{}');
}

test('v0.20.0: Report 3.0 Quality Gate thresholds (minRouteCoverage, minUxScore, maxUxErrors, failOnPerfWarnings) + CLI + PR/AI summaries', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v20-gate-'));
  const appDir = path.join(tmp, 'miniapp');
  const outDir = path.join(tmp, 'runs');
  try {
    await createV20Fixture(appDir);

    const contract = {
      schemaVersion: 2,
      name: 'v20-quality-gate',
      requirements: ['AC-V20-01'],
      cases: [
        {
          id: 'TC-V20-01',
          ac: 'AC-V20-01',
          route: '/pages/home/index',
          mocks: {
            request: [{ urlRegex: 'api\\.example\\.test/v20/feed', response: { title: '首页加载完成' } }]
          },
          steps: [
            { op: 'waitText', expected: '首页加载完成' },
            { op: 'tap', className: 'go-btn' },
            { op: 'routeAssert', expectedRoute: '/pages/detail/index', expectedDepth: 2 }
          ]
        }
      ]
    };

    // 1. Headless run (no uxAudit): minUxScore must reject honestly with UX_AUDIT_REQUIRED_FOR_THRESHOLD
    const headlessRun = await runContract({
      artifact: appDir,
      contract,
      outDir,
      provider: createHeadlessLogicProvider()
    });
    const gateNeedUx = await evaluateGate(headlessRun.dir, { minUxScore: 70 });
    assert.equal(gateNeedUx.ok, false);
    assert.ok(gateNeedUx.reasons.some((r) => r.startsWith('UX_AUDIT_REQUIRED_FOR_THRESHOLD')));

    // Route coverage is 2/3 = 66.7%: threshold 60 passes, threshold 80 fails
    const gateCovPass = await evaluateGate(headlessRun.dir, { minRouteCoverage: 60 });
    assert.equal(gateCovPass.ok, true);
    assert.equal(gateCovPass.summary.qualityThresholds.minRouteCoverage.pass, true);

    const gateCovFail = await evaluateGate(headlessRun.dir, { minRouteCoverage: 80 });
    assert.equal(gateCovFail.ok, false);
    assert.ok(gateCovFail.reasons.some((r) => r.startsWith('ROUTE_COVERAGE_BELOW_THRESHOLD:66.7%<80%')));

    // CLI `gate --min-route-coverage` enforces threshold and sets exit code 1 on violation
    const cliPath = path.join(REPO_ROOT, 'src/cli.mjs');
    const cliPass = await execFileAsync(process.execPath, [
      cliPath, 'gate', '--run', headlessRun.dir, '--min-route-coverage', '60'
    ]);
    assert.equal(JSON.parse(cliPass.stdout).ok, true);

    let cliFailed = false;
    try {
      await execFileAsync(process.execPath, [
        cliPath, 'gate', '--run', headlessRun.dir, '--min-route-coverage', '90'
      ]);
    } catch (err) {
      cliFailed = true;
      assert.equal(err.code, 1);
      const parsed = JSON.parse(err.stdout);
      assert.equal(parsed.ok, false);
      assert.ok(parsed.reasons.some((r) => r.startsWith('ROUTE_COVERAGE_BELOW_THRESHOLD')));
    }
    assert.equal(cliFailed, true);

    // 2. Browser-visual run with uxAudit=true: verify minUxScore, maxUxErrors, failOnPerfWarnings, PR summary & AI summary
    const visualRun = await runContract({
      artifact: appDir,
      contract,
      outDir,
      provider: createBrowserVisualProvider({ device: 'iphone-15-pro' }),
      uxAudit: true
    });

    const gatePerfFail = await evaluateGate(visualRun.dir, {
      minRouteCoverage: 80,
      minUxScore: 99,
      maxUxErrors: 0,
      failOnPerfWarnings: true
    });
    assert.equal(gatePerfFail.ok, false);
    assert.ok(gatePerfFail.reasons.some((r) => r.startsWith('ROUTE_COVERAGE_BELOW_THRESHOLD')));
    assert.ok(gatePerfFail.reasons.some((r) => r.startsWith('UX_SCORE_BELOW_THRESHOLD')));
    assert.ok(gatePerfFail.reasons.some((r) => r.startsWith('PERF_WARNINGS_DETECTED')));
    assert.equal(gatePerfFail.summary.qualityThresholds.failOnPerfWarnings.pass, false);

    // PR summary surfaces threshold scorecard
    const prMd = await generatePrSummary(visualRun.dir, { minRouteCoverage: 80, failOnPerfWarnings: true });
    assert.ok(prMd.includes('质量门禁阈值'));
    assert.ok(prMd.includes('路由覆盖率 66.7%'));
    assert.ok(prMd.includes('性能告警'));

    // AI summary surfaces suggestedCoverageTests + gateReasons + actionable nextActions
    const ai = buildAiRunSummary({ manifest: visualRun.manifest, results: visualRun.results, gate: gatePerfFail });
    assert.ok(Array.isArray(ai.suggestedCoverageTests) && ai.suggestedCoverageTests.length === 1);
    assert.equal(ai.suggestedCoverageTests[0].route, '/pkgA/pages/promo/index');
    assert.equal(ai.suggestedCoverageTests[0].package, 'pkgA');
    assert.ok(ai.gateReasons.some((r) => r.startsWith('PERF_WARNINGS_DETECTED')));
    assert.ok(ai.nextActions.some((a) => a.includes('suggestedCoverageTests')));
    assert.ok(ai.nextActions.some((a) => a.includes('failOnPerfWarnings')));
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v0.20.0: MCP mp_verify_gate thresholds + coverage self-healing & mp_ux_audit perfAudit breakdown', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v20-mcp-'));
  const appDir = path.join(tmp, 'miniapp');
  const outDir = path.join(tmp, 'runs');
  const toolset = createMcpToolset();
  const callTool = async (name, args) => {
    const res = await toolset.callTool(name, args);
    assert.notEqual(res.isError, true, `MCP tool ${name} returned error: ${JSON.stringify(res)}`);
    const txt = res.content.find((c) => c.type === 'text')?.text || '{}';
    return JSON.parse(txt);
  };

  try {
    await createV20Fixture(appDir);

    // 1. mp_verify_gate with Report 3.0 thresholds
    const gateRes = await callTool('mp_verify_gate', {
      artifact: appDir,
      outDir,
      provider: 'browser-visual',
      uxAudit: true,
      minRouteCoverage: 90,
      failOnPerfWarnings: true,
      contract: {
        schemaVersion: 2,
        name: 'mcp-v20-gate',
        requirements: ['AC-MCP-V20'],
        cases: [
          {
            id: 'TC-MCP-V20',
            ac: 'AC-MCP-V20',
            route: '/pages/home/index',
            mocks: { request: [{ urlRegex: 'api\\.example\\.test/v20/feed', response: { title: 'MCP首页' } }] },
            steps: [
              { op: 'waitText', expected: 'MCP首页' },
              { op: 'text', expected: 'MCP首页' }
            ]
          }
        ]
      }
    });
    assert.equal(gateRes.ok, false);
    assert.equal(gateRes.routeCoverage.coveredCount, 1);
    assert.equal(gateRes.routeCoverage.totalDeclaredRoutes, 3);
    assert.equal(gateRes.suggestedCoverageTests.length, 2);
    assert.ok(gateRes.reasons.some((r) => r.startsWith('ROUTE_COVERAGE_BELOW_THRESHOLD')));
    assert.ok(gateRes.reasons.some((r) => r.startsWith('PERF_WARNINGS_DETECTED')));

    // 2. Live mp_launch (browser-visual) -> mp_ux_audit returns structured perfAudit breakdown
    const launched = await callTool('mp_launch', {
      artifact: appDir,
      provider: 'browser-visual',
      route: '/pages/home/index',
      mocks: [{ urlRegex: 'api\\.example\\.test/v20/feed', response: { title: 'Live MCP' } }]
    });
    const audit = await callTool('mp_ux_audit', { sessionId: launched.sessionId });
    assert.ok(audit.perfAudit, 'mp_ux_audit should return perfAudit breakdown');
    assert.ok(audit.perfAudit.redundantSetDataCount >= 1);
    assert.ok(audit.perfAudit.duplicateRequestCount >= 1);
    assert.ok(audit.perfAudit.issues.some((i) => i.rule === 'redundant-setdata'));
    assert.ok(audit.perfAudit.issues.some((i) => i.rule === 'duplicate-network-request'));
  } finally {
    await callTool('mp_close', { all: true, releasePool: true }).catch(() => {});
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v0.20.0: Hot-path optimizations preserve 100% redaction semantics and WeakMap WXML binding cache', () => {
  // 1. Memoized isSensitiveKey accuracy (repeated calls + benign keys)
  for (let i = 0; i < 5; i += 1) {
    assert.equal(isSensitiveKey('open_id'), true);
    assert.equal(isSensitiveKey('operNo'), true);
    assert.equal(isSensitiveKey('custNo'), true);
    assert.equal(isSensitiveKey('accessToken'), true);
    assert.equal(isSensitiveKey('orderId'), false);
    assert.equal(isSensitiveKey('detail'), false);
    assert.equal(isSensitiveKey('sid'), false);
  }

  // 2. Fast-path redactString & redactUrl catch every secret class without false negatives
  assert.equal(redactString('PASS'), 'PASS');
  assert.equal(redactString('Bearer secretToken999'), 'Bearer [REDACTED]');
  assert.equal(redactString('bAsIc dXNlcjpwYXNz'), 'bAsIc [REDACTED]');
  assert.equal(
    redactString('tok eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.signatureVal12345'),
    'tok [REDACTED_JWT]'
  );
  assert.equal(redactString('{"operNo":1000000001,"orderId":"ORD-1"}').includes('1000000001'), false);
  assert.equal(redactString('{\\"open_id\\":\\"wx_secret_123\\"}').includes('wx_secret_123'), false);
  assert.equal(redactString('pwd=abc'), 'pwd=[REDACTED]');
  assert.equal(redactUrl('https://api.test/a?open_id=xyz123&page=1'), 'https://api.test/a?open_id=[REDACTED]&page=1');

  // 3. WeakMap cache in buildRouteWxmlBindingsFromVirtualFiles returns cached entry object
  const vf = new Map([
    ['pages/home/index.wxml', '<view><text>{{title}}</text><text>{{subtitle}}</text></view>']
  ]);
  const first = buildRouteWxmlBindingsFromVirtualFiles(vf, ['/pages/home/index']);
  const second = buildRouteWxmlBindingsFromVirtualFiles(vf, ['/pages/home/index']);
  assert.deepEqual(first['/pages/home/index'].bindings.sort(), ['subtitle', 'title']);
  assert.equal(first['/pages/home/index'], second['/pages/home/index'], 'repeated lookup should hit WeakMap cache');
});
