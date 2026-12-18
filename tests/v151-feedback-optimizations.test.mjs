import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  runContract,
  runProgrammaticTests,
  evaluateGate,
  createHeadlessLogicProvider,
  analyzeArtifactRiskByRoute
} from '../src/sdk.mjs';
import { createMcpToolset } from '../src/mcp/tools.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  redactSensitiveData,
  redactForEvidence,
  redactContractForEvidence,
  collectSensitiveValues
} from '../src/core/redaction.mjs';
import { sha256, stableJson } from '../src/core/evidence.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve('src/cli.mjs');

async function withTmpDir(prefix, fn) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    return await fn(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

test('v151-S1.1: redaction preserves non-secret business shapes (regex, bool, counters, config objects, pre-masked values) while redacting real secrets', () => {
  const payload = {
    regexps: {
      phone: '^1[3|4|5|6|7|8|9][0-9]{9}$'
    },
    is_allow_modify_phone: true,
    pay_pwd_check_type: '0',
    mobile_homepage_config: {
      bannerTitle: '首页公告',
      enabled: true,
      nestedSecretToken: 'tok_nested_secret_999'
    },
    auth_config: {
      node_config_remark: '审批流说明',
      retryCount: 3
    },
    uin_counter: 0,
    allowancePyeAcctNo: '6230********2487',
    // Real secrets that MUST still be redacted
    realPhone: '13800138000',
    userPhone: 13800138000,
    operNo: 1000000001,
    rawBankCard: '6230123456782487',
    access_token: 'tok_real_secret_abc123',
    cvv: 456,
    customAllowedPhone: '13911112222'
  };

  const secrets = collectSensitiveValues(payload);
  // Pre-masked values and regex patterns MUST NOT taint global secret values
  assert.equal(secrets.has('^1[3|4|5|6|7|8|9][0-9]{9}$'), false);
  assert.equal(secrets.has('6230********2487'), false);
  assert.equal(secrets.has('13800138000'), true);
  assert.equal(secrets.has('tok_real_secret_abc123'), true);

  const stats = { count: 0, paths: [] };
  const redacted = redactForEvidence(payload, {
    extraSecretValues: secrets,
    allowlist: ['customAllowedPhone'],
    stats
  });

  // Non-secret fields preserved with original types
  assert.equal(redacted.regexps.phone, '^1[3|4|5|6|7|8|9][0-9]{9}$');
  assert.equal(redacted.is_allow_modify_phone, true);
  assert.equal(redacted.pay_pwd_check_type, '0');
  assert.deepEqual(redacted.auth_config, { node_config_remark: '审批流说明', retryCount: 3 });
  assert.equal(redacted.mobile_homepage_config.bannerTitle, '首页公告');
  assert.equal(redacted.mobile_homepage_config.enabled, true);
  assert.equal(redacted.mobile_homepage_config.nestedSecretToken, '[REDACTED]');
  assert.equal(redacted.uin_counter, 0);
  assert.equal(redacted.allowancePyeAcctNo, '6230********2487');
  assert.equal(redacted.customAllowedPhone, '13911112222');

  // Real secrets redacted
  assert.equal(redacted.realPhone, '[REDACTED]');
  assert.equal(redacted.userPhone, '[REDACTED]');
  assert.equal(redacted.operNo, '[REDACTED]');
  assert.equal(redacted.rawBankCard, '[REDACTED]');
  assert.equal(redacted.access_token, '[REDACTED]');
  assert.equal(redacted.cvv, '[REDACTED]');
  assert.ok(stats.count >= 6, `expected >= 6 redacted leaves, got ${stats.count}`);
  assert.ok(stats.paths.includes('realPhone'));
  assert.ok(stats.paths.includes('mobile_homepage_config.nestedSecretToken'));
});

test('v151-S1.2: typedPlaceholders emits semantic redacted markers when enabled', () => {
  const input = {
    userPhone: '13800138000',
    bankCardNo: '6222020200012345678',
    idCardNo: '110101199001011234',
    accessToken: 'tok_xyz_987654',
    operNo: '1000000001',
    password: 'mySecretPassword1!'
  };
  const out = redactSensitiveData(input, 0, { typedPlaceholders: true });
  assert.equal(out.userPhone, '[REDACTED:phone]');
  assert.equal(out.bankCardNo, '[REDACTED:card]');
  assert.equal(out.idCardNo, '[REDACTED:idcard]');
  assert.equal(out.accessToken, '[REDACTED:token]');
  assert.equal(out.operNo, '[REDACTED:account]');
  assert.equal(out.password, '[REDACTED:secret]');
});

test('v151-S1.3: manifest preserves contractSourceSha256 alongside redacted contractSha256 and redaction summary', async () => {
  await withTmpDir('mp-v151-sha-', async (tmp) => {
    const appDir = path.join(tmp, 'app');
    const runsDir = path.join(tmp, 'runs');
    await writeFiles(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});\n',
      'pages/index/index.json': JSON.stringify({}),
      'pages/index/index.wxml': '<view><text>{{title}}</text></view>',
      'pages/index/index.js': `Page({
        data: { title: 'INIT' },
        onLoad() {
          wx.request({
            url: 'https://api.local/config',
            success: (r) => this.setData({ title: r.data.auth_config?.node_config_remark || 'BAD' })
          });
        }
      });`
    });

    const contract = {
      schemaVersion: 2,
      name: 'v151-redaction-sha',
      requirements: ['AC-1'],
      cases: [
        {
          id: 'TC-1',
          ac: 'AC-1',
          route: '/pages/index/index',
          storage: { token: 'sec_live_token_999888' },
          mocks: {
            request: [
              {
                urlRegex: '/config',
                response: {
                  regexps: { phone: '^1[3-9]\\d{9}$' },
                  is_allow_modify_phone: true,
                  uin_counter: 0,
                  allowancePyeAcctNo: '6230********2487',
                  auth_config: { node_config_remark: 'CONFIG_OK' }
                }
              }
            ]
          },
          steps: [{ op: 'waitText', expected: 'CONFIG_OK' }, { op: 'text', expected: 'CONFIG_OK' }]
        }
      ]
    };

    const run = await runContract({
      artifact: appDir,
      outDir: runsDir,
      provider: createHeadlessLogicProvider(),
      contract
    });

    const manifest = JSON.parse(await fs.readFile(path.join(run.dir, 'manifest.json'), 'utf8'));
    const sealedContractRaw = await fs.readFile(path.join(run.dir, 'contract.json'), 'utf8');
    const sealedContract = JSON.parse(sealedContractRaw);

    // Gate must still pass with sealed contractSha256
    const gate = await evaluateGate(run.dir);
    assert.equal(gate.ok, true, `gate failed: ${JSON.stringify(gate.reasons)}`);

    // Sealed contractSha256 matches contract.json; contractSourceSha256 matches original contract and differs when redacted
    assert.equal(manifest.contractSha256, sha256(sealedContractRaw));
    assert.equal(typeof manifest.contractSourceSha256, 'string');
    assert.equal(manifest.contractSourceSha256.length, 64);
    assert.notEqual(manifest.contractSourceSha256, manifest.contractSha256);

    // Redaction summary reports accurate count & paths without false positives
    assert.equal(manifest.redactionCount, 1, `expected only token to be redacted, got paths: ${JSON.stringify(manifest.redactedPaths)}`);
    assert.ok(Array.isArray(manifest.redactedPaths));
    assert.ok(manifest.redactedPaths.some((p) => p.includes('token')));

    // Business config in sealed contract.json was NOT falsely redacted
    const mockResp = sealedContract.cases[0].mocks.request[0].response;
    assert.equal(mockResp.regexps.phone, '^1[3-9]\\d{9}$');
    assert.equal(mockResp.is_allow_modify_phone, true);
    assert.equal(mockResp.uin_counter, 0);
    assert.equal(mockResp.allowancePyeAcctNo, '6230********2487');
    assert.deepEqual(mockResp.auth_config, { node_config_remark: 'CONFIG_OK' });
    assert.equal(sealedContract.cases[0].storage.token, '[REDACTED]');
  });
});


function parseToolJson(res) {
  const txt = res?.content?.find((c) => c.type === 'text')?.text || '{}';
  return JSON.parse(txt);
}

test('v151-S2.1: analyzeArtifactRiskByRoute memoizes shared graph across 120 routes and supports single-route lazy mode', async () => {
  await withTmpDir('mp-v151-risk-perf-', async (tmp) => {
    const appDir = path.join(tmp, 'app');
    const pages = [];
    const files = {
      'app.js': 'App({});\n',
      'utils/shared-a.js': `const b = require('./shared-b'); module.exports = { run() { return b.ok(); } };\n`,
      'utils/shared-b.js': `module.exports = { ok() { return 1; } };\n`,
      'utils/pay-helper.js': `module.exports = { pay() { wx.requestPayment({}); } };\n`,
      'components/nav/index.json': JSON.stringify({ component: true, usingComponents: { badge: '../badge/index' } }),
      'components/nav/index.wxml': '<view class="nav"><badge /></view>',
      'components/nav/index.js': `const a = require('../../utils/shared-a'); Component({ attached() { a.run(); } });`,
      'components/badge/index.json': JSON.stringify({ component: true, usingComponents: { nav: '../nav/index' } }),
      'components/badge/index.wxml': '<view class="badge">1</view>',
      'components/badge/index.js': 'Component({});',
      'components/parser/parser.json': JSON.stringify({ component: true }),
      'components/parser/parser.wxml': '<view class="parser">P</view>',
      'components/parser/parser.js': 'Component({});'
    };

    for (let i = 0; i < 120; i += 1) {
      const p = i === 0 ? 'packageAllowance/pages/allowance/applyAllowance' : `pages/p${i}/index`;
      pages.push(p);
      const usingComponents = { nav: '/components/nav/index' };
      if (i === 0) usingComponents.parser = '/components/parser/parser';
      files[`${p}.json`] = JSON.stringify({ usingComponents });
      files[`${p}.wxml`] = i === 1 ? '<view><canvas id="c" /></view>' : '<view><nav /></view>';
      files[`${p}.js`] =
        i === 2
          ? `const pay = require('../../utils/pay-helper'); Page({ go() { pay.pay(); } });`
          : `const a = require('${i === 0 ? '../../../' : '../../'}utils/shared-a'); Page({ onLoad() { a.run(); } });`;
    }
    files['app.json'] = JSON.stringify({ pages });
    await writeFiles(appDir, files);

    const t0 = performance.now();
    const full = await analyzeArtifactRiskByRoute(appDir);
    const fullMs = performance.now() - t0;

    assert.equal(full.summary.totalRoutes, 120);
    assert.equal(full.routes['/packageAllowance/pages/allowance/applyAllowance'].riskLevel, 'MEDIUM');
    assert.deepEqual(full.routes['/packageAllowance/pages/allowance/applyAllowance'].complexParsers, ['parser']);
    assert.equal(full.routes['/pages/p1/index'].riskLevel, 'MEDIUM');
    assert.deepEqual(full.routes['/pages/p1/index'].bridgedComponents, ['canvas']);
    assert.equal(full.routes['/pages/p2/index'].riskLevel, 'HIGH');
    assert.ok(full.routes['/pages/p2/index'].strictNativeReasons.includes('api:wx.requestPayment'));
    assert.equal(full.routes['/pages/p3/index'].riskLevel, 'LOW');
    assert.ok(fullMs < 2000, `120-route memoized scan took too long: ${fullMs.toFixed(1)}ms`);

    // Single-route selective scan mode
    const partial = await analyzeArtifactRiskByRoute(appDir, {
      routes: ['/packageAllowance/pages/allowance/applyAllowance']
    });
    assert.deepEqual(Object.keys(partial.routes), ['/packageAllowance/pages/allowance/applyAllowance']);
    assert.equal(partial.routes['/packageAllowance/pages/allowance/applyAllowance'].requiresOfficialStrict, true);
  });
});

test('v151-S2.2: mp_launch returns structured stage timings (riskScanMs, providerOpenMs, snapshotMs, totalMs)', async () => {
  await withTmpDir('mp-v151-launch-timings-', async (tmp) => {
    const appDir = path.join(tmp, 'app');
    await writeFiles(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});\n',
      'pages/index/index.json': JSON.stringify({}),
      'pages/index/index.wxml': '<view><text>TIMING_OK</text></view>',
      'pages/index/index.js': 'Page({});'
    });

    const toolset = createMcpToolset();
    try {
      const res = parseToolJson(
        await toolset.callTool('mp_launch', {
          artifact: appDir,
          provider: 'headless-logic',
          route: '/pages/index/index'
        })
      );
      assert.ok(res.timings && typeof res.timings === 'object', `expected timings object, got ${JSON.stringify(res.timings)}`);
      for (const k of ['riskScanMs', 'providerOpenMs', 'snapshotMs', 'totalMs']) {
        assert.equal(typeof res.timings[k], 'number', `expected timings.${k} to be number`);
        assert.ok(res.timings[k] >= 0, `expected timings.${k} >= 0`);
      }
      assert.ok(res.timings.totalMs >= res.timings.providerOpenMs);

      const skipped = parseToolJson(
        await toolset.callTool('mp_launch', {
          artifact: appDir,
          provider: 'headless-logic',
          route: '/pages/index/index',
          skipRiskScan: true,
          skipInitialSnapshot: true
        })
      );
      assert.equal(skipped.timings.riskScanMs, 0);
    } finally {
      await toolset.closeAll();
    }
  });
});

test('v151-S2.3: CLI run/test support --route glob and --changed file-to-route filtering', async () => {
  await withTmpDir('mp-v151-route-filter-', async (tmp) => {
    const appDir = path.join(tmp, 'app');
    const runsDir = path.join(tmp, 'runs');
    const contractPath = path.join(tmp, 'contract.json');
    await writeFiles(appDir, {
      'app.json': JSON.stringify({
        pages: ['pages/home/index', 'packageAllowance/pages/allowance/applyAllowance', 'pages/profile/index']
      }),
      'app.js': 'App({});\n',
      'components/allowance-form/index.json': JSON.stringify({ component: true }),
      'components/allowance-form/index.wxml': '<view>FORM_COMP</view>',
      'components/allowance-form/index.js': 'Component({});',
      'pages/home/index.json': '{}',
      'pages/home/index.wxml': '<view>HOME_PAGE</view>',
      'pages/home/index.js': 'Page({});',
      'packageAllowance/pages/allowance/applyAllowance.json': JSON.stringify({
        usingComponents: { 'allowance-form': '/components/allowance-form/index' }
      }),
      'packageAllowance/pages/allowance/applyAllowance.wxml': '<view><allowance-form></allowance-form><text>ALLOWANCE_PAGE</text></view>',
      'packageAllowance/pages/allowance/applyAllowance.js': 'Page({});',
      'pages/profile/index.json': '{}',
      'pages/profile/index.wxml': '<view>PROFILE_PAGE</view>',
      'pages/profile/index.js': 'Page({});'
    });

    const contract = {
      schemaVersion: 2,
      name: 'route-filter-contract',
      requirements: ['AC-HOME', 'AC-ALLOW', 'AC-PROF'],
      cases: [
        { id: 'TC-HOME', ac: 'AC-HOME', route: '/pages/home/index', steps: [{ op: 'text', expected: 'HOME_PAGE' }] },
        {
          id: 'TC-ALLOW',
          ac: 'AC-ALLOW',
          route: '/packageAllowance/pages/allowance/applyAllowance',
          steps: [{ op: 'text', expected: 'ALLOWANCE_PAGE' }]
        },
        { id: 'TC-PROF', ac: 'AC-PROF', route: '/pages/profile/index', steps: [{ op: 'text', expected: 'PROFILE_PAGE' }] }
      ]
    };
    await fs.writeFile(contractPath, JSON.stringify(contract, null, 2), 'utf8');

    // 1. CLI run --route glob
    const routeOut = await execFileAsync(process.execPath, [
      CLI_PATH,
      'run',
      '--artifact',
      appDir,
      '--contract',
      contractPath,
      '--out',
      runsDir,
      '--route',
      '/packageAllowance/**'
    ]);
    const routeJson = JSON.parse(routeOut.stdout);
    assert.equal(routeJson.ok, true);
    const routeResults = JSON.parse(await fs.readFile(path.join(routeJson.dir, 'results.json'), 'utf8'));
    assert.deepEqual(routeResults.map((r) => r.caseId), ['TC-ALLOW']);

    // 2. CLI run --changed targeting shared component resolves dependent route
    const changedOut = await execFileAsync(process.execPath, [
      CLI_PATH,
      'run',
      '--artifact',
      appDir,
      '--contract',
      contractPath,
      '--out',
      runsDir,
      '--changed',
      'components/allowance-form/index.js'
    ]);
    const changedJson = JSON.parse(changedOut.stdout);
    assert.equal(changedJson.ok, true);
    const changedResults = JSON.parse(await fs.readFile(path.join(changedJson.dir, 'results.json'), 'utf8'));
    assert.deepEqual(changedResults.map((r) => r.caseId), ['TC-ALLOW']);

    // 3. Programmatic test runner supports routeFilter
    const progRun = await runProgrammaticTests({
      artifact: appDir,
      outDir: runsDir,
      provider: createHeadlessLogicProvider(),
      routeFilter: ['/pages/profile/*'],
      defineSuite(t, expect) {
        t('home test', { ac: 'AC-HOME', route: '/pages/home/index' }, async ({ page }) => {
          await expect(page.getByText('HOME_PAGE')).toBeVisible();
        });
        t('profile test', { ac: 'AC-PROF', route: '/pages/profile/index' }, async ({ page }) => {
          await expect(page.getByText('PROFILE_PAGE')).toBeVisible();
        });
      }
    });
    assert.deepEqual(progRun.results.map((r) => r.route), ['/pages/profile/index']);
  });
});

test('v151-S3.1: runner separates mock-miss rejections from business rejections and formats object rejections without [object Object]', async () => {
  await withTmpDir('mp-v151-rej-', async (tmp) => {
    const appDir = path.join(tmp, 'app');
    const runsDir = path.join(tmp, 'runs');
    const contractPath = path.join(tmp, 'contract.json');
    await writeFiles(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index', 'pages/biz/index'] }),
      'app.js': 'App({});\n',
      'pages/index/index.json': '{}',
      'pages/index/index.wxml': '<view><text>MOCK_MISS_PAGE</text></view>',
      'pages/index/index.js': `Page({
        onLoad() {
          for (let i = 0; i < 4; i += 1) {
            Promise.reject(new Error('No request mock matched in headless runtime: https://track.local/error_track'));
          }
        }
      });`,
      'pages/biz/index.json': '{}',
      'pages/biz/index.wxml': '<view><text>BIZ_ERR_PAGE</text></view>',
      'pages/biz/index.js': `Page({
        onLoad() {
          Promise.reject({
            cookies: [],
            data: { code: 500, msg: '系统异常', url: '/api/v1/submit' },
            errMsg: 'request:ok',
            header: {},
            statusCode: 200
          });
        }
      });`
    });

    const contract = {
      schemaVersion: 2,
      name: 'v151-rejections',
      requirements: ['AC-1', 'AC-2'],
      cases: [
        {
          id: 'TC-MOCK-MISS-ONLY',
          ac: 'AC-1',
          route: '/pages/index/index',
          steps: [{ op: 'text', expected: 'MOCK_MISS_PAGE' }]
        },
        {
          id: 'TC-BIZ-OBJ-REJ',
          ac: 'AC-2',
          route: '/pages/biz/index',
          allowUnhandledRejections: true,
          steps: [{ op: 'text', expected: 'BIZ_ERR_PAGE' }]
        }
      ]
    };
    await fs.writeFile(contractPath, JSON.stringify(contract, null, 2), 'utf8');

    const cliRes = await execFileAsync(process.execPath, [
      CLI_PATH,
      'run',
      '--artifact',
      appDir,
      '--contract',
      contractPath,
      '--out',
      runsDir
    ]);
    const parsedOut = JSON.parse(cliRes.stdout);
    assert.equal(parsedOut.ok, true);
    const results = JSON.parse(await fs.readFile(path.join(parsedOut.dir, 'results.json'), 'utf8'));
    const mockMissCase = results.find((r) => r.caseId === 'TC-MOCK-MISS-ONLY');
    const bizCase = results.find((r) => r.caseId === 'TC-BIZ-OBJ-REJ');

    // Mock-miss noise must NOT flood unhandledRejections or fail case when strictMocks=false
    assert.equal(mockMissCase.status, 'PASS');
    assert.equal(mockMissCase.unhandledRejections.length, 0);
    assert.ok(Array.isArray(mockMissCase.mockMissRejections));
    assert.equal(mockMissCase.mockMissRejections.length, 1, 'identical mock-miss endpoints should fold into 1 deduplicated entry');
    assert.equal(mockMissCase.mockMissRejections[0].count, 4);

    // Events should fold mock-miss to 1 event per case rather than 4+ duplicates
    const eventsRaw = await fs.readFile(path.join(parsedOut.dir, 'events.jsonl'), 'utf8');
    const events = eventsRaw.trim().split('\n').filter(Boolean).map(JSON.parse);
    const mockMissEventsForCase = events.filter((e) => e.kind === 'mockMissRejection' && e.caseId === 'TC-MOCK-MISS-ONLY');
    assert.equal(mockMissEventsForCase.length, 1);
    const manifest = JSON.parse(await fs.readFile(path.join(parsedOut.dir, 'manifest.json'), 'utf8'));
    assert.equal(manifest.mockMissRejectionsSummary.uniqueEndpoints, 1);
    assert.ok(manifest.mockMissRejectionsSummary.totalCount >= 4);

    // Business object rejection must have human-readable message (NEVER "[object Object]")
    assert.equal(bizCase.unhandledRejections.length, 1);
    const bizMsg = bizCase.unhandledRejections[0].message;
    assert.equal(bizMsg.includes('[object Object]'), false, `must not be [object Object], got: ${bizMsg}`);
    assert.ok(bizMsg.includes('系统异常'), `expected data.msg in rejection message, got: ${bizMsg}`);
    assert.equal(bizCase.unhandledRejections[0].kind, 'runtime');
  });
});

test('v151-S3.2: MCP groups duplicate unhandledRejections (top-N) and formats object reasons cleanly', async () => {
  await withTmpDir('mp-v151-mcp-rej-', async (tmp) => {
    const appDir = path.join(tmp, 'app');
    await writeFiles(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});\n',
      'pages/index/index.json': '{}',
      'pages/index/index.wxml': '<view><text>MCP_REJ_OK</text></view>',
      'pages/index/index.js': `Page({
        onLoad() {
          for (let i = 0; i < 6; i += 1) {
            Promise.reject(new Error('No request mock matched in headless runtime: https://track.local/ping'));
          }
          Promise.reject({ data: { msg: 'phone is not allowed to be empty', url: '/api/v1/cfca/user_contract' }, statusCode: 400 });
        }
      });`
    });

    const toolsUrl = new URL('../src/mcp/tools.mjs', import.meta.url).href;
    const probeScript = `
      import { createMcpToolset } from ${JSON.stringify(toolsUrl)};
      const toolset = createMcpToolset();
      try {
        const res = await toolset.callTool('mp_launch', {
          artifact: ${JSON.stringify(appDir)},
          provider: 'headless-logic',
          route: '/pages/index/index',
          initialSettleMs: 80
        });
        const launched = JSON.parse(res.content.find((c) => c.type === 'text').text);
        const diagRes = await toolset.callTool('mp_diagnose', { sessionId: launched.sessionId });
        const diag = JSON.parse(diagRes.content.find((c) => c.type === 'text').text);
        process.stdout.write(JSON.stringify({ launched, diag }));
      } finally {
        await toolset.closeAll();
      }
    `;
    const child = await execFileAsync(process.execPath, ['--input-type=module', '-e', probeScript]);
    const { launched, diag } = JSON.parse(child.stdout);

    assert.ok(Array.isArray(launched.unhandledRejections));
    assert.equal(launched.unhandledRejections.length, 2, `expected 2 grouped entries (1 runtime + 1 folded mock-miss), got ${JSON.stringify(launched.unhandledRejections)}`);
    assert.equal(launched.unhandledRejectionsTotal, 7);
    assert.equal(launched.unhandledRejections[0].kind, 'runtime');
    assert.ok(launched.unhandledRejections[0].message.includes('phone is not allowed to be empty'));
    assert.equal(launched.unhandledRejections[0].message.includes('[object Object]'), false);
    assert.equal(launched.unhandledRejections[1].kind, 'mock-miss');
    assert.equal(launched.unhandledRejections[1].count, 6);
    // mp_diagnose UNHANDLED_REJECTIONS finding should only report the 1 real runtime rejection
    const rejFinding = diag.findings.find((f) => f.category === 'UNHANDLED_REJECTIONS');
    assert.ok(rejFinding && rejFinding.summary.startsWith('1 unhandled Promise rejection'));
  });
});

test('v151-S4.1: mp_screenshot accepts path alias, aligns returned outPath/path, and rejects unknown arguments', async () => {
  await withTmpDir('mp-v151-shot-', async (tmp) => {
    const appDir = path.join(tmp, 'app');
    const customShotPath = path.join(tmp, 'nested', 'custom-shot.png');
    await writeFiles(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});\n',
      'pages/index/index.json': '{}',
      'pages/index/index.wxml': '<view style="padding:16px;color:#111;">SHOT_ALIAS_OK</view>',
      'pages/index/index.js': 'Page({});'
    });

    const toolset = createMcpToolset();
    try {
      const launched = parseToolJson(
        await toolset.callTool('mp_launch', {
          artifact: appDir,
          provider: 'browser-visual',
          route: '/pages/index/index',
          skipRiskScan: true
        })
      );

      // 1. Passing `path` alias writes PNG directly to customShotPath (NOT os.tmpdir())
      const shotRes = parseToolJson(
        await toolset.callTool('mp_screenshot', {
          sessionId: launched.sessionId,
          path: customShotPath,
          returnImage: false
        })
      );
      assert.equal(shotRes.path, customShotPath);
      assert.equal(shotRes.outPath, customShotPath);
      const stat = await fs.stat(customShotPath);
      assert.ok(stat.size > 100);

      // 2. Passing an unknown argument returns explicit error instead of silently ignoring
      const badRaw = await toolset.callTool('mp_screenshot', {
        sessionId: launched.sessionId,
        saveTo: path.join(tmp, 'ignored.png')
      });
      assert.equal(badRaw.isError, true);
      const badJson = parseToolJson(badRaw);
      assert.equal(badJson.code, 'UNKNOWN_TOOL_ARGUMENT');
      assert.ok(badJson.error.includes('saveTo'));
      assert.ok(badJson.error.includes('outPath'));
    } finally {
      await toolset.closeAll();
    }
  });
});

test('v151-S5.1: MCP mp_launch and mp_diagnose surface activeRouteRisk and complexParsers in handoff', async () => {
  await withTmpDir('mp-v151-route-risk-', async (tmp) => {
    const appDir = path.join(tmp, 'app');
    await writeFiles(appDir, {
      'app.json': JSON.stringify({ pages: ['packageAllowance/pages/allowance/applyAllowance'] }),
      'app.js': 'App({});\n',
      'components/parser/parser.json': JSON.stringify({ component: true }),
      'components/parser/parser.wxml': '<view class="parser">PARSER_READY</view>',
      'components/parser/parser.js': 'Component({});',
      'packageAllowance/pages/allowance/applyAllowance.json': JSON.stringify({
        usingComponents: { parser: '/components/parser/parser' }
      }),
      'packageAllowance/pages/allowance/applyAllowance.wxml': '<view><parser></parser></view>',
      'packageAllowance/pages/allowance/applyAllowance.js': 'Page({});'
    });

    const toolset = createMcpToolset();
    try {
      const launched = parseToolJson(
        await toolset.callTool('mp_launch', {
          artifact: appDir,
          provider: 'headless-logic',
          route: '/packageAllowance/pages/allowance/applyAllowance'
        })
      );
      const risk = launched.handoff?.activeRouteRisk;
      assert.ok(risk && typeof risk === 'object', `expected handoff.activeRouteRisk, got ${JSON.stringify(launched.handoff)}`);
      assert.equal(risk.route, '/packageAllowance/pages/allowance/applyAllowance');
      assert.equal(risk.riskLevel, 'MEDIUM');
      assert.equal(risk.requiresOfficialStrict, true);
      assert.equal(risk.requiresOfficialSmart, false);
      assert.deepEqual(risk.complexParsers, ['parser']);
      assert.ok(
        launched.handoff.activeRouteItems.some((item) => item.category === 'complex-parser'),
        `expected complex-parser item in handoff.activeRouteItems, got ${JSON.stringify(launched.handoff.activeRouteItems)}`
      );

      const diag = parseToolJson(
        await toolset.callTool('mp_diagnose', { sessionId: launched.sessionId })
      );
      assert.deepEqual(diag.handoff?.activeRouteRisk?.complexParsers, ['parser']);
    } finally {
      await toolset.closeAll();
    }
  });
});

test('v151-S5.2: mp_inspect_artifact and scanArtifactWxApiGaps disclose built-in wx shims & no-op stubs used by artifact', async () => {
  await withTmpDir('mp-v151-shims-inspect-', async (tmp) => {
    const appDir = path.join(tmp, 'app');
    await writeFiles(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': `App({
        onLaunch() {
          const um = wx.getUpdateManager();
          um.onCheckForUpdate(() => {});
          const log = wx.getRealtimeLogManager();
          log.info('boot');
          const v = wx.getStorageSync('non_existent');
          const sys = wx.getSystemInfoSync();
          this.globalData = { v, sdk: sys.SDKVersion };
        }
      });`,
      'pages/index/index.json': '{}',
      'pages/index/index.wxml': '<view><text>SHIM_AUDIT_OK</text></view>',
      'pages/index/index.js': 'Page({});'
    });

    const toolset = createMcpToolset();
    try {
      const inspected = parseToolJson(
        await toolset.callTool('mp_inspect_artifact', { artifact: appDir })
      );
      const gaps = inspected.wxApiGaps;
      assert.ok(Array.isArray(gaps.builtInShimsUsed), `expected wxApiGaps.builtInShimsUsed array, got ${JSON.stringify(gaps)}`);
      assert.ok(Array.isArray(gaps.noopStubsUsed), `expected wxApiGaps.noopStubsUsed array, got ${JSON.stringify(gaps)}`);
      const shimApis = gaps.builtInShimsUsed.map((s) => s.api);
      assert.ok(shimApis.includes('getStorageSync'), `missing getStorageSync in ${JSON.stringify(shimApis)}`);
      assert.ok(shimApis.includes('getUpdateManager'), `missing getUpdateManager in ${JSON.stringify(shimApis)}`);
      assert.ok(shimApis.includes('getRealtimeLogManager'), `missing getRealtimeLogManager in ${JSON.stringify(shimApis)}`);
      assert.ok(gaps.noopStubsUsed.some((s) => s.api === 'getRealtimeLogManager'));
    } finally {
      await toolset.closeAll();
    }
  });
});

test('v151-S5.3: deep Taro + Vue3 recursive <parser> regression fixture (100+ nested scopes) keeps compact WXML and fast renders', async () => {
  await withTmpDir('mp-v151-deep-parser-', async (tmp) => {
    const appDir = path.join(tmp, 'app');
    let fieldCounter = 0;
    function makeRecursiveTree(depth, maxDepth, branch) {
      if (depth >= maxDepth) {
        const leaves = [];
        for (let i = 0; i < 5; i += 1) {
          const idx = fieldCounter++;
          leaves.push({
            id: `fld_${idx}`,
            type: idx === 0 ? 'custom-select' : 'custom-input',
            label: idx === 0 ? '消费账户' : `字段${idx}`,
            placeholder: idx === 0 ? '请选择消费账户' : `请输入${idx}`
          });
        }
        return leaves;
      }
      return [0, 1].map((i) => ({
        id: `grp_${depth}_${branch}_${i}`,
        type: 'container',
        children: makeRecursiveTree(depth + 1, maxDepth, `${branch}_${i}`)
      }));
    }
    const tree = makeRecursiveTree(0, 4, 'r'); // 30 recursive <trees> + 80 leaf field components = 110+ nested scopes
    const siblings = Array.from({ length: 150 }, (_, i) => ({
      nn: 'view',
      sid: `_s_${i}`,
      cn: [{ nn: 'text', sid: `_t_${i}`, v: `item_${i}` }]
    }));

    await writeFiles(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/allowance/apply'] }),
      'app.js': 'App({});\n',
      'base.wxml': `
        <template name="taro_tmpl">
          <view class="taro-page">
            <block wx:for="{{root.cn}}" wx:key="sid">
              <block wx:if="{{item.nn === 'parser'}}">
                <parser id="parser" />
              </block>
              <view wx:else class="sib">
                <block wx:for="{{item.cn}}" wx:for-item="sub" wx:key="sid">
                  <text>{{sub.v}}</text>
                </block>
              </view>
            </block>
          </view>
        </template>
      `,
      'pages/allowance/apply.json': JSON.stringify({ usingComponents: { parser: '/components/parser/parser' } }),
      'pages/allowance/apply.wxml': '<import src="../../base.wxml" /><template is="taro_tmpl" data="{{root: root}}" />',
      'pages/allowance/apply.js': `Page({
        data: { root: { cn: [{ nn: 'parser', sid: '_p_0' }, ...${JSON.stringify(siblings)}] } }
      });`,
      'components/parser/parser.json': JSON.stringify({
        component: true,
        usingComponents: { trees: '/components/parser/trees/trees' }
      }),
      'components/parser/parser.wxml': '<view class="parser-box"><trees nodes="{{nodes}}"></trees></view>',
      'components/parser/parser.js': `Component({
        data: { nodes: ${JSON.stringify(tree)} },
        attached() { this.setData({ ready: true }); }
      });`,
      'components/parser/trees/trees.json': JSON.stringify({
        component: true,
        usingComponents: {
          trees: './trees',
          'custom-select': '/components/custom-select/index',
          'custom-input': '/components/custom-input/index'
        }
      }),
      'components/parser/trees/trees.wxml': `
        <block wx:for="{{nodes}}" wx:key="id">
          <view wx:if="{{item.type === 'container'}}" class="tree-node">
            <trees nodes="{{item.children}}"></trees>
          </view>
          <custom-select wx:elif="{{item.type === 'custom-select'}}" label="{{item.label}}" placeholder="{{item.placeholder}}"></custom-select>
          <custom-input wx:else label="{{item.label}}" placeholder="{{item.placeholder}}"></custom-input>
        </block>
      `,
      'components/parser/trees/trees.js': 'Component({ properties: { nodes: { type: Array, value: [] } }, attached() { this.setData({ tick: 1 }); } });',
      'components/custom-select/index.json': JSON.stringify({ component: true }),
      'components/custom-select/index.wxml': '<view class="cs"><text>{{label}}</text><view class="cs-btn" bindtap="pick">{{selected || placeholder}}</view></view>',
      'components/custom-select/index.js': `Component({
        properties: { label: String, placeholder: String },
        data: { selected: '' },
        methods: { pick() { this.setData({ selected: '建设银行' }); } }
      });`,
      'components/custom-input/index.json': JSON.stringify({ component: true }),
      'components/custom-input/index.wxml': '<view class="ci"><text>{{label}}</text><input placeholder="{{placeholder}}" /></view>',
      'components/custom-input/index.js': 'Component({ properties: { label: String, placeholder: String } });'
    });

    const provider = createHeadlessLogicProvider();
    const t0 = performance.now();
    const sess = await provider.open(appDir, {
      id: 'DEEP-PARSER',
      ac: 'AC-PERF',
      route: '/pages/allowance/apply',
      steps: []
    });
    try {
      const bootMs = performance.now() - t0;
      const rendered = sess.session.renderCurrentPage();
      const wxml = rendered.wxml;
      assert.ok(wxml.includes('消费账户'), 'deep recursive parser must render leaf label');
      assert.ok(wxml.length < 200000, `compact WXML regressed too large: ${wxml.length} chars`);
      assert.ok(bootMs < 5000, `deep recursive parser boot regressed: ${bootMs.toFixed(1)}ms`);

      // Steady-state re-render should be near-instant
      const tSteady0 = performance.now();
      sess.session.renderCurrentPage();
      const steadyMs = performance.now() - tSteady0;
      assert.ok(steadyMs < 100, `steady-state render regressed: ${steadyMs.toFixed(1)}ms`);

      // Interaction on nested leaf component inside 110+ recursive scopes
      await sess.tap({ text: '请选择消费账户' });
      const afterWxml = sess.session.renderCurrentPage().wxml;
      assert.ok(afterWxml.includes('建设银行'), 'tapping nested custom-select must update state');
    } finally {
      await sess.close();
      await provider.dispose?.();
    }
  });
});
