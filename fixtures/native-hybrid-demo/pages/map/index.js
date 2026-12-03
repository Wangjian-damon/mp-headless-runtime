Page({
  data: {
    lat: 39.9088,
    lng: 116.3975,
    center: '39.9088,116.3975',
    markers: [{ id: 1, latitude: 39.9088, longitude: 116.3975, title: '网点A' }]
  },
  onLoad() {
    this.mapCtx = wx.createMapContext('demoMap');
  },
  onMove() {
    this.mapCtx.moveToLocation({
      latitude: 31.2397,
      longitude: 121.4998,
      success: () => {
        this.mapCtx.getCenterLocation({
          success: (c) => this.setData({ center: `${c.latitude.toFixed(4)},${c.longitude.toFixed(4)}` })
        });
      }
    });
  }
});
