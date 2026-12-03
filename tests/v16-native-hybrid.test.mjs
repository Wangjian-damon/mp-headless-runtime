import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createHeadlessLogicProvider,
  createBrowserVisualProvider,
  createHybridProvider,
  analyzeArtifactRiskByRoute,
  runContract,
  evaluateGate,
  runProgrammaticTests
} from '../src/sdk.mjs';
import { generateHtmlReport } from '../src/core/html-report.mjs';

async function buildNativeDemoArtifact(rootDir) {
  await fs.mkdir(path.join(rootDir, 'pages/canvas'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'pages/map'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'pages/video'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'pages/skyline'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'pages/normal'), { recursive: true });

  await fs.writeFile(
    path.join(rootDir, 'app.json'),
    JSON.stringify({
      pages: [
        'pages/normal/index',
        'pages/canvas/index',
        'pages/map/index',
        'pages/video/index',
        'pages/skyline/index'
      ],
      window: { navigationBarTitleText: 'v0.16 Native Demo' }
    })
  );
  await fs.writeFile(
    path.join(rootDir, 'app.js'),
    `App({
      globalData: {
        buildNonce: 'v16-native-nonce',
        sentinelCheck(s) { return 'v16:' + (Number(s) * 2); }
      }
    });`
  );
  await fs.writeFile(path.join(rootDir, 'app.wxss'), 'page { background: #ffffff; font-size: 14px; }');

  // 1. Normal clean route
  await fs.writeFile(path.join(rootDir, 'pages/normal/index.json'), '{}');
  await fs.writeFile(
    path.join(rootDir, 'pages/normal/index.wxml'),
    `<view class="normal-wrap">
      <text class="title">普通业务首页</text>
      <button class="btn-inc" bindtap="onInc">计数 +1 ({{count}})</button>
    </view>`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/normal/index.js'),
    `Page({
      data: { count: 0 },
      onInc() { this.setData({ count: this.data.count + 1 }); }
    });`
  );

  // 2. Canvas 2D + Legacy Canvas route
  await fs.writeFile(path.join(rootDir, 'pages/canvas/index.json'), '{}');
  await fs.writeFile(
    path.join(rootDir, 'pages/canvas/index.wxml'),
    `<view class="canvas-page">
      <text class="status">{{status}}</text>
      <text class="exported">{{exportedPath}}</text>
      <text class="measured">{{measuredWidth}}</text>
      <canvas type="2d" id="posterCanvas" style="width: 320px; height: 180px;"></canvas>
      <canvas canvas-id="legacyCanvas" style="width: 200px; height: 80px;"></canvas>
      <button class="btn-draw" bindtap="onDraw">绘制海报</button>
    </view>`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/canvas/index.js'),
    `Page({
      data: { status: '待绘制', exportedPath: '', measuredWidth: 0 },
      onDraw() {
        const query = wx.createSelectorQuery();
        query.select('#posterCanvas').fields({ node: true, size: true }).exec((res) => {
          const item = res && res[0];
          if (!item || !item.node) {
            this.setData({ status: '无节点' });
            return;
          }
          const canvas = item.node;
          canvas.width = item.width || 320;
          canvas.height = item.height || 180;
          const ctx = canvas.getContext('2d');
          const grad = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
          grad.addColorStop(0, '#1d4ed8');
          grad.addColorStop(1, '#10b981');
          ctx.fillStyle = grad;
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.fillStyle = '#ef4444';
          ctx.beginPath();
          ctx.arc(80, 90, 36, 0, Math.PI * 2);
          ctx.fill();
          ctx.fillStyle = '#ffffff';
          ctx.font = '18px sans-serif';
          const m = ctx.measureText('海报标题');
          ctx.fillText('海报标题', 140, 96);

          // Also draw on legacy canvas
          const lctx = wx.createCanvasContext('legacyCanvas');
          lctx.setFillStyle('#f59e0b');
          lctx.fillRect(10, 10, 160, 50);
          lctx.draw();

          // Offscreen canvas check
          const off = wx.createOffscreenCanvas({ type: '2d', width: 64, height: 64 });
          const octx = off.getContext('2d');
          octx.fillStyle = '#000';
          octx.fillRect(0, 0, 64, 64);

          wx.canvasToTempFilePath({
            canvas,
            success: (out) => {
              this.setData({
                status: '绘制完成',
                exportedPath: out.tempFilePath || 'ok',
                measuredWidth: Math.round(m.width)
              });
            }
          });
        });
      }
    });`
  );

  // 3. Map route
  await fs.writeFile(path.join(rootDir, 'pages/map/index.json'), '{}');
  await fs.writeFile(
    path.join(rootDir, 'pages/map/index.wxml'),
    `<view class="map-page">
      <text class="map-center">{{centerText}}</text>
      <text class="map-zoom">缩放:{{zoom}}</text>
      <text class="map-hit">命中:{{tappedMarker}}</text>
      <text class="map-reg">区域变更:{{regionCount}}</text>
      <map id="storeMap" latitude="{{lat}}" longitude="{{lng}}" scale="{{scale}}" markers="{{markers}}" polyline="{{polyline}}" circles="{{circles}}" bindmarkertap="onMarkerTap" bindregionchange="onRegionChange" style="width: 100%; height: 240px;"></map>
      <button class="btn-move" bindtap="onMove">移至陆家嘴</button>
      <button class="btn-include" bindtap="onInclude">适配全部点位</button>
      <button class="btn-add" bindtap="onAddMarker">新增门店</button>
    </view>`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/map/index.js'),
    `Page({
      data: {
        lat: 39.9088,
        lng: 116.3975,
        scale: 15,
        centerText: '39.9088,116.3975',
        zoom: 15,
        tappedMarker: 'none',
        regionCount: 0,
        markers: [
          { id: 1, latitude: 39.9088, longitude: 116.3975, title: '旗舰店A' },
          { id: 2, latitude: 39.914, longitude: 116.404, title: '体验店B' }
        ],
        polyline: [
          { points: [{ latitude: 39.9088, longitude: 116.3975 }, { latitude: 39.914, longitude: 116.404 }], color: '#07c160', width: 4 }
        ],
        circles: [
          { latitude: 39.9088, longitude: 116.3975, radius: 500, color: '#2563eb', fillColor: 'rgba(37,99,235,0.18)' }
        ]
      },
      onLoad() {
        this.mapCtx = wx.createMapContext('storeMap');
      },
      onMarkerTap(e) {
        this.setData({ tappedMarker: String(e.detail.markerId) });
      },
      onRegionChange(e) {
        if (e.detail && e.detail.type === 'end') {
          this.setData({ regionCount: this.data.regionCount + 1 });
        }
      },
      onMove() {
        this.mapCtx.moveToLocation({
          latitude: 31.2397,
          longitude: 121.4998,
          success: () => {
            this.mapCtx.getCenterLocation({
              success: (c) => {
                this.setData({ centerText: c.latitude.toFixed(4) + ',' + c.longitude.toFixed(4) });
              }
            });
          }
        });
      },
      onInclude() {
        this.mapCtx.includePoints({
          points: [
            { latitude: 31.22, longitude: 121.45 },
            { latitude: 31.26, longitude: 121.53 }
          ],
          success: () => {
            this.mapCtx.getScale({
              success: (s) => {
                this.setData({ zoom: s.scale });
              }
            });
          }
        });
      },
      onAddMarker() {
        this.mapCtx.addMarkers({
          markers: [{ id: 3, latitude: 31.24, longitude: 121.50, title: '新开门店C' }],
          success: () => {
            this.mapCtx.translateMarker({
              markerId: 3,
              destination: { latitude: 31.245, longitude: 121.505 },
              animationEnd: () => {
                this.setData({ tappedMarker: 'moved-3' });
              }
            });
          }
        });
      }
    });`
  );

  // 4. Video route
  await fs.writeFile(path.join(rootDir, 'pages/video/index.json'), '{}');
  await fs.writeFile(
    path.join(rootDir, 'pages/video/index.wxml'),
    `<view class="video-page">
      <text class="v-play">状态:{{playState}}</text>
      <text class="v-time">进度:{{timeText}}</text>
      <text class="v-fs">全屏:{{fullScreen}}</text>
      <text class="v-end">结束:{{ended}}</text>
      <video id="demoVideo" duration="5" bindplay="onPlay" bindpause="onPause" bindtimeupdate="onTimeUpdate" bindended="onEnded" bindfullscreenchange="onFullScreen" style="width: 100%; height: 210px;"></video>
      <button class="btn-play" bindtap="onTapPlay">开始播放</button>
      <button class="btn-pause" bindtap="onTapPause">暂停播放</button>
      <button class="btn-seek-end" bindtap="onSeekEnd">跳到结尾</button>
      <button class="btn-fs" bindtap="onToggleFs">切换全屏</button>
    </view>`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/video/index.js'),
    `Page({
      data: { playState: 'idle', timeText: '0', fullScreen: 'no', ended: 'no' },
      onLoad() {
        this.vctx = wx.createVideoContext('demoVideo');
      },
      onTapPlay() {
        this.vctx.playbackRate(2);
        this.vctx.sendDanmu({ text: '画质真清晰', color: '#fde047' });
        this.vctx.play();
      },
      onTapPause() {
        this.vctx.pause();
      },
      onSeekEnd() {
        this.vctx.seek(5);
      },
      onToggleFs() {
        this.vctx.requestFullScreen({ direction: 90 });
      },
      onPlay() { this.setData({ playState: 'playing' }); },
      onPause() { this.setData({ playState: 'paused' }); },
      onTimeUpdate(e) { this.setData({ timeText: String(e.detail.currentTime) }); },
      onEnded() { this.setData({ ended: 'yes', playState: 'ended' }); },
      onFullScreen(e) { this.setData({ fullScreen: e.detail.fullScreen ? 'yes' : 'no' }); }
    });`
  );

  // 5. Skyline + Camera strict-native route
  await fs.writeFile(
    path.join(rootDir, 'pages/skyline/index.json'),
    JSON.stringify({ renderer: 'skyline', navigationStyle: 'custom' })
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/skyline/index.wxml'),
    `<view class="sky-page">
      <text class="sky-mode">Skyline:{{skyState}}</text>
      <text class="sky-worklet">Worklet:{{workletVal}}</text>
      <camera class="cam-box" device-position="back"></camera>
      <button class="btn-anim" bindtap="onAnimate">运行 Worklet 动画</button>
    </view>`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/skyline/index.js'),
    `Page({
      data: { skyState: 'init', workletVal: 0 },
      onLoad() {
        const info = wx.getSkylineInfoSync();
        this.progress = wx.worklet.shared(0);
        this.doubled = wx.worklet.derived(() => this.progress.value * 2);
        this.applyAnimatedStyle('.sky-page', () => ({ opacity: 1 }));
        this.setData({ skyState: info.isSupported ? 'native-skyline' : 'webview-fallback' });
      },
      onAnimate() {
        const run = wx.worklet.runOnUI(() => {
          this.progress.value = wx.worklet.timing(50, { duration: 100, easing: wx.worklet.Easing.cubic }, (finished) => {
            if (finished) {
              this.setData({ workletVal: this.doubled.value });
            }
          });
        });
        run();
      }
    });`
  );
}

test('v0.16 Canvas 2D true Chromium pixel rendering + Map + Video + Skyline worklet shims', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v16-native-'));
  const artifactDir = path.join(tmpDir, 'miniapp');
  await buildNativeDemoArtifact(artifactDir);

  const visualProvider = createBrowserVisualProvider();
  try {
    await visualProvider.beginRun(artifactDir);

    // 1. Canvas 2D real pixel rasterization in Chromium
    const canvasSession = await visualProvider.open(artifactDir, {
      id: 'canvas-2d',
      ac: 'AC-CANVAS',
      route: '/pages/canvas/index'
    });
    try {
      await canvasSession.tap({ className: 'btn-draw' });
      await canvasSession.waitText('绘制完成', 2000);
      const pd = await canvasSession.pageDataSnapshot();
      assert.equal(pd.data.status, '绘制完成');
      assert.ok(pd.data.exportedPath.length > 0, 'canvasToTempFilePath should return temp path');
      assert.ok(pd.data.measuredWidth > 20, `measureText should estimate positive width, got ${pd.data.measuredWidth}`);

      // Sync to Chromium and verify real non-transparent pixels were rasterized on HTML5 <canvas>
      const shotPath = path.join(tmpDir, 'canvas-poster.png');
      await canvasSession.screenshot(shotPath);
      const stat = await fs.stat(shotPath);
      assert.ok(stat.size > 1500, 'Canvas 2D screenshot should be a valid non-empty PNG');

      const canvasRec = [...canvasSession.session.__mpCanvasRegistry.values()].find(
        (r) => r.id === 'posterCanvas'
      );
      assert.ok(canvasRec, 'posterCanvas record should exist in registry');
      assert.ok(
        canvasRec.lastDataUrl && canvasRec.lastDataUrl.startsWith('data:image/png;base64,'),
        'Chromium should rasterize and write back real PNG data URL'
      );
      // Real rasterized 320x180 gradient + circle + text PNG is significantly larger than 1x1 stub
      assert.ok(
        canvasRec.lastDataUrl.length > 1200,
        `Rasterized Canvas 2D PNG should contain real graphics pixels (len=${canvasRec.lastDataUrl.length})`
      );
    } finally {
      await canvasSession.close();
    }

    // 2. MapContext + SVG projection + markertap / regionchange
    const mapSession = await visualProvider.open(artifactDir, {
      id: 'map-ctx',
      ac: 'AC-MAP',
      route: '/pages/map/index'
    });
    try {
      await mapSession.tap({ className: 'btn-move' });
      await mapSession.waitText('31.2397,121.4998', 2000);
      await mapSession.tap({ className: 'btn-include' });
      await mapSession.tap({ className: 'btn-add' });
      await mapSession.waitText('命中:moved-3', 2000);
      await mapSession.trigger({ selector: '#storeMap', event: 'markertap', detail: { markerId: 2 } });
      await mapSession.waitText('命中:2', 2000);

      const pd = await mapSession.pageDataSnapshot();
      assert.ok(pd.data.regionCount >= 2, `Expected regionchange count >= 2, got ${pd.data.regionCount}`);
      assert.ok(pd.data.zoom >= 3 && pd.data.zoom <= 20, `Expected valid zoom scale, got ${pd.data.zoom}`);

      const mapSnap = mapSession.session.__getMapSnapshot('storeMap');
      assert.equal(mapSnap.markers.length, 3, 'Should include 2 DOM markers + 1 added marker');
      const m3 = mapSnap.markers.find((m) => m.id === 3);
      assert.equal(m3.latitude, 31.245, 'translateMarker should update marker destination');

      await mapSession.screenshot(path.join(tmpDir, 'map-svg.png'));
    } finally {
      await mapSession.close();
    }

    // 3. VideoContext state machine + danmu + seek + ended + fullscreen
    const videoSession = await visualProvider.open(artifactDir, {
      id: 'video-ctx',
      ac: 'AC-VIDEO',
      route: '/pages/video/index'
    });
    try {
      await videoSession.tap({ className: 'btn-play' });
      await videoSession.waitText('状态:playing', 2000);
      await videoSession.wait(260);
      const midData = await videoSession.pageDataSnapshot();
      assert.ok(Number(midData.data.timeText) > 0, `timeupdate should advance currentTime, got ${midData.data.timeText}`);

      await videoSession.tap({ className: 'btn-pause' });
      await videoSession.waitText('状态:paused', 2000);

      await videoSession.tap({ className: 'btn-fs' });
      await videoSession.waitText('全屏:yes', 2000);

      await videoSession.tap({ className: 'btn-seek-end' });
      await videoSession.waitText('结束:yes', 2000);
      await videoSession.waitText('状态:ended', 2000);

      await videoSession.screenshot(path.join(tmpDir, 'video-ended.png'));
    } finally {
      await videoSession.close();
    }

    // 4. Skyline wx.worklet + applyAnimatedStyle anti-crash shim
    const skySession = await visualProvider.open(artifactDir, {
      id: 'skyline-worklet',
      ac: 'AC-SKY',
      route: '/pages/skyline/index'
    });
    try {
      await skySession.waitText('Skyline:webview-fallback', 2000);
      await skySession.tap({ className: 'btn-anim' });
      await skySession.waitText('Worklet:100', 2000);
    } finally {
      await skySession.close();
    }
  } finally {
    await visualProvider.dispose();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('v0.16 --provider hybrid per-route auto-routing, fallback, PASS_HYBRID gate & HTML report', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v16-hybrid-'));
  const artifactDir = path.join(tmpDir, 'miniapp');
  await buildNativeDemoArtifact(artifactDir);

  try {
    // Verify per-route risk analysis separates bridged (canvas/map/video) vs strict-native/skyline
    const routeRisk = await analyzeArtifactRiskByRoute(artifactDir);
    assert.equal(routeRisk.routes['/pages/normal/index'].requiresOfficialSmart, false);
    assert.equal(routeRisk.routes['/pages/canvas/index'].requiresOfficialSmart, false);
    assert.equal(routeRisk.routes['/pages/canvas/index'].requiresOfficialStrict, true);
    assert.deepEqual(routeRisk.routes['/pages/canvas/index'].bridgedComponents, ['canvas']);
    assert.equal(routeRisk.routes['/pages/skyline/index'].requiresOfficialSmart, true);
    assert.equal(routeRisk.routes['/pages/skyline/index'].skyline, true);
    assert.ok(routeRisk.routes['/pages/skyline/index'].strictNativeReasons.includes('component:<camera>'));

    // Build an injected mock official-ide provider backed by headless-logic so we test full hybrid routing deterministically
    const officialBacked = createHeadlessLogicProvider();
    const officialCalls = [];
    const mockOfficialProvider = {
      name: 'official-ide',
      evidenceLevel: 'OFFICIAL_SIMULATOR',
      capabilities: () => ({
        ...officialBacked.capabilities(),
        nativeFidelity: true
      }),
      async open(root, tc, rt) {
        officialCalls.push({ id: tc.id, route: tc.route });
        return officialBacked.open(root, tc, rt);
      },
      async dispose() {
        await officialBacked.dispose();
      }
    };

    const hybridProvider = createHybridProvider({
      policy: 'smart',
      primaryProvider: createHeadlessLogicProvider(),
      officialProvider: mockOfficialProvider
    });

    const contract = {
      schemaVersion: 2,
      name: 'v16-hybrid-demo',
      requirements: ['AC-NORMAL', 'AC-CANVAS', 'AC-SKY'],
      cases: [
        {
          id: 'case-normal',
          ac: 'AC-NORMAL',
          route: '/pages/normal/index',
          steps: [
            { op: 'tap', className: 'btn-inc' },
            { op: 'text', expected: '计数 +1 (1)' }
          ]
        },
        {
          id: 'case-canvas-bridged',
          ac: 'AC-CANVAS',
          route: '/pages/canvas/index',
          steps: [
            { op: 'tap', className: 'btn-draw' },
            { op: 'waitText', expected: '绘制完成' },
            { op: 'text', expected: '绘制完成' }
          ]
        },
        {
          id: 'case-skyline-official',
          ac: 'AC-SKY',
          route: '/pages/skyline/index',
          steps: [
            { op: 'tap', className: 'btn-anim' },
            { op: 'waitText', expected: 'Worklet:100' },
            { op: 'text', expected: 'Worklet:100' }
          ]
        }
      ]
    };

    const runRes = await runContract({
      artifact: artifactDir,
      contract,
      outDir: path.join(tmpDir, 'runs-smart'),
      provider: hybridProvider
    });

    // ONLY skyline route should have been routed to official-ide!
    assert.deepEqual(
      officialCalls.map((c) => c.id),
      ['case-skyline-official'],
      'Smart hybrid mode should route only strict native/Skyline routes to official-ide'
    );

    const manifest = JSON.parse(await fs.readFile(path.join(runRes.dir, 'manifest.json'), 'utf8'));
    const results = JSON.parse(await fs.readFile(path.join(runRes.dir, 'results.json'), 'utf8'));
    assert.equal(manifest.provider, 'hybrid');
    assert.equal(manifest.evidenceLevel, 'HYBRID');
    assert.equal(manifest.hybridSummary.headlessCount, 2);
    assert.equal(manifest.hybridSummary.officialCount, 1);
    assert.equal(manifest.hybridSummary.fallbackCount, 0);

    const skyResult = results.find((r) => r.caseId === 'case-skyline-official');
    assert.equal(skyResult.routing.providerUsed, 'official-ide');
    assert.equal(skyResult.routing.target, 'official');

    const gate = await evaluateGate(runRes.dir, { enforceRiskRouting: true });
    assert.equal(gate.ok, true, `Expected PASS_HYBRID gate ok, got reasons=${JSON.stringify(gate.reasons)}`);
    assert.equal(gate.layerVerdict, 'PASS_HYBRID');
    assert.equal(gate.nativeVerdict, 'PASS_HYBRID');

    const html = await generateHtmlReport(runRes.dir);
    assert.ok(html.includes('混合双引擎自动分流'), 'HTML report should describe HYBRID evidence level');
    assert.ok(html.includes('official-ide'), 'HTML report should display per-case routed engine');

    // Test B: onOfficialUnavailable = 'fallback' gracefully degrades to headless while gate stays honest
    const blockedOfficial = {
      name: 'official-ide',
      evidenceLevel: 'OFFICIAL_SIMULATOR',
      capabilities: mockOfficialProvider.capabilities,
      async open() {
        throw Object.assign(new Error('OFFICIAL_IDE_BLOCKED: DevTools not logged in'), { code: 'BLOCKED' });
      },
      async dispose() {}
    };
    const fallbackHybrid = createHybridProvider({
      policy: 'smart',
      onOfficialUnavailable: 'fallback',
      primaryProvider: createHeadlessLogicProvider(),
      officialProvider: blockedOfficial
    });
    const fbRun = await runContract({
      artifact: artifactDir,
      contract,
      outDir: path.join(tmpDir, 'runs-fallback'),
      provider: fallbackHybrid
    });
    const fbManifest = JSON.parse(await fs.readFile(path.join(fbRun.dir, 'manifest.json'), 'utf8'));
    assert.equal(fbManifest.hybridSummary.fallbackCount, 1);
    // Standard gate passes (all 3 cases ran and passed in fallback)
    const fbGateNormal = await evaluateGate(fbRun.dir);
    assert.equal(fbGateNormal.ok, true);
    // Strict enforceRiskRouting gate honestly catches that official fell back to headless!
    const fbGateStrict = await evaluateGate(fbRun.dir, { enforceRiskRouting: true });
    assert.equal(fbGateStrict.ok, false);
    assert.ok(fbGateStrict.reasons.some((r) => r.startsWith('RISK_ROUTING_REQUIRES_OFFICIAL_VERIFY')));

    // Test C: programmatic runner with explicit `requireOfficialIde: true`
    const progOfficialCalls = [];
    const progHybrid = createHybridProvider({
      policy: 'smart',
      primaryProvider: createHeadlessLogicProvider(),
      officialProvider: {
        ...mockOfficialProvider,
        async open(root, tc, rt) {
          progOfficialCalls.push(tc.id);
          return officialBacked.open(root, tc, rt);
        }
      }
    });
    const progRun = await runProgrammaticTests({
      artifact: artifactDir,
      outDir: path.join(tmpDir, 'runs-prog'),
      provider: progHybrid,
      defineSuite(t, exp) {
        t('clean route stays headless', { id: 'p-clean', route: '/pages/normal/index' }, async ({ page }) => {
          await page.locator('.btn-inc').tap();
          await exp(page).toHaveText('计数 +1 (1)');
        });
        t(
          'explicit official override routes to official-ide',
          { id: 'p-explicit', route: '/pages/normal/index', requireOfficialIde: true },
          async ({ page }) => {
            await page.locator('.btn-inc').tap();
            await exp(page).toHaveText('计数 +1 (1)');
          }
        );
      }
    });
    assert.deepEqual(progOfficialCalls, ['p-explicit']);
    const progGate = await evaluateGate(progRun.dir);
    assert.equal(progGate.ok, true);
    assert.equal(progGate.layerVerdict, 'PASS_HYBRID');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
