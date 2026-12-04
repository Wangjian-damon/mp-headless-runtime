import { test, expect } from 'mp-headless-runtime/test';

test.describe('UniApp Vue 3 Approval Flow (TypeScript)', () => {
  test.beforeEach(async ({ mp }) => {
    await mp.mockRequest(/\/orders\?/, {
      items: [
        { id: 'WO-101', title: '核心网关扩容', status: 'pending', priority: 'high', amount: 8800, owner: '陈工' },
        { id: 'WO-102', title: 'CDN 证书续签', status: 'pending', priority: 'medium', amount: 2400, owner: '林工' }
      ]
    });
    await mp.mockRequest(/\/orders\/approve/, { ok: true, status: 'approved' }, { method: 'POST' });
  });

  test('approves an order via quick action and verifies toast + layout', async ({ page }) => {
    await expect(page).toHaveText('WO-101 · 核心网关扩容');
    await page.getByText('快速审批 WO-101').tap();
    await expect(page).toHaveToast('已快速审批 WO-101');
    await expect(page).toHaveRequest('/orders/approve', { method: 'POST', bodyContains: { id: 'WO-101' } });
    await expect(page).toHaveNoOverflow();
  });
});
