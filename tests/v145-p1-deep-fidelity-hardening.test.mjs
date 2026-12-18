import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createHeadlessLogicProvider,
  createBrowserVisualProvider,
  runProgrammaticTests,
  computeArtifactFingerprint
} from '../src/sdk.mjs';
import { createMcpToolset } from '../src/mcp/tools.mjs';
import { parseSafeBuildCommand, resolveBuildCwd } from '../src/mcp/build-runner.mjs';
import { buildSemanticSnapshot, diffSemanticSnapshots } from '../src/mcp/snapshot.mjs';
import {
  isSensitiveKey,
  redactString,
  redactUrl,
  collectSensitiveValues,
  redactForEvidence
} from '../src/core/redaction.mjs';
import { sanitizeWxmlToHtml } from '../src/providers/visual/wxss-projector.mjs';
import { rewriteWxmlClassArrayValue } from '../src/core/shims/wxml-overlay.mjs';

const SVG_GREEN = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#16a34a"/></svg>';
const SVG_RED = '<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20"><rect width="20" height="20" fill="#dc2626"/></svg>';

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

function parseToolJson(res) {
  const txt = res?.content?.find((c) => c.type === 'text')?.text || '{}';
  return JSON.parse(txt);
}

test('v145-P1-2A: page crash recovery on unchanged DOM, buildCommand guardrails, redaction fuzzing & runner/network fidelity', async () => {
  // 1. S6.6: buildCommand shell wrapper & buildCwd containment
  for (const bad of ['sh -c "echo pwned"', '/bin/bash -c "id"', 'cmd /c dir', 'powershell -Command ls']) {
    assert.throws(() => parseSafeBuildCommand(bad), (err) => err.code === 'UNSAFE_BUILD_COMMAND');
  }

  await withTmpDir('mp-v145-2a-', async (tmp) => {
    const appDir = path.join(tmp, 'app');
    const runsDir = path.join(tmp, 'runs');
    assert.throws(() => resolveBuildCwd('/tmp', appDir), (err) => err.code === 'UNSAFE_BUILD_CWD');
    assert.throws(() => resolveBuildCwd('../../../../etc', appDir), (err) => err.code === 'UNSAFE_BUILD_CWD');
    // Parent project root for dist/weapp remains allowed
    const distDir = path.join(appDir, 'dist', 'weapp');
    await fs.mkdir(distDir, { recursive: true });
    assert.equal(resolveBuildCwd(appDir, distDir), path.resolve(appDir));

    // 2. S9.4: redaction fuzzing (compound keys, unquoted headers, long inline secret, URL userinfo/fragment, structural preservation)
    for (const k of ['appsecret', 'accesstoken', 'refreshtoken', 'sessionid', 'clientsecret', 'userphone']) {
      assert.equal(isSensitiveKey(k), true, `expected compound key "${k}" to be sensitive`);
    }
    assert.equal(isSensitiveKey('microphone'), false);
    const hdr = redactString('X-Api-Key: sk-secret-99887766\nCookie: sid=cookie_val_99');
    assert.equal(hdr.includes('sk-secret-99887766'), false);
    assert.equal(hdr.includes('cookie_val_99'), false);
    const longTok = 'S'.repeat(640);
    assert.equal(redactString(`prefix {"token":"${longTok}"`).includes(longTok), false);
    const urlOut = redactUrl('https://alice:SuperPass99@api.example.com/v1?x=1#access_token=frag_tok_888');
    assert.equal(urlOut.includes('SuperPass99'), false);
    assert.equal(urlOut.includes('frag_tok_888'), false);
    const taintSet = collectSensitiveValues({ password: 'TC-001' });
    const redactedEv = redactForEvidence({ caseId: 'TC-001', status: 'PASS', note: 'TC-001' }, { extraSecretValues: taintSet });
    assert.equal(redactedEv.caseId, 'TC-001');
    assert.equal(redactedEv.status, 'PASS');
    assert.equal(redactedEv.note, '[REDACTED]');

    // 3. S6.5 + S10.4: crashed browserPage recovery + programmatic fixture teardown, lastWxmlSnippet, mock.error & passthrough string url
    await writeFiles(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});\n',
      'pages/index/index.json': JSON.stringify({}),
      'pages/index/index.wxml': '<view id="marker">WXML_SNIPPET_V145</view><text>{{errHit}}|{{strHit}}</text>',
      'pages/index/index.js': `Page({
        data: { errHit: 'NONE', strHit: 'NONE' },
        triggerErr() {
          wx.request({
            url: 'https://err.local/fail-me',
            success: () => this.setData({ errHit: 'WRONG_SUCCESS' }),
            fail: () => this.setData({ errHit: 'PROPER_FAIL' })
          });
        },
        triggerStr() {
          wx.request({
            url: 'https://api.str.local/v1/items?x=1',
            success: (r) => this.setData({ strHit: r.data.ok || 'EMPTY' }),
            fail: (e) => this.setData({ strHit: 'FAIL:' + (e.errMsg || '') })
          });
        }
      });`
    });

    // S6.5: close browserPage on unchanged DOM and verify transparent recovery on screenshot
    const bv = createBrowserVisualProvider();
    try {
      const sess = await bv.open(appDir, { id: 'V145-S65', ac: 'AC', route: '/pages/index/index', steps: [] });
      try {
        await sess.screenshot(path.join(tmp, 'before.png'));
        await sess.browserPage.close();
        const afterPath = path.join(tmp, 'after.png');
        await sess.screenshot(afterPath);
        assert.ok((await fs.stat(afterPath)).size > 100);
      } finally {
        await sess.close();
      }
    } finally {
      await bv.dispose();
    }

    // S10.4: fixture post-use teardown awaited (even as last test!) + failed test lastWxmlSnippet
    const markerFile = path.join(tmp, 'teardown.txt');
    const specPath = path.join(tmp, 's104.spec.mjs');
    const testModUrl = new URL('../src/test.mjs', import.meta.url).href;
    await fs.writeFile(
      specPath,
      `import fs from 'node:fs/promises';
       import { test as base, expect } from ${JSON.stringify(testModUrl)};
       const test = base.extend({
         async res({}, use) {
           await use('OK');
           await new Promise((r) => setTimeout(r, 60));
           await fs.writeFile(${JSON.stringify(markerFile)}, 'DONE', 'utf8');
         }
       });
       test('failing captures wxml', { ac: 'AC-FAIL', route: '/pages/index/index' }, async ({ page }) => {
         await expect(page).toHaveText('NO_SUCH_TEXT');
       });
       test('last test awaits fixture teardown', { ac: 'AC-TD', route: '/pages/index/index' }, async ({ page, res }) => {
         expect(res).toBe('OK');
         await expect(page).toHaveText('WXML_SNIPPET_V145');
       });`,
      'utf8'
    );
    const prog = await runProgrammaticTests({
      artifact: appDir,
      files: [specPath],
      outDir: runsDir,
      provider: createHeadlessLogicProvider()
    });
    assert.equal(await fs.readFile(markerFile, 'utf8'), 'DONE');
    const failedCase = prog.results.find((r) => r.ac === 'AC-FAIL');
    assert.ok(failedCase?.lastWxmlSnippet?.includes('WXML_SNIPPET_V145'));

    // S10.4: non-chunked mock.error & passthrough substring string url
    const hl = createHeadlessLogicProvider();
    try {
      const sess = await hl.open(
        appDir,
        {
          id: 'V145-NET',
          ac: 'AC',
          route: '/pages/index/index',
          mocks: {
            request: [
              { urlRegex: '/fail-me', error: 'simulated offline' },
              { url: '/v1/items', response: { ok: 'STR_MATCH_OK' } }
            ]
          },
          steps: []
        },
        { networkMode: 'passthrough', allowHosts: [] }
      );
      try {
        sess.session.currentPageInstance.triggerErr();
        sess.session.currentPageInstance.triggerStr();
        await sess.wait(60);
        const d = (await sess.pageDataSnapshot())?.data || {};
        assert.equal(d.errHit, 'PROPER_FAIL');
        assert.equal(d.strHit, 'STR_MATCH_OK');
      } finally {
        await sess.close();
      }
    } finally {
      await hl.dispose();
    }
  });
});

test('v145-P1-2B: semantic snapshot reorder detection, hidden/display:none exclusion, mp_reload query preservation & virtual npm fingerprint', async () => {
  // S5.3: reorder detection & hidden exclusion
  const before = '- page /pages/list/index\n  - text "Alpha"\n  - text "Beta"\n  - text "Gamma"\n';
  const after = '- page /pages/list/index\n  - text "Gamma"\n  - text "Beta"\n  - text "Alpha"\n';
  const diff = diffSemanticSnapshots(before, after);
  assert.equal(diff.changed, true);

  const sem = buildSemanticSnapshot(
    {
      root: {
        type: 'tag',
        name: 'page',
        attribs: {},
        children: [
          { type: 'tag', name: 'button', attribs: { 'data-sim-node': 'n1', style: 'display: none;' }, children: [{ type: 'text', data: 'HID_CSS' }] },
          { type: 'tag', name: 'button', attribs: { 'data-sim-node': 'n2', hidden: '' }, children: [{ type: 'text', data: 'HID_BARE' }] },
          { type: 'tag', name: 'button', attribs: { 'data-sim-node': 'n3' }, children: [{ type: 'text', data: 'SHOWN' }] }
        ]
      },
      wxml: '<page/>'
    },
    { route: '/pages/list/index' }
  );
  assert.equal(sem.tree.includes('HID_CSS'), false);
  assert.equal(sem.tree.includes('HID_BARE'), false);
  assert.equal(sem.tree.includes('SHOWN'), true);

  // S5.4: mp_reload preserves query params & fingerprint detects virtual miniprogram_npm edit
  await withTmpDir('mp-v145-2b-', async (rootDir) => {
    await writeFiles(rootDir, {
      'package.json': JSON.stringify({ name: 'v145-npm', dependencies: { '@demo/kit': '1.0.0' } }),
      'project.config.json': JSON.stringify({ appid: 'touristappid', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/detail/index'] }),
      'app.js': 'App({});\n',
      'node_modules/@demo/kit/package.json': JSON.stringify({ name: '@demo/kit', miniprogram: 'dist' }),
      'node_modules/@demo/kit/dist/badge/index.json': JSON.stringify({ component: true }),
      'node_modules/@demo/kit/dist/badge/index.wxml': '<view>V0</view>',
      'node_modules/@demo/kit/dist/badge/index.js': 'Component({});',
      'pages/detail/index.json': JSON.stringify({ usingComponents: { 'k-badge': '@demo/kit/badge/index' } }),
      'pages/detail/index.wxml': '<view>{{orderId}}-{{tab}}<k-badge /></view>',
      'pages/detail/index.js': 'Page({ data: { orderId: "", tab: "" }, onLoad(o) { this.setData({ orderId: o.id || "", tab: o.tab || "" }); } });'
    });

    const fp1 = await computeArtifactFingerprint(rootDir);
    await fs.writeFile(path.join(rootDir, 'node_modules/@demo/kit/dist/badge/index.wxml'), '<view>V1_EDITED</view>', 'utf8');
    const fp2 = await computeArtifactFingerprint(rootDir);
    assert.notEqual(fp1.fingerprint, fp2.fingerprint);

    const toolset = createMcpToolset();
    try {
      const l = parseToolJson(
        await toolset.callTool('mp_launch', {
          artifact: rootDir,
          provider: 'headless-logic',
          route: '/pages/detail/index?id=ORD99&tab=info'
        })
      );
      await toolset.callTool('mp_reload', { sessionId: l.sessionId, snapshotMode: 'full' });
      const st = parseToolJson(await toolset.callTool('mp_inspect_state', { sessionId: l.sessionId }));
      assert.equal(st.pageData?.data?.orderId, 'ORD99');
      assert.equal(st.pageData?.data?.tab, 'info');
    } finally {
      await toolset.closeAll();
    }
  });
});

test('v145-P1-2C: SelectorQuery post-setData freshness, styleCache dep invalidation, WXSS projector edges & PNG sizeMismatch', async () => {
  // S3.5 pure unit check: inline style url quote & disabled=""
  const html = sanitizeWxmlToHtml(
    '<view style="background: url(\'/a.png\'); height: 200rpx;"></view><button disabled="">B</button>',
    'pages/index',
    new Map([['a.png', 'data:image/png;base64,AAAA']]),
    375
  );
  assert.equal(html.includes('style="background: url("data:'), false);
  assert.ok(html.includes("url('data:image/png;base64,AAAA')"));
  assert.ok(html.includes('disabled=""'));

  await withTmpDir('mp-v145-2c-', async (rootDir) => {
    await writeFiles(rootDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});\n',
      'assets/dot.svg': SVG_GREEN,
      'pages/shared/theme.wxss': '.swatch { color: rgb(0, 128, 0); }\n',
      'pages/index/bg.svg': SVG_GREEN,
      'pages/index/index.json': JSON.stringify({ usingComponents: { 'css-edge': '/components/css-edge/index' } }),
      'pages/index/index.wxss': `
        @import '../shared/theme.wxss';
        .box-sm { width: 100rpx; height: 60rpx; }
        .box-lg { width: 400rpx; height: 160rpx; }
        .bg-box { width: 100px; height: 50px; background-image: url('./bg.svg'); }
      `,
      'pages/index/index.wxml': `
        <view>
          <button id="growBtn" bindtap="onGrow">GROW</button>
          <view id="dynBox" class="{{wide ? 'box-lg' : 'box-sm'}}">BOX</view>
          <view id="sw" class="swatch">SW</view>
          <view id="bg" class="bg-box">BG</view>
          <view id="inlineBg" style="background-image: url('/assets/dot.svg'); width: 120rpx; height: 80rpx;">IB</view>
          <button id="disEmpty" disabled="">D</button>
          <css-edge />
        </view>
      `,
      'pages/index/index.js': `Page({
        data: { wide: false, afterRect: '' },
        onGrow() {
          this.setData({ wide: true }, () => {
            wx.createSelectorQuery().select('#dynBox').boundingClientRect((r) => {
              this.setData({ afterRect: r ? Math.round(r.width) + 'x' + Math.round(r.height) : 'NULL' });
            }).exec();
          });
        }
      });`,
      'components/css-edge/index.json': JSON.stringify({ component: true }),
      'components/css-edge/index.wxss': `
        .brace-icon::before { content: "}"; }
        .after-brace { color: rgb(220, 38, 38); }
        :is(.alpha, .beta) { font-weight: 700; }
      `,
      'components/css-edge/index.wxml': '<view id="afterBrace" class="after-brace alpha">EDGE</view>',
      'components/css-edge/index.js': 'Component({});'
    });

    const bv = createBrowserVisualProvider({ viewport: { width: 375, height: 812 }, deviceScaleFactor: 1 });
    try {
      await bv.beginRun(rootDir);
      const s1 = await bv.open(rootDir, { id: 'S1', ac: 'AC', route: '/pages/index/index', steps: [] });
      let bgBefore;
      try {
        await s1.syncToBrowser();
        // S3.3: post-setData SelectorQuery returns fresh 200x80
        await s1.tap({ id: 'growBtn' });
        await s1.syncToBrowser();
        const d = (await s1.pageDataSnapshot())?.data || {};
        assert.equal(d.afterRect, '200x80');

        // S3.5: in-browser WXSS projector edge assertions
        const edge = await s1.browserPage.evaluate(() => ({
          bgH: Math.round(document.querySelector('#inlineBg').getBoundingClientRect().height),
          dis: document.querySelector('#disEmpty').hasAttribute('disabled'),
          color: getComputedStyle(document.querySelector('#afterBrace')).color,
          weight: Number(getComputedStyle(document.querySelector('#afterBrace')).fontWeight)
        }));
        assert.equal(edge.bgH, 40);
        assert.equal(edge.dis, true);
        assert.ok(edge.color.includes('220, 38, 38'));
        assert.ok(edge.weight >= 700);

        bgBefore = await s1.browserPage.evaluate(() => getComputedStyle(document.querySelector('#bg')).backgroundImage);
        await s1.screenshot(path.join(rootDir, 'a.png'));
      } finally {
        await s1.close();
      }

      // S3.4: mutate imported WXSS & local bg image -> refreshArtifact invalidates importing page
      await fs.writeFile(path.join(rootDir, 'pages/shared/theme.wxss'), '.swatch { color: rgb(220, 38, 38); }\n', 'utf8');
      await fs.writeFile(path.join(rootDir, 'pages/index/bg.svg'), SVG_RED, 'utf8');
      await bv.refreshArtifact(rootDir);

      const s2 = await bv.open(rootDir, { id: 'S2', ac: 'AC', route: '/pages/index/index', steps: [] });
      try {
        const st2 = await s2.elementComputedStyle({ selector: '#sw' }, 'color');
        assert.ok(String(st2?.value).includes('220, 38, 38'));
        const bgAfter = await s2.browserPage.evaluate(() => getComputedStyle(document.querySelector('#bg')).backgroundImage);
        assert.notEqual(bgAfter, bgBefore);
      } finally {
        await s2.close();
      }
    } finally {
      await bv.dispose();
    }

    // S3.6: PNG diff rejects sizeMismatch even on uniform white background
    const bvTall = createBrowserVisualProvider({ viewport: { width: 375, height: 920 }, deviceScaleFactor: 1 });
    try {
      const sTall = await bvTall.open(rootDir, { id: 'STALL', ac: 'AC', route: '/pages/index/index', steps: [] });
      try {
        const pB = path.join(rootDir, 'b.png');
        await sTall.screenshot(pB);
        const cmp = await sTall.compareScreenshots(path.join(rootDir, 'a.png'), pB, path.join(rootDir, 'diff.png'), {
          maxDiffRatio: 0.01
        });
        assert.equal(cmp.sizeMismatch, true);
        assert.equal(cmp.pass, false);
        assert.ok(cmp.diffRatio > 0);
      } finally {
        await sTall.close();
      }
    } finally {
      await bvTall.dispose();
    }
  });
});

test('v145-P1-2D: layoutAssert(noHorizontalOverflow) parity & UX audit blind-spot closure', async () => {
  await withTmpDir('mp-v145-2d-', async (rootDir) => {
    const manyTiny = Array.from({ length: 65 }, (_, i) => `<view class="tiny" bindtap="noop">T${i}</view>`).join('');
    await writeFiles(rootDir, {
      'app.json': JSON.stringify({ pages: ['pages/parity/index', 'pages/blind/index', 'pages/cap/index'] }),
      'app.js': 'App({});\n',
      'pages/parity/index.json': JSON.stringify({}),
      'pages/parity/index.js': 'Page({});',
      'pages/parity/index.wxss': `
        .clip { width: 100%; overflow: hidden; }
        .wide { width: 1000rpx; height: 24px; }
        .rail { width: 100%; white-space: nowrap; }
        .item { display: inline-block; width: 900rpx; height: 24px; }
      `,
      'pages/parity/index.wxml': `
        <view class="clip"><view class="wide">CLIPPED</view></view>
        <scroll-view scroll-x="true" class="rail"><view class="item">SCROLL</view></scroll-view>
      `,
      'pages/blind/index.json': JSON.stringify({}),
      'pages/blind/index.js': 'Page({ noop() {} });',
      'pages/blind/index.wxss': `
        .bar { position: fixed; left: 0; right: 0; bottom: 0; height: 48px; background: #fff; display: flex; align-items: center; justify-content: center; }
        .btn { width: 180px; height: 40px; }
      `,
      'pages/blind/index.wxml': '<image src="/not-found-404.png" /><view class="bar"><button class="btn" bindtap="noop">PAY</button></view>',
      'pages/cap/index.json': JSON.stringify({}),
      'pages/cap/index.js': 'Page({ noop() {} });',
      'pages/cap/index.wxss': '.tiny { display: inline-block; width: 28px; height: 28px; } .late { width: 950rpx; height: 24px; }',
      'pages/cap/index.wxml': `<view>${manyTiny}<view class="late">LATE_OVERFLOW</view></view>`
    });

    const bv = createBrowserVisualProvider({ device: 'iphone-15-pro' });
    try {
      const s1 = await bv.open(rootDir, { id: 'P1', ac: 'AC', route: '/pages/parity/index', steps: [] });
      try {
        const lc = await s1.layoutCheck({ check: 'noHorizontalOverflow' });
        assert.equal(lc.pass, true);
      } finally {
        await s1.close();
      }

      const s2 = await bv.open(rootDir, { id: 'P2', ac: 'AC', route: '/pages/blind/index', steps: [] });
      try {
        const ux = await s2.runUxAudit();
        assert.ok(ux.issues.some((i) => i.rule === 'safe-area-overlap'));
        assert.ok(ux.issues.some((i) => i.rule === 'broken-image'));
      } finally {
        await s2.close();
      }

      const s3 = await bv.open(rootDir, { id: 'P3', ac: 'AC', route: '/pages/cap/index', steps: [] });
      try {
        const ux = await s3.runUxAudit({ ignoreRules: ['tap-target-size'] });
        assert.ok(ux.issues.some((i) => i.rule === 'horizontal-overflow'));
      } finally {
        await s3.close();
      }
    } finally {
      await bv.dispose();
    }
  });
});

test('v145-P1-2E: multi-dynamic tap, longpress mark/capture, form submit under capture, attached triggerEvent, host bindtap, MapContext & theme.json', async () => {
  assert.equal(rewriteWxmlClassArrayValue("{{[[a, b][0], 'fixed']}}"), "{{([a, b][0])||''}} fixed");

  await withTmpDir('mp-v145-2e-', async (rootDir) => {
    await writeFiles(rootDir, {
      'app.json': JSON.stringify({
        pages: ['pages/theme/theme', 'pages/other/index'],
        usingComponents: {
          'g-badge': '/components/g-badge/index',
          'boot-emit': '/components/boot-emit/index',
          'card-del': '/components/card-del/index'
        }
      }),
      'app.js': 'App({});\n',
      'pages/other/index.json': JSON.stringify({}),
      'pages/other/index.wxml': '<view>OTHER</view>',
      'pages/other/index.js': 'Page({});',
      'components/g-badge/index.json': JSON.stringify({ component: true }),
      'components/g-badge/index.wxml': '<view>GLOBAL_BADGE</view>',
      'components/g-badge/index.js': 'Component({});',
      'components/boot-emit/index.json': JSON.stringify({ component: true }),
      'components/boot-emit/index.wxml': '<view>BOOT</view>',
      'components/boot-emit/index.js': 'Component({ attached() { this.triggerEvent("bootReady", { ok: 1 }, { bubbles: true, composed: true }); } });',
      'components/card-del/index.json': JSON.stringify({ component: true }),
      'components/card-del/index.wxml': '<view><view catchtap="onDel">DEL</view><text>CARD</text></view>',
      'components/card-del/index.js': 'Component({ methods: { onDel() { this.triggerEvent("del", {}, { bubbles: true, composed: true }); } } });',
      'pages/theme/theme.json': JSON.stringify({}),
      'pages/theme/theme.wxml': `
        <view>
          <g-badge />
          <boot-emit bindbootready="onBootReady" />
          <card-del id="cardHost" bindtap="onCardTap" binddel="onDel" />
          <map id="m1" latitude="39.9" longitude="116.4" markers="{{pins}}" />
          <view bindtap="onParentTap">
            <view id="multiBtn" bindtap="{{primary}}" catchtap="{{locked ? 'noop' : ''}}">MULTI</view>
          </view>
          <view mark:zone="lp-zone" capture-bind:longpress="onLpCap">
            <view id="lpBtn" bindlongpress="onLpLeaf">HOLD</view>
          </view>
          <view capture-bind:tap="onFormTrack">
            <form bindsubmit="onFormSubmit">
              <input name="title" value="Order-99" />
              <button id="submitBtn" form-type="submit">SUBMIT</button>
            </form>
          </view>
          <view capture-catch:tap="onStopNav">
            <navigator url="/pages/other/index"><view id="navChild">GO</view></navigator>
          </view>
        </view>
      `,
      'pages/theme/theme.js': `Page({
        data: {
          pins: [{ id: 1, latitude: 39.91, longitude: 116.41, title: 'P1' }],
          primary: 'onPrimary',
          locked: false,
          primaryFired: 0,
          parentFired: 0,
          lpCap: false,
          lpMark: null,
          lpCalls: 0,
          formTracked: 0,
          submittedTitle: '',
          bootReady: false,
          cardTapped: 0,
          delTapped: 0,
          mapErr: ''
        },
        onReady() {
          wx.createMapContext('m1').setCenterOffset({
            offset: [0.5, 0.5],
            success: () => this.setData({ mapErr: 'NONE' }),
            fail: (e) => this.setData({ mapErr: String(e.errMsg || e) })
          });
        },
        onBootReady() { this.setData({ bootReady: true }); },
        onCardTap() { this.setData({ cardTapped: this.data.cardTapped + 1 }); },
        onDel() { this.setData({ delTapped: this.data.delTapped + 1 }); },
        onPrimary() { this.setData({ primaryFired: this.data.primaryFired + 1 }); },
        onParentTap() { this.setData({ parentFired: this.data.parentFired + 1 }); },
        onLpCap() { this.setData({ lpCap: true }); },
        onLpLeaf(e) { this.setData({ lpCalls: this.data.lpCalls + 1, lpMark: e.mark || null }); },
        onFormTrack() { this.setData({ formTracked: this.data.formTracked + 1 }); },
        onFormSubmit(e) { this.setData({ submittedTitle: e.detail?.value?.title || '' }); },
        onStopNav() {},
        noop() {}
      });`
    });

    const hl = createHeadlessLogicProvider();
    try {
      const sess = await hl.open(rootDir, { id: 'V145-2E', ac: 'AC', route: '/pages/theme/theme', steps: [] });
      try {
        await sess.wait(60);
        assert.equal(await sess.hasText('GLOBAL_BADGE'), true);
        assert.equal(sess.session.__getMapSnapshot?.('m1')?.markers?.length, 1);

        await sess.tap({ id: 'multiBtn' });
        await sess.longpress({ id: 'lpBtn' });
        await sess.tap({ id: 'submitBtn' });
        await sess.tap({ id: 'cardHost' });
        await sess.tap({ id: 'navChild' });

        const d = (await sess.pageDataSnapshot())?.data || {};
        assert.equal(d.bootReady, true);
        assert.equal(d.mapErr, 'NONE');
        assert.equal(d.primaryFired, 1);
        assert.equal(d.parentFired, 1);
        assert.equal(d.lpCap, true);
        assert.equal(d.lpCalls, 1, 'longpress leaf must fire exactly once (no double-fire)');
        assert.equal(d.lpMark?.zone, 'lp-zone');
        assert.equal(d.formTracked, 1);
        assert.equal(d.submittedTitle, 'Order-99');
        assert.equal(d.cardTapped, 1);
        assert.equal(d.delTapped, 0);
        assert.equal((await sess.routeInfo()).route, '/pages/theme/theme');
      } finally {
        await sess.close();
      }
    } finally {
      await hl.dispose();
    }
  });
});
