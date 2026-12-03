const BUILD_NONCE = 'native-clean-v1';

function computeSentinel(input) {
  return `SENTINEL:${BUILD_NONCE}:${Number(input) * 2 + 1}`;
}

App({
  globalData: {
    buildNonce: BUILD_NONCE,
    sentinelCheck: computeSentinel
  },
  onLaunch() {
    this.globalData.launched = true;
  }
});
