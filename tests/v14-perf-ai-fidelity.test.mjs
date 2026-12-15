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
import { scanArtifactWxApiGaps } from '../src/core/risk-router.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider, projectExternalClasses } from '../src/providers/browser-visual.mjs';
import { createMcpToolset } from '../src/mcp/tools.mjs';
import { diffSemanticSnapshots } from '../src/mcp/snapshot.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve('src/cli.mjs');
const TARO_ARTIFACT = path.resolve('fixtures/taro-app/dist/weapp');

async function writeProjectFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
}

test('v0.14 Pillar 1: True multi-core worker pool (--parallel-mode workers/async) and browser-visual Lazy DOM Sync', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v14-p1-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v14-p1-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v14p1', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/index.wxml': `
        <view class="wrap">
          <text class="banner">WORKER:{{tag}}</text>
          <button class="inc-btn" bindtap="onInc">计数:{{count}}</button>
        </view>
      `,
      'pages/index/index.wxss': '.wrap { padding: 24rpx; }',
      'pages/index/index.js': `Page({
        data: { tag: '', count: 0 },
        onLoad() {
          this.setData({ tag: wx.getStorageSync('workerTag') || 'none' });
        },
        onInc() {
          this.setData({ count: this.data.count + 1 });
        }
      });`
    });

    const contract = {
      schemaVersion: 2,
      name: 'v14-worker-pool',
      requirements: ['AC-W1', 'AC-W2', 'AC-W3', 'AC-W4'],
      cases: [1, 2, 3, 4].map((n) => ({
        id: `TC-W${n}`,
        ac: `AC-W${n}`,
        route: '/pages/index/index',
        storage: { workerTag: `W${n}` },
        steps: [
          { op: 'text', expected: `WORKER:W${n}` },
          { op: 'tap', className: 'inc-btn' },
          { op: 'text', expected: '计数:1' },
          { op: 'layoutAssert', check: 'noHorizontalOverflow' }
        ]
      }))
    };

    // 1. Multi-core workers mode on browser-visual
    const bvWorkerRun = await runContract({
      artifact: proj,
      contract,
      outDir: runsDir,
      provider: createBrowserVisualProvider(),
      concurrency: 2,
      parallelMode: 'workers',
      trace: 'retain-on-failure'
    });
    const bvGate = await evaluateGate(bvWorkerRun.dir);
    assert.equal(bvGate.ok, true, JSON.stringify(bvGate.reasons));
    assert.equal(bvWorkerRun.manifest.parallelExecution.mode, 'workers');
    assert.equal(bvWorkerRun.manifest.parallelExecution.workerProcesses, 2);
    assert.deepEqual(
      bvWorkerRun.results.map((r) => r.caseId),
      ['TC-W1', 'TC-W2', 'TC-W3', 'TC-W4'],
      'multi-core workers must preserve deterministic contract order'
    );

    // 2. Explicit async mode fallback on headless-logic
    const hlAsyncRun = await runContract({
      artifact: proj,
      contract: {
        ...contract,
        cases: contract.cases.map((c) => ({ ...c, steps: c.steps.slice(0, 3) }))
      },
      outDir: runsDir,
      provider: createHeadlessLogicProvider(),
      concurrency: 2,
      parallelMode: 'async'
    });
    const hlGate = await evaluateGate(hlAsyncRun.dir);
    assert.equal(hlGate.ok, true, JSON.stringify(hlGate.reasons));
    assert.equal(hlAsyncRun.manifest.parallelExecution.mode, 'async');
    assert.equal(hlAsyncRun.manifest.parallelExecution.workerProcesses, 0);

    // 3. Lazy DOM Sync in browser-visual skips Chromium setContent until a visual op executes
    const bv = createBrowserVisualProvider();
    const sess = await bv.open(proj, { route: '/pages/index/index', storage: { workerTag: 'LAZY' } }, { lazySync: true });
    try {
      assert.equal(sess.getBrowserSyncCount(), 0, 'lazySync open() must not push HTML to Chromium');
      await sess.waitText('WORKER:LAZY', 1000);
      await sess.trigger({ className: 'inc-btn', event: 'tap' });
      assert.equal(await sess.hasText('计数:1'), true);
      assert.equal(sess.getBrowserSyncCount(), 0, 'pure logic steps must not trigger Chromium setContent');

      const layout = await sess.layoutCheck({ check: 'noHorizontalOverflow' });
      assert.equal(layout.pass, true);
      assert.equal(sess.getBrowserSyncCount(), 1, 'first visual op syncs DOM exactly once');

      const shotPath = path.join(runsDir, 'lazy-shot.png');
      await sess.screenshot(shotPath);
      assert.equal(sess.getBrowserSyncCount(), 1, 'subsequent visual op on unchanged DOM reuses synced HTML');
    } finally {
      await sess.close();
      await bv.dispose();
    }
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.14 Pillar 2: MCP warm pool, scoped snapshot (withinRef), semantic diff mode, mp_diagnose, and mp_export_contract -> mp_verify_gate E2E', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v14-mcp-'));
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v14-mcp-out-'));
  const toolset = createMcpToolset();
  try {
    // Verify 14 MCP tools including mp_reload, mp_diagnose, mp_export_contract, and mp_ux_audit
    const toolNames = toolset.toolDefinitions.map((t) => t.name);
    assert.ok(toolNames.includes('mp_reload'));
    assert.ok(toolNames.includes('mp_diagnose'));
    assert.ok(toolNames.includes('mp_export_contract'));
    assert.ok(toolNames.includes('mp_ux_audit'));
    assert.equal(toolNames.length, 14);

    // Unit verify diffSemanticSnapshots
    const d = diffSemanticSnapshots(
      '- page /a\n  - button [ref=e1] "A"\n  - text "Old"\n',
      '- page /a\n  - button [ref=e2] "A"\n  - text "New"\n'
    );
    assert.equal(d.changed, true);
    assert.equal(d.unchangedCount, 2, 'ref renumbering on identical line must count as unchanged');
    assert.equal(d.addedCount, 1);
    assert.equal(d.removedCount, 1);

    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v14mcp', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'components/lazy-box/index.json': JSON.stringify({ component: true }),
      'components/lazy-box/index.wxml': '<view><text>LAZY_BOX</text></view>',
      'components/lazy-box/index.js': 'Component({});',
      'pages/index/index.json': JSON.stringify({ usingComponents: { 'lazy-box': '/components/lazy-box/index' } }),
      'pages/index/index.wxml': `
        <view>
          <view id="panel-a">
            <text>标题:{{title}}</text>
            <button bindtap="onApprove">确认审批</button>
          </view>
          <view id="panel-b">
            <text>侧边说明</text>
          </view>
          <lazy-box wx:if="{{showLazy}}" />
        </view>
      `,
      'pages/index/index.js': `Page({
        data: { title: '待审批', showLazy: false },
        onLoad() {
          wx.request({
            url: 'https://api.example.test/v1/init-config',
            method: 'GET',
            success: (res) => {
              if (res.data && res.data.title) this.setData({ title: res.data.title });
            }
          });
          if (wx.getStorageSync('triggerBrokenApi')) {
            try { wx.nonExistentEnterpriseApi(); } catch (e) { console.error(e); }
          }
        },
        onApprove() {
          this.setData({ title: '已审批通过' });
        }
      });`
    });

    // 1. Launch WITHOUT mock to test mp_diagnose catching unmatched request + missing wx API + unmounted component
    const launch1 = JSON.parse(
      (
        await toolset.callTool('mp_launch', {
          artifact: proj,
          provider: 'headless-logic',
          storage: { triggerBrokenApi: true }
        })
      ).content[0].text
    );
    assert.equal(launch1.warmPoolHit, false);

    const diag = JSON.parse(
      (await toolset.callTool('mp_diagnose', { sessionId: launch1.sessionId })).content[0].text
    );
    assert.equal(diag.healthy, false);
    assert.equal(diag.unmatchedRequests.totalUnmatchedEndpoints, 1);
    assert.equal(diag.unmatchedRequests.suggestedMocks[0].urlRegex, '/v1/init-config');
    assert.ok(diag.missingWxApis.includes('nonExistentEnterpriseApi'));
    assert.ok(diag.unmountedComponents.includes('lazy-box'));
    assert.ok(diag.findings.some((f) => f.category === 'UNMATCHED_NETWORK_REQUESTS'));
    await toolset.callTool('mp_close', { sessionId: launch1.sessionId });

    // 2. Second launch on same artifact hits Warm Pool + supply suggested mock
    const launch2 = JSON.parse(
      (
        await toolset.callTool('mp_launch', {
          artifact: proj,
          provider: 'headless-logic',
          mocks: [{ urlRegex: '/v1/init-config', method: 'GET', response: { title: '报销单-01' } }]
        })
      ).content[0].text
    );
    assert.equal(launch2.warmPoolHit, true, 'second launch on same artifact must hit warm provider pool');
    assert.ok(launch2.snapshot.includes('标题:报销单-01'));

    // 3. Scoped snapshot via withinRef on panel-a excludes panel-b
    const panelAMatch = /view \[ref=(e\d+)\] id="panel-a"/.exec(launch2.snapshot);
    assert.ok(panelAMatch, `missing panel-a ref in:\n${launch2.snapshot}`);
    const scoped = JSON.parse(
      (await toolset.callTool('mp_snapshot', { sessionId: launch2.sessionId, withinRef: panelAMatch[1] })).content[0].text
    );
    assert.ok(scoped.snapshot.includes('确认审批'));
    assert.ok(!scoped.snapshot.includes('侧边说明'), 'scoped snapshot must exclude sibling subtree');

    // Refresh full snapshot so button ref is fresh, then act with snapshotMode: 'diff'
    const fullSnap = JSON.parse(
      (await toolset.callTool('mp_snapshot', { sessionId: launch2.sessionId })).content[0].text
    );
    const btnMatch = /button \[ref=(e\d+)\] "确认审批"/.exec(fullSnap.snapshot);
    assert.ok(btnMatch);

    const acted = JSON.parse(
      (
        await toolset.callTool('mp_act', {
          sessionId: launch2.sessionId,
          action: 'tap',
          ref: btnMatch[1],
          snapshotMode: 'diff'
        })
      ).content[0].text
    );
    assert.equal(acted.ok, true);
    assert.equal(acted.snapshotMode, 'diff');
    assert.equal(acted.snapshot, null);
    assert.equal(acted.snapshotDiff.changed, true);
    assert.ok(acted.snapshotDiff.diffText.includes('已审批通过'));
    assert.ok(!acted.snapshotDiff.diffText.includes('侧边说明'), 'diff must omit unchanged sibling lines');

    // 4. Export recorded trajectory to frozen contract JSON & SDK, then run mp_verify_gate on exported contract!
    const exportedPath = path.join(outDir, 'exported-contract.json');
    const expJson = JSON.parse(
      (
        await toolset.callTool('mp_export_contract', {
          sessionId: launch2.sessionId,
          caseId: 'TC-APPROVE-01',
          ac: 'AC-APPROVE',
          title: '审批主流程',
          outPath: exportedPath
        })
      ).content[0].text
    );
    assert.equal(expJson.ok, true);
    assert.equal(expJson.writtenPath, exportedPath);
    assert.ok(expJson.contract.cases[0].steps.some((s) => s.op === 'tap'));
    assert.ok(expJson.contract.cases[0].steps.some((s) => s.op === 'routeAssert'));

    const expSdk = JSON.parse(
      (
        await toolset.callTool('mp_export_contract', {
          sessionId: launch2.sessionId,
          format: 'sdk'
        })
      ).content[0].text
    );
    assert.ok(expSdk.sdkCode.includes('createSuite('));

    await toolset.callTool('mp_close', { sessionId: launch2.sessionId });

    // Run exported frozen contract through real mp_verify_gate!
    const gateRes = JSON.parse(
      (
        await toolset.callTool('mp_verify_gate', {
          artifact: proj,
          contractPath: exportedPath,
          provider: 'headless-logic',
          strictMocks: true,
          outDir
        })
      ).content[0].text
    );
    assert.equal(gateRes.ok, true, `exported contract gate failed: ${JSON.stringify(gateRes)}`);
    assert.equal(gateRes.layerVerdict, 'PASS_HEADLESS_LOGIC');
  } finally {
    await toolset.closeAll();
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('v0.14 Pillar 3: Encrypted payload requestCodec hook, unmatchedRequestsSummary in manifest/pr-summary, enterprise wx shims, and static wx API gap scanner', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v14-p3-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v14-p3-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v14p3', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/index.wxml': '<view><text>STATUS:{{status}}</text><text>SHIMS:{{shimsOk}}</text></view>',
      'pages/index/index.js': `Page({
        data: { status: 'init', shimsOk: 'no' },
        async onLoad() {
          const s = await wx.getSetting();
          await wx.authorize({ scope: 'scope.userInfo' });
          await wx.checkSession();
          const priv = await wx.getPrivacySetting();
          await wx.requirePrivacyAuthorize();
          const sys = wx.getSystemSetting();
          const authSet = wx.getAppAuthorizeSetting();
          wx.onThemeChange(() => {});
          wx.onKeyboardHeightChange(() => {});
          const perf = wx.getPerformance();
          const shimsOk = Boolean(
            s.authSetting &&
            priv.needAuthorization === false &&
            sys.wifiEnabled === true &&
            authSet.cameraAuthorized === 'authorized' &&
            typeof perf.getEntries === 'function' &&
            wx.canIUse('getSetting') &&
            wx.canIUse('getPrivacySetting')
          );

          // Simulated encrypted payload (base64 envelope)
          const plain = JSON.stringify({ orderId: 'ORD-99', amount: 188 });
          wx.request({
            url: 'https://api.example.test/v2/submit',
            method: 'POST',
            data: { cipher: 'ENC::' + plain },
            success: (res) => {
              this.setData({ status: 'OK:' + res.data.receipt, shimsOk: shimsOk ? 'yes' : 'no' });
            }
          });
          // Deliberate unmatched call to verify missing-mock diagnostics
          wx.request({ url: 'https://api.example.test/v2/unmocked-telemetry', method: 'GET' });
          // Static reference to an unsupported API inside dead branch for gap scanner verification
          if (false) wx.someCustomEnterpriseBridge();
        }
      });`
    });

    const contract = {
      schemaVersion: 2,
      name: 'v14-codec-and-shims',
      requirements: ['AC-CODEC'],
      cases: [
        {
          id: 'TC-CODEC',
          ac: 'AC-CODEC',
          route: '/pages/index/index',
          mocks: {
            request: [{ urlRegex: '/v2/submit', method: 'POST', response: { receipt: 'REC-7' } }]
          },
          steps: [
            { op: 'waitText', expected: 'STATUS:OK:REC-7' },
            { op: 'text', expected: 'SHIMS:yes' },
            {
              op: 'requestAssert',
              urlIncludes: '/v2/submit',
              method: 'POST',
              bodyContains: { orderId: 'ORD-99', amount: 188 }
            },
            {
              op: 'extract',
              name: 'oid',
              from: 'request',
              source: 'request',
              urlIncludes: '/v2/submit',
              path: 'orderId'
            },
            { op: 'text', expected: 'STATUS:OK:REC-7' }
          ]
        }
      ]
    };

    const requestCodec = {
      decodeRequest(entry) {
        const cipher = entry?.data?.cipher;
        if (typeof cipher === 'string' && cipher.startsWith('ENC::')) {
          return JSON.parse(cipher.slice(5));
        }
        return entry?.data;
      }
    };

    const res = await runContract({
      artifact: proj,
      contract,
      outDir: runsDir,
      provider: createHeadlessLogicProvider(),
      requestCodec
    });
    const gate = await evaluateGate(res.dir);
    assert.equal(gate.ok, true, JSON.stringify(gate.reasons));
    assert.equal(res.results[0].extractedVars.oid, 'ORD-99');

    // Verify unmatchedRequestsSummary in manifest and pr-summary.md
    assert.equal(res.manifest.unmatchedRequestsSummary.totalUnmatchedEndpoints, 1);
    assert.equal(res.manifest.unmatchedRequestsSummary.endpoints[0].pathname, '/v2/unmocked-telemetry');
    const pr = await generatePrSummary(res.dir);
    assert.ok(pr.includes('发现未匹配网络请求（缺失 Mock）'));
    assert.ok(pr.includes('/v2/unmocked-telemetry'));

    // Verify static wx.* API gap scanner via inspect CLI
    const { stdout: inspOut } = await execFileAsync(process.execPath, [CLI_PATH, 'inspect', '--artifact', proj]);
    const insp = JSON.parse(inspOut);
    assert.ok(insp.wxApiGaps.supportedCount >= 6);
    assert.ok(
      insp.wxApiGaps.missingApis.some((m) => m.api === 'someCustomEnterpriseBridge'),
      `expected gap scanner to detect someCustomEnterpriseBridge: ${JSON.stringify(insp.wxApiGaps)}`
    );
    assert.ok(
      !insp.wxApiGaps.missingApis.some((m) => m.api === 'getSetting' || m.api === 'getPrivacySetting'),
      'shimmed APIs must be counted as supported'
    );
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.14 Pillar 4: externalClasses & <rich-text> visual projection in browser-visual and Taro Page Data semantic summary in report.html', async () => {
  // 1. Unit check on projectExternalClasses
  const projected = projectExternalClasses(
    '<page custom-class="promo-box" brand-cls="accent" data-sim-scope="s1" data-sim-component="card"><view class="base custom-class" data-sim-scope="s1"><text class="brand-cls" data-sim-scope="s1">HI</text></view></page>',
    new Map([['s1', new Set(['custom-class', 'brand-cls'])]])
  );
  assert.ok(projected.includes('class="base custom-class promo-box"'), projected);
  assert.ok(projected.includes('class="brand-cls accent"'), projected);

  // 2. Real Chromium layout check for externalClasses + <rich-text> inline rpx
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v14-vis-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v14-vis-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v14vis', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'components/badge-card/index.json': JSON.stringify({ component: true }),
      'components/badge-card/index.wxml': '<view class="inner custom-class"><text class="brand-cls">CARD</text></view>',
      'components/badge-card/index.wxss': '.inner { padding: 10rpx; }',
      'components/badge-card/index.js': 'Component({ externalClasses: ["custom-class", "brand-cls"] });',
      'pages/index/index.json': JSON.stringify({ usingComponents: { 'badge-card': '/components/badge-card/index' } }),
      'pages/index/index.wxml': `
        <view>
          <badge-card custom-class="promo-bg" brand-cls="promo-fg" />
          <rich-text class="rt-box" nodes="{{htmlNodes}}" />
        </view>
      `,
      'pages/index/index.wxss': '.promo-bg { background: rgb(10, 120, 200); } .promo-fg { color: rgb(255, 255, 0); }',
      'pages/index/index.js': `Page({
        data: { htmlNodes: '<div class="rt-inner" style="font-size: 36rpx; padding: 20rpx;">RICH_TEXT_OK</div>' }
      });`
    });

    const bv = createBrowserVisualProvider();
    const sess = await bv.open(proj, { route: '/pages/index/index' });
    try {
      const m = await sess.browserPage.evaluate(() => {
        const inner = document.querySelector('.inner');
        const txt = document.querySelector('.brand-cls');
        const rtInner = document.querySelector('.rt-inner');
        return {
          bg: window.getComputedStyle(inner).backgroundColor,
          fg: window.getComputedStyle(txt).color,
          rtFontSize: window.getComputedStyle(rtInner).fontSize,
          rtText: rtInner.textContent
        };
      });
      assert.equal(m.bg, 'rgb(10, 120, 200)', 'externalClass custom-class must apply page CSS inside component');
      assert.equal(m.fg, 'rgb(255, 255, 0)', 'custom-named externalClass brand-cls must apply page CSS');
      assert.equal(m.rtFontSize, '18px', 'rich-text inline 36rpx must convert to 18px');
      assert.equal(m.rtText, 'RICH_TEXT_OK');
    } finally {
      await sess.close();
      await bv.dispose();
    }

    // 3. Verify Taro Page Data semantic summary in report.html on compiled Taro artifact
    const taroRes = await runContract({
      artifact: TARO_ARTIFACT,
      contract: {
        schemaVersion: 2,
        name: 'taro-summary-check',
        requirements: ['AC-SUM'],
        cases: [
          {
            id: 'TC-SUM',
            ac: 'AC-SUM',
            route: '/pages/index/index',
            mocks: {
              request: [
                {
                  urlRegex: 'tab=all',
                  response: { code: 0, hasMore: false, items: [{ id: 'W1', title: '汇总展示测试', status: 'pending', owner: '王工', priority: 'high' }] }
                }
              ]
            },
            steps: [{ op: 'waitText', expected: '汇总展示测试' }, { op: 'text', expected: '汇总展示测试' }]
          }
        ]
      },
      outDir: runsDir,
      provider: createHeadlessLogicProvider()
    });
    const html = await generateHtmlReport(taroRes.dir);
    assert.ok(html.includes('页面语义摘要（Taro 节点树自动提取）'), 'HTML report should display Taro semantic summary');
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});
