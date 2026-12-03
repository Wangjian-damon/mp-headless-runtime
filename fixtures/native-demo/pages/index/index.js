Page({
  data: {
    count: 0,
    remoteTitle: '未加载',
    sentinel: ''
  },
  onLoad() {
    const app = getApp();
    this.setData({
      sentinel: app.globalData.sentinelCheck(3)
    });
  },
  onInc() {
    this.setData({ count: this.data.count + 1 });
  },
  onFetch() {
    wx.request({
      url: 'https://api.example.test/items?tab=all',
      method: 'GET',
      success: (res) => {
        this.setData({ remoteTitle: res.data && res.data.title ? res.data.title : '无标题' });
      },
      fail: () => {
        this.setData({ remoteTitle: '请求失败' });
      }
    });
  },
  onOpenDetail() {
    wx.navigateTo({
      url: `/pages/detail/detail?id=item-42&count=${this.data.count}`
    });
  }
});
