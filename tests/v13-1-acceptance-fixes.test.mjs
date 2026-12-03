import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runContract } from '../src/core/runner.mjs';
import { evaluateGate } from '../src/core/gate.mjs';
import { generateHtmlReport } from '../src/core/html-report.mjs';
import { generatePrSummary } from '../src/core/ci-export.mjs';
import { analyzeContractCapabilities } from '../src/core/contract.mjs';
import { isSensitiveKey, redactSensitiveData, redactUrl } from '../src/core/redaction.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';
import {
  createBrowserVisualProvider,
  convertRpxToPx,
  sanitizeWxmlToHtml
} from '../src/providers/browser-visual.mjs';
import { createMcpToolset } from '../src/mcp/tools.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve('src/cli.mjs');

async function writeProjectFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
}

// 1x1 valid PNG (used for testing inline rpx image sizing in browser-visual)
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAoAAAAKCAYAAACNMs+9AAAAFklEQVR42mP8z8BQz0AEYBxVSF+FABJADveWkH6oAAAAAElFTkSuQmCC';

test('v0.13.1 P1-1: Preflight capability check detects provider/contract mismatch, warns in manifest/pr-summary/report, and supports --fail-fast-unsupported', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v131-p1-1-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v131-p1-1-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'preflight', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/index.wxml': '<view><text>首页就绪</text></view>',
      'pages/index/index.js': 'Page({});'
    });

    const visualContract = {
      schemaVersion: 2,
      name: 'visual-contract',
      requirements: ['AC-VIS', 'AC-LOGIC'],
      cases: [
        {
          id: 'TC-VIS',
          ac: 'AC-VIS',
          route: '/pages/index/index',
          steps: [
            { op: 'text', expected: '首页就绪' },
            { op: 'layoutAssert', check: 'noHorizontalOverflow' },
            { op: 'screenshot' }
          ]
        },
        {
          id: 'TC-LOGIC',
          ac: 'AC-LOGIC',
          route: '/pages/index/index',
          steps: [{ op: 'text', expected: '首页就绪' }]
        }
      ]
    };

    const hlProvider = createHeadlessLogicProvider();
    const preflight = analyzeContractCapabilities(visualContract, hlProvider.name, hlProvider.capabilities());
    assert.equal(preflight.compatible, false);
    assert.equal(preflight.unsupportedCases, 1);
    assert.equal(preflight.compatibleCases, 1);
    assert.deepEqual(preflight.missingCapabilities.sort(), ['layout', 'screenshot']);
    assert.ok(preflight.recommendation.includes('browser-visual'));

    // 1. Default run records capabilityPreflight in manifest, pr-summary, and HTML report
    const res = await runContract({
      artifact: proj,
      contract: visualContract,
      outDir: runsDir,
      provider: hlProvider
    });
    assert.equal(res.manifest.capabilityPreflight.compatible, false);
    assert.equal(res.manifest.capabilityPreflight.unsupportedCases, 1);
    const prSummary = await generatePrSummary(res.dir);
    assert.ok(prSummary.includes('Provider 能力不匹配提示'));
    assert.ok(prSummary.includes('browser-visual'));
    const html = await generateHtmlReport(res.dir);
    assert.ok(html.includes('Provider 能力不匹配提醒'));

    // 2. failFastUnsupported aborts upfront before creating a run directory or running any case
    await assert.rejects(
      () =>
        runContract({
          artifact: proj,
          contract: visualContract,
          outDir: runsDir,
          provider: hlProvider,
          failFastUnsupported: true
        }),
      (err) => err.code === 'CAPABILITY_MISMATCH' && err.message.includes('browser-visual')
    );

    // 3. CLI --fail-fast-unsupported exits 2 cleanly with actionable message on stderr
    const contractFile = path.join(runsDir, 'visual-contract.json');
    await fs.writeFile(contractFile, JSON.stringify(visualContract));
    let cliErr = null;
    try {
      await execFileAsync(process.execPath, [
        CLI_PATH,
        'run',
        '--artifact', proj,
        '--contract', contractFile,
        '--provider', 'headless-logic',
        '--fail-fast-unsupported',
        '--out', runsDir
      ]);
    } catch (e) {
      cliErr = e;
    }
    assert.ok(cliErr, 'CLI with --fail-fast-unsupported should abort non-zero');
    assert.equal(cliErr.code, 2);
    assert.ok(cliErr.stderr.includes('CAPABILITY_MISMATCH'));
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.13.1 P1-2: Unified redaction masks open_id/union_id/uin/sessionId/phone/cardNo across results.json, traces/*.json, report.html, and MCP without breaking live assertions or benign keys', async () => {
  // 1. Unit-level segment safety checks (catch real secrets, never false-positive benign keys)
  for (const secretKey of [
    'open_id',
    'openid',
    'openId',
    'wx_openid',
    'union_id',
    'unionid',
    'unionId',
    'uin',
    'userUin',
    'wx_uin',
    'sessionId',
    'session_id',
    'sessionKey',
    'session_key',
    'phone',
    'phoneNumber',
    'mobile',
    'mobileNo',
    'tel',
    'card_no',
    'cardNo',
    'bankCard',
    'bank_account',
    'id_card',
    'access_token',
    'x-auth-token',
    'password'
  ]) {
    assert.equal(isSensitiveKey(secretKey), true, `expected sensitive key to match: ${secretKey}`);
  }
  for (const benignKey of ['sid', 'uid', 'genuine', 'building', 'requiring', 'hotel', 'detail', 'author', 'amount', 'acct', 'title', 'status']) {
    assert.equal(isSensitiveKey(benignKey), false, `benign key must NOT be falsely redacted: ${benignKey}`);
  }
  assert.equal(
    redactUrl('https://api.example.test/user?acct=001&open_id=wx_open_999&uin=123456&sessionId=sess_abc'),
    'https://api.example.test/user?acct=001&open_id=[REDACTED]&uin=[REDACTED]&sessionId=[REDACTED]'
  );

  // 2. End-to-end run with live requestAssert + storageAssert + trace + HTML report + MCP
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v131-p1-2-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v131-p1-2-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'redact', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/index.wxml': '<view><text>{{statusText}}</text></view>',
      'pages/index/index.js': `Page({
        data: { statusText: 'loading', sid: '_n1', genuine: true, open_id: 'mp_headless_openid_001' },
        onLoad() {
          wx.setStorageSync('sessionId', 'sess_secret_777');
          wx.setStorageSync('acct', 'A-001');
          wx.request({
            url: 'https://api.example.test/profile?acct=001&open_id=mp_headless_openid_001&uin=888999',
            method: 'POST',
            header: { Authorization: 'Bearer live_bearer_secret_xyz' },
            data: {
              open_id: 'mp_headless_openid_001',
              union_id: 'union_secret_002',
              sessionId: 'sess_secret_777',
              phone: '13800138000',
              card_no: '6222020200001234',
              amount: 100
            },
            success: (res) => {
              this.setData({ statusText: '已加载:' + res.data.title });
            }
          });
        }
      });`
    });

    const contract = {
      schemaVersion: 2,
      name: 'redaction-e2e',
      requirements: ['AC-REDACT'],
      cases: [
        {
          id: 'TC-REDACT',
          ac: 'AC-REDACT',
          route: '/pages/index/index',
          mocks: {
            request: [
              {
                urlRegex: '/profile',
                method: 'POST',
                response: {
                  title: '报销单',
                  open_id: 'mp_headless_openid_001',
                  union_id: 'union_secret_002',
                  uin: '888999',
                  sessionId: 'sess_secret_777',
                  mobileNo: '13911112222',
                  detail: 'ok'
                }
              }
            ]
          },
          steps: [
            { op: 'waitText', expected: '已加载:报销单' },
            // Live assertions MUST still verify original unredacted payload/headers/storage!
            {
              op: 'requestAssert',
              urlIncludes: '/profile',
              method: 'POST',
              bodyContains: { open_id: 'mp_headless_openid_001', amount: 100 },
              headerContains: { authorization: 'Bearer live_bearer_secret_xyz' }
            },
            { op: 'storageAssert', key: 'sessionId', expected: 'sess_secret_777' }
          ]
        }
      ]
    };

    const res = await runContract({
      artifact: proj,
      contract,
      outDir: runsDir,
      provider: createHeadlessLogicProvider(),
      trace: 'on'
    });
    const gate = await evaluateGate(res.dir);
    assert.equal(gate.ok, true, JSON.stringify(gate.reasons));

    const resultsRaw = await fs.readFile(path.join(res.dir, 'results.json'), 'utf8');
    const traceRaw = await fs.readFile(path.join(res.dir, res.results[0].tracePath), 'utf8');
    const html = await generateHtmlReport(res.dir);

    const leakedTokens = [
      'mp_headless_openid_001',
      'union_secret_002',
      '888999',
      'sess_secret_777',
      '13800138000',
      '13911112222',
      '6222020200001234',
      'live_bearer_secret_xyz'
    ];
    for (const secret of leakedTokens) {
      assert.ok(!resultsRaw.includes(secret), `results.json leaked secret: ${secret}`);
      assert.ok(!traceRaw.includes(secret), `trace bundle leaked secret: ${secret}`);
      assert.ok(!html.includes(secret), `report.html leaked secret: ${secret}`);
    }

    // Benign fields remain intact
    const parsedResults = JSON.parse(resultsRaw);
    assert.equal(parsedResults[0].networkLogs[0].data.amount, 100);
    assert.equal(parsedResults[0].networkLogs[0].responseData.detail, 'ok');
    assert.equal(parsedResults[0].pageDataFinal.data.sid, '_n1');
    assert.equal(parsedResults[0].pageDataFinal.data.genuine, true);
    assert.equal(parsedResults[0].storageFinal.acct, 'A-001');
    assert.equal(parsedResults[0].storageFinal.sessionId, '[REDACTED]');

    // MCP mp_network & mp_inspect_state also redact secrets
    const toolset = createMcpToolset();
    try {
      const launched = JSON.parse(
        (
          await toolset.callTool('mp_launch', {
            artifact: proj,
            provider: 'headless-logic',
            mocks: contract.cases[0].mocks.request
          })
        ).content[0].text
      );
      const netText = (await toolset.callTool('mp_network', { sessionId: launched.sessionId })).content[0].text;
      const stateText = (await toolset.callTool('mp_inspect_state', { sessionId: launched.sessionId })).content[0].text;
      for (const secret of ['mp_headless_openid_001', 'union_secret_002', 'sess_secret_777', 'live_bearer_secret_xyz']) {
        assert.ok(!netText.includes(secret), `MCP mp_network leaked secret: ${secret}`);
        assert.ok(!stateText.includes(secret), `MCP mp_inspect_state leaked secret: ${secret}`);
      }
      await toolset.callTool('mp_close', { sessionId: launched.sessionId });
    } finally {
      await toolset.closeAll();
    }
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.13.1 P1-3 & OSS Regression #3: close() pending navigateTo cancellation routes to cleanupWarning instead of unhandledRejection (even with allowUnhandledRejections=false)', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v131-p1-3-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v131-p1-3-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'navclose', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/list/index', 'pages/apply/index'] }),
      'app.js': 'App({});',
      'pages/list/index.json': '{}',
      'pages/list/index.wxml': '<view><button bindtap="onReapply">重新申请</button><button bindtap="onBoom">业务报错</button></view>',
      'pages/list/index.js': `Page({
        onReapply() {
          // Promisified navigateTo (as in Taro.navigateTo) without .catch();
          // target page's onReady does not signal route completion (mirroring real-world Taro flows where
          // navigateTo remains unsettled when session.close() runs unloadAllPages -> beforeUnload).
          new Promise((resolve, reject) => {
            wx.navigateTo({
              url: '/pages/apply/index',
              success: resolve,
              fail: reject
            });
          });
        },
        onBoom() {
          Promise.reject(new Error('REAL_BUSINESS_REJECTION'));
        }
      });`,
      'pages/apply/index.json': '{}',
      'pages/apply/index.wxml': '<view><text>申请页</text></view>',
      'pages/apply/index.js': `Page({
        onReady() {
          // Simulate target page onReady aborting before simulator marks route complete
          throw new Error('simulated onReady abort');
        }
      });`
    });

    const contract = {
      schemaVersion: 2,
      name: 'close-nav-race',
      requirements: ['AC-CLOSE-NAV', 'AC-REAL-REJ'],
      cases: [
        {
          id: 'TC-CLOSE-NAV',
          ac: 'AC-CLOSE-NAV',
          route: '/pages/list/index',
          // Note: allowUnhandledRejections is intentionally NOT set (defaults to false)!
          steps: [
            { op: 'tap', text: '重新申请' },
            { op: 'routeAssert', expectedRoute: '/pages/apply/index', expectedDepth: 2 },
            { op: 'text', expected: '申请页' }
          ]
        },
        {
          id: 'TC-REAL-REJ',
          ac: 'AC-REAL-REJ',
          route: '/pages/list/index',
          steps: [
            { op: 'tap', text: '业务报错' },
            { op: 'text', expected: '重新申请' }
          ]
        }
      ]
    };

    const contractPath = path.join(runsDir, 'close-nav-contract.json');
    await fs.writeFile(contractPath, JSON.stringify(contract, null, 2));

    // Execute via real CLI subprocess under default Node rejection policy (no --unhandled-rejections=warn)
    let cliStdout = '';
    let cliExit = 0;
    try {
      const out = await execFileAsync(process.execPath, [
        CLI_PATH,
        'run',
        '--artifact', proj,
        '--contract', contractPath,
        '--provider', 'headless-logic',
        '--out', runsDir
      ]);
      cliStdout = out.stdout;
    } catch (err) {
      cliExit = err.code ?? 1;
      cliStdout = err.stdout || '';
    }
    assert.equal(cliExit, 1, 'suite should fail solely due to TC-REAL-REJ (not crash Node)');
    const parsedOut = JSON.parse(cliStdout);
    const runDir = parsedOut.dir;
    const results = JSON.parse(await fs.readFile(path.join(runDir, 'results.json'), 'utf8'));
    const navCase = results.find((r) => r.caseId === 'TC-CLOSE-NAV');
    const rejCase = results.find((r) => r.caseId === 'TC-REAL-REJ');

    // Teardown navigateTo cancel must stay PASS and never pollute unhandledRejections
    assert.equal(navCase.status, 'PASS', `expected PASS, got ${navCase.status}: ${navCase.errorMessage}`);
    assert.equal(navCase.unhandledRejections.length, 0);
    assert.ok(
      navCase.cleanupWarning?.message?.includes('navigateTo:fail target page was unloaded'),
      `expected cleanupWarning with navigateTo unload message, got: ${JSON.stringify(navCase.cleanupWarning)}`
    );

    // Events log records cleanupWarning (not unhandledRejection) for TC-CLOSE-NAV
    const eventsLines = (await fs.readFile(path.join(runDir, 'events.jsonl'), 'utf8'))
      .trim()
      .split('\n')
      .map(JSON.parse);
    assert.equal(
      eventsLines.filter((e) => e.caseId === 'TC-CLOSE-NAV' && e.kind === 'unhandledRejection').length,
      0
    );
    assert.ok(
      eventsLines.some(
        (e) =>
          e.caseId === 'TC-CLOSE-NAV' &&
          e.kind === 'cleanupWarning' &&
          String(e.message).includes('navigateTo:fail target page was unloaded')
      )
    );

    // Genuine execution-phase unhandledRejection MUST still fail as ERROR!
    assert.equal(rejCase.status, 'ERROR');
    assert.ok(rejCase.unhandledRejections.some((u) => u.message.includes('REAL_BUSINESS_REJECTION')));
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.13.1 OSS Regressions #1 & #2: Minimal standalone fixtures for WXML comments inside wx:if/wx:elif/wx:else chains and WXS .constructor + getRegExp semantics', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v131-oss-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v131-oss-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'oss-reg', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/branch.wxml': `
        <view class="branch">
          <!-- leading comment -->
          <text wx:if="{{mode === 'a'}}">BRANCH-A</text>
          <!-- comment between wx:if and wx:elif must not break conditional chain -->
          <text wx:elif="{{mode === 'b'}}">BRANCH-B</text>
          <!-- comment between wx:elif and wx:else -->
          <text wx:else>BRANCH-ELSE</text>
        </view>
      `,
      'pages/index/tools.wxs': `
        function inspectTypes(arr, obj, num, str, bool) {
          var d = getDate(1700000000000);
          var r = getRegExp('(\\w+)\\s+\\1', 'i');
          var r2 = getRegExp('\\\\d+\\.\\\\d+');
          return [
            arr.constructor,
            obj.constructor,
            num.constructor,
            str.constructor,
            bool.constructor,
            d.constructor,
            r.constructor,
            r.test('hi hi') ? 'BACKREF_OK' : 'BACKREF_FAIL',
            r2.test('12.34') ? 'DBL_OK' : 'DBL_FAIL'
          ].join('|');
        }
        module.exports = { inspectTypes: inspectTypes };
      `,
      'pages/index/index.wxml': `
        <wxs src="./tools.wxs" module="t" />
        <view>
          <include src="./branch.wxml" />
          <text class="wxs-out">{{t.inspectTypes(arr, obj, num, str, bool)}}</text>
          <button bindtap="nextMode">切换模式</button>
        </view>
      `,
      'pages/index/index.js': `Page({
        data: { mode: 'b', arr: [1], obj: { k: 1 }, num: 42, str: 'ok', bool: true },
        nextMode() {
          this.setData({ mode: 'other' });
        }
      });`
    });

    const contract = {
      schemaVersion: 2,
      name: 'oss-minimal-regressions',
      requirements: ['AC-OSS-WXML', 'AC-OSS-WXS'],
      cases: [
        {
          id: 'TC-OSS-1',
          ac: 'AC-OSS-WXML',
          route: '/pages/index/index',
          steps: [
            { op: 'text', expected: 'BRANCH-B' },
            { op: 'absentText', expected: 'BRANCH-A' },
            { op: 'absentText', expected: 'BRANCH-ELSE' },
            { op: 'tap', text: '切换模式' },
            { op: 'text', expected: 'BRANCH-ELSE' }
          ]
        },
        {
          id: 'TC-OSS-2',
          ac: 'AC-OSS-WXS',
          route: '/pages/index/index',
          steps: [
            {
              op: 'text',
              expected: 'Array|Object|Number|String|Boolean|Date|RegExp|BACKREF_OK|DBL_OK'
            }
          ]
        }
      ]
    };

    const res = await runContract({
      artifact: proj,
      contract,
      outDir: runsDir,
      provider: createHeadlessLogicProvider()
    });
    const gate = await evaluateGate(res.dir);
    assert.equal(gate.ok, true, JSON.stringify(gate.reasons));
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.13.1 P1-4 + P2-4 + P2-5 + wx.nextTick: startup wx shims (getScreenBrightness), nextTick selectComponent timing, direct initialRoute boot, render memoization, and fast MCP launch options', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v131-shims-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v131-shims-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'shims', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/home/index', 'pages/parser/index'] }),
      'app.js': 'App({ globalData: { homeLoaded: false } });',
      'components/my-parser/index.json': JSON.stringify({ component: true }),
      'components/my-parser/index.wxml': '<view><text>{{readyLabel}}</text></view>',
      'components/my-parser/index.js': `Component({
        data: { readyLabel: 'parser-idle' },
        methods: {
          initForm(label) {
            this.setData({ readyLabel: 'parser-ready:' + label });
          }
        }
      });`,
      'pages/home/index.json': '{}',
      'pages/home/index.wxml': '<view><text>HOME</text></view>',
      'pages/home/index.js': `Page({
        onLoad() {
          getApp().globalData.homeLoaded = true;
        }
      });`,
      'pages/parser/index.json': JSON.stringify({
        usingComponents: { 'my-parser': '/components/my-parser/index' }
      }),
      'pages/parser/index.wxml': `
        <view>
          <text>HOME_LOADED:{{homeLoaded}}</text>
          <text>BRIGHTNESS:{{brightness}}</text>
          <text>BATTERY:{{battery}}</text>
          <text>CAN_USE:{{canUseBrightness}}</text>
          <text>QUERY_ID:{{queryId}}</text>
          <my-parser wx:if="{{showParser}}" id="parser" />
        </view>
      `,
      'pages/parser/index.js': `Page({
        data: { homeLoaded: false, brightness: -1, battery: -1, canUseBrightness: false, queryId: '', showParser: false },
        async onLoad(options) {
          const canUseBrightness = wx.canIUse('getScreenBrightness');
          await wx.setScreenBrightness({ value: 0.65 });
          const brightRes = await wx.getScreenBrightness();
          const bat = wx.getBatteryInfoSync();
          wx.reportAnalytics('parser_open', { id: options.id || '' });
          wx.setKeepScreenOn({ keepScreenOn: true });
          this.setData({
            homeLoaded: Boolean(getApp().globalData.homeLoaded),
            brightness: brightRes.value,
            battery: bat.level,
            canUseBrightness,
            queryId: options.id || ''
          });
          // Simulate Taro/Vue microtask batched setData + wx.nextTick(() => selectComponent('#parser'))
          Promise.resolve().then(() => {
            this.setData({ showParser: true });
            wx.nextTick(() => {
              const comp = this.selectComponent('#parser');
              if (comp && typeof comp.initForm === 'function') {
                comp.initForm('示例账户');
              }
            });
          });
        }
      });`
    });

    const contract = {
      schemaVersion: 2,
      name: 'v131-shims-and-nexttick',
      bootMode: 'direct',
      requirements: ['AC-SHIMS'],
      cases: [
        {
          id: 'TC-SHIMS',
          ac: 'AC-SHIMS',
          route: '/pages/parser/index?id=P42',
          bootMode: 'direct',
          steps: [
            { op: 'waitText', expected: 'parser-ready:示例账户', timeoutMs: 3000 },
            // Direct initialRoute boot (bootMode: 'direct') must NOT have loaded pages/home/index first!
            { op: 'text', expected: 'HOME_LOADED:false' },
            { op: 'text', expected: 'BRIGHTNESS:0.65' },
            { op: 'text', expected: 'BATTERY:100' },
            { op: 'text', expected: 'CAN_USE:true' },
            { op: 'text', expected: 'QUERY_ID:P42' }
          ]
        }
      ]
    };

    const res = await runContract({
      artifact: proj,
      contract,
      outDir: runsDir,
      provider: createHeadlessLogicProvider()
    });
    const gate = await evaluateGate(res.dir);
    assert.equal(gate.ok, true, JSON.stringify(gate.reasons));

    // Verify render memoization returns identical reference when clean and fresh render after setData
    const hl = createHeadlessLogicProvider();
    const sess = await hl.open(proj, { route: '/pages/parser/index?id=M1' });
    try {
      await sess.waitText('parser-ready:示例账户', 3000);
      const r1 = sess.session.renderCurrentPage();
      const r2 = sess.session.renderCurrentPage();
      assert.strictEqual(r1, r2, 'consecutive clean renders must reuse memoized render result');
      const pages = sess.session.getCurrentPages();
      pages[pages.length - 1].setData({ queryId: 'M2' });
      const r3 = sess.session.renderCurrentPage();
      assert.notStrictEqual(r2, r3, 'setData must invalidate memoized render cache');
      assert.ok(r3.wxml.includes('QUERY_ID:M2'));
    } finally {
      await sess.close();
    }

    // Verify MCP mp_launch skipInitialSnapshot + skipRiskScan + initialSettleMs & mp_act includeSnapshot:false
    const toolset = createMcpToolset();
    try {
      const launchOut = JSON.parse(
        (
          await toolset.callTool('mp_launch', {
            artifact: proj,
            route: '/pages/parser/index?id=MCP9',
            provider: 'headless-logic',
            skipInitialSnapshot: true,
            skipRiskScan: true,
            initialSettleMs: 50
          })
        ).content[0].text
      );
      assert.equal(launchOut.snapshot, null);
      assert.equal(launchOut.snapshotSkipped, true);
      assert.equal(launchOut.riskProfile, null);
      assert.equal(launchOut.route, '/pages/parser/index');

      const waitOut = JSON.parse(
        (
          await toolset.callTool('mp_act', {
            sessionId: launchOut.sessionId,
            action: 'waitText',
            expected: 'parser-ready:示例账户',
            includeSnapshot: false
          })
        ).content[0].text
      );
      assert.equal(waitOut.ok, true);
      assert.equal(waitOut.snapshot, null);
      assert.equal(waitOut.snapshotSkipped, true);

      const snapOut = JSON.parse(
        (await toolset.callTool('mp_snapshot', { sessionId: launchOut.sessionId })).content[0].text
      );
      assert.ok(snapOut.snapshot.includes('parser-ready:示例账户'));
      assert.ok(snapOut.snapshot.includes('HOME_LOADED:false'));

      await toolset.callTool('mp_close', { sessionId: launchOut.sessionId });
    } finally {
      await toolset.closeAll();
    }
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.13.1 P2-1 Visual Fidelity: inline style rpx->px conversion, <image mode>, and component styleIsolation=shared in browser-visual', async () => {
  // 1. Unit check on convertRpxToPx & sanitizeWxmlToHtml
  assert.equal(convertRpxToPx('width: 32rpx; height: 64rpx;', 375), 'width: 16px; height: 32px;');
  const htmlUnit = sanitizeWxmlToHtml(
    '<view style="padding: 24rpx; border-radius: 16rpx"><image mode="aspectFit" style="width: 32rpx; height: 32rpx;" src="/assets/arrow.png" /></view>',
    'pages/index',
    new Map([['assets/arrow.png', `data:image/png;base64,${TINY_PNG_BASE64}`]]),
    375
  );
  assert.ok(htmlUnit.includes('padding: 12px; border-radius: 8px'), htmlUnit);
  assert.ok(htmlUnit.includes('width: 16px; height: 16px;'), htmlUnit);
  assert.ok(htmlUnit.includes('data:image/png;base64,'), htmlUnit);

  // 2. Real Chromium layout verification in browser-visual
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v131-visual-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'vis-rpx', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'assets/arrow.png': Buffer.from(TINY_PNG_BASE64, 'base64'),
      'components/trees/trees.json': JSON.stringify({ component: true, styleIsolation: 'shared' }),
      'components/trees/trees.wxml': `
        <view class="shared-card" style="padding: 20rpx; height: 100rpx;">
          <text class="shared-title">示例账户</text>
          <image class="arrow-icon" mode="aspectFit" style="width: 32rpx; height: 32rpx;" src="/assets/arrow.png" />
        </view>
      `,
      'components/trees/trees.wxss': '',
      'components/trees/trees.js': 'Component({});',
      'components/parser/parser.json': JSON.stringify({
        component: true,
        styleIsolation: 'shared',
        usingComponents: { trees: '../trees/trees' }
      }),
      'components/parser/parser.wxml': '<view class="parser-wrap"><trees /></view>',
      'components/parser/parser.wxss': '.shared-card { background: rgb(255, 240, 230); border-radius: 16rpx; display: flex; align-items: center; } .shared-title { font-size: 28rpx; }',
      'components/parser/parser.js': 'Component({});',
      'pages/index/index.json': JSON.stringify({ usingComponents: { parser: '/components/parser/parser' } }),
      'pages/index/index.wxml': '<view><parser /></view>',
      'pages/index/index.js': 'Page({});'
    });

    const bv = createBrowserVisualProvider();
    const sess = await bv.open(proj, { route: '/pages/index/index' });
    try {
      const metrics = await sess.browserPage.evaluate(() => {
        const img = document.querySelector('img.arrow-icon');
        const card = document.querySelector('.shared-card');
        const imgRect = img.getBoundingClientRect();
        const cardRect = card.getBoundingClientRect();
        const imgStyle = window.getComputedStyle(img);
        const cardStyle = window.getComputedStyle(card);
        return {
          imgW: Math.round(imgRect.width),
          imgH: Math.round(imgRect.height),
          objectFit: imgStyle.objectFit,
          cardH: Math.round(cardRect.height),
          cardBg: cardStyle.backgroundColor,
          cardRadius: cardStyle.borderRadius
        };
      });
      assert.equal(metrics.imgW, 16, `expected 32rpx -> 16px, got ${JSON.stringify(metrics)}`);
      assert.equal(metrics.imgH, 16, `expected 32rpx -> 16px, got ${JSON.stringify(metrics)}`);
      assert.equal(metrics.objectFit, 'contain');
      assert.equal(metrics.cardH, 50, `expected 100rpx -> 50px, got ${JSON.stringify(metrics)}`);
      assert.equal(metrics.cardBg, 'rgb(255, 240, 230)', 'styleIsolation=shared CSS from parser must apply inside nested trees');
      assert.equal(metrics.cardRadius, '8px');
    } finally {
      await sess.close();
    }
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
  }
});
