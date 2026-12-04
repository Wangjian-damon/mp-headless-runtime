# Runnable 3-Stack Examples (`examples/`)

Three copy-pasteable starter templates covering **Native WeChat**, **Taro**, and **UniApp Vue 3**—runnable directly in this repository without WeChat DevTools or network access.

| Example | Stack | Highlights | Run Command (from repo root) |
|---|---|---|---|
| [native-weapp](./native-weapp) | Native WeChat | `wx.request` mocking, tap counter, navigation to detail page, `back()` | `node src/cli.mjs test --config examples/native-weapp/mp-test.config.mjs` |
| [taro-weapp](./taro-weapp) | Taro 3/4 (`.spec.ts`) | Native TypeScript spec, Report 3.0 CI gate thresholds (`minRouteCoverage`, `minUxScore`), `browser-visual` | `node src/cli.mjs test --config examples/taro-weapp/mp-test.config.mjs` |
| [uniapp-vue3](./uniapp-vue3) | UniApp Vue 3 (`.spec.ts`) | `test.beforeEach`, `toHaveToast`, `toHaveNoOverflow`, subpackage navigation + 4-device matrix | `node src/cli.mjs test --config examples/uniapp-vue3/mp-test.config.mjs` |

### Run 4-Device Responsive / Dark / 22px Care Large-Font Matrix
```bash
node src/cli.mjs test --config examples/uniapp-vue3/mp-test.config.mjs \
  --devices iphone-se,iphone-15-pro,wechat-dark,wechat-large-font \
  --ux-audit
```

### Use in Your Own Project
Install once (`Node 22 LTS` or `Node 24 LTS` recommended), or scaffold automatically in 30 seconds:
```bash
npx mp-headless init
```
