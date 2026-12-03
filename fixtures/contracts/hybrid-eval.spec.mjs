import { test, expect } from '../../src/test.mjs';

/**
 * Reusable Hybrid & Native Component Evaluation Spec:
 *
 *   # Smart policy (normal/canvas/map/video -> headless; skyline+camera -> official-ide / fallback):
 *   node src/cli.mjs test --artifact fixtures/native-hybrid-demo \
 *     --spec fixtures/contracts/hybrid-eval.spec.mjs \
 *     --provider hybrid --hybrid-fallback --ux-audit --trace on
 *
 *   # Strict policy (canvas/map/video/skyline ALL routed to official-ide):
 *   node src/cli.mjs test --artifact fixtures/native-hybrid-demo \
 *     --spec fixtures/contracts/hybrid-eval.spec.mjs \
 *     --provider hybrid --hybrid-policy strict --hybrid-fallback --trace on
 */

test.describe('Native & Hybrid Auto-Routing Demo', () => {
  test('S1: 常规业务路由走本地无头引擎', { id: 'H-NORMAL', ac: 'AC-NORMAL', route: '/pages/normal/index' }, async ({ page }) => {
    await page.locator('.btn-inc').tap();
    await expect(page).toHaveText('点击计数 (1)');
  });

  test('S2: Canvas 2D 路由在 smart 模式走洁净室桥接，strict 模式走官方模拟器', { id: 'H-CANVAS', ac: 'AC-CANVAS', route: '/pages/canvas/index' }, async ({ page }) => {
    await page.locator('.btn-draw').tap();
    await expect(page).toHaveText('绘制完成');
  });

  test('S3: Map 路由在 smart 模式走 SVG+Context 桥接，strict 模式走官方模拟器', { id: 'H-MAP', ac: 'AC-MAP', route: '/pages/map/index' }, async ({ page }) => {
    await page.locator('.btn-move').tap();
    await expect(page).toHaveText('31.2397,121.4998');
  });

  test('S4: Video 路由状态机播放与跳尾事件', { id: 'H-VIDEO', ac: 'AC-VIDEO', route: '/pages/video/index' }, async ({ page }) => {
    await page.locator('.btn-play').tap();
    await expect(page).toHaveText('状态:playing');
    await page.locator('.btn-end').tap();
    await expect(page).toHaveText('状态:ended');
  });

  test('S5: Skyline + Camera 严格原生路由自动分流至 official-ide（无 DevTools 时可降级）', { id: 'H-SKYLINE', ac: 'AC-SKYLINE', route: '/pages/skyline/index' }, async ({ page }) => {
    await page.locator('.btn-run').tap();
    await expect(page).toHaveText('Worklet:42');
  });
});
