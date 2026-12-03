Page({
  data: { orderId: '' },
  onLoad(options) {
    this.setData({ orderId: options.id || '' });
  },
  goBack() {
    wx.navigateBack({ delta: 1 });
  }
});
