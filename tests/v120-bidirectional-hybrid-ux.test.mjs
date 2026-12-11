import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import * as sdk from '../src/sdk.mjs';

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

/**
 * Generates a valid solid-color RGBA PNG buffer using Node's built-in zlib (zero external deps).
 */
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
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = 1 + width * 4;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    const rowOff = y * stride;
    raw[rowOff] = 0; // filter None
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

function createMockAutomator({ pngBuffer, pageWidth = 420, elements = {}, routeInitial = '/pages/home/index' }) {
  let currentRoute = routeInitial;
  const routeStack = [routeInitial];
  const storage = new Map();
  let lastMocked = {};

  function wrapEl(spec) {
    return {
      id: spec.id || '',
      tagName: spec.tagName || 'view',
      async text() { return spec.text || ''; },
      async wxml() { return spec.wxml || `<${spec.tagName || 'view'}>${spec.text || ''}</${spec.tagName || 'view'}>`; },
      async size() { return spec.size || { width: 100, height: 40 }; },
      async offset() { return spec.offset || { left: 10, top: 20 }; },
      async style(prop) { return spec.styles?.[prop] || ''; },
      async attribute(name) { return spec.attrs?.[name] ?? null; },
      async value() { return spec.value ?? ''; },
      async tap() { spec.onTap?.(); },
      async longpress() { spec.onLongpress?.(); },
      async trigger(ev, detail) { spec.onTrigger?.(ev, detail); },
      async input(val) { spec.value = val; }
    };
  }

  const pageObj = {
    get path() { return currentRoute.replace(/^\//, ''); },
    async data() { return { route: currentRoute, ok: true }; },
    async size() { return { width: pageWidth, height: 812 }; },
    async $(sel) {
      const list = await this.$$(sel);
      return list[0] || null;
    },
    async $$(sel) {
      const parts = String(sel).split(',').map((s) => s.trim());
      const out = [];
      for (const p of parts) {
        if (elements[p]) {
          for (const item of elements[p]) out.push(wrapEl(item));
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
    async evaluate(fn, ...args) {
      return fn(...args);
    },
    async mockWxMethod(name, fn) { lastMocked[name] = fn; },
    async restoreWxMethod(name) { delete lastMocked[name]; },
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
    async screenshot({ path: outPath }) {
      await fs.writeFile(outPath, pngBuffer);
    },
    async pageScrollTo() {},
    async close() {},
    async disconnect() {}
  };

  return {
    launchCalls: 0,
    async launch() {
      this.launchCalls += 1;
      return mp;
    },
    async connect() {
      this.launchCalls += 1;
      return mp;
    }
  };
}

test('v120-1: Bidirectional Chromium SelectorQuery geometry, <image bindload>, incremental DOM patch, webfont inlining & WeChat widgets', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v120-bidir-'));
  const appDir = path.join(tmp, 'app');
  const dotPng = makeSolidPng(10, 6, [7, 193, 96, 255]);
  const fakeWoff2 = Buffer.from('wOF2fake-font-payload', 'utf8');

  try {
    await writeFiles(appDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'assets/dot.png': dotPng,
      'assets/icons.woff2': fakeWoff2,
      'pages/index/index.wxss': `
        @font-face {
          font-family: "TestIcon";
          src: url("/assets/icons.woff2") format("woff2");
        }
        #measured-box {
          width: 400rpx;
          height: 160rpx;
          background: #1e293b;
          color: #ffffff;
        }
      `,
      'pages/index/index.wxml': `
        <view class="wrap">
          <view id="measured-box"><text>BOX_CONTENT</text></view>
          <text class="measured-out">MEASURED:{{measured}}</text>
          <text class="img-out">IMG:{{imgSize}}</text>
          <image id="hero-img" src="/assets/dot.png" bindload="onImgLoad" style="width:20px;height:12px;" />
          <button type="primary" bindtap="measureBox">测量尺寸</button>
          <swiper current="1">
            <swiper-item><text class="slide-0">SLIDE_ZERO</text></swiper-item>
            <swiper-item><text class="slide-1">SLIDE_ONE</text></swiper-item>
          </swiper>
          <progress percent="65" show-info="true" />
        </view>
      `,
      'pages/index/index.js': `
        Page({
          data: { measured: 'pending', imgSize: 'pending' },
          onImgLoad(e) {
            this.setData({ imgSize: (e.detail.width || 0) + 'x' + (e.detail.height || 0) });
          },
          measureBox() {
            wx.createSelectorQuery()
              .select('#measured-box')
              .fields({ rect: true, size: true, computedStyle: ['backgroundColor'] })
              .exec((res) => {
                const r = res && res[0];
                if (r) {
                  this.setData({
                    measured: Math.round(r.width) + 'x' + Math.round(r.height)
                  });
                }
              });
          }
        });
      `
    });

    const provider = sdk.createBrowserVisualProvider({ viewport: { width: 375, height: 812 } });
    try {
      const sess = await provider.open(appDir, { id: 'bidir', ac: 'AC-V120-1', route: '/pages/index/index', steps: [] });
      try {
        // 1. Real Chromium <image bindload> automatically dispatched naturalWidth x naturalHeight (10x6)
        assert.equal(await sess.hasText('IMG:10x6'), true, 'expected bindload to feed real PNG naturalWidth/Height (10x6)');

        // 2. Tap button -> wx.createSelectorQuery().select('#measured-box') receives real Chromium WXSS layout (400rpx=200px, 160rpx=80px)
        await sess.tap({ text: '测量尺寸' });
        await sess.syncToBrowser();
        assert.equal(await sess.hasText('MEASURED:200x80'), true, 'expected SelectorQuery to return real Chromium WXSS layout 200x80');

        // 3. Incremental DOM patching was used on same-route updates instead of full setContent reload
        assert.ok(sess.getDomPatchCount() >= 1, `expected incremental DOM patch count >= 1, got ${sess.getDomPatchCount()}`);

        // 4. Verify webfont inlining, active <swiper-item>, <mp-progress>, and WeChat green primary button
        const domChecks = await sess.browserPage.evaluate(() => {
          const styleTxt = document.getElementById('mp-runtime-style')?.textContent || '';
          const slide0 = document.querySelector('.slide-0')?.closest('swiper-item');
          const slide1 = document.querySelector('.slide-1')?.closest('swiper-item');
          const primaryBtn = document.querySelector('button[type="primary"]');
          const progress = document.querySelector('mp-progress');
          return {
            hasInlinedWoff2: styleTxt.includes('data:font/woff2;base64,'),
            slide0Display: slide0 ? window.getComputedStyle(slide0).display : null,
            slide1Display: slide1 ? window.getComputedStyle(slide1).display : null,
            primaryBtnBg: primaryBtn ? window.getComputedStyle(primaryBtn).backgroundColor : null,
            progressText: progress ? progress.textContent.trim() : null
          };
        });
        assert.equal(domChecks.hasInlinedWoff2, true, 'local .woff2 webfont must be inlined as base64 data URI');
        assert.equal(domChecks.slide0Display, 'none', 'inactive swiper-item must be hidden');
        assert.notEqual(domChecks.slide1Display, 'none', 'active swiper-item (current=1) must remain visible');
        assert.equal(domChecks.primaryBtnBg, 'rgb(7, 193, 96)', 'primary button should use WeChat green #07c160');
        assert.equal(domChecks.progressText, '65%', 'progress show-info should render 65%');
      } finally {
        await sess.close();
      }
    } finally {
      await provider.dispose();
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v120-2: official-ide full UI/UX parity (runUxAudit, compareScreenshots w/ masks, element APIs & port discovery)', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v120-ide-'));
  const greenPng = makeSolidPng(40, 40, [7, 193, 96, 255]);
  const redPng = makeSolidPng(40, 40, [220, 38, 38, 255]);

  try {
    // 1. Port discovery via WECHAT_AUTOMATOR_PORT / options.port
    const portProbe = await sdk.probeWeChatDevTools({ port: 9420 });
    assert.equal(portProbe.available, true);
    assert.equal(portProbe.wsEndpoint, 'ws://127.0.0.1:9420');

    // 2. Mock WeChat automator with realistic UI/UX defects (overflow, tiny button, tiny font, broken 0x0 image)
    const mockAutomator = createMockAutomator({
      pngBuffer: greenPng,
      pageWidth: 420,
      elements: {
        page: [{ tagName: 'page', text: 'IDE_HOME_READY', size: { width: 420, height: 812 } }],
        button: [
          {
            id: 'tiny-btn',
            tagName: 'button',
            text: '小按钮',
            size: { width: 20, height: 20 },
            offset: { left: 10, top: 770 },
            styles: { color: 'rgb(255, 255, 255)', fontSize: '14px' }
          }
        ],
        text: [
          {
            id: 'tiny-txt',
            tagName: 'text',
            text: '极小字号提示',
            size: { width: 80, height: 12 },
            offset: { left: 10, top: 100 },
            styles: { fontSize: '9px' }
          }
        ],
        image: [
          {
            id: 'broken-img',
            tagName: 'image',
            size: { width: 0, height: 0 },
            offset: { left: 0, top: 0 },
            attrs: { src: '/images/missing.png' }
          }
        ]
      }
    });

    const ideProvider = sdk.createOfficialIdeProvider({
      automator: mockAutomator,
      assumeAvailable: true
    });

    try {
      const sess = await ideProvider.open(tmp, { id: 'TC-IDE', ac: 'AC-IDE', route: '/pages/home/index', steps: [] });
      try {
        // UX Audit on official-ide returns real UxScorecard with detected issues
        const ux = await sess.runUxAudit();
        assert.ok(typeof ux.score === 'number' && ux.score < 100, `expected degraded UX score, got ${ux.score}`);
        const rules = new Set(ux.issues.map((i) => i.rule));
        assert.ok(rules.has('horizontal-overflow'), 'official-ide UX audit should detect horizontal overflow');
        assert.ok(rules.has('tap-target-too-small'), 'official-ide UX audit should detect small tap target');
        assert.ok(rules.has('tiny-font'), 'official-ide UX audit should detect tiny font');
        assert.ok(rules.has('broken-image'), 'official-ide UX audit should detect 0x0 broken image');

        // Element boundingBox, computedStyle, elementState, switchTab, back
        const box = await sess.elementBoundingBox({ selector: 'button' });
        assert.deepEqual({ width: box.width, height: box.height }, { width: 20, height: 20 });
        const css = await sess.elementComputedStyle({ selector: 'text' }, 'fontSize');
        assert.equal(css.value, '9px');
        const st = await sess.elementState({ selector: 'button' });
        assert.equal(st.found, true);
        assert.equal(st.visible, true);
        await sess.switchTab({ route: '/pages/me/index', settleMs: 1 });
        assert.equal((await sess.routeInfo()).route, '/pages/me/index');

        // compareScreenshots on official-ide supports exact match, pixel diff heatmap, and mask rects
        const basePath = path.join(tmp, 'base.png');
        const curPath = path.join(tmp, 'cur.png');
        const diffPath = path.join(tmp, 'diff.png');
        await fs.writeFile(basePath, greenPng);
        await sess.screenshot(curPath);
        const matchRes = await sess.compareScreenshots(basePath, curPath, diffPath, { maxDiffRatio: 0.01 });
        assert.equal(matchRes.pass, true);
        assert.equal(matchRes.diffRatio, 0);

        await fs.writeFile(basePath, redPng);
        const diffRes = await sess.compareScreenshots(basePath, curPath, diffPath, { maxDiffRatio: 0.01 });
        assert.equal(diffRes.pass, false);
        assert.ok(diffRes.diffRatio > 0.9);
        assert.ok((await fs.stat(diffPath)).size > 0, 'diff heatmap PNG must be emitted');

        const maskedRes = await sess.compareScreenshots(basePath, curPath, diffPath, {
          maxDiffRatio: 0.01,
          mask: [{ x: 0, y: 0, width: 40, height: 40 }]
        });
        assert.equal(maskedRes.pass, true);
        assert.equal(maskedRes.maskedRegions, 1);
      } finally {
        await sess.close();
      }
    } finally {
      await ideProvider.dispose();
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});

test('v120-3: hybrid officialRoutes globs, complexParser risk detection & automatic blank-screen escalation to official-ide', async () => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v120-hybrid-'));
  const appDir = path.join(tmp, 'app');
  const outDir = path.join(tmp, 'runs');
  const samplePng = makeSolidPng(20, 20, [16, 185, 129, 255]);

  try {
    await writeFiles(appDir, {
      'app.json': JSON.stringify({
        pages: ['pages/normal/index', 'pages/custom-pay/index', 'pages/broken-parser/index']
      }),
      'app.js': 'App({});',
      'pages/normal/index.wxml': '<view class="ok-box"><text>NORMAL_HEADLESS_OK</text></view>',
      'pages/normal/index.js': 'Page({});',
      'pages/custom-pay/index.wxml': '<view><text>PAY_PAGE_TEXT</text></view>',
      'pages/custom-pay/index.js': 'Page({});',
      'components/mp-html/index.json': JSON.stringify({ component: true }),
      'components/mp-html/index.wxml': '<view class="empty-parser-root"></view>',
      'components/mp-html/index.js': 'Component({});',
      'pages/broken-parser/index.json': JSON.stringify({
        usingComponents: { 'mp-html': '/components/mp-html/index' }
      }),
      'pages/broken-parser/index.wxml': '<view><mp-html id="parser" /></view>',
      'pages/broken-parser/index.js': 'Page({});'
    });

    // 1. Static risk router identifies complex parser component on /pages/broken-parser/index
    const risk = await sdk.analyzeArtifactRiskByRoute(appDir);
    assert.deepEqual(risk.routes['/pages/broken-parser/index'].complexParsers, ['mp-html']);
    assert.equal(risk.routes['/pages/normal/index'].complexParsers.length, 0);

    // 2. Glob pattern helper check
    assert.equal(sdk.matchOfficialRoutePattern('/pages/custom-pay/index', ['/pages/custom-*/*']), '/pages/custom-*/*');
    assert.equal(sdk.matchOfficialRoutePattern('/pages/normal/index', ['/pages/custom-*/*']), null);

    // 3. Hybrid run with injected official-ide:
    //    - /pages/normal/index -> stays on fast headless browser-visual
    //    - /pages/custom-pay/index -> routed directly to official-ide via officialRoutes
    //    - /pages/broken-parser/index -> opens blank on headless -> auto-escalates seamlessly to official-ide!
    const mockAutomator = createMockAutomator({
      pngBuffer: samplePng,
      pageWidth: 375,
      elements: {
        page: [{ tagName: 'page', text: 'OFFICIAL_IDE_RENDERED_OK PAY_PAGE_TEXT', size: { width: 375, height: 812 } }]
      }
    });
    const officialProvider = sdk.createOfficialIdeProvider({
      automator: mockAutomator,
      assumeAvailable: true
    });
    const hybrid = sdk.createHybridProvider({
      policy: 'smart',
      officialProvider,
      officialRoutes: ['/pages/custom-pay/*'],
      autoEscalate: true
    });

    const suite = sdk
      .createSuite('v120-hybrid-escalation')
      .test('TC-NORMAL', 'AC-1', '/pages/normal/index', (t) => t.expectText('NORMAL_HEADLESS_OK'))
      .test('TC-OFFICIAL-LIST', 'AC-2', '/pages/custom-pay/index', (t) => t.expectText('PAY_PAGE_TEXT'))
      .test('TC-AUTO-ESCALATE', 'AC-3', '/pages/broken-parser/index', (t) => t.expectText('OFFICIAL_IDE_RENDERED_OK'));

    const res = await suite.run({
      artifact: appDir,
      outDir,
      provider: hybrid,
      uxAudit: true
    });

    assert.equal(res.gate.ok, true, `expected PASS_HYBRID gate, got: ${JSON.stringify(res.gate.reasons)}`);
    assert.equal(res.gate.layerVerdict, 'PASS_HYBRID');

    const routing = hybrid.getRoutingSummary();
    assert.equal(routing.headlessCount, 1, 'normal route stays on fast headless');
    assert.equal(routing.officialCount, 2, 'officialRoutes + auto-escalated parser both ran on official-ide');
    assert.equal(routing.escalatedCount, 1, 'blank parser page auto-escalated to official-ide');
    const escEntry = routing.cases.find((c) => c.caseId === 'TC-AUTO-ESCALATE');
    assert.equal(escEntry?.escalated, true);
    assert.equal(escEntry?.escalationReason, 'headless-blank-complex-page');

    // 4. When official-ide is unavailable (e.g. Linux CI), autoEscalate degrades gracefully without crashing
    const unavailableOfficial = {
      name: 'official-ide',
      evidenceLevel: 'OFFICIAL_SIMULATOR',
      capabilities: () => ({
        logic: true, navigation: true, requestLog: true, storage: true,
        runtimeIdentity: true, hostFeedback: true, screenshot: true, layout: true,
        actionabilityHitTest: true, nativeFidelity: true
      }),
      async open() {
        throw Object.assign(new Error('OFFICIAL_IDE_BLOCKED: not installed on Linux'), { code: 'BLOCKED' });
      },
      async dispose() {}
    };
    const hybridLinux = sdk.createHybridProvider({
      policy: 'smart',
      officialProvider: unavailableOfficial,
      autoEscalate: true
    });
    try {
      const s = await hybridLinux.open(appDir, { id: 'TC-LINUX', ac: 'AC-L', route: '/pages/broken-parser/index', steps: [] });
      try {
        assert.equal(s.__routingMeta.providerUsed, 'browser-visual');
        assert.equal(s.__routingMeta.escalationAttempted, true);
        assert.ok(s.__routingMeta.escalationSkipped.includes('OFFICIAL_IDE_BLOCKED'));
      } finally {
        await s.close();
      }
    } finally {
      await hybridLinux.dispose();
    }
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
});
