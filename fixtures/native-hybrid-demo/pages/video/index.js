Page({
  data: { status: 'idle' },
  onLoad() {
    this.vctx = wx.createVideoContext('demoVideo');
  },
  onTapPlay() {
    this.vctx.play();
  },
  onTapEnd() {
    this.vctx.seek(5);
  },
  onPlay() {
    this.setData({ status: 'playing' });
  },
  onEnded() {
    this.setData({ status: 'ended' });
  }
});
