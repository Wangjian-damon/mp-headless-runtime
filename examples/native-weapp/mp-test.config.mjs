import { defineConfig } from 'mp-headless-runtime';

export default defineConfig({
  artifact: '../../fixtures/native-demo',
  testDir: './mp-tests',
  provider: 'browser-visual',
  device: 'iphone-15-pro',
  uxAudit: true,
  trace: 'on-first-retry',
  outDir: '../../runs/example-native'
});
