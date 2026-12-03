import { PropsWithChildren } from 'react';
import Taro, { useLaunch } from '@tarojs/taro';
import { BUILD_NONCE, ENABLE_PROBE, computeRuntimeSentinel } from './runtimeIdentity';
import './app.css';

function App({ children }: PropsWithChildren) {
  useLaunch(() => {
    if (ENABLE_PROBE) {
      const app = Taro.getApp();
      if (app) {
        app.__runtimeIdentity = {
          buildNonce: BUILD_NONCE,
          sentinelCheck: computeRuntimeSentinel
        };
      }
    }
  });

  return children;
}

export default App;
