import { test, expect } from 'mp-headless-runtime/test';

test.describe('Native WeChat Mini Program Smoke', () => {
  test('increments counter, fetches mocked API, and navigates to detail page', async ({ page, mp }) => {
    await mp.mockRequest(/\/items\?tab=all/, { title: '离线夹具商品' });

    await expect(page).toHaveText('原生首页');
    await page.getByText('增加').tap();
    await expect(page.locator('[data-testid="counter"]')).toHaveText('1');

    await page.getByText('拉取数据').tap();
    await expect(page).toHaveText('离线夹具商品');

    await page.getByText('进入详情').tap();
    await expect(page).toHaveRoute('/pages/detail/detail');
    await expect(page).toHaveNoOverflow();
  });
});
