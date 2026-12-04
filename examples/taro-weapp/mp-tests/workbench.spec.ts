import { test, expect } from 'mp-headless-runtime/test';

interface WorkOrder {
  id: string;
  title: string;
  status: 'pending' | 'done';
  owner: string;
  priority: 'high' | 'normal';
}

const ORDERS: WorkOrder[] = [
  { id: 'WO-101', title: '修复支付回调超时', status: 'pending', owner: '张工', priority: 'high' },
  { id: 'WO-102', title: '巡检日志归档', status: 'done', owner: '李工', priority: 'normal' }
];

test.describe('Taro Work-Order Workbench (TypeScript)', () => {
  test.beforeEach(async ({ mp }) => {
    await mp.mockRequest(/\/workorders\?tab=all/, {
      code: 0,
      hasMore: false,
      readonlyMode: false,
      items: ORDERS
    });
    await mp.mockRequest(/\/workorders\?tab=pending/, {
      code: 0,
      hasMore: false,
      readonlyMode: false,
      items: ORDERS.filter((o) => o.status === 'pending')
    });
  });

  test('filters pending orders and passes UX audit gate', async ({ page }) => {
    await expect(page).toHaveText('修复支付回调超时');
    await page.getByText('待处理').tap();
    await expect(page).toHaveText('共 1 条');
    await expect(page).toHaveNoOverflow();
    await expect(page).toPassUxAudit({ minScore: 70, maxErrors: 0 });
  });
});
