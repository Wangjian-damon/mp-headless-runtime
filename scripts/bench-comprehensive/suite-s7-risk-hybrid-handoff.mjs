import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { analyzeArtifactRisk, analyzeArtifactRiskByRoute } from '../../src/core/risk-router.mjs';
import { buildHandoffManifest } from '../../src/core/handoff.mjs';
import { exportHandoffPackage, mergeHandoffRun } from '../../src/core/handoff-workflow.mjs';
import { matchOfficialRoutePattern, createHybridProvider } from '../../src/providers/hybrid.mjs';
import { createHeadlessLogicProvider } from '../../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../../src/providers/browser-visual.mjs';
import { createOfficialIdeProvider } from '../../src/providers/official-ide.mjs';
import { runContract } from '../../src/core/runner.mjs';
import { writeTree, withTempDir, runBenchCase, summarizeSuite } from './helpers.mjs';

function makeMockOfficialProvider(routeText = 'OFFICIAL_OK') {
  const mockMp = {
    async callWxMethod() { return { keys: [] }; },
    async evaluate(fn, ...args) { return fn(...args); },
    async mockWxMethod() {},
    async restoreWxMethod() {},
    async reLaunch() {},
    async currentPage() {
      return {
        path: 'pages/cam/index',
        async data() { return {}; },
        async size() { return { width: 375, height: 812 }; },
        async $() {
          return {
            id: '',
            tagName: 'page',
            async text() { return routeText; },
            async wxml() { return `<page><text>${routeText}</text></page>`; }
          };
        },
        async $$() { return []; }
      };
    },
    async pageStack() { return [{ path: 'pages/cam/index' }]; },
    async systemInfo() { return { windowWidth: 375, windowHeight: 812, pixelRatio: 1 }; },
    async close() {}
  };
  return createOfficialIdeProvider({
    automator: { async launch() { return mockMp; }, async connect() { return mockMp; } },
    assumeAvailable: true
  });
}

export async function runSuiteS7() {
  const tSuite0 = performance.now();
  const cases = [];

  // S7.1: Cross-Module & Component Risk Router Recall/Precision Baseline
  cases.push(
    await runBenchCase({
      id: 'S7.1',
      name: 'Cross-Module & Component Risk Router Recall/Precision (Depth-4 Imports, Subpkg, Skyline, Bridged)',
      kind: 'baseline',
      severity: 'P0',
      category: 'risk-router',
      fn: async () =>
        withTempDir('mp-bench-s7-risk-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({
              pages: ['pages/clean/index', 'pages/map/index', 'pages/sky/index', 'pages/pay/index'],
              subpackages: [{ root: 'subpkg', pages: ['cam/index'] }]
            }),
            'app.js': 'App({});\n',
            'utils/l1.js': "module.exports = require('./l2');\n",
            'utils/l2.js': "module.exports = require('./l3');\n",
            'utils/l3.js': 'module.exports = { pay() { wx.requestPayment({}); } };\n',
            'pages/clean/index.json': JSON.stringify({}),
            'pages/clean/index.wxml': '<view>CLEAN</view>',
            'pages/clean/index.js': 'Page({});',
            'pages/map/index.json': JSON.stringify({}),
            'pages/map/index.wxml': '<view><map id="m" /></view>',
            'pages/map/index.js': 'Page({});',
            'pages/sky/index.json': JSON.stringify({ renderer: 'skyline' }),
            'pages/sky/index.wxml': '<view>SKY</view>',
            'pages/sky/index.js': 'Page({});',
            'pages/pay/index.json': JSON.stringify({}),
            'pages/pay/index.wxml': '<view>PAY</view>',
            'pages/pay/index.js': "const p = require('../../utils/l1'); Page({ go() { p.pay(); } });",
            'subpkg/cam/index.json': JSON.stringify({}),
            'subpkg/cam/index.wxml': '<view><camera /></view>',
            'subpkg/cam/index.js': 'Page({});'
          });

          const [rp, rrp] = await Promise.all([analyzeArtifactRisk(rootDir), analyzeArtifactRiskByRoute(rootDir)]);
          const handoff = buildHandoffManifest({
            artifactRoot: rootDir,
            provider: 'browser-visual',
            evidenceLevel: 'BROWSER_VISUAL',
            riskProfile: rp,
            routeRiskProfile: rrp,
            visitedRoutes: Object.keys(rrp.routes)
          });

          const reqRoutes = new Set(
            handoff.handoffRequired.filter((h) => h.severity === 'required').map((h) => h.route)
          );
          const expectedReq = ['/pages/sky/index', '/pages/pay/index', '/subpkg/cam/index'];
          const tp = expectedReq.filter((r) => reqRoutes.has(r)).length;
          const fp = ['/pages/clean/index', '/pages/map/index'].filter((r) => reqRoutes.has(r)).length;
          const mapAdvisory = handoff.handoffRequired.some(
            (h) => h.route === '/pages/map/index' && h.severity === 'advisory' && h.category === 'bridged-visual-parity'
          );
          const citesL3 = handoff.handoffRequired
            .filter((h) => h.route === '/pages/pay/index')
            .flatMap((h) => h.reasons)
            .some((r) => r.includes('l3.js'));

          const pass = tp === 3 && fp === 0 && mapAdvisory && citesL3;
          return {
            pass,
            summary: `Risk Router: TP=${tp}/3, FP=${fp}/2, bridgedAdvisory=${mapAdvisory}, citesDepth3=${citesL3}`,
            metrics: { tp, fp, reqRoutes: [...reqRoutes], mapAdvisory, citesL3 }
          };
        })
    })
  );

  // S7.2: Valid Handoff Export + Cryptographic Merge + Tamper/Artifact-Mismatch Rejection
  cases.push(
    await runBenchCase({
      id: 'S7.2',
      name: 'Handoff Export & Official Merge Closure + Artifact-Mismatch & Seal-Tamper Rejection',
      kind: 'baseline',
      severity: 'P0',
      category: 'handoff-closure',
      fn: async () =>
        withTempDir('mp-bench-s7-closure-', async (tmp) => {
          const appDir = path.join(tmp, 'app');
          const runsDir = path.join(tmp, 'runs');
          await writeTree(appDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index', 'pages/cam/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxml': '<view>HOME_OK</view>',
            'pages/index/index.js': 'Page({});',
            'pages/cam/index.json': JSON.stringify({}),
            'pages/cam/index.wxml': '<view><camera /></view>',
            'pages/cam/index.js': 'Page({});'
          });

          const hlRun = await runContract({
            artifact: appDir,
            outDir: runsDir,
            provider: createHeadlessLogicProvider(),
            contract: {
              schemaVersion: 2,
              name: 's72-hl',
              requirements: ['AC-1'],
              cases: [{ id: 'TC-HOME', ac: 'AC-1', route: '/pages/index/index', steps: [{ op: 'text', expected: 'HOME_OK' }] }]
            }
          });
          const exported = await exportHandoffPackage(hlRun.dir);
          const handoffContract = JSON.parse(await fs.readFile(exported.files.contractPath, 'utf8'));

          const offRun = await runContract({
            artifact: appDir,
            outDir: runsDir,
            provider: makeMockOfficialProvider('OFFICIAL_OK'),
            contract: handoffContract
          });
          const merged = await mergeHandoffRun({ headlessRunDir: hlRun.dir, officialRunDir: offRun.dir, outDir: runsDir });

          // Mutate artifact & re-run official -> merge MUST reject HANDOFF_ARTIFACT_MISMATCH
          await fs.writeFile(path.join(appDir, 'pages/index/index.wxml'), '<view>HOME_MUTATED</view>', 'utf8');
          const offRun2 = await runContract({
            artifact: appDir,
            outDir: runsDir,
            provider: makeMockOfficialProvider('OFFICIAL_OK'),
            contract: handoffContract
          });
          let mismatchRejected = false;
          try {
            await mergeHandoffRun({ headlessRunDir: hlRun.dir, officialRunDir: offRun2.dir, outDir: runsDir });
          } catch (e) {
            mismatchRejected = String(e.message).includes('HANDOFF_ARTIFACT_MISMATCH');
          }

          const pass =
            merged.gate.ok === true &&
            merged.releasePolicy.policyVerdict === 'RELEASE_GATE_PASS_HYBRID' &&
            merged.manifest.handoff.summary.requiredCount === 0 &&
            mismatchRejected;
          return {
            pass,
            summary: pass
              ? 'Valid merge reached RELEASE_GATE_PASS_HYBRID (0 required remaining) and rejected artifact SHA mismatch'
              : `verdict=${merged.releasePolicy.policyVerdict}, rem=${merged.manifest.handoff.summary.requiredCount}, mismatchRejected=${mismatchRejected}`,
            metrics: {
              verdict: merged.releasePolicy.policyVerdict,
              remainingRequired: merged.manifest.handoff.summary.requiredCount,
              mismatchRejected
            }
          };
        })
    })
  );

  // S7.3 PROBE: Handoff Merge Forgery (Headless-as-Official), Partial Official Bypass, r.ux Bug & repeat=2 CSV Duplication
  cases.push(
    await runBenchCase({
      id: 'S7.3',
      name: '[Probe] Handoff Merge Security & Integrity (Headless Forgery, Partial Bypass, uxSummary & repeat=2 CSV)',
      kind: 'probe',
      severity: 'P0',
      category: 'security-integrity',
      fn: async () =>
        withTempDir('mp-bench-s7-forge-', async (tmp) => {
          const appDir = path.join(tmp, 'app');
          const runsDir = path.join(tmp, 'runs');
          await writeTree(appDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index', 'pages/cam/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxml': '<view style="color:#0f172a;background:#fff;font-size:16px;">HOME_OK</view>',
            'pages/index/index.js': 'Page({});',
            'pages/cam/index.json': JSON.stringify({}),
            'pages/cam/index.wxml': '<view><camera /></view>',
            'pages/cam/index.js': 'Page({});'
          });

          const contract = {
            schemaVersion: 2,
            name: 's73-forge',
            requirements: ['AC-1'],
            cases: [{ id: 'TC-HOME', ac: 'AC-1', route: '/pages/index/index', steps: [{ op: 'text', expected: 'HOME_OK' }] }]
          };

          const bvRun = await runContract({
            artifact: appDir,
            outDir: runsDir,
            provider: createBrowserVisualProvider(),
            contract,
            uxAudit: true,
            repeat: 2
          });
          const fakeOfficialHeadlessRun = await runContract({
            artifact: appDir,
            outDir: runsDir,
            provider: createHeadlessLogicProvider(),
            contract,
            repeat: 2
          });

          // Attack A: Pass a headless-logic run as officialRunDir!
          let forgeryRejected = false;
          let forgedVerdict = null;
          let mergedUxAudited = null;
          let mergedCsvDataRows = null;
          try {
            const forged = await mergeHandoffRun({
              headlessRunDir: bvRun.dir,
              officialRunDir: fakeOfficialHeadlessRun.dir,
              outDir: runsDir
            });
            forgedVerdict = forged.releasePolicy.policyVerdict;
            mergedUxAudited = forged.manifest.uxSummary?.auditedCases ?? 0;
            const csvText = await fs.readFile(path.join(forged.dir, 'assertions.csv'), 'utf8');
            mergedCsvDataRows = csvText.trim().split('\n').length - 1;
          } catch {
            forgeryRejected = true;
          }

          // Attack B: Real official-ide run covering ONLY clean /pages/index/index (leaving /pages/cam/index unverified!)
          const partialOfficialRun = await runContract({
            artifact: appDir,
            outDir: runsDir,
            provider: makeMockOfficialProvider('HOME_OK'),
            contract,
            repeat: 2
          });
          const partialMerged = await mergeHandoffRun({
            headlessRunDir: bvRun.dir,
            officialRunDir: partialOfficialRun.dir,
            outDir: runsDir
          });
          const partialBlocked = partialMerged.releasePolicy.policyVerdict !== 'RELEASE_GATE_PASS_HYBRID';
          const uxPreserved = (partialMerged.manifest.uxSummary?.auditedCases ?? 0) > 0;
          const partialCsvRows =
            (await fs.readFile(path.join(partialMerged.dir, 'assertions.csv'), 'utf8')).trim().split('\n').length - 1;
          // 1 case * 1 assertion * repeat 2 = 2 rows expected (bug duplicates to 4)
          const csvNoDup = partialCsvRows === 2;

          const pass = forgeryRejected && partialBlocked && uxPreserved && csvNoDup;
          return {
            pass,
            summary: pass
              ? 'Handoff merge resisted forgery, blocked partial coverage, preserved uxSummary, and kept CSV rows exact'
              : `Gaps: forgeryRejected=${forgeryRejected} (forgedVerdict=${forgedVerdict}), partialBlocked=${partialBlocked} (verdict=${partialMerged.releasePolicy.policyVerdict}, remReq=${partialMerged.manifest.handoff.summary.requiredCount}), uxPreserved=${uxPreserved}, csvNoDup=${csvNoDup} (rows=${partialCsvRows}/2)`,
            metrics: {
              forgeryRejected,
              forgedVerdict,
              partialBlocked,
              partialVerdict: partialMerged.releasePolicy.policyVerdict,
              partialRemainingRequired: partialMerged.manifest.handoff.summary.requiredCount,
              uxPreserved,
              mergedUxAudited,
              partialCsvRows
            },
            finding: {
              rootCause: 'handoff-workflow.mjs:385 never validates official.manifest.evidenceLevel==="OFFICIAL_SIMULATOR"; gate.mjs:79 ignores handoff.summary.requiredCount>0; handoff-workflow.mjs:137 reads r.ux instead of r.uxAudit; line 533 duplicates CSV rows repeat^2 times',
              observed: { forgeryRejected, partialBlocked, uxPreserved, csvNoDup }
            }
          };
        })
    })
  );

  // S7.4 PROBE: Hybrid Glob `**` Pattern Bug & UniApp `uni.<api>` Top-Level Risk-Router Parity
  cases.push(
    await runBenchCase({
      id: 'S7.4',
      name: '[Probe] Hybrid `**` Glob Matching & Top-Level `analyzeArtifactRisk` UniApp API Parity',
      kind: 'probe',
      severity: 'P0',
      category: 'hybrid-routing',
      fn: async () =>
        withTempDir('mp-bench-s7-glob-', async (rootDir) => {
          const singleStar = matchOfficialRoutePattern('/pages/pay/index', ['/pages/pay/*']);
          const doubleStarDeep = matchOfficialRoutePattern('/subpkg/checkout/v2/index', ['/subpkg/**']);

          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/uni/index'] }),
            'app.js': 'App({});\n',
            'pages/uni/index.json': JSON.stringify({}),
            'pages/uni/index.wxml': '<view>UNI_PAY</view>',
            'pages/uni/index.js': 'Page({ go() { uni.requestPayment({ orderInfo: "x" }); } });'
          });
          const [topRisk, routeRisk] = await Promise.all([
            analyzeArtifactRisk(rootDir),
            analyzeArtifactRiskByRoute(rootDir)
          ]);
          const topCaughtUniPay = topRisk.nativeApisFound.some((a) => a.api === 'requestPayment');
          const routeCaughtUniPay = routeRisk.routes['/pages/uni/index']?.requiresOfficialSmart === true;

          const pass = Boolean(singleStar) && Boolean(doubleStarDeep) && topCaughtUniPay && routeCaughtUniPay;
          return {
            pass,
            summary: pass
              ? 'Glob ** matched deep routes and top-level risk scan matched uni.requestPayment'
              : `Gaps: singleStar=${Boolean(singleStar)}, doubleStarDeep=${Boolean(doubleStarDeep)}, topCaughtUniPay=${topCaughtUniPay}, routeCaughtUniPay=${routeCaughtUniPay}`,
            metrics: { singleStar, doubleStarDeep, topCaughtUniPay, routeCaughtUniPay },
            finding: {
              rootCause: 'hybrid.mjs:33-34 replaces ** -> .* then * -> [^/]* producing .[^/]*; risk-router.mjs:129 omits \\buni\\.${api}\\b unlike line 319',
              observed: { doubleStarDeep, topCaughtUniPay }
            }
          };
        })
    })
  );

  // S7.5 PROBE: Risk-Router Evasion (Bracket/Destructured/Optional-Chain Calls & Comment False Positives)
  cases.push(
    await runBenchCase({
      id: 'S7.5',
      name: '[Probe] Risk-Router Static Evasion (wx["..."], Destructuring, Optional Chain) & Comment False Positives',
      kind: 'probe',
      severity: 'P2',
      category: 'risk-router',
      fn: async () =>
        withTempDir('mp-bench-s7-evade-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/evade/index', 'pages/comment/index'] }),
            'app.js': 'App({});\n',
            'pages/evade/index.json': JSON.stringify({}),
            'pages/evade/index.wxml': '<view>EVADE</view>',
            'pages/evade/index.js': `Page({
              a() { wx['requestPayment']({}); },
              b() { const { scanCode } = wx; scanCode(); },
              c() { wx?.openLocation?.({}); }
            });`,
            'pages/comment/index.json': JSON.stringify({}),
            'pages/comment/index.wxml': '<view>CLEAN_COMMENT</view>',
            'pages/comment/index.js': `Page({
              // TODO: we removed wx.requestPayment and wx.scanCode here
              info() { return "docs mention wx.requestPayment"; }
            });`
          });

          const rrp = await analyzeArtifactRiskByRoute(rootDir);
          const evadeApis = rrp.routes['/pages/evade/index']?.nativeApiSources?.map((s) => s.api) || [];
          const commentFlagged = Boolean(rrp.routes['/pages/comment/index']?.requiresOfficialSmart);
          const caughtAll3 =
            evadeApis.includes('requestPayment') &&
            evadeApis.includes('scanCode') &&
            evadeApis.includes('openLocation');
          const pass = caughtAll3 && !commentFlagged;

          return {
            pass,
            summary: pass
              ? 'Caught bracket/destructured/optional-chain native APIs with 0 comment false positives'
              : `Gaps: evadeApis=[${evadeApis.join(',')}] (want 3), commentFalsePositive=${commentFlagged}`,
            metrics: { evadeApis, commentFlagged },
            finding: {
              rootCause: 'risk-router.mjs:319 uses raw regex \\bwx\\.${api}\\b without comment stripping or destructuring/bracket/optional-chain matching',
              observed: { evadeApis, commentFlagged }
            }
          };
        })
    })
  );

  // S7.6: Hybrid Auto-Escalation on Blank Complex Component Screen (Baseline Verification)
  cases.push(
    await runBenchCase({
      id: 'S7.6',
      name: 'Hybrid Auto-Escalation on Blank Complex Component Page to Official IDE',
      kind: 'baseline',
      severity: 'P1',
      category: 'hybrid-routing',
      fn: async () =>
        withTempDir('mp-bench-s7-esc-', async (rootDir) => {
          await writeTree(rootDir, {
            'app.json': JSON.stringify({ pages: ['pages/blank/index'] }),
            'app.js': 'App({});\n',
            'pages/blank/index.json': JSON.stringify({ usingComponents: { 'mp-html': '/components/mp-html/index' } }),
            'pages/blank/index.wxml': '<mp-html />',
            'pages/blank/index.js': 'Page({});',
            'components/mp-html/index.json': JSON.stringify({ component: true }),
            'components/mp-html/index.wxml': '<view></view>',
            'components/mp-html/index.js': 'Component({});'
          });

          const hybrid = createHybridProvider({
            autoEscalate: true,
            officialProvider: makeMockOfficialProvider('ESCALATED_OFFICIAL_OK')
          });
          try {
            await hybrid.beginRun(rootDir);
            const sess = await hybrid.open(rootDir, { id: 'S7.6', ac: 'S7.6', route: '/pages/blank/index', steps: [] });
            try {
              const escalated = Boolean(sess.__routingMeta?.escalated) && sess.__routingMeta?.providerUsed === 'official-ide';
              const hasText = await sess.hasText('ESCALATED_OFFICIAL_OK');
              const pass = escalated && hasText;
              return {
                pass,
                summary: pass
                  ? `Blank component screen auto-escalated cleanly (reason=${sess.__routingMeta?.reason})`
                  : `escalated=${escalated}, hasText=${hasText}, meta=${JSON.stringify(sess.__routingMeta)}`,
                metrics: sess.__routingMeta || {}
              };
            } finally {
              await sess.close();
            }
          } finally {
            await hybrid.dispose();
          }
        })
    })
  );

  return summarizeSuite(
    'S7',
    'Risk Router, Hybrid Auto-Escalation & Actionable Handoff Closure',
    cases,
    performance.now() - tSuite0
  );
}
