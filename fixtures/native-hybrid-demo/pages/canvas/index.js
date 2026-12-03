Page({
  data: { status: '待绘制' },
  onDraw() {
    wx.createSelectorQuery()
      .select('#demoCanvas')
      .fields({ node: true, size: true })
      .exec((res) => {
        const item = res && res[0];
        if (!item || !item.node) return;
        const canvas = item.node;
        canvas.width = item.width || 300;
        canvas.height = item.height || 150;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#1d4ed8';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#ffffff';
        ctx.font = '16px sans-serif';
        ctx.fillText('Hybrid Canvas 2D', 24, 80);
        this.setData({ status: '绘制完成' });
      });
  }
});
