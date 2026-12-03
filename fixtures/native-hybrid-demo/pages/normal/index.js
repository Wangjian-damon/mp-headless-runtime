Page({
  data: { count: 0 },
  onLoad() {
    const app = getApp();
    if (app && app.globalData) app.globalData.entryBooted = true;
  },
  onInc() {
    this.setData({ count: this.data.count + 1 });
  }
});
