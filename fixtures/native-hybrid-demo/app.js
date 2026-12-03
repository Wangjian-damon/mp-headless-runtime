App({
  globalData: {
    buildNonce: 'native-hybrid-demo-v1',
    entryBooted: false,
    sentinelCheck(seed) {
      return `hybrid-demo:${Number(seed) * 3}`;
    }
  }
});
