import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import * as sdk from '../src/sdk.mjs';
import { createMcpToolset } from '../src/mcp/tools.mjs';
import { loadVirtualFilesAndAssets } from '../src/providers/visual/wxss-projector.mjs';

const REPO_ROOT = process.cwd();

async function writeFiles(root, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    if (Buffer.isBuffer(content)) {
      await fs.writeFile(abs, content);
    } else {
      await fs.writeFile(abs, content, 'utf8');
    }
  }
}

function parseToolJson(res) {
  const txt = res?.content?.find((c) => c.type === 'text')?.text || '{}';
  return JSON.parse(txt);
}

function makeSolidPng(width, height, [r, g, b, a = 255]) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i++) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const lenBuf = Buffer.alloc(4);
    lenBuf.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0;
    for (let x = 0; x < width; x++) {
      const px = rowOff + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = a;
    }
  }
  const idat = zlib.deflateSync(raw);
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0))
  ]);
}

function createMockAutomator({ pngBuffer, elements = {}, routeInitial = '/pages/cam/index' }) {
  let currentRoute = routeInitial;
  const routeStack = [routeInitial];
  const storage = new Map();

  function wrapEl(spec) {
    return {
      id: spec.id || '',
      tagName: spec.tagName || 'view',
      async text() { return spec.text || ''; },
      async wxml() { return spec.wxml || `<${spec.tagName || 'view'}>${spec.text || ''}</${spec.tagName || 'view'}>`; },
      async size() { return spec.size || { width: 100, height: 40 }; },
      async offset() { return spec.offset || { left: 0, top: 0 }; },
      async style(prop) { return spec.styles?.[prop] || ''; },
      async attribute(name) { return spec.attrs?.[name] ?? null; },
      async value() { return spec.value ?? ''; },
      async tap() {},
      async longpress() {},
      async trigger() {},
      async input() {}
    };
  }

  const pageObj = {
    get path() { return currentRoute.replace(/^\//, ''); },
    async data() { return { route: currentRoute, ok: true }; },
    async size() { return { width: 375, height: 812 }; },
    async $(sel) {
      const list = await this.$$(sel);
      return list[0] || null;
    },
    async $$(sel) {
      const out = [];
      for (const part of String(sel).split(',').map((s) => s.trim())) {
        if (elements[part]) {
          for (const item of elements[part]) out.push(wrapEl(item));
        }
      }
      return out;
    }
  };

  const mp = {
    async callWxMethod(name, ...args) {
      if (name === 'clearStorageSync') storage.clear();
      if (name === 'setStorageSync') storage.set(args[0], args[1]);
      if (name === 'getStorageSync') return storage.get(args[0]);
      if (name === 'getStorageInfoSync') return { keys: [...storage.keys()] };
    },
    async evaluate(fn, ...args) { return fn(...args); },
    async mockWxMethod() {},
    async restoreWxMethod() {},
    async reLaunch(url) {
      currentRoute = url.split('?')[0];
      routeStack.length = 0;
      routeStack.push(currentRoute);
    },
    async switchTab(url) {
      currentRoute = url.split('?')[0];
      routeStack.length = 0;
      routeStack.push(currentRoute);
    },
    async navigateBack() {
      if (routeStack.length > 1) routeStack.pop();
      currentRoute = routeStack[routeStack.length - 1];
    },
    async currentPage() { return pageObj; },
    async pageStack() { return routeStack.map((r) => ({ path: r.replace(/^\//, '') })); },
    async systemInfo() {
      return { windowWidth: 375, windowHeight: 812, screenHeight: 812, pixelRatio: 1, safeArea: { top: 44, bottom: 778 } };
    },
    async screenshot({ path: outPath }) { await fs.writeFile(outPath, pngBuffer); },
    async pageScrollTo() {},
    async close() {},
    async disconnect() {}
  };

  return {
    async launch() { return mp; },
    async connect() { return mp; }
  };
}

test('v140-1: incremental loadVirtualFilesAndAssets & browser-visual refreshArtifact reuse unchanged files/assets', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v140-incr-'));
  try {
    const pngBuf = makeSolidPng(8, 8, [7, 193, 96, 255]);
    const files = {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v140incr', miniprogramRoot: '.' }),
      'app.js': 'App({});',
      'assets/logo.png': pngBuf
    };
    const pages = [];
    for (let i = 0; i < 12; i += 1) {
      const rt = `pages/p${i}/index`;
      pages.push(rt);
      files[`${rt}.json`] = JSON.stringify({});
      files[`${rt}.wxss`] = `.title { color: #0f172a; font-size: 16px; }`;
      files[`${rt}.js`] = 'Page({});';
      files[`${rt}.wxml`] = `<view><text class="title">PAGE_${i}_V1</text></view>`;
    }
    files['app.json'] = JSON.stringify({ pages });
    await writeFiles(proj, files);

    const firstLoad = await loadVirtualFilesAndAssets(proj);
    assert.ok(firstLoad.stats.reloadedFiles >= 48);
    assert.equal(firstLoad.stats.reusedFiles, 0);

    await fs.writeFile(path.join(proj, 'pages/p0/index.wxml'), '<view><text class="title">PAGE_0_V2_EDITED</text></view>', 'utf8');
    const secondLoad = await loadVirtualFilesAndAssets(proj, firstLoad.fileCache);
    assert.ok(secondLoad.stats.reusedFiles >= 45, `expected reusedFiles >= 45, got ${secondLoad.stats.reusedFiles}`);
    assert.equal(secondLoad.stats.reloadedFiles, 1);
    assert.deepEqual(secondLoad.stats.changedFiles, ['pages/p0/index.wxml']);

    const provider = sdk.createBrowserVisualProvider();
    try {
      await provider.beginRun(proj);
      const s1 = await provider.open(proj, { id: 'T1', ac: 'A1', route: '/pages/p0/index', steps: [] });
      assert.equal(await s1.hasText('PAGE_0_V2_EDITED'), true);
      await s1.close();

      await fs.writeFile(
        path.join(proj, 'pages/p0/index.wxss'),
        '.title { color: rgb(220, 38, 38); font-size: 20px; }',
        'utf8'
      );
      await provider.refreshArtifact(proj);
      const stats = provider.getLastRefreshStats();
      assert.ok(stats && stats.reusedFiles >= 45 && stats.reloadedFiles === 1);
      assert.deepEqual(stats.changedFiles, ['pages/p0/index.wxss']);

      const s2 = await provider.open(proj, { id: 'T2', ac: 'A1', route: '/pages/p0/index', steps: [] });
      const st = await s2.elementComputedStyle({ selector: '.title' }, 'color');
      assert.equal(st.value, 'rgb(220, 38, 38)');
      await s2.close();
    } finally {
      await provider.dispose();
    }
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
  }
});

test('v140-2: per-session console.* capture, PII redaction, newConsoleLogs & mp_reload includeUxAudit', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v140-console-'));
  const toolset = createMcpToolset();

  try {
    await writeFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v140console', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': JSON.stringify({}),
      'pages/index/index.wxss': '.card { padding: 16px; background: #ffffff; color: #0f172a; font-size: 16px; }',
      'pages/index/index.js': `Page({
        data: { count: 0 },
        onLoad() {
          const tok = wx.getStorageSync('token');
          console.log('BOOT_LOG', { token: tok, phone: '13800138000', custNo: 'CUST998877', note: 'SAFE_NOTE' });
          console.log('INLINE_SECRET=' + tok);
        },
        onTapAction() {
          this.setData({ count: this.data.count + 1 });
          console.warn('TAP_WARN_STEP', this.data.count);
          console.error('TAP_ERR_EVENT', 'boom-code-42');
        }
      });`,
      'pages/index/index.wxml': `<view class="card">
        <text id="hdr">CONSOLE_PAGE_V1</text>
        <button id="btn-act" bindtap="onTapAction">触发日志</button>
      </view>`
    });

    const launchData = parseToolJson(
      await toolset.callTool('mp_launch', {
        artifact: proj,
        provider: 'browser-visual',
        storage: { token: 'super_secret_token_999' }
      })
    );
    assert.ok(Array.isArray(launchData.consoleLogs) && launchData.consoleLogs.length >= 2);
    const bootBlob = JSON.stringify(launchData.consoleLogs);
    assert.ok(bootBlob.includes('BOOT_LOG') && bootBlob.includes('SAFE_NOTE'));
    assert.equal(bootBlob.includes('super_secret_token_999'), false, 'raw token must be redacted from consoleLogs');
    assert.equal(bootBlob.includes('13800138000'), false, 'phone must be redacted from consoleLogs');
    assert.equal(bootBlob.includes('CUST998877'), false, 'custNo must be redacted from consoleLogs');
    assert.ok(bootBlob.includes('[REDACTED]'));
    assert.equal(launchData.consoleErrorCount, 0);

    const actData = parseToolJson(
      await toolset.callTool('mp_act', {
        sessionId: launchData.sessionId,
        action: 'tap',
        id: 'btn-act'
      })
    );
    assert.ok(Array.isArray(actData.newConsoleLogs) && actData.newConsoleLogs.length >= 2);
    assert.ok(actData.newConsoleLogs.some((l) => l.level === 'warn' && l.text.includes('TAP_WARN_STEP')));
    assert.ok(actData.newConsoleLogs.some((l) => l.level === 'error' && l.text.includes('TAP_ERR_EVENT')));

    const stateData = parseToolJson(await toolset.callTool('mp_inspect_state', { sessionId: launchData.sessionId }));
    assert.ok(Array.isArray(stateData.consoleLogs) && stateData.consoleLogs.length >= 4);

    const diagData = parseToolJson(await toolset.callTool('mp_diagnose', { sessionId: launchData.sessionId }));
    assert.ok(diagData.consoleErrorCount >= 1);
    assert.ok(diagData.findings.some((f) => f.category === 'CONSOLE_ERRORS' && f.severity === 'HIGH'));

    await fs.writeFile(
      path.join(proj, 'pages/index/index.wxml'),
      `<view class="card"><text id="hdr">CONSOLE_PAGE_V2_UX_ROUNDTRIP</text><button id="btn-act" bindtap="onTapAction">触发日志</button></view>`,
      'utf8'
    );
    const reloadData = parseToolJson(
      await toolset.callTool('mp_reload', {
        sessionId: launchData.sessionId,
        snapshotMode: 'diff',
        includeUxAudit: true
      })
    );
    assert.ok(reloadData.ok);
    assert.ok(reloadData.uxAudit && typeof reloadData.uxAudit.score === 'number' && typeof reloadData.uxAudit.pass === 'boolean');
    assert.ok(Array.isArray(reloadData.consoleLogs));
    assert.equal(JSON.stringify(reloadData.consoleLogs).includes('super_secret_token_999'), false);
  } finally {
    await toolset.closeAll();
    await fs.rm(proj, { recursive: true, force: true });
  }
});

test('v140-3: custom-navbar floating capsule, capsule-overlap UX audit & opt-in wechatChrome navbar', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v140-chrome-'));
  const toolset = createMcpToolset();

  try {
    await writeFiles(proj, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v140chrome', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({
        pages: ['pages/custom-bad/index', 'pages/custom-good/index', 'pages/std/index'],
        window: {
          navigationBarTitleText: 'AppDefaultTitle',
          navigationBarBackgroundColor: '#ffffff',
          navigationBarTextStyle: 'black'
        }
      }),
      'app.js': 'App({});',
      'pages/custom-bad/index.json': JSON.stringify({ navigationStyle: 'custom' }),
      'pages/custom-bad/index.wxss': `
        .bad-top-right { position: fixed; top: 24px; right: 16px; width: 90px; height: 32px; background: #1d4ed8; color: #fff; font-size: 13px; }
      `,
      'pages/custom-bad/index.wxml': '<view><button class="bad-top-right" bindtap="onTap">Collide</button></view>',
      'pages/custom-bad/index.js': 'Page({ onTap() {} });',
      'pages/custom-good/index.json': JSON.stringify({ navigationStyle: 'custom' }),
      'pages/custom-good/index.wxss': `
        .safe-header { height: 88px; padding-right: 120px; padding-top: 24px; background: #0f172a; color: #ffffff; box-sizing: border-box; }
      `,
      'pages/custom-good/index.wxml': '<view class="safe-header"><text>Aligned Header</text></view>',
      'pages/custom-good/index.js': 'Page({});',
      'pages/std/index.json': JSON.stringify({ navigationBarTitleText: 'InitialStdTitle' }),
      'pages/std/index.wxss': '.std-body { padding: 12px; font-size: 16px; }',
      'pages/std/index.wxml': '<view class="std-body"><text>STANDARD_NAV_CONTENT</text></view>',
      'pages/std/index.js': `Page({ onLoad() { wx.setNavigationBarTitle({ title: 'DynamicTitle140' }); } });`
    });

    // 1. Custom navbar floating capsule + capsule-overlap catch on overlapping button, clean on aligned page
    const pDefault = sdk.createBrowserVisualProvider({ device: 'iphone-se' });
    try {
      const badSess = await pDefault.open(proj, { id: 'BAD-CAP', ac: 'AC-CH', route: '/pages/custom-bad/index', steps: [] });
      try {
        const hasCapsule = await badSess.browserPage.evaluate(() => Boolean(document.querySelector('.mp-simulated-capsule')));
        assert.equal(hasCapsule, true, 'navigationStyle: custom must automatically render .mp-simulated-capsule');
        const uxBad = await badSess.runUxAudit();
        assert.ok(
          uxBad.issues.some((i) => i.rule === 'capsule-overlap'),
          `expected capsule-overlap issue, got: ${JSON.stringify(uxBad.issues)}`
        );
      } finally {
        await badSess.close();
      }

      const goodSess = await pDefault.open(proj, { id: 'GOOD-CAP', ac: 'AC-CH', route: '/pages/custom-good/index', steps: [] });
      try {
        const uxGood = await goodSess.runUxAudit();
        assert.equal(
          uxGood.issues.some((i) => i.rule === 'capsule-overlap'),
          false,
          `aligned custom navbar should have zero capsule-overlap: ${JSON.stringify(uxGood.issues)}`
        );
      } finally {
        await goodSess.close();
      }
    } finally {
      await pDefault.dispose();
    }

    // 2. Opt-in wechatChrome via MCP mp_screenshot({ includeWeChatChrome: true }) and mp_launch({ wechatChrome: true })
    const launchStd = parseToolJson(
      await toolset.callTool('mp_launch', {
        artifact: proj,
        route: '/pages/std/index',
        provider: 'browser-visual',
        wechatChrome: true
      })
    );
    assert.equal(launchStd.route, '/pages/std/index');
    const shotRes = await toolset.callTool('mp_screenshot', {
      sessionId: launchStd.sessionId,
      includeWeChatChrome: true,
      returnImage: true
    });
    assert.ok(shotRes.content.some((c) => c.type === 'image' && c.data.length > 50));

    // Also inspect DOM via provider directly to assert dynamic nav title in .mp-simulated-navbar
    const pChrome = sdk.createBrowserVisualProvider({ device: 'iphone-se', wechatChrome: true });
    try {
      const sStd = await pChrome.open(proj, { id: 'STD-CH', ac: 'AC-CH', route: '/pages/std/index', steps: [] });
      try {
        const navTitleText = await sStd.browserPage.evaluate(() => {
          const el = document.querySelector('.mp-simulated-navbar .mp-navbar-title');
          return el ? el.textContent : null;
        });
        assert.equal(navTitleText, 'DynamicTitle140');
      } finally {
        await sStd.close();
      }
    } finally {
      await pChrome.dispose();
    }
  } finally {
    await toolset.closeAll();
    await fs.rm(proj, { recursive: true, force: true });
  }
});

test('v140-4: exportHandoffPackage & mergeHandoffRun seal valid HYBRID release run and enforce tamper/sha checks', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v140-handoff-wf-'));
  const greenPng = makeSolidPng(40, 40, [7, 193, 96, 255]);

  try {
    const appDir = path.join(tmp, 'app');
    const runsDir = path.join(tmp, 'runs');
    await writeFiles(appDir, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v140ho', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/home/index', 'pages/cam/index', 'pages/sky/index'] }),
      'app.js': 'App({});',
      'pages/home/index.json': JSON.stringify({}),
      'pages/home/index.wxml': '<view><text>HOME_CLEAN_OK</text></view>',
      'pages/home/index.js': 'Page({});',
      'pages/cam/index.json': JSON.stringify({}),
      'pages/cam/index.wxml': '<view><camera device-position="back" /></view>',
      'pages/cam/index.js': 'Page({});',
      'pages/sky/index.json': JSON.stringify({ renderer: 'skyline' }),
      'pages/sky/index.wxml': '<view><text>SKY_OK</text></view>',
      'pages/sky/index.js': 'Page({});'
    });

    const headlessRun = await sdk.runContract({
      artifact: appDir,
      outDir: runsDir,
      provider: sdk.createHeadlessLogicProvider(),
      contract: {
        schemaVersion: 2,
        name: 'v140-ho-contract',
        requirements: ['AC-HOME', 'AC-CAM'],
        cases: [
          { id: 'TC-HOME', ac: 'AC-HOME', route: '/pages/home/index', steps: [{ op: 'text', expected: 'HOME_CLEAN_OK' }] },
          { id: 'TC-CAM', ac: 'AC-CAM', route: '/pages/cam/index', steps: [{ op: 'text', expected: 'CAM_READY' }] }
        ]
      }
    });

    const exported = await sdk.exportHandoffPackage(headlessRun.dir);
    assert.deepEqual(exported.requiredRoutes, ['/pages/cam/index', '/pages/sky/index']);
    assert.equal(exported.slicedCaseCount, 2); // TC-CAM sliced + TC-HANDOFF-PAGES-SKY-INDEX synthesized
    assert.equal(exported.synthesizedCaseCount, 1);

    // Original sealed run remains untouched & valid
    const origGate = await sdk.evaluateGate(headlessRun.dir);
    assert.equal(origGate.ok, false); // because TC-CAM expected CAM_READY which wasn't in WXML or let's verify hash intact
    assert.equal(origGate.reasons.some((r) => r.startsWith('HASH_MISMATCH')), false);

    const ticket = await fs.readFile(exported.files.ticketPath, 'utf8');
    assert.ok(ticket.includes('Handoff Verification Ticket'));
    assert.ok(ticket.includes('/pages/cam/index') && ticket.includes('/pages/sky/index'));

    // Re-run only sliced handoff contract on mocked official-ide
    const handoffContract = JSON.parse(await fs.readFile(exported.files.contractPath, 'utf8'));
    const officialAutomator = createMockAutomator({
      pngBuffer: greenPng,
      elements: {
        page: [{ tagName: 'page', text: 'CAM_READY', wxml: '<page><text>CAM_READY</text></page>' }]
      }
    });
    const officialRun = await sdk.runContract({
      artifact: appDir,
      outDir: runsDir,
      provider: sdk.createOfficialIdeProvider({ automator: officialAutomator, assumeAvailable: true }),
      contract: handoffContract
    });

    const merged = await sdk.mergeHandoffRun({
      headlessRunDir: headlessRun.dir,
      officialRunDir: officialRun.dir,
      outDir: runsDir
    });
    assert.equal(merged.gate.ok, true);
    assert.equal(merged.releasePolicy.policyVerdict, 'RELEASE_GATE_PASS_HYBRID');
    assert.equal(merged.manifest.handoff.summary.requiredCount, 0);
    assert.ok(merged.manifest.handoff.verifiedInOfficialIde.some((v) => v.route === '/pages/cam/index'));
    assert.ok(merged.manifest.handoff.verifiedInOfficialIde.some((v) => v.route === '/pages/sky/index'));

    // Tampered seal check
    const tamperedDir = path.join(tmp, 'tampered-off');
    await fs.cp(officialRun.dir, tamperedDir, { recursive: true });
    await fs.writeFile(path.join(tamperedDir, 'results.json'), '[]', 'utf8');
    await assert.rejects(
      sdk.mergeHandoffRun({ headlessRunDir: headlessRun.dir, officialRunDir: tamperedDir, outDir: runsDir }),
      /HANDOFF_SEAL_MISMATCH/
    );

    // Mismatched artifact SHA check
    const appDir2 = path.join(tmp, 'app2');
    await fs.cp(appDir, appDir2, { recursive: true });
    await fs.writeFile(path.join(appDir2, 'pages/cam/index.wxml'), '<view><camera /><text>CHANGED</text></view>', 'utf8');
    const diffOffRun = await sdk.runContract({
      artifact: appDir2,
      outDir: runsDir,
      provider: sdk.createOfficialIdeProvider({
        automator: createMockAutomator({
          pngBuffer: greenPng,
          elements: { page: [{ tagName: 'page', text: 'CAM_READY', wxml: '<page><text>CAM_READY</text></page>' }] }
        }),
        assumeAvailable: true
      }),
      contract: handoffContract
    });
    await assert.rejects(
      sdk.mergeHandoffRun({ headlessRunDir: headlessRun.dir, officialRunDir: diffOffRun.dir, outDir: runsDir }),
      /HANDOFF_ARTIFACT_MISMATCH/
    );
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v140-5: CLI `handoff` export & `handoff merge` work end-to-end', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v140-cli-ho-'));
  const cli = path.join(REPO_ROOT, 'src', 'cli.mjs');

  try {
    const appDir = path.join(tmp, 'app');
    const runsDir = path.join(tmp, 'runs');
    await writeFiles(appDir, {
      'project.config.json': JSON.stringify({ appid: 'touristappid', projectname: 'v140cli', miniprogramRoot: '.' }),
      'app.json': JSON.stringify({ pages: ['pages/index/index', 'pages/sky/index'] }),
      'app.js': 'App({});',
      'pages/index/index.json': JSON.stringify({}),
      'pages/index/index.wxml': '<view><text>CLI_HOME_OK</text></view>',
      'pages/index/index.js': 'Page({});',
      'pages/sky/index.json': JSON.stringify({ renderer: 'skyline' }),
      'pages/sky/index.wxml': '<view><text>CLI_SKY_OK</text></view>',
      'pages/sky/index.js': 'Page({});'
    });

    const headlessRun = await sdk.runContract({
      artifact: appDir,
      outDir: runsDir,
      provider: sdk.createHeadlessLogicProvider(),
      contract: {
        schemaVersion: 2,
        name: 'cli-ho',
        requirements: ['AC-1'],
        cases: [{ id: 'TC-1', ac: 'AC-1', route: '/pages/index/index', steps: [{ op: 'text', expected: 'CLI_HOME_OK' }] }]
      }
    });

    const exportOut = JSON.parse(
      execFileSync(process.execPath, [cli, 'handoff', '--run', headlessRun.dir], {
        cwd: REPO_ROOT,
        encoding: 'utf8'
      })
    );
    assert.equal(exportOut.ok, true);
    assert.deepEqual(exportOut.requiredRoutes, ['/pages/sky/index']);

    const handoffContract = JSON.parse(await fs.readFile(exportOut.files.contractPath, 'utf8'));
    // Simulate official-ide companion run cleanly using createOfficialIdeProvider
    const offAutomator = createMockAutomator({
      pngBuffer: makeSolidPng(20, 20, [7, 193, 96, 255]),
      routeInitial: '/pages/sky/index',
      elements: { page: [{ tagName: 'page', text: 'CLI_SKY_OK', wxml: '<page><text>CLI_SKY_OK</text></page>' }] }
    });
    const offRun = await sdk.runContract({
      artifact: appDir,
      outDir: runsDir,
      provider: sdk.createOfficialIdeProvider({ automator: offAutomator, assumeAvailable: true }),
      contract: handoffContract
    });

    const mergeOut = JSON.parse(
      execFileSync(
        process.execPath,
        [cli, 'handoff', 'merge', '--headless', headlessRun.dir, '--official', offRun.dir, '--out', runsDir],
        { cwd: REPO_ROOT, encoding: 'utf8' }
      )
    );
    assert.equal(mergeOut.ok, true);
    assert.equal(mergeOut.releasePolicy.policyVerdict, 'RELEASE_GATE_PASS_HYBRID');
    assert.equal(mergeOut.handoff.summary.requiredCount, 0);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
