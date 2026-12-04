import { defineConfig } from 'mp-headless-runtime';

export default defineConfig({
  artifact: '../../fixtures/taro-app',
  testDir: './mp-tests',
  provider: 'browser-visual',
  device: 'iphone-15-pro',
  uxAudit: true,
  trace: 'on',
  outDir: '../../runs/example-taro',
  gate: {
    minRouteCoverage: 50,
    minUxScore: 70,
    maxUxErrors: 0
  }
});
