import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runContract } from '../src/core/runner.mjs';
import { evaluateGate } from '../src/core/gate.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';
import { launchWithFidelity, normalizeWxmlFidelity, transformWxsSemantics } from '../src/core/fidelity-shims.mjs';

const execFileAsync = promisify(execFile);
const CLI_PATH = path.resolve('src/cli.mjs');

async function writeProjectFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content);
  }
}

test('v0.11 P0-1: selectComponent("#parser") resolves Taro 3.5.7 duplicate & dynamic id bindings without mutating artifact', async () => {
  // Unit sanity for WXML fidelity normalizer (preserves inline <wxs> and non-Taro tags)
  const wxsSample = '<wxs module="xs">var a = 1 < 2 && 3 > 1;</wxs><view id="a" id="b"></view>';
  const normWxs = normalizeWxmlFidelity(wxsSample);
  assert.ok(normWxs.includes('var a = 1 < 2 && 3 > 1;'), 'must not corrupt <wxs> body');
  assert.ok(normWxs.includes('<view id="b">'), 'duplicate attribute must use WeChat wcc last-wins');

  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v11-p01-select-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v11-p01-runs-'));
  try {
    const baseWxml = [
      '<template name="tmpl_parser_dup">',
      '  <parser id="{{i.id}}" style="{{i.st}}" class="{{i.cl}}" id="{{i.uid||i.sid}}" data-sid="{{i.sid}}" />',
      '</template>',
      '<template name="tmpl_parser_single">',
      '  <parser2 id="{{i.id}}" style="{{i.st}}" data-sid="{{i.sid}}" />',
      '</template>'
    ].join('\n');

    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'p01', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/apply/index'] }),
      'app.js': 'App({});',
      'base.wxml': baseWxml,
      'comp/parser.json': JSON.stringify({ component: true }),
      'comp/parser.wxml': '<view class="parser-box"><text class="ready">{{isFormReady ? "表单就绪" : "未就绪"}}</text><view class="field-item" wx:for="{{fields}}" wx:key="*this"><text>{{item}}</text></view></view>',
      'comp/parser.js': `Component({
        data: { isFormReady: false, fields: [] },
        methods: {
          init(configs) {
            this.setData({ isFormReady: true, fields: configs });
            return { ready: true, count: configs.length };
          }
        }
      });`,
      'pages/apply/index.json': JSON.stringify({
        usingComponents: { parser: '/comp/parser', parser2: '/comp/parser' }
      }),
      'pages/apply/index.wxml': '<import src="../../base.wxml"/><view class="apply"><template is="tmpl_parser_dup" data="{{i:item1}}"/><template is="tmpl_parser_single" data="{{i:item2}}"/><text class="status">{{initStatus}}</text></view>',
      'pages/apply/index.js': `Page({
        data: {
          item1: { sid: '_n_10', uid: 'parser', st: '', cl: 'p-host' },
          item2: { sid: '_n_11', uid: 'parser2', st: '' },
          initStatus: 'PENDING'
        },
        onReady() {
          const p1 = this.selectComponent('#parser');
          const p2 = this.selectComponent('#parser2');
          if (!p1 || !p2) {
            this.setData({ initStatus: 'SELECT_NULL' });
            return;
          }
          const r1 = p1.init(['f1','f2','f3','f4','f5','f6','f7','f8','f9','f10']);
          const r2 = p2.init(['g1','g2']);
          this.setData({ initStatus: 'READY:' + r1.count + '+' + r2.count });
        }
      });`
    });

    const contract = {
      schemaVersion: 2,
      name: 'p01-selectComponent',
      requirements: ['AC-P01'],
      cases: [
        {
          id: 'TC-P01',
          ac: 'AC-P01',
          route: '/pages/apply/index',
          steps: [
            { op: 'waitText', expected: 'READY:10+2' },
            { op: 'text', expected: '表单就绪' },
            { op: 'elementCount', className: 'field-item', expected: 12 }
          ]
        }
      ]
    };

    for (const provider of [createHeadlessLogicProvider(), createBrowserVisualProvider()]) {
      const res = await runContract({ artifact: proj, contract, outDir: runsDir, provider });
      const gate = await evaluateGate(res.dir);
      assert.equal(gate.ok, true, `${provider.name} gate failed: ${JSON.stringify(gate.reasons)}`);
      assert.equal(res.manifest.artifactBefore.sha256, res.manifest.artifactAfter.sha256);
    }

    // Original base.wxml on disk must remain byte-for-byte untouched
    assert.equal(await fs.readFile(path.join(proj, 'base.wxml'), 'utf8'), baseWxml);
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.11 P0-2: native <picker> change works with Taro 3.5.7 FormElement.dispatchEvent via trigger shorthand, detail shape, selector, and inner label locator', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v11-p02-picker-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v11-p02-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'p02', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/filter/index'] }),
      'app.js': 'App({});',
      'pages/filter/index.json': '{}',
      'pages/filter/index.wxml': `
        <view class="filter-page">
          <picker id="datePicker" mode="date" fields="month" value="{{selectedDate}}" bindchange="eh" bindtap="eh" data-sid="_picker_1">
            <view class="picker-trigger"><text>{{selectedDate || "全部时间"}}</text></view>
          </picker>
          <text class="result">选中:{{selectedDate || "NONE"}}|tap:{{tapCount}}</text>
        </view>
      `,
      // Simulates Taro 3.5.7 FormElement.dispatchEvent which unconditionally reads e.detail.value
      'pages/filter/index.js': `Page({
        data: { selectedDate: '', tapCount: 0 },
        eh(e) {
          const val = e.detail.value; // Throws TypeError in Taro 3.5.7 if e.detail is undefined!
          if (e.type === 'change') {
            this.setData({ selectedDate: val });
          } else if (e.type === 'tap') {
            this.setData({ tapCount: this.data.tapCount + 1 });
          }
        }
      });`
    });

    // 1. Direct handle.trigger() both shapes + tap() without crashing FormElement.dispatchEvent
    const handle = await launchWithFidelity({ projectPath: proj });
    try {
      const page = await handle.currentPage();
      const picker = await page.$('#datePicker');
      assert.ok(picker, 'should locate #datePicker');

      // miniprogram-automator shorthand: trigger('change', { value })
      await picker.trigger('change', { value: '2025-12' });
      assert.equal(handle.session.getCurrentPages()[0].data.selectedDate, '2025-12');

      // standard nested detail shape: trigger('change', { detail: { value } })
      await picker.trigger('change', { detail: { value: '2026-01' } });
      assert.equal(handle.session.getCurrentPages()[0].data.selectedDate, '2026-01');

      // tap on picker must pass detail: {} (not undefined)
      await picker.tap();
      assert.equal(handle.session.getCurrentPages()[0].data.tapCount, 1);
    } finally {
      await handle.close();
    }

    // 2. Contract ops: selector locator + inner label text locator auto-walking up to <picker bindchange>
    const contract = {
      schemaVersion: 2,
      name: 'p02-picker-contract',
      requirements: ['AC-P02'],
      cases: [
        {
          id: 'TC-P02-PICKER',
          ac: 'AC-P02',
          route: '/pages/filter/index',
          steps: [
            { op: 'text', expected: '全部时间' },
            { op: 'change', selector: 'picker', value: '2025-06' },
            { op: 'text', expected: '选中:2025-06|tap:0' },
            { op: 'change', text: '2025-06', value: '2025-11' },
            { op: 'text', expected: '选中:2025-11|tap:0' },
            { op: 'change', id: 'datePicker', value: '2026-03' },
            { op: 'text', expected: '选中:2026-03|tap:0' }
          ]
        }
      ]
    };

    for (const provider of [createHeadlessLogicProvider(), createBrowserVisualProvider()]) {
      const res = await runContract({ artifact: proj, contract, outDir: runsDir, provider });
      const gate = await evaluateGate(res.dir);
      assert.equal(gate.ok, true, `${provider.name} picker contract failed: ${JSON.stringify(gate.reasons)}`);
    }
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.11 P1: built-in startup wx APIs (getStorageSync "", getUpdateManager, SDKVersion != 0.0.0, getRealtimeLogManager) work without mocks', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v11-p1-wxapis-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v11-p1-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'p1', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': `App({
        globalData: { bootOk: false, sdkVersion: '', appBaseSdk: '', missingIsEmptyStr: false, updateChecked: false },
        onLaunch() {
          const missing = wx.getStorageSync('non_existent_key');
          this.globalData.missingIsEmptyStr = (missing === '');
          const um = wx.getUpdateManager();
          um.onCheckForUpdate((res) => {
            if (res && res.hasUpdate === false) this.globalData.updateChecked = true;
          });
          um.onUpdateReady(() => {});
          um.onUpdateFailed(() => {});
          const sys = wx.getSystemInfoSync();
          const base = wx.getAppBaseInfoSync();
          this.globalData.sdkVersion = sys.SDKVersion;
          this.globalData.appBaseSdk = base.SDKVersion;
          const logger = wx.getRealtimeLogManager();
          logger.info('app launched');
          logger.setFilterMsg('startup');
          logger.addFilterMsg('ok');
          logger.in(this).warn('scoped log');
          this.globalData.bootOk = true;
        }
      });`,
      'pages/index/index.json': '{}',
      'pages/index/index.wxml': '<view><text>{{summary}}</text></view>',
      'pages/index/index.js': `Page({
        data: { summary: '' },
        onLoad() {
          const g = getApp().globalData;
          setTimeout(() => {
            this.setData({
              summary: 'boot=' + g.bootOk + '|empty=' + g.missingIsEmptyStr + '|sdk=' + g.sdkVersion + '|base=' + g.appBaseSdk + '|um=' + g.updateChecked
            });
          }, 10);
        }
      });`
    });

    const contract = {
      schemaVersion: 2,
      name: 'p1-startup-apis',
      requirements: ['AC-P1'],
      cases: [
        {
          id: 'TC-P1',
          ac: 'AC-P1',
          route: '/pages/index/index',
          steps: [
            { op: 'waitText', expected: 'boot=true|empty=true|sdk=3.5.8|base=3.5.8|um=true' },
            { op: 'text', expected: 'boot=true|empty=true|sdk=3.5.8|base=3.5.8|um=true' }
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
    assert.deepEqual(res.manifest.wxApiStubsUsed, [], 'built-in WeChat APIs must not pollute custom wxApiStubsUsed');

    // Verify contract.systemInfo override works
    const customContract = {
      ...contract,
      systemInfo: { SDKVersion: '3.7.1' },
      cases: [
        {
          ...contract.cases[0],
          steps: [
            { op: 'waitText', expected: 'boot=true|empty=true|sdk=3.7.1|base=3.7.1|um=true' },
            { op: 'text', expected: 'boot=true|empty=true|sdk=3.7.1|base=3.7.1|um=true' }
          ]
        }
      ]
    };
    const resCustom = await runContract({
      artifact: proj,
      contract: customContract,
      outDir: runsDir,
      provider: createHeadlessLogicProvider()
    });
    const gateCustom = await evaluateGate(resCustom.dir);
    assert.equal(gateCustom.ok, true, JSON.stringify(gateCustom.reasons));
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.11 P2-1 + Request #4: session.close() teardown error never overwrites FAIL -> ERROR, and manifest/seal stamp runtime version + commit', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v11-p2-cleanup-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v11-p2-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'p2', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/index.wxml': '<view class="banner"><text>实际文案</text></view>',
      'pages/index/index.js': `Page({
        onUnload() {
          const broken = undefined;
          return broken.KeyData;
        }
      });`
    });

    const contract = {
      schemaVersion: 2,
      name: 'p2-cleanup-and-meta',
      requirements: ['AC-FAIL', 'AC-PASS'],
      cases: [
        {
          id: 'TC-G06-FAIL',
          ac: 'AC-FAIL',
          route: '/pages/index/index',
          steps: [{ op: 'text', expected: '不存在的预期文案' }]
        },
        {
          id: 'TC-PASS-TEARDOWN',
          ac: 'AC-PASS',
          route: '/pages/index/index',
          steps: [{ op: 'text', expected: '实际文案' }]
        }
      ]
    };

    const res = await runContract({
      artifact: proj,
      contract,
      outDir: runsDir,
      provider: createHeadlessLogicProvider()
    });
    const failCase = res.results.find((r) => r.caseId === 'TC-G06-FAIL');
    const passCase = res.results.find((r) => r.caseId === 'TC-PASS-TEARDOWN');

    // G06 regression: FAIL verdict MUST be preserved (NOT overwritten to ERROR by KeyData onUnload crash)
    assert.equal(failCase.status, 'FAIL');
    assert.ok(failCase.cleanupWarning?.message.includes('KeyData'));

    // Passing case with noisy onUnload teardown stays PASS while recording cleanupWarning transparently
    assert.equal(passCase.status, 'PASS');
    assert.ok(passCase.cleanupWarning?.message.includes('KeyData'));

    const gate = await evaluateGate(res.dir);
    assert.equal(gate.ok, false);
    assert.ok(gate.reasons.some((r) => r.includes('CASE_NOT_PASS:TC-G06-FAIL:1:FAIL')));
    assert.ok(!gate.reasons.some((r) => r.includes(':ERROR')), 'cleanup warning must not turn FAIL into ERROR');

    // Request #4: runtime version & commit pinned in manifest.json AND seal.json
    const pkg = JSON.parse(await fs.readFile(path.resolve('package.json'), 'utf8'));
    const manifest = JSON.parse(await fs.readFile(path.join(res.dir, 'manifest.json'), 'utf8'));
    const seal = JSON.parse(await fs.readFile(path.join(res.dir, 'seal.json'), 'utf8'));
    assert.equal(manifest.runtime.version, pkg.version);
    assert.equal(manifest.runtime.dependencies['@mpcore/simulator'], '1.3.7');
    assert.equal(manifest.runtime.dependencies['@mpcore/test'], '1.2.8');
    assert.match(manifest.runtime.commit || '', /^[0-9a-f]{40}$/);
    assert.equal(seal._meta.runtimeVersion, pkg.version);
    assert.equal(seal._meta.runtimeCommit, manifest.runtime.commit);
    assert.equal(seal._meta.simulatorVersion, '1.3.7');

    // CLI doctor also exposes runtimeVersion & runtimeCommit cleanly
    const { stdout: docOut } = await execFileAsync(process.execPath, [CLI_PATH, 'doctor'], { timeout: 15000 });
    const doc = JSON.parse(docOut);
    assert.equal(doc.runtimeVersion, pkg.version);
    assert.equal(doc.runtimeCommit, manifest.runtime.commit);
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.11 P2-2: hidden/visible reports honest ASSERTION_UNSUPPORTED on headless-logic and PASS on browser-visual', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v11-p22-vis-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v11-p22-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'p22', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/index.wxss': '.ghost { display: none; }',
      'pages/index/index.wxml': '<view><view id="ghostBox" class="ghost">隐藏内容</view><text>可见内容</text></view>',
      'pages/index/index.js': 'Page({});'
    });

    const contract = {
      schemaVersion: 2,
      name: 'p22-visibility',
      requirements: ['AC-VIS'],
      cases: [
        {
          id: 'TC-VIS',
          ac: 'AC-VIS',
          route: '/pages/index/index',
          steps: [{ op: 'hidden', id: 'ghostBox' }]
        }
      ]
    };

    const logicRes = await runContract({
      artifact: proj,
      contract,
      outDir: runsDir,
      provider: createHeadlessLogicProvider()
    });
    const logicGate = await evaluateGate(logicRes.dir);
    assert.equal(logicGate.ok, false);
    assert.ok(logicGate.reasons.some((r) => r.includes('ASSERTION_UNSUPPORTED:TC-VIS:1:0:hidden')));

    const visualRes = await runContract({
      artifact: proj,
      contract,
      outDir: runsDir,
      provider: createBrowserVisualProvider()
    });
    const visualGate = await evaluateGate(visualRes.dir);
    assert.equal(visualGate.ok, true, JSON.stringify(visualGate.reasons));
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.11 Concurrency + Reuse: browser-visual --concurrency 4 maintains strict isolation, deterministic order, and exact AsyncLocalStorage rejection attribution', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v11-conc-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v11-conc-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'conc', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': '{}',
      'pages/index/index.wxss': '.card { padding: 16rpx; font-size: 28rpx; }',
      'pages/index/index.wxml': '<view class="card"><text class="u">{{user}}</text><text class="t">{{title}}</text></view>',
      'pages/index/index.js': `Page({
        data: { user: '', title: '' },
        onLoad() {
          const user = wx.getStorageSync('user');
          this.setData({ user });
          if (wx.getStorageSync('triggerReject') === 'YES') {
            setTimeout(() => { Promise.reject(new Error('isolated-boom-' + user)); }, 15);
          }
          wx.request({
            url: 'https://api.example.test/profile',
            success: (res) => {
              this.setData({ title: res.data.title || '' });
            }
          });
        }
      });`
    });

    // 1. 4 concurrent browser-visual cases with staggered delays & distinct storage/mocks
    const parallelContract = {
      schemaVersion: 2,
      name: 'v11-parallel-4',
      requirements: ['AC-C1', 'AC-C2', 'AC-C3', 'AC-C4'],
      cases: [
        { id: 'TC-C1', ac: 'AC-C1', route: '/pages/index/index', storage: { user: 'U1' }, mocks: { request: [{ urlRegex: 'api\\.example\\.test/profile', delay: 120, response: { title: 'Title-1' } }] }, steps: [{ op: 'waitText', expected: 'Title-1' }, { op: 'text', expected: 'U1' }, { op: 'text', expected: 'Title-1' }, { op: 'layoutAssert', check: 'noHorizontalOverflow' }, { op: 'screenshot' }] },
        { id: 'TC-C2', ac: 'AC-C2', route: '/pages/index/index', storage: { user: 'U2' }, mocks: { request: [{ urlRegex: 'api\\.example\\.test/profile', delay: 40, response: { title: 'Title-2' } }] }, steps: [{ op: 'waitText', expected: 'Title-2' }, { op: 'text', expected: 'U2' }, { op: 'text', expected: 'Title-2' }, { op: 'layoutAssert', check: 'noHorizontalOverflow' }, { op: 'screenshot' }] },
        { id: 'TC-C3', ac: 'AC-C3', route: '/pages/index/index', storage: { user: 'U3' }, mocks: { request: [{ urlRegex: 'api\\.example\\.test/profile', delay: 80, response: { title: 'Title-3' } }] }, steps: [{ op: 'waitText', expected: 'Title-3' }, { op: 'text', expected: 'U3' }, { op: 'text', expected: 'Title-3' }, { op: 'layoutAssert', check: 'noHorizontalOverflow' }, { op: 'screenshot' }] },
        { id: 'TC-C4', ac: 'AC-C4', route: '/pages/index/index', storage: { user: 'U4' }, mocks: { request: [{ urlRegex: 'api\\.example\\.test/profile', delay: 10, response: { title: 'Title-4' } }] }, steps: [{ op: 'waitText', expected: 'Title-4' }, { op: 'text', expected: 'U4' }, { op: 'text', expected: 'Title-4' }, { op: 'layoutAssert', check: 'noHorizontalOverflow' }, { op: 'screenshot' }] }
      ]
    };

    const res = await runContract({
      artifact: proj,
      contract: parallelContract,
      outDir: runsDir,
      provider: createBrowserVisualProvider(),
      concurrency: 4
    });
    const gate = await evaluateGate(res.dir);
    assert.equal(gate.ok, true, JSON.stringify(gate.reasons));
    assert.deepEqual(res.results.map((r) => r.caseId), ['TC-C1', 'TC-C2', 'TC-C3', 'TC-C4']);
    assert.deepEqual(res.manifest.concurrency, { requested: 4, effective: 4 });
    assert.ok(res.manifest.timings.sumCaseMs >= res.manifest.timings.totalMs, 'parallel sumCaseMs should exceed wall totalMs');

    // 2. Concurrent unhandledRejection via CLI --concurrency 2 must ONLY taint the owning case (AsyncLocalStorage isolation)
    const rejContractPath = path.join(runsDir, 'rej-contract.json');
    await fs.writeFile(
      rejContractPath,
      JSON.stringify({
        schemaVersion: 2,
        name: 'v11-parallel-rejection',
        requirements: ['AC-GOOD', 'AC-BAD'],
        cases: [
          { id: 'TC-GOOD', ac: 'AC-GOOD', route: '/pages/index/index', storage: { user: 'GOOD' }, mocks: { request: [{ urlRegex: 'api\\.example\\.test/profile', delay: 50, response: { title: 'OK-GOOD' } }] }, steps: [{ op: 'waitText', expected: 'OK-GOOD' }, { op: 'text', expected: 'GOOD' }] },
          { id: 'TC-BAD', ac: 'AC-BAD', route: '/pages/index/index', storage: { user: 'BAD', triggerReject: 'YES' }, mocks: { request: [{ urlRegex: 'api\\.example\\.test/profile', delay: 50, response: { title: 'OK-BAD' } }] }, steps: [{ op: 'waitText', expected: 'OK-BAD' }, { op: 'text', expected: 'BAD' }] }
        ]
      })
    );

    let cliOut = '';
    let cliCode = 0;
    try {
      const r = await execFileAsync(
        process.execPath,
        [CLI_PATH, 'run', '--artifact', proj, '--contract', rejContractPath, '--provider', 'headless-logic', '--concurrency', '2', '--out', runsDir],
        { timeout: 30000 }
      );
      cliOut = r.stdout;
    } catch (err) {
      cliCode = typeof err.code === 'number' ? err.code : 1;
      cliOut = err.stdout || '';
    }
    assert.equal(cliCode, 1);
    const rejSummary = JSON.parse(cliOut);
    const rejResults = JSON.parse(await fs.readFile(path.join(rejSummary.dir, 'results.json'), 'utf8'));
    const good = rejResults.find((r) => r.caseId === 'TC-GOOD');
    const bad = rejResults.find((r) => r.caseId === 'TC-BAD');
    assert.equal(good.status, 'PASS');
    assert.equal(good.unhandledRejections.length, 0);
    assert.equal(bad.status, 'ERROR');
    assert.ok(bad.unhandledRejections.some((u) => u.message.includes('isolated-boom-BAD')));
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.11 Runtime uid/sid -> hostId mapping covers non-standard Taro templates, post-mount dynamic uid, multi-instance isolation, selectorQuery, global usingComponents, and wx.canIUse', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v11-uid-map-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v11-uid-runs-'));
  try {
    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'uidmap', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({
        pages: ['pages/matrix/index'],
        usingComponents: {
          'global-parser': 'comp/parser'
        }
      }),
      'app.js': 'App({});',
      'base.wxml': [
        // Case A: compressed prop alias i.p0 + preceding data-id (must not clobber data-id when patching rendered WXML!)
        '<template name="tmpl_compressed">',
        '  <parser data-id="keep-data-id" id="{{i.p0}}" data-sid="{{i.sid}}" label="{{i.label}}" />',
        '</template>',
        // Case B: NO id AND NO data-sid at all, inside wx:for wx:key="sid"
        '<template name="tmpl_key_only">',
        '  <parser label="{{i.label}}" />',
        '</template>',
        // Case C: NO id, NO data-sid, NO wx:for (direct template with unique nn/uid)
        '<template name="tmpl_bare">',
        '  <bare-parser label="{{i.label}}" />',
        '</template>',
        // Case D: explicit static id must NEVER be clobbered even when data-sid matches a node with uid
        '<template name="tmpl_explicit">',
        '  <parser id="explicit-static-id" data-sid="{{i.sid}}" label="{{i.label}}" />',
        '</template>',
        // Case E: outer view wx:for wx:key="sid" wrapping an unkeyed child component (child must NOT steal outer view uid!)
        '<template name="tmpl_outer_guard">',
        '  <view wx:for="{{cards}}" wx:key="sid"><guard-child label="guard" /></view>',
        '</template>'
      ].join('\n'),
      'comp/parser.json': JSON.stringify({ component: true }),
      'comp/parser.wxss': '.p-wrap { padding: 8rpx; }',
      'comp/parser.wxml': '<view class="p-wrap"><text>{{label}}:{{tag}}</text></view>',
      'comp/parser.js': `Component({
        properties: { label: String },
        data: { tag: 'uninit' },
        methods: {
          init(tag) {
            this.setData({ tag });
            return this.properties.label + ':' + tag;
          }
        }
      });`,
      // Note: pages/matrix/index.json does NOT declare global-parser (inherited from app.json!)
      'pages/matrix/index.json': JSON.stringify({
        usingComponents: {
          parser: '/comp/parser',
          'bare-parser': '/comp/parser',
          'guard-child': '/comp/parser'
        }
      }),
      'pages/matrix/index.wxml': [
        '<import src="../../base.wxml"/>',
        '<view class="matrix">',
        '  <template is="tmpl_compressed" data="{{i:item}}" wx:for="{{compressedList}}" wx:key="sid" />',
        '  <template is="tmpl_key_only" data="{{i:item}}" wx:for="{{keyOnlyList}}" wx:key="sid" />',
        '  <template is="tmpl_bare" data="{{i:bareItem}}" />',
        '  <template is="tmpl_explicit" data="{{i:explicitItem}}" />',
        '  <template is="tmpl_outer_guard" data="{{cards:outerCards}}" />',
        '  <global-parser id="{{globalItem.p0}}" data-sid="{{globalItem.sid}}" label="{{globalItem.label}}" />',
        '  <button bindtap="promoteDynamic">动态赋ID</button>',
        '  <text class="summary">{{summary}}</text>',
        '  <text class="dyn">{{dynSummary}}</text>',
        '</view>'
      ].join('\n'),
      'pages/matrix/index.js': `Page({
        data: {
          compressedList: [
            { sid: '_n_10', uid: 'parserA', label: 'A' },
            { sid: '_n_11', uid: 'parserB', label: 'B' }
          ],
          keyOnlyList: [
            { sid: '_n_20', label: 'DYN' }
          ],
          bareItem: { nn: 'bare-parser', sid: '_n_30', uid: 'bareParser', label: 'BARE' },
          explicitItem: { sid: '_n_40', uid: 'shouldNotOverride', label: 'EXP' },
          outerCards: [
            { sid: '_n_50', nn: 'view', uid: 'outerCardUid' }
          ],
          globalItem: { sid: '_n_60', uid: 'globalParser', label: 'GLOBAL' },
          summary: '',
          dynSummary: ''
        },
        onReady() {
          const a = this.selectComponent('#parserA');
          const b = this.selectComponent('#parserB');
          const kSid = this.selectComponent('#_n_20');
          const bare = this.selectComponent('#bareParser');
          const exp = this.selectComponent('#explicit-static-id');
          const expWrong = this.selectComponent('#shouldNotOverride');
          const stolen = this.selectComponent('#outerCardUid');
          const globalComp = this.selectComponent('#globalParser');

          const rA = a ? a.init('okA') : 'NULL';
          const rB = b ? b.init('okB') : 'NULL';
          const rK = kSid ? kSid.init('sid0') : 'NULL';
          const rBare = bare ? bare.init('okBare') : 'NULL';
          const rExp = exp ? exp.init('okExp') : 'NULL';
          const rGlobal = globalComp ? globalComp.init('okGlobal') : 'NULL';

          const canUm = wx.canIUse('getUpdateManager');
          const canRt = wx.canIUse('getRealtimeLogManager');
          const canMock = wx.canIUse('enterpriseCustomApi');
          const canMissing = wx.canIUse('definitelyMissingApiXYZ');

          wx.createSelectorQuery().select('#parserA').fields({ id: true }).exec((res) => {
            const qId = res && res[0] ? res[0].id : 'NONE';
            this.setData({
              summary: [
                rA, rB, rK, rBare, rExp, rGlobal,
                'expWrong=' + Boolean(expWrong),
                'stolen=' + Boolean(stolen),
                'qId=' + qId,
                'can=' + canUm + '/' + canRt + '/' + canMock + '/' + canMissing
              ].join('|')
            });
          });
        },
        promoteDynamic() {
          this.setData({ 'keyOnlyList[0].uid': 'dynamicParser' });
          const dyn = this.selectComponent('#dynamicParser');
          this.setData({ dynSummary: dyn ? dyn.init('promoted') : 'DYN_NULL' });
        }
      });`
    });

    const expectedSummary = 'A:okA|B:okB|DYN:sid0|BARE:okBare|EXP:okExp|GLOBAL:okGlobal|expWrong=false|stolen=false|qId=parserA|can=true/true/true/false';
    const contract = {
      schemaVersion: 2,
      name: 'v11-runtime-uid-mapping',
      requirements: ['AC-UID'],
      cases: [
        {
          id: 'TC-UID-MATRIX',
          ac: 'AC-UID',
          route: '/pages/matrix/index',
          mocks: {
            wxApi: {
              enterpriseCustomApi: { ok: true }
            }
          },
          steps: [
            { op: 'waitText', expected: expectedSummary },
            { op: 'text', expected: expectedSummary },
            { op: 'tap', role: 'button', name: '动态赋ID' },
            { op: 'waitText', expected: 'DYN:promoted' },
            { op: 'text', expected: 'DYN:promoted' }
          ]
        }
      ]
    };

    for (const provider of [createHeadlessLogicProvider(), createBrowserVisualProvider()]) {
      const res = await runContract({ artifact: proj, contract, outDir: runsDir, provider });
      const gate = await evaluateGate(res.dir);
      assert.equal(gate.ok, true, `${provider.name} failed: ${JSON.stringify(gate.reasons)}`);
      assert.equal(res.manifest.artifactBefore.sha256, res.manifest.artifactAfter.sha256);
    }

    // Also verify browser-visual DOM actually receives id="parserA" and id="globalParser" without clobbering data-id
    const vp = createBrowserVisualProvider();
    const s = await vp.open(proj, contract.cases[0]);
    try {
      const visA = await s.checkVisibility({ id: 'parserA' });
      const visGlobal = await s.checkVisibility({ id: 'globalParser' });
      const dataIdKept = await s.browserPage.evaluate(() => document.getElementById('parserA')?.getAttribute('data-id'));
      assert.equal(visA.found, true, 'browser-visual DOM must contain #parserA');
      assert.equal(visA.visible, true);
      assert.equal(dataIdKept, 'keep-data-id', 'patchRenderedWxmlIds must never clobber data-id');
      assert.equal(visGlobal.found, true, 'browser-visual DOM must contain #globalParser');
      assert.equal(visGlobal.visible, true);
    } finally {
      await s.close();
    }
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});

test('v0.11.2 WXML comments + WXS constructor/getRegExp semantics: unit edge cases, idempotency, and parser/trees projection E2E (headless-logic & browser-visual)', async () => {
  // 1. Unit tests for transformWxsSemantics (strict-mode execution + edge cases + idempotency)
  const wxsUnitSrc = [
    String.raw`// a.constructor should remain a comment`,
    String.raw`/* b.constructor */`,
    String.raw`var literalStr = "x.constructor";`,
    String.raw`var objKey = { constructor: "keep-key" };`,
    String.raw`var arrLit = ["constructor"];`,
    String.raw`function dummy() {}`,
    String.raw`var afterBlock = (function(){ if (true) { dummy(); } return ["constructor"][0]; })();`,
    String.raw`var fnBodyGuard = 0;`,
    String.raw`function g() {}`,
    String.raw`["constructor"].forEach(function(){ fnBodyGuard += 1; });`,
    String.raw`var nested = { inner: [ { k: 1 } ], default: { ok: true } };`,
    String.raw`var singleBackref = getRegExp('^(a)\1$');`,
    String.raw`var doubleBackref = getRegExp('^(a)\\1$');`,
    String.raw`var treesQuoteRe = getRegExp("^([\'\"])([\w\W]*)\1$");`,
    String.raw`var twoArgSingle = getRegExp('\d+', 'g');`,
    String.raw`var twoArgDouble = getRegExp('\\d+', 'gi');`,
    String.raw`var literalBackslashOne = getRegExp('\\\\1');`,
    String.raw`var wordBoundary = getRegExp('\bfoo\b');`,
    String.raw`var dotPlus = getRegExp('a\.b\+c');`,
    String.raw`var unicodeRe = getRegExp('^[\u4e00-\u9fa5]+$');`,
    String.raw`var customObj = { getRegExp: function(s) { return s; } };`,
    String.raw`module.exports = {`,
    String.raw`  literalStr: literalStr,`,
    String.raw`  objKey: objKey.constructor === "Object" && objKey["constructor"] === "Object" && Object.keys(objKey)[0] === "constructor",`,
    String.raw`  arrLit: arrLit[0] === "constructor" && arrLit.constructor === "Array",`,
    String.raw`  afterBlock: afterBlock === "constructor" && fnBodyGuard === 1,`,
    String.raw`  allTypes: [`,
    String.raw`    ({}).constructor,`,
    String.raw`    [].constructor,`,
    String.raw`    "hi".constructor,`,
    String.raw`    (42).constructor,`,
    String.raw`    true.constructor,`,
    String.raw`    getDate().constructor,`,
    String.raw`    getRegExp("a").constructor,`,
    String.raw`    (function(){}).constructor,`,
    String.raw`    nested.inner[0].constructor,`,
    String.raw`    nested.inner.constructor,`,
    String.raw`    nested.default.constructor,`,
    String.raw`    nested.constructor.constructor`,
    String.raw`  ],`,
    String.raw`  nullSafe: (function(x){ return x.constructor; })(null) === null && (function(x){ return x.constructor; })(undefined) === undefined,`,
    String.raw`  singleBackref: singleBackref.test("aa") && !singleBackref.test("ab"),`,
    String.raw`  doubleBackref: doubleBackref.test("aa") && !doubleBackref.test("a\\1"),`,
    String.raw`  treesQuote: treesQuoteRe.test("'示例账户'") && treesQuoteRe.test('"示例账户"') && !treesQuoteRe.test("'mismatch\""),`,
    String.raw`  twoArgSingle: "a12b34".match(twoArgSingle).join(",") === "12,34",`,
    String.raw`  twoArgDouble: "a12b34".match(twoArgDouble).join(",") === "12,34" && !twoArgDouble.test("\\d"),`,
    String.raw`  literalBackslashOne: literalBackslashOne.test("\\1") && !literalBackslashOne.test("1"),`,
    String.raw`  wordBoundary: wordBoundary.test("say foo bar") && !wordBoundary.test("foobar"),`,
    String.raw`  dotPlus: dotPlus.test("a.b+c") && !dotPlus.test("axb+c"),`,
    String.raw`  unicodeRe: unicodeRe.test("示例账户") && !unicodeRe.test("abc"),`,
    String.raw`  methodUntouched: customObj.getRegExp("keep") === "keep"`,
    String.raw`}; // trailing comment without newline`
  ].join('\n');

  const transformed = transformWxsSemantics(wxsUnitSrc);
  assert.equal(transformWxsSemantics(transformed), transformed, 'transformWxsSemantics must be strictly idempotent');
  assert.ok(transformed.includes('var literalStr = "x.constructor";'), 'must not touch string literals');
  assert.ok(transformed.includes('// a.constructor should remain a comment'), 'must not touch comments');

  // Execute in strict mode (simulates browser WXS loader where octal \1 would throw SyntaxError)
  const mod = { exports: {} };
  const strictFn = new Function('module', 'exports', 'getDate', 'getRegExp', `"use strict";\n${transformed}`);
  strictFn(mod, mod.exports, (...a) => Reflect.construct(Date, a), (...a) => Reflect.construct(RegExp, a));
  assert.equal(mod.exports.literalStr, 'x.constructor');
  assert.equal(mod.exports.objKey, true);
  assert.equal(mod.exports.arrLit, true);
  assert.equal(mod.exports.afterBlock, true);
  assert.deepEqual(mod.exports.allTypes, [
    'Object', 'Array', 'String', 'Number', 'Boolean', 'Date', 'RegExp', 'Function',
    'Object', 'Array', 'Object', 'String'
  ]);
  assert.equal(mod.exports.nullSafe, true);
  assert.equal(mod.exports.singleBackref, true);
  assert.equal(mod.exports.doubleBackref, true);
  assert.equal(mod.exports.treesQuote, true);
  assert.equal(mod.exports.twoArgSingle, true);
  assert.equal(mod.exports.twoArgDouble, true);
  assert.equal(mod.exports.literalBackslashOne, true);
  assert.equal(mod.exports.wordBoundary, true);
  assert.equal(mod.exports.dotPlus, true);
  assert.equal(mod.exports.unicodeRe, true);
  assert.equal(mod.exports.methodUntouched, true);

  // 2. Unit tests for normalizeWxmlFidelity comment stripping & mustache/attribute/wxs preservation
  const wxmlUnit = [
    String.raw`<view data-note="<!-- attr-keep -->" wx:if="{{ s === '\"' && a > b }}">`,
    String.raw`  <!-- strip-me -->`,
    String.raw`  <text>{{ a < b ? "<!-- mustache-keep -->" : "ok" }}</text>`,
    String.raw`</view>`,
    String.raw`<wxs module="m">var tag = "<!-- wxs-keep -->"; var ok = ({}).constructor === "Object";</wxs>`
  ].join('\n');
  const normWxml = normalizeWxmlFidelity(wxmlUnit);
  assert.ok(!normWxml.includes('strip-me'), 'WXML comment must be stripped');
  assert.ok(normWxml.includes('data-note="<!-- attr-keep -->"'), 'attribute value must not be stripped');
  assert.ok(normWxml.includes('<!-- mustache-keep -->'), 'mustache string must not be stripped');
  assert.ok(normWxml.includes('<!-- wxs-keep -->'), 'inline <wxs> string must not be stripped');
  assert.ok(normWxml.includes('__mpcoreWxsCtorName'), 'inline <wxs> must undergo WXS semantic transform');

  // 3. E2E regression fixture replicating parser/trees projection bug (both headless-logic & browser-visual)
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v112-wxs-proj-'));
  const runsDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v112-wxs-runs-'));
  try {
    const treesWxs = [
      String.raw`var sub = require("./sub.wxs");`,
      String.raw`var quoteRe = getRegExp("^([\'\"])([\w\W]*)\1$");`,
      String.raw`var backrefRe = getRegExp('^(a)\1$');`,
      String.raw`var stdTwoArgRe = getRegExp('^\\d+$', 'i');`,
      String.raw`function getResult(first, key) {`,
      String.raw`  var firstConstructor = first && first.constructor;`,
      String.raw`  if (firstConstructor === "Array") return first[key];`,
      String.raw`  if (firstConstructor === "Object") return first[key];`,
      String.raw`  return "";`,
      String.raw`}`,
      String.raw`function isShow(form, field) {`,
      String.raw`  if (field.constructor !== "String") return false;`,
      String.raw`  var item = getResult(form, field);`,
      String.raw`  return Boolean(item && getResult(item, "isShow"));`,
      String.raw`}`,
      String.raw`function checks() {`,
      String.raw`  var ctorOk = ({}).constructor === "Object"`,
      String.raw`    && [].constructor === "Array"`,
      String.raw`    && getDate().constructor === "Date"`,
      String.raw`    && getRegExp("x").constructor === "RegExp"`,
      String.raw`    && sub.isSubObj({ a: 1 });`,
      String.raw`  var reOk = backrefRe.test("aa")`,
      String.raw`    && !backrefRe.test("ab")`,
      String.raw`    && quoteRe.test("'示例账户'")`,
      String.raw`    && stdTwoArgRe.test("2026");`,
      String.raw`  return { ctorOk: ctorOk, reOk: reOk };`,
      String.raw`}`,
      String.raw`module.exports = { isShow: isShow, checks: checks };`
    ].join('\n');

    await writeProjectFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'wxs-proj', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/parser/index'] }),
      'app.js': 'App({});',
      'comp/sub.wxs': 'module.exports = { isSubObj: function(v) { return v && v.constructor === "Object"; } };',
      'comp/trees.wxs': treesWxs,
      'comp/components.wxml': [
        '<view wx:if="{{node.type === \'img\'}}">IMG_NODE</view>',
        '<!-- 图片 -->',
        '<view wx:elif="{{node.type === \'title\'}}" class="form-title">{{node.text}}</view>',
        '<!-- 文本 -->',
        '<view wx:elif="{{node.type === \'field\' && trees.isShow(form, node.field)}}" class="form-field">{{node.label}}</view>',
        '<!-- 兜底 -->',
        '<view wx:else class="fallback">CHAIN_ELSE_OK</view>'
      ].join('\n'),
      'comp/trees.json': JSON.stringify({
        component: true,
        usingComponents: { trees: './trees' }
      }),
      'comp/trees.wxss': '.form-title { font-weight: 600; padding: 8rpx; } .form-field { padding: 8rpx; }',
      'comp/trees.wxml': [
        '<wxs src="./trees.wxs" module="trees" />',
        '<view class="trees-root">',
        '  <block wx:for="{{nodes}}" wx:for-item="node" wx:key="id">',
        '    <include src="./components.wxml" />',
        '    <trees wx:if="{{node.children && node.children.length}}" nodes="{{node.children}}" form="{{form}}" />',
        '  </block>',
        '  <text wx:if="{{showMeta}}">{{trees.checks().ctorOk ? "CTOR_OK" : "CTOR_FAIL"}}|{{trees.checks().reOk ? "REGEXP_OK" : "REGEXP_FAIL"}}</text>',
        '</view>'
      ].join('\n'),
      'comp/trees.js': 'Component({ properties: { nodes: Array, form: Object, showMeta: Boolean } });',
      'pages/parser/index.json': JSON.stringify({ usingComponents: { trees: '/comp/trees' } }),
      'pages/parser/index.wxss': '.page { padding: 16rpx; font-size: 28rpx; }',
      'pages/parser/index.wxml': [
        '<wxs module="inlineCheck">',
        String.raw`var r = getRegExp("^(ok)\1$");`,
        'module.exports = { label: function(v) { return (1 < 2 && v.constructor === "Object" && r.test("okok")) ? "INLINE_WXS_OK" : "INLINE_WXS_FAIL"; } };',
        '</wxs>',
        '<view class="page">',
        '  <view wx:if="{{false}}">SKIP</view>',
        '  <!-- 条件链注释 -->',
        '  <view wx:elif="{{true}}">CHAIN_OK</view>',
        '  <!-- 尾部注释 -->',
        '  <view wx:else>SKIP_ELSE</view>',
        '  <text>{{inlineCheck.label(form)}}</text>',
        '  <trees nodes="{{nodes}}" form="{{form}}" showMeta="{{true}}" />',
        '</view>'
      ].join('\n'),
      'pages/parser/index.js': `Page({
        data: {
          form: {
            account: { isShow: true },
            date: { isShow: true },
            hiddenSecret: { isShow: false }
          },
          nodes: [
            {
              id: 'n1',
              type: 'title',
              text: '表单信息填写',
              children: [
                { id: 'n2', type: 'field', field: 'account', label: '示例账户' },
                { id: 'n3', type: 'field', field: 'date', label: '提交日期' },
                { id: 'n4', type: 'field', field: 'hiddenSecret', label: '不应显示的隐藏项' },
                { id: 'n5', type: 'other', text: '' }
              ]
            }
          ]
        }
      });`
    });

    const contract = {
      schemaVersion: 2,
      name: 'v112-wxs-comment-projection',
      requirements: ['AC-WXS-1'],
      cases: [
        {
          id: 'WXS-1',
          ac: 'AC-WXS-1',
          route: '/pages/parser/index',
          steps: [
            { op: 'waitText', expected: 'CHAIN_OK' },
            { op: 'text', expected: 'CTOR_OK|REGEXP_OK' },
            { op: 'text', expected: 'INLINE_WXS_OK' },
            { op: 'text', expected: '表单信息填写' },
            { op: 'text', expected: '示例账户' },
            { op: 'text', expected: '提交日期' },
            { op: 'text', expected: 'CHAIN_ELSE_OK' },
            { op: 'absentText', expected: '不应显示的隐藏项' }
          ]
        }
      ]
    };

    for (const provider of [createHeadlessLogicProvider(), createBrowserVisualProvider()]) {
      const res = await runContract({ artifact: proj, contract, outDir: runsDir, provider });
      const gate = await evaluateGate(res.dir);
      assert.equal(gate.ok, true, `${provider.name} failed: ${JSON.stringify(gate.reasons)}`);
      assert.equal(res.manifest.artifactBefore.sha256, res.manifest.artifactAfter.sha256);
    }
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(runsDir, { recursive: true, force: true });
  }
});
