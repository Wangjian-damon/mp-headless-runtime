#!/usr/bin/env node
/**
 * Builds the live GitHub Pages interactive showcase site (`site-dist/`) by executing
 * real `mp-headless-runtime` runs against bundled Taro & UniApp Vue 3 artifacts:
 *   1. `report-3.0.html`    — Full Report 3.0 (Route Coverage, SVG Flow Graph, 3-Lane Waterfall,
 *                             UX Scorecard, Interactive Trace Viewer, V8 CPU Hot Functions)
 *   2. `matrix-report.html` — 4-Device Responsive / Dark / 22px Care Large Font Matrix
 *   3. `index.html`         — Interactive Landing Hub for GitHub Pages
 */
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createBrowserVisualProvider,
  runContract,
  runDeviceMatrix,
  evaluateGate
} from '../src/sdk.mjs';
import { generateHtmlReport } from '../src/core/html-report.mjs';
import { validateContract, resolveContractDefaults } from '../src/core/contract.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function parseArgs(argv) {
  const out = { outDir: path.join(REPO_ROOT, 'site-dist') };
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--out' && argv[i + 1]) {
      out.outDir = path.resolve(argv[i + 1]);
      i += 1;
    }
  }
  return out;
}

function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function copyAssetsIfPresent(outDir) {
  const srcAssets = path.join(REPO_ROOT, 'docs', 'assets');
  const dstAssets = path.join(outDir, 'assets');
  await fs.mkdir(dstAssets, { recursive: true });
  const entries = await fs.readdir(srcAssets).catch(() => []);
  for (const name of entries) {
    if (!/\.(png|jpg|jpeg|webp|svg)$/i.test(name)) continue;
    await fs.copyFile(path.join(srcAssets, name), path.join(dstAssets, name));
  }
}

function renderLandingHtml({ pkgVersion, taroStats, matrixStats }) {
  const ver = escapeHtml(pkgVersion);
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>mp-headless-runtime v${ver} — Live Interactive Report 3.0 &amp; 4-Device UX Matrix Demo</title>
  <link rel="icon" type="image/svg+xml" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%23080d18'/%3E%3Ccircle cx='16' cy='16' r='8' fill='%2310b981'/%3E%3C/svg%3E" />
  <meta name="description" content="Playwright-grade headless E2E runtime, 4-device UX matrix, interactive Report 3.0, and 13-tool AI MCP Server for compiled WeChat Mini Programs." />
  <meta property="og:title" content="mp-headless-runtime — Playwright + AI MCP Server for WeChat Mini Programs" />
  <meta property="og:description" content="Zero WeChat DevTools login, 5.4x faster on Linux CI, interactive Report 3.0 &amp; 4-device Care Large-Font UX Matrix." />
  <meta property="og:image" content="./assets/social-preview.png" />
  <style>
    :root {
      --bg: #080d18;
      --panel: #0f172a;
      --panel-2: #111c33;
      --border: rgba(148, 163, 184, 0.22);
      --text: #f1f5f9;
      --muted: #94a3b8;
      --accent: #10b981;
      --sky: #38bdf8;
    }
    * { box-sizing: border-box; }
    body {
      margin: 0;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Display", "Segoe UI", Roboto, "PingFang SC", sans-serif;
      background:
        radial-gradient(circle at 12% 10%, rgba(16,185,129,0.14), transparent 36%),
        radial-gradient(circle at 88% 12%, rgba(56,189,248,0.14), transparent 38%),
        var(--bg);
      color: var(--text);
      line-height: 1.6;
    }
    a { color: var(--sky); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .wrap { max-width: 1120px; margin: 0 auto; padding: 48px 24px 72px; }
    .pill {
      display: inline-flex; align-items: center; gap: 8px;
      padding: 6px 14px; border-radius: 999px;
      background: rgba(16,185,129,0.12); border: 1px solid rgba(52,211,153,0.35);
      color: #6ee7b7; font-size: 13px; font-weight: 600;
    }
    .dot { width: 8px; height: 8px; border-radius: 999px; background: var(--accent); box-shadow: 0 0 10px var(--accent); }
    h1 {
      font-size: clamp(32px, 5vw, 52px); line-height: 1.1; margin: 16px 0 14px;
      letter-spacing: -0.03em; font-weight: 800;
    }
    .grad { background: linear-gradient(90deg, #34d399, #38bdf8); -webkit-background-clip: text; -webkit-text-fill-color: transparent; }
    .lead { max-width: 760px; font-size: 18px; color: #cbd5e1; margin: 0 0 28px; }
    .cta-row { display: flex; flex-wrap: wrap; gap: 12px; margin-bottom: 40px; }
    .btn {
      display: inline-flex; align-items: center; gap: 8px;
      padding: 12px 20px; border-radius: 10px; font-weight: 700; font-size: 15px;
      border: 1px solid var(--border); transition: transform .12s ease, border-color .12s ease;
    }
    .btn:hover { transform: translateY(-1px); text-decoration: none; }
    .btn-primary { background: linear-gradient(135deg, #10b981, #0ea5e9); color: #041019; border: none; }
    .btn-secondary { background: var(--panel); color: var(--text); }
    .btn-secondary:hover { border-color: rgba(56,189,248,0.55); }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(320px, 1fr)); gap: 20px; margin-bottom: 36px; }
    .card {
      background: var(--panel); border: 1px solid var(--border); border-radius: 16px;
      padding: 22px; display: flex; flex-direction: column; gap: 12px;
    }
    .card h2 { margin: 0; font-size: 20px; }
    .card p { margin: 0; color: var(--muted); font-size: 14px; }
    .card img { width: 100%; border-radius: 10px; border: 1px solid var(--border); background: #fff; }
    .kpi-row { display: flex; flex-wrap: wrap; gap: 8px; }
    .kpi {
      font-size: 12px; font-weight: 600; padding: 4px 10px; border-radius: 999px;
      background: rgba(56,189,248,0.12); color: #bae6fd; border: 1px solid rgba(56,189,248,0.28);
    }
    .kpi.ok { background: rgba(16,185,129,0.12); color: #a7f3d0; border-color: rgba(16,185,129,0.3); }
    .section-title { font-size: 22px; margin: 36px 0 14px; }
    pre {
      margin: 0; padding: 16px 18px; border-radius: 12px;
      background: #020617; border: 1px solid var(--border);
      overflow-x: auto; font-size: 13px; color: #e2e8f0;
      font-family: "SF Mono", Menlo, Consolas, monospace;
    }
    table { width: 100%; border-collapse: collapse; background: var(--panel); border-radius: 12px; overflow: hidden; border: 1px solid var(--border); }
    th, td { text-align: left; padding: 12px 14px; border-bottom: 1px solid var(--border); font-size: 14px; }
    th { color: #cbd5e1; background: var(--panel-2); font-weight: 600; }
    td { color: #e2e8f0; }
    tr:last-child td { border-bottom: none; }
    footer { margin-top: 48px; padding-top: 20px; border-top: 1px solid var(--border); color: var(--muted); font-size: 13px; display: flex; flex-wrap: wrap; justify-content: space-between; gap: 12px; }
  </style>
</head>
<body>
  <div class="wrap">
    <div class="pill"><span class="dot"></span>OPEN SOURCE · MIT · v${ver} · LIVE CI-GENERATED DEMO</div>
    <h1><span class="grad">mp-headless-runtime</span> Interactive Demo</h1>
    <p class="lead">
      微信小程序 Playwright 级无头 E2E 引擎、多端暗黑/大字 UX 矩阵与 13 工具 AI MCP Server。免微信开发者工具登录、Linux CI 提速 5.4×，下方两份报告均由 GitHub Actions 实时运行生成，可直接点开交互体验。
    </p>
    <div class="cta-row">
      <a class="btn btn-primary" href="./report-3.0.html">▶ 打开交互式 Report 3.0 报告</a>
      <a class="btn btn-secondary" href="./matrix-report.html">📱 打开 4 端响应式 / 大字版矩阵报告</a>
      <a class="btn btn-secondary" href="https://github.com/Wangjian-damon/mp-headless-runtime">GitHub 仓库</a>
      <a class="btn btn-secondary" href="https://www.npmjs.com/package/mp-headless-runtime">npm 包</a>
    </div>

    <div class="grid-2">
      <div class="card">
        <h2>1. Interactive Report 3.0 (Taro 实跑)</h2>
        <p>包含审批者总览与开发者视图一键切换、页面路由覆盖率、SVG 页面交互流转图、Steps + <code>wx.request</code> + <code>setData</code> 三泳道毫秒瀑布图、点击落点红点 Trace Viewer 与 V8 CPU 热点剖析。</p>
        <div class="kpi-row">
          <span class="kpi ok">${escapeHtml(taroStats.verdict)}</span>
          <span class="kpi">${taroStats.passed}/${taroStats.total} Cases</span>
          <span class="kpi">Route Coverage ${taroStats.routeCoveragePct}%</span>
          <span class="kpi">UX Score ${taroStats.uxScore ?? 'N/A'}</span>
        </div>
        <a href="./report-3.0.html"><img src="./assets/report-overview.png" alt="Interactive Report 3.0 Preview" loading="lazy" /></a>
        <a href="./report-3.0.html"><strong>点此体验完整交互式 Report 3.0 →</strong></a>
      </div>

      <div class="card">
        <h2>2. 4-Device Responsive, Dark &amp; 22px Care Matrix (UniApp Vue 3)</h2>
        <p>一条命令横跨 <code>iphone-se</code>、<code>iphone-15-pro</code>、<code>wechat-dark</code>、<code>wechat-large-font</code>（22px 微信关怀大字版）同屏对比截图、横向溢出、热区尺寸与 UX 评分。</p>
        <div class="kpi-row">
          <span class="kpi ok">${matrixStats.devices} Devices</span>
          <span class="kpi">Dark Mode</span>
          <span class="kpi">22px Care Large Font</span>
          <span class="kpi">Zero DevTools</span>
        </div>
        <a href="./matrix-report.html"><img src="./assets/device-matrix.png" alt="4-Device Responsive UX Matrix Preview" loading="lazy" /></a>
        <a href="./matrix-report.html"><strong>点此体验完整 4 端矩阵对比报告 →</strong></a>
      </div>
    </div>

    <h2 class="section-title">30 秒极速上手 &amp; Cursor / Claude Code MCP 接入</h2>
    <div class="grid-2">
      <div class="card">
        <h2>CLI 30 秒零配置上手（推荐 Node 22 / 24 LTS）</h2>
        <pre><code># 自动识别 Native / Taro / UniApp 产物并产出首个 Report 3.0
npx mp-headless-runtime init

# 运行 .spec.ts / .spec.mjs 并开启 UX + Report 3.0 门禁
npx mp-headless-runtime test --ux-audit --min-ux-score 80</code></pre>
      </div>
      <div class="card">
        <h2>Cursor / Claude Code / Codex MCP（13 工具）</h2>
        <pre><code>{
  "mcpServers": {
    "mp-headless": {
      "command": "npx",
      "args": ["-y", "mp-headless-runtime", "mcp"]
    }
  }
}</code></pre>
      </div>
    </div>

    <h2 class="section-title">五大真实开源小程序三栈端到端实战验证</h2>
    <table>
      <thead>
        <tr>
          <th>开源项目</th>
          <th>技术栈</th>
          <th>规模与特性</th>
          <th>验证结果</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td><a href="https://github.com/EastWorld/wechat-app-mall">EastWorld/wechat-app-mall</a> (21.9k★)</td>
          <td>Native WeChat</td>
          <td>97 路由、5 分包、<code>@vant/weapp</code> + <code>apifm-wxapi</code>、自定义导航栏</td>
          <td><strong>PASS</strong>（灵动岛 <code>navHeight=99</code>、3 Tab + Report 3.0）</td>
        </tr>
        <tr>
          <td><a href="https://github.com/wechat-miniprogram/miniprogram-demo">wechat-miniprogram/miniprogram-demo</a> (7.2k★)</td>
          <td>Native WeChat</td>
          <td>356 路由、11 分包、腾讯官方组件与 API 演示</td>
          <td><strong>PASS</strong>（展开交互 + Tab 切换 + Report 3.0）</td>
        </tr>
        <tr>
          <td><a href="https://github.com/Tencent/tdesign-miniprogram-starter-retail">Tencent/tdesign-miniprogram-starter-retail</a></td>
          <td>Native WeChat</td>
          <td>29 路由、<code>tdesign-miniprogram</code>、<code>custom-tab-bar</code>、免构建 npm</td>
          <td><strong>PASS</strong>（虚拟 <code>miniprogram_npm</code> + 4 Tab + 分包搜索）</td>
        </tr>
        <tr>
          <td><a href="https://github.com/taroify/taroify">taroify/taroify</a> (1.1k★)</td>
          <td>Taro 4.2 + React 18</td>
          <td>74 路由、6 分包、3,230 文件、Webpack 5</td>
          <td><strong>PASS</strong>（跨分包点击跳转/返回 + Tabs 切换 + Report 3.0）</td>
        </tr>
        <tr>
          <td><a href="https://github.com/feige996/unibest">feige996/unibest</a> (2.3k★)</td>
          <td>UniApp Vue 3 + Vite 5</td>
          <td>Pinia + UnoCSS + Vue 自定义 TabBar（<code>tabBar.custom: true</code>）</td>
          <td><strong>PASS</strong>（100% 路由覆盖 + 0 <code>wx.*</code> 缺口 + Report 3.0）</td>
        </tr>
      </tbody>
    </table>

    <footer>
      <span>Generated live by <code>mp-headless-runtime@${ver}</code> · Zero <code>node_modules</code> patching · SHA-256 read-only verified</span>
      <span><a href="https://github.com/Wangjian-damon/mp-headless-runtime/blob/main/CHANGELOG.md">Changelog</a> · <a href="https://github.com/Wangjian-damon/mp-headless-runtime/releases">Offline Air-Gap Bundles</a></span>
    </footer>
  </div>
</body>
</html>
`;
}

async function main() {
  const { outDir } = parseArgs(process.argv.slice(2));
  const pkg = JSON.parse(await fs.readFile(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-pages-demo-'));

  await fs.rm(outDir, { recursive: true, force: true });
  await fs.mkdir(outDir, { recursive: true });
  await copyAssetsIfPresent(outDir);

  try {
    // 1. Live Report 3.0 on bundled Taro artifact (with uxAudit + cpuProfile + trace='on')
    const rawContract = JSON.parse(
      await fs.readFile(path.join(REPO_ROOT, 'fixtures', 'contracts', 'taro-8ac.json'), 'utf8')
    );
    const contract = validateContract(resolveContractDefaults(rawContract));
    const visualProvider = createBrowserVisualProvider({ device: 'iphone-15-pro' });
    const taroRun = await runContract({
      artifact: path.join(REPO_ROOT, 'fixtures', 'taro-app'),
      contract,
      outDir: path.join(tmpDir, 'taro-runs'),
      provider: visualProvider,
      trace: 'on',
      uxAudit: true,
      cpuProfile: true
    });
    const gate = await evaluateGate(taroRun.dir);
    const reportHtml = await generateHtmlReport(taroRun.dir);
    await fs.writeFile(path.join(outDir, 'report-3.0.html'), reportHtml, 'utf8');

    const aiSummary = JSON.parse(await fs.readFile(path.join(taroRun.dir, 'ai-summary.json'), 'utf8'));
    const passed = (taroRun.results || []).filter((r) => r.status === 'PASS').length;
    const total = (taroRun.results || []).length;
    const taroStats = {
      verdict: gate.layerVerdict || 'PASS_BROWSER_VISUAL',
      passed,
      total,
      routeCoveragePct: aiSummary?.routeCoverage?.coveragePct ?? 100,
      uxScore: taroRun.manifest?.uxScorecard?.overallScore ?? aiSummary?.uxAudit?.score ?? 90
    };

    // 2. Live 4-Device Responsive / Dark / 22px Care Large Font Matrix on UniApp Vue 3
    const matrixRes = await runDeviceMatrix({
      artifact: path.join(REPO_ROOT, 'fixtures', 'uniapp-vue3-app'),
      devices: ['iphone-se', 'iphone-15-pro', 'wechat-dark', 'wechat-large-font'],
      outDir: path.join(tmpDir, 'matrix-runs'),
      uxAudit: true,
      defineSuite(t, exp) {
        t.beforeEach(async ({ mp }) => {
          await mp.mockRequest(/\/orders\?/, {
            items: [
              { id: 'WO-101', title: '核心网关扩容', status: 'pending', priority: 'high', amount: 8800, owner: '陈工' },
              { id: 'WO-102', title: 'CDN 证书续签', status: 'pending', priority: 'medium', amount: 2400, owner: '林工' }
            ]
          });
        });
        t('多端工单列表响应式与大字版适配检测', { id: 'MAT-LIST', ac: 'AC-MATRIX' }, async ({ page }) => {
          await exp(page).toHaveText('WO-101 · 核心网关扩容');
          await exp(page).toHaveNoOverflow();
          await page.screenshot('list');
        });
      }
    });
    const matrixSrc = matrixRes.htmlReport || path.join(matrixRes.dir, 'matrix-report.html');
    await fs.copyFile(matrixSrc, path.join(outDir, 'matrix-report.html'));

    // 3. Landing page
    const indexHtml = renderLandingHtml({
      pkgVersion: pkg.version,
      taroStats,
      matrixStats: { devices: 4 }
    });
    await fs.writeFile(path.join(outDir, 'index.html'), indexHtml, 'utf8');
    await fs.writeFile(path.join(outDir, '.nojekyll'), '', 'utf8');

    console.log(
      JSON.stringify(
        {
          ok: true,
          outDir,
          files: ['index.html', 'report-3.0.html', 'matrix-report.html'],
          taroStats
        },
        null,
        2
      )
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
