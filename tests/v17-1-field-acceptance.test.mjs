import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  createHeadlessLogicProvider,
  createBrowserVisualProvider,
  createHybridProvider,
  runContract,
  runProgrammaticTests,
  runDeviceMatrix,
  evaluateGate
} from '../src/sdk.mjs';
import { generateHtmlReport } from '../src/core/html-report.mjs';
import { isSensitiveKey, redactSensitiveData, redactString } from '../src/core/redaction.mjs';

const execFileAsync = promisify(execFile);

async function buildFieldAcceptanceArtifact(rootDir) {
  await fs.mkdir(path.join(rootDir, 'pages/entry'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'pages/detail'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'pages/hidden-test'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'pages/async-parser'), { recursive: true });

  await fs.writeFile(
    path.join(rootDir, 'app.json'),
    JSON.stringify({
      pages: [
        'pages/entry/index',
        'pages/detail/index',
        'pages/hidden-test/index',
        'pages/async-parser/index'
      ]
    })
  );
  await fs.writeFile(
    path.join(rootDir, 'app.js'),
    `App({
      globalData: {
        buildNonce: 'v171-field-nonce',
        annualContext: 'none',
        sentinelCheck(s) { return 'v171:' + s; }
      }
    });`
  );
  await fs.writeFile(path.join(rootDir, 'app.wxss'), 'page { background: #ffffff; color: #0f172a; font-size: 14px; padding: 12px; }');

  // 1. Entry page (initializes login guard & annual context on cold boot)
  await fs.writeFile(path.join(rootDir, 'pages/entry/index.json'), '{}');
  await fs.writeFile(path.join(rootDir, 'pages/entry/index.wxml'), '<view><text>入口页</text></view>');
  await fs.writeFile(
    path.join(rootDir, 'pages/entry/index.js'),
    `Page({
      onLoad() {
        const app = getApp();
        if (app && app.globalData) app.globalData.annualContext = '2026-CTX';
        wx.setStorageSync('loginGuardOk', 'yes');
        wx.request({ url: 'https://uat.example.test/api/bootstrap/config?custNo=C99887766', method: 'GET' });
      }
    });`
  );

  // 2. Detail page (reads entry-initialized context + sends & stores sensitive custNo/certNo/openid)
  await fs.writeFile(path.join(rootDir, 'pages/detail/index.json'), '{}');
  await fs.writeFile(
    path.join(rootDir, 'pages/detail/index.wxml'),
    `<view class="detail-page">
      <text class="ctx">ENTRY_CTX:{{ctx}}</text>
      <text class="guard">GUARD:{{guard}}</text>
      <text class="qid">QID:{{qid}}</text>
      <button class="btn-fetch" bindtap="onFetch">查询客户</button>
      <text class="done">{{done}}</text>
    </view>`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/detail/index.js'),
    `Page({
      data: { ctx: '', guard: '', qid: '', done: '', custNo: '', customerNo: '', certNo: '' },
      onLoad(query) {
        const app = getApp();
        this.setData({
          ctx: (app && app.globalData && app.globalData.annualContext) || 'none',
          guard: wx.getStorageSync('loginGuardOk') || 'no',
          qid: (query && query.id) || 'none'
        });
      },
      onFetch() {
        wx.request({
          url: 'https://uat.example.test/api/customer/info',
          method: 'POST',
          data: {
            custNo: 'CUST_SECRET_10086',
            customerNo: 'CUSTOMER_SECRET_20099',
            certNo: '440101199001019999',
            nestedJson: JSON.stringify({ custNo: 'NESTED_CUST_777', cifNo: 'CIF_888999' })
          },
          success: (res) => {
            this.setData({
              done: 'FETCH_OK',
              custNo: 'CUST_SECRET_10086',
              customerNo: 'CUSTOMER_SECRET_20099',
              certNo: '440101199001019999',
              acctNo: res.data && res.data.acctNo
            });
          }
        });
      }
    });`
  );

  // 3. Hidden projection & repeated tiny icons UX scoring cap page
  await fs.writeFile(path.join(rootDir, 'pages/hidden-test/index.json'), '{}');
  await fs.writeFile(
    path.join(rootDir, 'pages/hidden-test/index.wxss'),
    `.full-mask { position: fixed; left: 0; top: 0; right: 0; bottom: 0; z-index: 999; background: rgba(0,0,0,0.6); display: flex; }
     .under-btn { min-height: 46px; min-width: 140px; background: #1d4ed8; color: #ffffff; }
     .mini-icon { width: 16px; height: 16px; padding: 0; display: inline-block; }`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/hidden-test/index.wxml'),
    `<view class="hidden-page">
      <view class="full-mask hidden-mask" hidden="{{maskHidden}}">遮罩弹层内容</view>
      <view class="bare-hidden" hidden>裸hidden内容</view>
      <view class="visible-when-false" hidden="{{notHidden}}">false可见文案</view>
      <button class="under-btn" bindtap="onClickUnder">底层按钮 ({{clicks}})</button>
      <view class="icon-row">
        <button class="mini-icon" bindtap="onClickUnder">1</button>
        <button class="mini-icon" bindtap="onClickUnder">2</button>
        <button class="mini-icon" bindtap="onClickUnder">3</button>
        <button class="mini-icon" bindtap="onClickUnder">4</button>
        <button class="mini-icon" bindtap="onClickUnder">5</button>
        <button class="mini-icon" bindtap="onClickUnder">6</button>
        <button class="mini-icon" bindtap="onClickUnder">7</button>
        <button class="mini-icon" bindtap="onClickUnder">8</button>
        <button class="mini-icon" bindtap="onClickUnder">9</button>
        <button class="mini-icon" bindtap="onClickUnder">10</button>
      </view>
    </view>`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/hidden-test/index.js'),
    `Page({
      data: { maskHidden: true, notHidden: false, clicks: 0 },
      onClickUnder() { this.setData({ clicks: this.data.clicks + 1 }); }
    });`
  );

  // 4. Async parser mount page for waitForSelector
  await fs.writeFile(path.join(rootDir, 'pages/async-parser/index.json'), '{}');
  await fs.writeFile(
    path.join(rootDir, 'pages/async-parser/index.wxml'),
    `<view class="parser-page">
      <text class="loading-txt">加载中</text>
      <view wx:if="{{ready}}" id="parser" class="parser-ready-box">表单解析就绪</view>
    </view>`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/async-parser/index.js'),
    `Page({
      data: { ready: false },
      onLoad() {
        setTimeout(() => { this.setData({ ready: true }); }, 220);
      }
    });`
  );
}

test('v0.17.1 P0+P1+P2: bootMode entry-navigate default, hidden projection, custNo redaction, failing-trace preservation, UX score cap & waitForSelector', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v171-field-'));
  const artifactDir = path.join(tmpDir, 'miniapp');
  await buildFieldAcceptanceArtifact(artifactDir);

  try {
    // 1. P0: Default bootMode='entry-navigate' runs entry page before detail route; bootMode='direct' skips it
    const bootRes = await runProgrammaticTests({
      artifact: artifactDir,
      outDir: path.join(tmpDir, 'runs-boot'),
      provider: createHeadlessLogicProvider(),
      defineSuite(t, exp) {
        t('default entry-navigate preserves entry page globalData & storage + route query', { id: 'BOOT-DEFAULT', route: '/pages/detail/index?id=FIELD' }, async ({ page }) => {
          await exp(page).toHaveText('ENTRY_CTX:2026-CTX');
          await exp(page).toHaveText('GUARD:yes');
          await exp(page).toHaveText('QID:FIELD');
        });
        t('opt-in direct bootMode skips entry page', { id: 'BOOT-DIRECT', route: '/pages/detail/index?id=FAST', bootMode: 'direct' }, async ({ page }) => {
          await exp(page).toHaveText('ENTRY_CTX:none');
          await exp(page).toHaveText('GUARD:no');
          await exp(page).toHaveText('QID:FAST');
        });
      }
    });
    const bootGate = await evaluateGate(bootRes.dir);
    assert.equal(bootGate.ok, true, `bootMode gate failed: ${JSON.stringify(bootGate.reasons)}`);

    // 2. P1: hidden="true" & bare hidden hide masks cleanly while hidden="false" remains visible;
    //    tapping button under hidden mask succeeds; repeated tiny buttons do not crush UX score to 0;
    //    custNo / customerNo / certNo / cifNo / acctNo redacted in results, traces (stateDiff!), and report.html
    const visRes = await runProgrammaticTests({
      artifact: artifactDir,
      outDir: path.join(tmpDir, 'runs-vis'),
      provider: createBrowserVisualProvider({ device: 'iphone-15-pro' }),
      trace: 'on',
      uxAudit: true,
      defineSuite(t, exp) {
        t('hidden projection & UX score cap on repeated tiny buttons', { id: 'HIDDEN-UX', route: '/pages/hidden-test/index' }, async ({ page }) => {
          await exp(page.locator('.hidden-mask')).toBeHidden();
          await exp(page.locator('.bare-hidden')).toBeHidden();
          await exp(page.locator('.visible-when-false')).toBeVisible();
          // Button beneath hidden fixed mask must be clickable (NOT ACTIONABILITY_OBSCURED!)
          await page.locator('.under-btn').tap();
          await exp(page).toHaveText('底层按钮 (1)');
          const audit = await page.uxAudit({ minScore: 90, maxErrors: 0 });
          assert.equal(audit.pass, false);
          assert.ok(audit.errorCount >= 10, `Expected >=10 tiny button errors, got ${audit.errorCount}`);
          // Per-rule capped deduction keeps single-rule repetition score meaningful (> 50, NOT 0!)
          assert.ok(audit.score > 50 && audit.score < 90, `Expected per-rule capped UX score in (50,90), got ${audit.score}`);
        });

        t('custNo / customerNo / certNo / cifNo / acctNo redacted across network, pageData, stateDiff & report', { id: 'REDACT-CUST', route: '/pages/detail/index' }, async ({ mp, page }) => {
          await mp.mockRequest(/\/api\/customer\/info/, {
            code: 0,
            custNo: 'RESP_CUST_555666',
            acctNo: 'ACCT_SECRET_999000',
            openid: 'OPENID_SECRET_XYZ'
          }, { method: 'POST' });
          await page.locator('.btn-fetch').tap();
          await exp(page).toHaveText('FETCH_OK');
        });

        t('waitForSelector waits for async #parser mount cleanly', { id: 'WAIT-PARSER', route: '/pages/async-parser/index' }, async ({ page }) => {
          await page.waitForSelector('#parser', { state: 'visible', timeout: 3000 });
          await exp(page).toHaveText('表单解析就绪');
        });
      }
    });
    const visGate = await evaluateGate(visRes.dir);
    assert.equal(visGate.ok, true, `vis gate failed: ${JSON.stringify(visGate.reasons)}`);

    const resultsRaw = await fs.readFile(path.join(visRes.dir, 'results.json'), 'utf8');
    const htmlReport = await generateHtmlReport(visRes.dir);
    const resultsArr = JSON.parse(resultsRaw);
    const redactCase = resultsArr.find((r) => r.caseId === 'REDACT-CUST');
    const traceRaw = await fs.readFile(path.join(visRes.dir, redactCase.tracePath), 'utf8');

    for (const secret of [
      'CUST_SECRET_10086',
      'CUSTOMER_SECRET_20099',
      '440101199001019999',
      'NESTED_CUST_777',
      'CIF_888999',
      'RESP_CUST_555666',
      'ACCT_SECRET_999000',
      'OPENID_SECRET_XYZ',
      'C99887766'
    ]) {
      assert.equal(resultsRaw.includes(secret), false, `Secret leaked in results.json: ${secret}`);
      assert.equal(traceRaw.includes(secret), false, `Secret leaked in trace JSON: ${secret}`);
      assert.equal(htmlReport.includes(secret), false, `Secret leaked in report.html: ${secret}`);
    }

    // 3. P1 #5: Failing programmatic test retains step0-initial.png & gate NEVER fails with INVALID_OR_MISSING_EVIDENCE
    const failRes = await runProgrammaticTests({
      artifact: artifactDir,
      outDir: path.join(tmpDir, 'runs-fail-trace'),
      provider: createBrowserVisualProvider(),
      trace: 'retain-on-failure',
      retries: 1,
      defineSuite(t, exp) {
        t('intentional failure must preserve trace screenshots for gate', { id: 'FAIL-TRACE', route: '/pages/detail/index' }, async ({ page }) => {
          await exp(page).toHaveText('NEVER_EXISTS_TEXT', { timeout: 200 });
        });
      }
    });
    const failGate = await evaluateGate(failRes.dir);
    assert.equal(failGate.ok, false);
    assert.equal(failGate.layerVerdict, 'FAIL');
    assert.equal(
      failGate.reasons.some((r) => r.startsWith('INVALID_OR_MISSING_EVIDENCE') || r.startsWith('SCREENSHOT_HASH_MISMATCH')),
      false,
      `Gate must not report missing/corrupt trace screenshots on failed test, got: ${JSON.stringify(failGate.reasons)}`
    );

    // 4. P1 #4: Device matrix with uxAudit=true audits ALL cases (non-null uxScore, not missing)
    const matrixRes = await runDeviceMatrix({
      artifact: artifactDir,
      devices: ['iphone-se', 'iphone-15-pro'],
      outDir: path.join(tmpDir, 'matrix'),
      uxAudit: true,
      defineSuite(t, exp) {
        t('case without explicit page.uxAudit still gets auto UX score', { id: 'MAT-AUTO-UX', route: '/pages/hidden-test/index' }, async ({ page }) => {
          await exp(page.locator('.visible-when-false')).toBeVisible();
        });
      }
    });
    assert.equal(matrixRes.summary.ok, true);
    for (const dev of matrixRes.summary.devices) {
      const c = dev.cases[0];
      assert.equal(typeof c.uxScore, 'number', `Matrix case on ${dev.device.id} should have numeric uxScore`);
      assert.ok(c.uxScore > 50, `Expected capped UX score > 50 on ${dev.device.id}, got ${c.uxScore}`);
    }

    // 5. P2 #6: inspect CLI outputs deduplicated startupSummary with suggestedStartupMocks
    const { stdout: inspectOut } = await execFileAsync(
      process.execPath,
      [path.resolve('src/cli.mjs'), 'inspect', '--artifact', artifactDir]
    );
    const inspectJson = JSON.parse(inspectOut);
    assert.ok(inspectJson.startupSummary, 'inspect should include startupSummary');
    assert.ok(inspectJson.startupSummary.uniqueRequestEndpoints >= 1);
    assert.ok(Array.isArray(inspectJson.startupSummary.suggestedStartupMocks) && inspectJson.startupSummary.suggestedStartupMocks.length >= 1);
    assert.equal(inspectOut.includes('C99887766'), false, 'inspect output must redact query custNo');

    // 6. P2 #8: Reusable fixtures/native-hybrid-demo + fixtures/contracts/hybrid-eval.spec.mjs works with hybrid strict & smart
    const strictOfficialCalls = [];
    const strictHybrid = createHybridProvider({
      policy: 'strict',
      onOfficialUnavailable: 'fallback',
      primaryProvider: createHeadlessLogicProvider(),
      officialProvider: {
        name: 'official-ide',
        evidenceLevel: 'OFFICIAL_SIMULATOR',
        capabilities: () => ({ ...createHeadlessLogicProvider().capabilities(), nativeFidelity: true }),
        async open(_root, tc) {
          strictOfficialCalls.push(tc.id);
          throw Object.assign(new Error('OFFICIAL_IDE_BLOCKED: test stub'), { code: 'BLOCKED' });
        },
        async dispose() {}
      }
    });
    const hybridRun = await runProgrammaticTests({
      artifact: path.resolve('fixtures/native-hybrid-demo'),
      files: [path.resolve('fixtures/contracts/hybrid-eval.spec.mjs')],
      outDir: path.join(tmpDir, 'runs-native-fixture'),
      provider: strictHybrid
    });
    const hybridGate = await evaluateGate(hybridRun.dir);
    assert.equal(hybridGate.ok, true, `native-hybrid-demo failed: ${JSON.stringify(hybridGate.reasons)}`);
    assert.deepEqual(
      strictOfficialCalls.sort(),
      ['H-CANVAS', 'H-MAP', 'H-SKYLINE', 'H-VIDEO'],
      'Strict policy should route canvas/map/video/skyline to official-ide while keeping normal headless'
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('v0.17.2 P1 #3 Zero-Plaintext Redaction: operNo, replay-mocks open_id/union_id, deep nested JSON, diagnostics, unhandledRejections & route query across all evidence files', async () => {
  // 1. Unit checks for operNo/staffNo/empNo/tellerNo + inline/truncated/escaped/util.inspect strings
  for (const k of ['operNo', 'oper_no', 'operatorNo', 'operatorId', 'staffNo', 'empNo', 'tellerNo', 'clerkNo', 'open_id', 'union_id', 'custNo']) {
    assert.equal(isSensitiveKey(k), true, `expected sensitive key: ${k}`);
  }
  for (const k of ['sid', 'uid', 'genuine', 'detail', 'author', 'acct', 'orderId', 'caseId', 'status', 'amount']) {
    assert.equal(isSensitiveKey(k), false, `benign key must stay untouched: ${k}`);
  }

  // Truncated JSON, prefixed console log, double-escaped JSON, util.inspect single-quote, numeric operNo, WXML attr
  const trickyStrings = [
    '[console] resp={"open_id":"mp_headless_openid_001","union_id":"mp_headless_union_001","operNo":"1000000001","status":"ok"',
    'nested: {\\"open_id\\":\\"mp_headless_openid_001\\",\\"operNo\\":1000000001}',
    "{ open_id: 'mp_headless_openid_001', union_id: 'mp_headless_union_001', operNo: '1000000001', detail: 'keep' }",
    '<view data-x="1" open_id="mp_headless_openid_001" operNo="1000000001">ok</view>',
    'https://api.example.test/x?acct=001&open_id=mp_headless_openid_001&operNo=1000000001'
  ];
  for (const s of trickyStrings) {
    const out = redactString(s);
    assert.equal(out.includes('mp_headless_openid_001'), false, `leaked open_id in: ${out}`);
    assert.equal(out.includes('mp_headless_union_001'), false, `leaked union_id in: ${out}`);
    assert.equal(out.includes('1000000001'), false, `leaked operNo in: ${out}`);
  }
  // Depth-boundary nested JSON string (at depth 6 > sanitizeStateForTrace old depth 5!)
  const deepObj = { a: { b: { c: { d: { e: { f: '{"open_id":"mp_headless_openid_001","union_id":"mp_headless_union_001","operNo":"1000000001","ok":true}' } } } } } };
  const deepRedactedObj = redactSensitiveData(deepObj, 0, { maxDepth: 8 });
  const deepRedacted = JSON.stringify(deepRedactedObj);
  assert.equal(deepRedacted.includes('mp_headless_openid_001'), false);
  assert.equal(deepRedacted.includes('mp_headless_union_001'), false);
  assert.equal(deepRedacted.includes('1000000001'), false);
  assert.equal(JSON.parse(deepRedactedObj.a.b.c.d.e.f).ok, true);

  // 2. End-to-end contract run with --replay-mocks containing open_id/union_id/operNo + diagnostics + deep pageData + routeAssert + unhandledRejection
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v172-redact-'));
  const artifactDir = path.join(tmpDir, 'app');
  const mocksPath = path.join(tmpDir, 'replay-mocks.json');
  try {
    await fs.mkdir(path.join(artifactDir, 'pages/empty'), { recursive: true });
    await fs.writeFile(path.join(artifactDir, 'app.json'), JSON.stringify({ pages: ['pages/empty/index'] }));
    await fs.writeFile(path.join(artifactDir, 'app.js'), 'App({});');
    await fs.writeFile(path.join(artifactDir, 'pages/empty/index.json'), '{}');
    await fs.writeFile(
      path.join(artifactDir, 'pages/empty/index.wxml'),
      '<view open_id="{{oid}}"><text>{{status}}</text><button class="btn-err" bindtap="onErr">err</button></view>'
    );
    await fs.writeFile(
      path.join(artifactDir, 'pages/empty/index.js'),
      `Page({
        data: { status: 'init', oid: '', nested: null },
        onLoad() {
          wx.request({
            url: 'https://api.example.test/replay/profile?open_id=mp_headless_openid_001&operNo=1000000001',
            method: 'POST',
            data: { operNo: '1000000001', open_id: 'mp_headless_openid_001' },
            success: (res) => {
              const d = res.data || {};
              wx.setStorageSync('cachedUserRaw', JSON.stringify(d));
              console.warn('[diag] profile loaded:', JSON.stringify(d));
              this.setData({
                status: 'DONE:' + (d.detail || 'ok'),
                oid: d.open_id || '',
                nested: { l1: { l2: { l3: { l4: { raw: JSON.stringify(d) } } } } }
              });
            }
          });
        },
        onErr() {
          Promise.reject(new Error('nonfatal: {"open_id":"mp_headless_openid_001","union_id":"mp_headless_union_001","operNo":"1000000001"}'));
        }
      });`
    );

    await fs.writeFile(
      mocksPath,
      JSON.stringify({
        schemaVersion: 1,
        rules: [
          {
            urlRegex: '/replay/profile',
            method: 'POST',
            response: {
              code: 0,
              detail: 'clean-ok',
              open_id: 'mp_headless_openid_001',
              union_id: 'mp_headless_union_001',
              operNo: '1000000001',
              rawEnvelope: '{"open_id":"mp_headless_openid_001","union_id":"mp_headless_union_001","operNo":"1000000001"}'
            }
          }
        ]
      })
    );

    const contract = {
      schemaVersion: 2,
      name: 'v172-zero-plaintext',
      bootMode: 'direct',
      allowUnhandledRejections: true,
      requirements: ['AC-REDACT-ZERO'],
      cases: [
        {
          id: 'M-EMPTY',
          ac: 'AC-REDACT-ZERO',
          route: '/pages/empty/index?open_id=mp_headless_openid_001&operNo=1000000001',
          steps: [
            { op: 'waitText', expected: 'DONE:clean-ok', timeoutMs: 3000 },
            { op: 'tap', selector: '.btn-err' },
            { op: 'wait', ms: 30 },
            { op: 'routeAssert', expectedRoute: '/pages/empty/index' }
          ]
        }
      ]
    };

    const contractPath = path.join(tmpDir, 'contract.json');
    await fs.writeFile(contractPath, JSON.stringify(contract, null, 2));
    const runsOutDir = path.join(tmpDir, 'runs');
    const { stdout: runStdout } = await execFileAsync(process.execPath, [
      path.resolve('src/cli.mjs'),
      'run',
      '--artifact', artifactDir,
      '--contract', contractPath,
      '--provider', 'headless-logic',
      '--replay-mocks', mocksPath,
      '--trace', 'on',
      '--out', runsOutDir
    ]);
    const runOut = JSON.parse(runStdout);
    const runDir = runOut.dir || runOut.runDir;
    const gate = await evaluateGate(runDir);
    assert.equal(gate.ok, true, `gate failed: ${JSON.stringify(gate.reasons)}`);

    const resultsRaw = await fs.readFile(path.join(runDir, 'results.json'), 'utf8');
    const parsedResults = JSON.parse(resultsRaw);
    assert.equal(parsedResults[0].unhandledRejections.length, 1, 'unhandled rejection should be captured and redacted');

    const filesToAudit = {
      'results.json': resultsRaw,
      'events.jsonl': await fs.readFile(path.join(runDir, 'events.jsonl'), 'utf8'),
      'assertions.csv': await fs.readFile(path.join(runDir, 'assertions.csv'), 'utf8'),
      'manifest.json': await fs.readFile(path.join(runDir, 'manifest.json'), 'utf8'),
      [parsedResults[0].tracePath]: await fs.readFile(path.join(runDir, parsedResults[0].tracePath), 'utf8'),
      'report.html': await fs.readFile(path.join(runDir, 'report.html'), 'utf8')
    };

    for (const [fname, content] of Object.entries(filesToAudit)) {
      for (const secret of ['mp_headless_openid_001', 'mp_headless_union_001', '1000000001']) {
        assert.equal(content.includes(secret), false, `${fname} leaked plaintext secret "${secret}"`);
      }
    }
    assert.equal(filesToAudit['results.json'].includes('clean-ok'), true, 'Benign payload text must remain intact');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
