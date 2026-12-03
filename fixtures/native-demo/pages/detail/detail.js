Page({
  data: {
    itemId: '',
    fromCount: '0'
  },
  onLoad(options) {
    this.setData({
      itemId: options.id || '',
      fromCount: options.count || '0'
    });
  },
  onBack() {
    wx.navigateBack();
  }
});
