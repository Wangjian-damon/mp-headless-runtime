const { dispatchUniEvent } = require('../../common/vendor.js');

Page({
  data: {
    keyword: '',
    orders: [],
    filteredOrders: []
  },
  onLoad() {
    wx.request({
      url: 'https://api.uniapp.test/orders',
      success: (res) => {
        const list = res.data?.items || [
          { id: 'U-1001', amount: '99.50', paid: true },
          { id: 'U-1002', amount: '240', paid: false }
        ];
        this.setData({ orders: list, filteredOrders: list });
      }
    });
  },
  __e(e) {
    dispatchUniEvent(this, e);
  },
  onSearch(e) {
    const kw = String(e.detail?.value || '').trim();
    const filtered = kw
      ? this.data.orders.filter((o) => o.id.includes(kw))
      : this.data.orders;
    this.setData({ keyword: kw, filteredOrders: filtered });
  },
  openDetail(orderId) {
    wx.navigateTo({ url: `/pages/detail/index?id=${orderId}` });
  }
});
