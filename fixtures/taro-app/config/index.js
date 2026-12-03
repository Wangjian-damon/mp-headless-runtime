const path = require('path');

module.exports = function () {
  return {
    projectName: 'taro-weapp-fixture',
    date: '2026-11-26',
    designWidth: 750,
    deviceRatio: {
      640: 2.34 / 2,
      750: 1,
      375: 2,
      828: 1.81 / 2
    },
    sourceRoot: 'src',
    outputRoot: 'dist/weapp',
    plugins: [],
    defineConstants: {
      __BUILD_NONCE__: JSON.stringify(process.env.MP_BUILD_NONCE || 'taro-clean-v1'),
      __ENABLE_PROBE__: JSON.stringify(process.env.MP_ENABLE_PROBE !== '0')
    },
    copy: {
      patterns: [],
      options: {}
    },
    framework: 'react',
    compiler: {
      type: 'webpack5',
      prebundle: {
        enable: false
      }
    },
    mini: {
      postcss: {
        pxtransform: {
          enable: true,
          config: {}
        },
        cssModules: {
          enable: false
        }
      }
    }
  };
};
