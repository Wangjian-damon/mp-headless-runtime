import { defineConfig } from 'mp-headless-runtime';

export default defineConfig({
  artifact: '../../fixtures/uniapp-vue3-app',
  testDir: './mp-tests',
  provider: 'browser-visual',
  device: 'iphone-15-pro',
  uxAudit: true,
  outDir: '../../runs/example-uniapp'
});
