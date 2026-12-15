import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { performance } from 'node:perf_hooks';
import { MiniProgramScreen } from './simulator-adapter.mjs';
import { prepareArtifactForSimulator, resolveMiniprogramRootReadOnly } from './artifact-resolver.mjs';
import { parseJsonLenient } from './json-lenient.mjs';
import { launchWithFidelity } from './fidelity-shims.mjs';
import { analyzeArtifactRisk, scanArtifactWxApiGaps } from './risk-router.mjs';
import { redactUrl } from './redaction.mjs';
import { runProgrammaticTests } from './test-runner.mjs';
import { generateHtmlReport } from './html-report.mjs';
import { generatePrSummary } from './ci-export.mjs';
import { createHeadlessLogicProvider } from '../providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../providers/browser-visual.mjs';

async function exists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

function isInsideDir(parentDir, candidateDir) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(candidateDir));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

/**
 * Auto-detects compiled WeChat Mini Program artifact directories in `cwd`
 * across Taro, UniApp (CLI & HBuilderX), and Native WeChat project layouts.
 */
export async function detectMiniProgramArtifact(cwd = process.cwd()) {
  const base = path.resolve(cwd);
  const candidates = [
    { rel: 'dist/weapp', hint: 'Taro' },
    { rel: 'dist/build/mp-weixin', hint: 'UniApp' },
    { rel: 'unpackage/dist/build/mp-weixin', hint: 'UniApp' },
    { rel: 'miniprogram', hint: 'Native WeChat' },
    { rel: '.', hint: 'Native WeChat' }
  ];
  for (const c of candidates) {
    const abs = path.resolve(base, c.rel);
    if ((await exists(path.join(abs, 'app.json'))) || (await exists(path.join(abs, 'project.config.json')))) {
      try {
        const resolved = await resolveMiniprogramRootReadOnly(abs);
        return { artifactPath: abs, miniprogramRoot: resolved.miniprogramRoot, hint: c.hint };
      } catch {
        // continue scanning
      }
    }
  }
  return null;
}

async function detectFrameworkStack(miniprogramRoot, hint = null) {
  const files = await fs.readdir(miniprogramRoot).catch(() => []);
  const set = new Set(files);
  if (set.has('taro.js') || set.has('base.wxml')) return 'Taro';
  if (set.has('common')) {
    const commonFiles = await fs.readdir(path.join(miniprogramRoot, 'common')).catch(() => []);
    if (commonFiles.includes('vendor.js') || commonFiles.includes('runtime.js')) {
      const appJs = await fs.readFile(path.join(miniprogramRoot, 'app.js'), 'utf8').catch(() => '');
      const vendor = await fs.readFile(path.join(miniprogramRoot, 'common/vendor.js'), 'utf8').catch(() => '');
      if (
        /createSSRApp|@dcloudio|\buni\.|__uniConfig|common\/vendor\.js/i.test(appJs) ||
        /createSSRApp|@dcloudio|\buni\.|__uniConfig/i.test(vendor.slice(0, 65536)) ||
        path.basename(miniprogramRoot) === 'mp-weixin'
      ) {
        return 'UniApp';
      }
    }
  }
  if (hint) return hint;
  return 'Native WeChat';
}

function pickStableVisibleText(renderedWxml, screen) {
  // Prefer crisp, short visible text from rendered page that makes a reliable smoke assertion
  const candidates = [];
  if (screen && typeof screen.queryAllByRole === 'function') {
    for (const btn of screen.queryAllByRole('button') || []) {
      const t = String(btn.textContent || '').trim();
      if (t.length >= 2 && t.length <= 24 && !/^\d+$/.test(t)) candidates.push(t);
    }
  }
  const textTagRe = /<text\b[^>]*>([^<]{2,32})<\/text>/gi;
  let m;
  while ((m = textTagRe.exec(renderedWxml || '')) !== null) {
    const t = m[1].replace(/\s+/g, ' ').trim();
    if (t.length >= 2 && t.length <= 24 && !t.includes('{{') && !/^\d+$/.test(t)) {
      candidates.push(t);
    }
    if (candidates.length >= 12) break;
  }
  return candidates[0] || null;
}

/**
 * 30-second zero-config onboarding (`npx mp-headless init`):
 *  1. Auto-detects compiled Mini Program artifact & framework stack (Native / Taro / UniApp).
 *  2. Discovers pages, native risk profile, static `wx.*` API gaps, and cold-boot API endpoints.
 *  3. Runs a real zero-crash entry-page visual smoke + UX audit (auto-stubbing unmocked startup APIs)
 *     and emits an immediate Report 2.0 (`report.html`) preview.
 *  4. Scaffolds immediately-runnable `mp-test.config.mjs` + `mp-tests/smoke.spec.{mjs,ts}` without
 *     overwriting existing files (unless `force: true`).
 */
export async function initMiniProgramProject({
  cwd = process.cwd(),
  artifact = null,
  outDir = null,
  testDir = 'mp-tests',
  ts = null,
  force = false,
  importFrom = 'mp-headless-runtime/test',
  configImportFrom = 'mp-headless-runtime',
  skipPreview = false,
  device = 'iphone-15-pro'
} = {}) {
  const t0 = performance.now();
  const baseDir = path.resolve(cwd);

  let artifactAbs = artifact ? path.resolve(baseDir, artifact) : null;
  let stackHint = null;
  if (!artifactAbs) {
    const detected = await detectMiniProgramArtifact(baseDir);
    if (!detected) {
      throw new Error(
        `No compiled WeChat Mini Program found in "${baseDir}". Build your Mini Program first (e.g. dist/weapp or dist/build/mp-weixin) or pass --artifact <path>.`
      );
    }
    artifactAbs = detected.artifactPath;
    stackHint = detected.hint;
  }

  const resolved = await resolveMiniprogramRootReadOnly(artifactAbs);
  const miniprogramRoot = resolved.miniprogramRoot;
  const detectedStack = await detectFrameworkStack(miniprogramRoot, stackHint);

  const appJson = parseJsonLenient(await fs.readFile(path.join(miniprogramRoot, 'app.json'), 'utf8'));
  const pages = (appJson.pages || []).map((p) => `/${String(p).replace(/^\/+/, '')}`);
  const subpackages = (appJson.subpackages || appJson.subPackages || []).flatMap((sp) =>
    (sp.pages || []).map((p) => `/${sp.root.replace(/^\/+|\/+$/g, '')}/${String(p).replace(/^\/+/, '')}`)
  );
  const entryRoute =
    typeof appJson.entryPagePath === 'string' && appJson.entryPagePath.trim()
      ? `/${appJson.entryPagePath.trim().replace(/^\/+/, '')}`
      : pages[0] || '/pages/index/index';

  // Safe output directory (must always be strictly outside miniprogramRoot)
  const defaultOutDir = isInsideDir(miniprogramRoot, path.join(baseDir, 'mp-headless-runs'))
    ? path.join(os.tmpdir(), `mp-headless-runs-${path.basename(baseDir)}`)
    : path.join(baseDir, 'mp-headless-runs');
  const resolvedOutDir = outDir ? path.resolve(baseDir, outDir) : defaultOutDir;
  if (isInsideDir(miniprogramRoot, resolvedOutDir)) {
    throw new Error(`init outDir "${resolvedOutDir}" must be outside Mini Program root "${miniprogramRoot}"`);
  }

  // 1. Cold-boot discovery pass (discover startup endpoints, wx API gaps, and visible entry text)
  const prepared = await prepareArtifactForSimulator(artifactAbs);
  const startupEndpointsMap = new Map();
  let wxApiGaps = null;
  let riskProfile = null;
  let sampleVisibleText = null;
  let handle = null;
  const onRej = () => {};
  process.on('unhandledRejection', onRej);
  try {
    handle = await launchWithFidelity({ projectPath: prepared.launchProjectPath });
    await new Promise((r) => setTimeout(r, 250));
    const reqs = handle.session.getRequestLogs();
    for (const r of reqs) {
      const method = String(r.method || 'GET').toUpperCase();
      const safeUrl = redactUrl(String(r.url || ''));
      let endpoint = safeUrl.split('?')[0];
      try {
        endpoint = new URL(safeUrl).pathname || endpoint;
      } catch {
        // keep cleaned path
      }
      const key = `${method} ${endpoint}`;
      if (!startupEndpointsMap.has(key)) {
        startupEndpointsMap.set(key, {
          method,
          endpoint,
          urlRegex: endpoint.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'),
          count: 1
        });
      } else {
        startupEndpointsMap.get(key).count += 1;
      }
    }
    const rendered = handle.session.renderCurrentPage();
    const page = await handle.currentPage();
    const snap = page ? await page.snapshot() : null;
    const screen = page && snap ? new MiniProgramScreen(page, snap) : null;
    sampleVisibleText = pickStableVisibleText(rendered?.wxml || '', screen);
    const liveWx = typeof handle.session.getWx === 'function' ? handle.session.getWx() : {};
    const supportedWx = Object.keys(liveWx).filter((k) => typeof liveWx[k] === 'function');
    riskProfile = await analyzeArtifactRisk(artifactAbs);
    wxApiGaps = await scanArtifactWxApiGaps(artifactAbs, supportedWx);
  } finally {
    process.off('unhandledRejection', onRej);
    if (handle) await handle.close().catch(() => {});
    await prepared.cleanup();
  }

  const discoveredEndpoints = [...startupEndpointsMap.values()].sort((a, b) => b.count - a.count);
  const suggestedStartupMocks = discoveredEndpoints.slice(0, 15).map((ep) => ({
    urlRegex: ep.urlRegex,
    method: ep.method,
    response: { code: 0, data: {}, items: [], list: [] }
  }));

  // 2. Live visual smoke preview + UX audit + Report 2.0 (falls back to headless-logic if browser unavailable)
  let preview = null;
  if (!skipPreview) {
    const previewOutRoot = path.join(resolvedOutDir, 'init-preview');
    await fs.mkdir(previewOutRoot, { recursive: true });
    let previewProvider = null;
    let previewProviderName = 'browser-visual';
    try {
      previewProvider = createBrowserVisualProvider({ device });
    } catch {
      previewProvider = createHeadlessLogicProvider();
      previewProviderName = 'headless-logic';
    }

    const previewMocks = [
      ...suggestedStartupMocks,
      { urlRegex: '.*', response: { code: 0, data: {}, items: [], list: [], records: [] } }
    ];

    try {
      let overflowDetected = false;
      let capturedShotRel = null;
      const runRes = await runProgrammaticTests({
        artifact: artifactAbs,
        suiteName: `${path.basename(baseDir)}-init-smoke`,
        outDir: previewOutRoot,
        provider: previewProvider,
        uxAudit: true,
        trace: 'on',
        defaultRoute: entryRoute,
        defineSuite(t, exp) {
          t('首页零配置冒烟体检与 UX 审计', { id: 'INIT-SMOKE', ac: 'AC-INIT', route: entryRoute, allowUnhandledRejections: true }, async ({ mp, page }) => {
            for (const m of previewMocks) {
              await mp.mockRequest(new RegExp(m.urlRegex), m.response, m.method ? { method: m.method } : {});
            }
            if (sampleVisibleText) {
              await exp.soft(page).toHaveText(sampleVisibleText, { timeout: 2500 });
            }
            if (previewProviderName === 'browser-visual') {
              const shot = await page.screenshot('smoke-home');
              capturedShotRel = shot?.path || null;
              try {
                await exp.soft(page).toHaveNoOverflow();
              } catch {
                overflowDetected = true;
              }
            }
          });
        }
      });

      const reportHtml = await generateHtmlReport(runRes.dir);
      const reportHtmlPath = path.join(runRes.dir, 'report.html');
      await fs.writeFile(reportHtmlPath, reportHtml, 'utf8');
      const prSummaryMd = await generatePrSummary(runRes.dir);
      await fs.writeFile(path.join(runRes.dir, 'pr-summary.md'), prSummaryMd, 'utf8');

      const c0 = runRes.results[0] || {};
      const overflowAssert = (c0.assertions || []).find((a) => a.op === 'layoutAssert' && !a.pass);
      if (overflowAssert) overflowDetected = true;
      const ux = c0.uxAudit || null;
      preview = {
        provider: previewProviderName,
        runDir: runRes.dir,
        reportHtml: reportHtmlPath,
        screenshot: capturedShotRel
          ? (path.isAbsolute(capturedShotRel) ? capturedShotRel : path.join(runRes.dir, capturedShotRel))
          : c0.screenshots?.[0]?.path
          ? path.join(runRes.dir, c0.screenshots[0].path)
          : null,
        status: c0.status || 'PASS',
        durationMs: c0.durationMs || 0,
        hasHorizontalOverflow: overflowDetected,
        uxScore: ux?.score ?? null,
        uxGrade: ux?.grade ?? null,
        uxErrorCount: ux?.errorCount ?? 0,
        uxWarningCount: ux?.warningCount ?? 0,
        topUxIssues: (ux?.issues || []).slice(0, 5).map((iss) => ({
          severity: iss.severity,
          rule: iss.rule,
          message: iss.message
        }))
      };
    } catch (err) {
      preview = {
        provider: previewProviderName,
        error: String(err?.message || err)
      };
    } finally {
      if (typeof previewProvider?.dispose === 'function') {
        await previewProvider.dispose().catch(() => {});
      }
    }
  }

  // 3. Scaffold starter mp-test.config.mjs + mp-tests/smoke.spec.{mjs,ts}
  const useTs = ts !== null ? Boolean(ts) : await exists(path.join(baseDir, 'tsconfig.json'));
  const relArtifact = path.relative(baseDir, artifactAbs).split(path.sep).join('/') || '.';
  const relOutDir = path.relative(baseDir, resolvedOutDir).split(path.sep).join('/');
  const safeOutConfigValue = relOutDir && !relOutDir.startsWith('..') ? `./${relOutDir}` : resolvedOutDir;

  const configPath = path.join(baseDir, 'mp-test.config.mjs');
  const specDirAbs = path.resolve(baseDir, testDir);
  const specExt = useTs ? 'ts' : 'mjs';
  const specPath = path.join(specDirAbs, `smoke.spec.${specExt}`);
  const relSpecDir = path.relative(baseDir, specDirAbs).split(path.sep).join('/');

  const createdFiles = [];
  const skippedFiles = [];

  const toEsmSpecifier = (spec) => {
    if (!spec || typeof spec !== 'string') return spec;
    if (spec.startsWith('file://') || spec.startsWith('./') || spec.startsWith('../')) return spec;
    if (path.isAbsolute(spec)) return pathToFileURL(spec).href;
    return spec;
  };
  const safeConfigImportFrom = toEsmSpecifier(configImportFrom);
  const safeImportFrom = toEsmSpecifier(importFrom);

  const configContent = `import { defineConfig } from ${JSON.stringify(safeConfigImportFrom)};

export default defineConfig({
  artifact: ${JSON.stringify(relArtifact.startsWith('.') ? relArtifact : `./${relArtifact}`)},
  testDir: ${JSON.stringify(relSpecDir.startsWith('.') ? relSpecDir : `./${relSpecDir}`)},
  outDir: ${JSON.stringify(safeOutConfigValue)},
  provider: 'browser-visual',
  bootMode: 'entry-navigate',
  uxAudit: true,
  trace: 'retain-on-failure',
  // Auto-discovered cold-boot API endpoints (replace stub payloads with realistic fixtures as you expand tests)
  sharedMocks: {
    request: ${JSON.stringify(
      suggestedStartupMocks.length > 0
        ? suggestedStartupMocks
        : [{ urlRegex: '/api/', response: { code: 0, data: {}, items: [] } }],
      null,
      4
    ).replace(/\n/g, '\n    ')}
  },
  projects: [
    { name: 'smoke', provider: 'browser-visual', device: 'iphone-15-pro', uxAudit: true },
    { name: 'logic-fast', provider: 'headless-logic', concurrency: 4, retries: 1 }
  ]
});
`;

  const smokeTextLine = sampleVisibleText
    ? `    await expect(page).toHaveText(${JSON.stringify(sampleVisibleText)});\n`
    : '';
  const specContent = `import { test, expect } from ${JSON.stringify(safeImportFrom)};

test.describe('Mini Program Smoke & UX Gate', () => {
  test.beforeEach(async ({ mp }) => {
    // Catch-all safety net so unmocked startup endpoints don't stall your first test.
    // Replace with targeted mp.mockRequest(...) rules + --strict-mocks in CI.
    await mp.mockRequest(/.*/, { code: 0, data: {}, items: [], list: [], records: [] });
  });

  test('entry page renders cleanly without horizontal overflow', {
    id: 'SMOKE-HOME',
    ac: 'AC-SMOKE-01',
    route: ${JSON.stringify(entryRoute)},
    allowUnhandledRejections: true
  }, async ({ page }) => {
${smokeTextLine}    await expect(page).toHaveNoOverflow();
    await page.screenshot('smoke-home');
    const ux = await page.uxAudit();
    expect(ux.score).toBeGreaterThanOrEqual(0);
  });
});
`;

  if (force || !(await exists(configPath))) {
    await fs.writeFile(configPath, configContent, 'utf8');
    createdFiles.push(configPath);
  } else {
    skippedFiles.push(configPath);
  }

  await fs.mkdir(specDirAbs, { recursive: true });
  if (force || !(await exists(specPath))) {
    await fs.writeFile(specPath, specContent, 'utf8');
    createdFiles.push(specPath);
  } else {
    skippedFiles.push(specPath);
  }

  return {
    ok: true,
    detectedStack,
    artifact: artifactAbs,
    miniprogramRoot,
    entryRoute,
    totalPages: pages.length,
    subpackagesCount: subpackages.length,
    sampleVisibleText,
    riskProfile: riskProfile
      ? {
          level: riskProfile.riskLevel || riskProfile.level || 'LOW',
          requiresOfficialVerify: riskProfile.requiresOfficialVerify,
          nativeComponents: (riskProfile.nativeComponentsFound || []).map((c) => c.tag),
          nativeApis: (riskProfile.nativeApisFound || []).map((a) => `wx.${a.api}`)
        }
      : null,
    wxApiGapsCount: wxApiGaps?.missingApis?.length ?? 0,
    discoveredStartupMocksCount: suggestedStartupMocks.length,
    preview,
    scaffolded: {
      configPath,
      specPath,
      typescript: useTs,
      created: createdFiles,
      skipped: skippedFiles
    },
    elapsedMs: Math.round((performance.now() - t0) * 100) / 100,
    nextSteps: {
      runStarterTest: 'npx mp-headless test --config mp-test.config.mjs',
      runDeviceMatrix:
        'npx mp-headless test --config mp-test.config.mjs --devices iphone-se,iphone-15-pro,wechat-dark,wechat-large-font',
      mcpConfig: {
        mcpServers: {
          miniprogram: {
            command: 'npx',
            args: ['-y', 'mp-headless-mcp']
          }
        }
      }
    }
  };
}
