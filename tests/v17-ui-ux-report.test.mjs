import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  createBrowserVisualProvider,
  resolveDeviceProfile,
  listDevicePresets,
  runProgrammaticTests,
  runDeviceMatrix,
  evaluateGate
} from '../src/sdk.mjs';
import { generateHtmlReport } from '../src/core/html-report.mjs';

async function buildUiUxArtifact(rootDir) {
  await fs.mkdir(path.join(rootDir, 'pages/good'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'pages/bad'), { recursive: true });

  await fs.writeFile(
    path.join(rootDir, 'app.json'),
    JSON.stringify({
      pages: ['pages/good/index', 'pages/bad/index'],
      window: { navigationBarTitleText: 'v0.17 UI/UX Demo' }
    })
  );
  await fs.writeFile(
    path.join(rootDir, 'app.js'),
    `App({
      globalData: {
        buildNonce: 'v17-uiux-nonce',
        sentinelCheck(s) { return 'v17:' + s; }
      }
    });`
  );
  await fs.writeFile(
    path.join(rootDir, 'app.wxss'),
    `page { background: #ffffff; color: #0f172a; font-size: 15px; padding: 16px; }
     @media (prefers-color-scheme: dark) {
       page { background: #0f172a; color: #f8fafc; }
     }`
  );

  // 1. Clean high-UX page with form controls, styled card, theme readout
  await fs.writeFile(path.join(rootDir, 'pages/good/index.json'), '{}');
  await fs.writeFile(
    path.join(rootDir, 'pages/good/index.wxss'),
    `.hero-card { background: #1d4ed8; color: #ffffff; padding: 16px; border-radius: 10px; margin-bottom: 14px; }
     .hero-title { font-size: 18px; font-weight: 700; color: #ffffff; }
     .cta-btn { min-height: 46px; min-width: 140px; background: #0f172a; color: #ffffff; font-size: 15px; margin-top: 10px; }
     .disabled-btn { min-height: 44px; min-width: 120px; background: #334155; color: #ffffff; font-size: 14px; margin-top: 10px; }
     .name-input { min-height: 44px; border: 1px solid #475569; padding: 8px 10px; color: #0f172a; background: #ffffff; margin-top: 10px; }`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/good/index.wxml'),
    `<view class="good-page">
      <view id="heroCard" class="hero-card" data-tier="vip">
        <text class="hero-title">高质量体验示例</text>
        <text class="sys-info">{{sysText}}</text>
      </view>
      <input class="name-input" placeholder="输入姓名" value="{{userName}}" bindinput="onInput" />
      <switch class="agree-switch" checked="{{agreed}}" bindchange="onToggle" />
      <button class="cta-btn" bindtap="onSubmit">立即提交 ({{count}})</button>
      <button class="disabled-btn" disabled="true">不可点击态</button>
    </view>`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/good/index.js'),
    `Page({
      data: { sysText: '', userName: 'Alice', agreed: true, count: 0 },
      onLoad() {
        const sys = wx.getSystemInfoSync();
        this.setData({
          sysText: 'w=' + sys.windowWidth + ',theme=' + (sys.theme || 'light') + ',font=' + (sys.fontSizeSetting || 16)
        });
      },
      onInput(e) { this.setData({ userName: e.detail.value }); },
      onToggle(e) { this.setData({ agreed: Boolean(e.detail.value) }); },
      onSubmit() { this.setData({ count: this.data.count + 1 }); }
    });`
  );

  // 2. Deliberately flawed UX page (tiny button, low contrast, tiny font, dead tap, oversized setData)
  await fs.writeFile(path.join(rootDir, 'pages/bad/index.json'), '{}');
  await fs.writeFile(
    path.join(rootDir, 'pages/bad/index.wxss'),
    `.low-contrast { color: #dddddd; background: #ffffff; font-size: 14px; }
     .tiny-font { color: #0f172a; font-size: 9px; }
     .tiny-btn { width: 18px; height: 18px; padding: 0; font-size: 9px; line-height: 18px; }
     .dead-btn { min-height: 44px; margin-top: 8px; }
     .heavy-btn { min-height: 44px; margin-top: 8px; }`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/bad/index.wxml'),
    `<view class="bad-page">
      <text class="low-contrast">几乎看不清的低对比度文字</text>
      <text class="tiny-font">极小字号免责声明</text>
      <button class="tiny-btn" bindtap="onHeavy"></button>
      <button class="dead-btn" bindtap="onDead">点不动按钮</button>
      <button class="heavy-btn" bindtap="onHeavy">触发超大setData</button>
    </view>`
  );
  await fs.writeFile(
    path.join(rootDir, 'pages/bad/index.js'),
    `Page({
      data: { blob: '' },
      onDead() {
        // intentionally no state change / no toast / no navigation
      },
      onHeavy() {
        // 300KB payload exceeds WeChat 256KB threshold
        this.setData({ blob: 'x'.repeat(300 * 1024) });
      }
    });`
  );
}

test('v0.17 Playwright device presets, element UI assertions, element screenshot & UX audit engine', async () => {
  const presets = listDevicePresets();
  assert.ok(presets.includes('iphone-15-pro'));
  assert.ok(presets.includes('wechat-dark'));
  assert.ok(presets.includes('wechat-large-font'));

  // Built-in Playwright device lookup works seamlessly without reinventing descriptors
  const galaxy = resolveDeviceProfile('Galaxy S24');
  assert.equal(galaxy.platform, 'android');
  assert.ok(galaxy.viewport.width > 300);

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v17-uiux-'));
  const artifactDir = path.join(tmpDir, 'miniapp');
  const baselineDir = path.join(tmpDir, 'baselines');
  await buildUiUxArtifact(artifactDir);

  try {
    // 1. Run Playwright-grade UI & UX assertions on good page + Playwright native trace .zip
    const goodProvider = createBrowserVisualProvider({
      device: 'wechat-dark',
      playwrightTrace: true
    });
    const run1 = await runProgrammaticTests({
      artifact: artifactDir,
      outDir: path.join(tmpDir, 'runs-1'),
      provider: goodProvider,
      trace: 'on',
      uxAudit: true,
      defineSuite(t, exp) {
        t('Playwright UI locators, element screenshot, CSS & UX audit on good page', { id: 'good-ui-ux', route: '/pages/good/index' }, async ({ page }) => {
          await exp(page).toHaveText('w=393,theme=dark,font=16');

          const card = page.locator('#heroCard');
          await exp(card).toBeVisible();
          await exp(card).toBeInViewport();
          await exp(card).toHaveAttribute('data-tier', 'vip');
          await exp(card).toHaveCSS('background-color', 'rgb(29, 78, 216)');
          const box = await card.boundingBox();
          assert.ok(box && box.width > 200 && box.height > 40 && box.inViewport);

          // Element-level screenshot & visual baseline creation
          const elShot = await card.screenshot('hero-card');
          assert.ok(elShot.relPath.endsWith('.png'));
          await exp(card).toMatchScreenshot(path.join(baselineDir, 'hero-card.png'), {
            createBaselineIfMissing: true
          });

          // Control state assertions
          const input = page.locator('.name-input');
          await exp(input).toHaveValue('Alice');
          await input.fill('Bob');
          await exp(input).toHaveValue('Bob');

          const sw = page.locator('.agree-switch');
          await exp(sw).toBeChecked();

          const disabledBtn = page.locator('.disabled-btn');
          await exp(disabledBtn).toBeDisabled();

          const cta = page.locator('.cta-btn');
          await exp(cta).toBeEnabled();
          await cta.tap();
          await exp(page).toHaveText('立即提交 (1)');

          // Clean UX page should pass UX audit cleanly (ignore switch minTap height 24px default in WeChat)
          await exp(page).toPassUxAudit({ minScore: 85, maxErrors: 0, ignoreRules: ['tap-target-size'] });
        });
      }
    });

    const gate1 = await evaluateGate(run1.dir);
    assert.equal(gate1.ok, true, `Expected run1 PASS, got ${JSON.stringify(gate1.reasons)}`);

    const res1 = JSON.parse(await fs.readFile(path.join(run1.dir, 'results.json'), 'utf8'));
    const mani1 = JSON.parse(await fs.readFile(path.join(run1.dir, 'manifest.json'), 'utf8'));
    assert.equal(mani1.device.id, 'wechat-dark');
    assert.ok(mani1.uxSummary && mani1.uxSummary.avgScore >= 85);

    // Verify Playwright native .zip trace was exported (PK zip header!)
    assert.ok(res1[0].playwrightTracePath, 'playwrightTracePath should be recorded');
    const zipBytes = await fs.readFile(path.join(run1.dir, res1[0].playwrightTracePath));
    assert.ok(zipBytes.length > 500 && zipBytes[0] === 0x50 && zipBytes[1] === 0x4b, 'Should be a real Playwright trace ZIP archive');

    // Verify trace bundle captured actionPoint & stateDiff!
    const traceJson = JSON.parse(await fs.readFile(path.join(run1.dir, res1[0].tracePath), 'utf8'));
    const tapFrame = traceJson.steps.find((f) => f.op === 'tap');
    assert.ok(tapFrame, 'tap trace frame should exist');
    assert.ok(tapFrame.actionPoint && tapFrame.actionPoint.x > 0, 'tap trace frame should include actionPoint');
    assert.ok(tapFrame.stateDiff.some((d) => d.key === 'count' && d.after === 1), 'tap frame should capture setData stateDiff');

    // 2. Run against existing element baseline (regression verify) + flawed UX page detection
    const run2 = await runProgrammaticTests({
      artifact: artifactDir,
      outDir: path.join(tmpDir, 'runs-2'),
      provider: createBrowserVisualProvider({ device: 'iphone-15-pro' }),
      trace: 'on',
      uxAudit: true,
      defineSuite(t, exp) {
        t('Element screenshot matches saved baseline', { id: 'good-ui-ux', route: '/pages/good/index' }, async ({ page }) => {
          await exp(page.locator('#heroCard')).toMatchScreenshot(path.join(baselineDir, 'hero-card.png'), {
            maxDiffRatio: 0.02
          });
        });
        t('Flawed UX page triggers tap-target, contrast, small-font, dead-tap & setData alerts', { id: 'bad-ux-case', route: '/pages/bad/index' }, async ({ page }) => {
          await page.locator('.dead-btn').tap();
          await page.locator('.heavy-btn').tap();
          const audit = await page.uxAudit({ minScore: 80, maxErrors: 0 });
          assert.equal(audit.pass, false, 'Flawed UX page must fail UX audit');
          const rules = new Set(audit.issues.map((i) => i.rule));
          assert.ok(rules.has('tap-target-size'), `Expected tap-target-size in ${[...rules]}`);
          assert.ok(rules.has('color-contrast'), `Expected color-contrast in ${[...rules]}`);
          assert.ok(rules.has('small-font'), `Expected small-font in ${[...rules]}`);
          assert.ok(rules.has('missing-accessible-name'), `Expected missing-accessible-name in ${[...rules]}`);
          assert.ok(rules.has('setdata-payload-large'), `Expected setdata-payload-large in ${[...rules]}`);
          assert.ok(rules.has('dead-tap'), `Expected dead-tap in ${[...rules]}`);
          assert.ok(audit.telemetry.setDataMaxBytes >= 300 * 1024);
          assert.ok(audit.issues.some((i) => i.rect && i.rect.width > 0), 'Visual UX issues should carry overlay bounding rects');
        });
      }
    });

    // Verify Report 2.0 HTML with Filmstrip, Overlays, UX Scorecard, Waterfall, and Run-over-Run Baseline Diff
    const reportHtml = await generateHtmlReport(run2.dir, { compareRunDir: run1.dir });
    assert.ok(reportHtml.includes('trace-filmstrip'), 'Report 2.0 should render Filmstrip');
    assert.ok(reportHtml.includes('Action 落点'), 'Report 2.0 should render Before/Action/After switcher');
    assert.ok(reportHtml.includes('本步 setData 状态变更 Diff'), 'Report 2.0 should render setData Diff');
    assert.ok(reportHtml.includes('ov-box'), 'Report 2.0 should render Visual Issue Overlay boxes');
    assert.ok(reportHtml.includes('UX 综合体验评分'), 'Report 2.0 should render UX Scorecard KPI');
    assert.ok(reportHtml.includes('步骤耗时瀑布流'), 'Report 2.0 should render Step Waterfall');
    assert.ok(reportHtml.includes('基线趋势对比'), 'Report 2.0 should render Run-over-Run Diff card');
    // Guard against inline <script> JS syntax errors (e.g. unescaped quotes inside template literals)
    const scriptMatch = reportHtml.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'Report 2.0 must contain an inline <script> block');
    assert.doesNotThrow(() => new Function(scriptMatch[1]), 'Report 2.0 inline <script> must be syntactically valid JS');

    // 3. Multi-Device Responsive Matrix (iPhone SE vs iPhone 15 Pro vs WeChat Dark + Large Font)
    const matrixRes = await runDeviceMatrix({
      artifact: artifactDir,
      devices: ['iphone-se', 'iphone-15-pro', 'wechat-large-font'],
      outDir: path.join(tmpDir, 'matrix'),
      trace: 'on',
      uxAudit: true,
      defineSuite(t, exp) {
        t('responsive check', { id: 'resp-home', route: '/pages/good/index' }, async ({ page }) => {
          await exp(page.locator('#heroCard')).toBeVisible();
          await exp(page).toHaveNoOverflow();
          await page.screenshot('home');
        });
      }
    });
    assert.equal(matrixRes.summary.ok, true, 'All 3 matrix devices should pass');
    assert.equal(matrixRes.summary.devices.length, 3);
    const matrixHtml = await fs.readFile(matrixRes.htmlReport, 'utf8');
    assert.ok(matrixHtml.includes('多机型响应式视觉矩阵对比报告'));
    assert.ok(matrixHtml.includes('iPhone SE'));
    assert.ok(matrixHtml.includes('iPhone 15 Pro'));
    assert.ok(matrixHtml.includes('WeChat Care Large Font'));
    assert.ok(matrixHtml.includes('data:image/png;base64,'), 'Matrix report should embed per-device screenshots');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
