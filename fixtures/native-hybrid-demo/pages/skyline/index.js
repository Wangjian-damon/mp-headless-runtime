Page({
  data: { val: 0 },
  onLoad() {
    this.v = wx.worklet.shared(0);
    this.applyAnimatedStyle('.skyline-page', () => ({ opacity: 1 }));
  },
  onRun() {
    wx.worklet.runOnUI(() => {
      this.v.value = wx.worklet.timing(42, { duration: 100 }, (done) => {
        if (done) this.setData({ val: this.v.value });
      });
    })();
  }
});
