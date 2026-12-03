import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { performance } from 'node:perf_hooks';
import { runContract } from '../src/core/runner.mjs';
import { evaluateGate } from '../src/core/gate.mjs';
import { toCsv } from '../src/core/evidence.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';
import { createMcpToolset } from '../src/mcp/tools.mjs';

const execFileAsync = promisify(execFile);

const ARGS = new Set(process.argv.slice(2));
const QUICK = ARGS.has('--quick');
const NO_WRITE = ARGS.has('--no-write');

const NATIVE_ARTIFACT = path.resolve('fixtures/native-demo');
const TARO_ARTIFACT = path.resolve('fixtures/taro-app/dist/weapp');
const UNIAPP_V3_ARTIFACT = path.resolve('fixtures/uniapp-vue3-app');
const CONTRACT_8AC = path.resolve('fixtures/contracts/taro-8ac.json');
const CONTRACT_VIS = path.resolve('fixtures/contracts/taro-visual.json');
const REPORT_CSV = path.resolve('report/benchmark.csv');

const NATIVE_CONTRACT = {
  schemaVersion: 2,
  name: 'bench-native',
  requirements: ['AC-NAT-01'],
  cases: [
    {
      id: 'TC-NAT-01',
      ac: 'AC-NAT-01',
      route: '/pages/index/index',
      steps: [
        { op: 'waitText', expected: '原生首页' },
        { op: 'tap', text: '增加' },
        { op: 'text', expected: '1' }
      ]
    }
  ]
};

const UNIAPP_V3_CONTRACT = {
  schemaVersion: 2,
  name: 'bench-uniapp-v3',
  requirements: ['AC-UNI3-01'],
  cases: [
    {
      id: 'TC-UNI3-01',
      ac: 'AC-UNI3-01',
      route: '/pages/index/index',
      storage: { tenant: 'bench' },
      mocks: {
        request: [
          {
            urlRegex: '/orders\\?tenant=bench',
            method: 'GET',
            response: {
              items: [
                { id: 'WO-101', title: '核心网关扩容', status: 'pending', priority: 'high', amount: 8800, owner: '陈工' },
                { id: 'WO-102', title: '常规权限续期', status: 'approved', priority: 'normal', amount: 1200, owner: '林工' }
              ]
            }
          }
        ]
      },
      steps: [
        { op: 'waitText', expected: 'WO-101 · 核心网关扩容' },
        { op: 'elementCount', className: 'u-tag-pill', expected: 3 },
        { op: 'tap', text: '调用子组件Ref' },
        { op: 'waitText', expected: 'CARD_MARKED:WO-101:true' },
        { op: 'text', expected: 'CARD_MARKED:WO-101:true' }
      ]
    }
  ]
};

async function runColdSubprocess(stack, artifact, providerName, contractPath, outDir, sampleIdx) {
  const t0 = performance.now();
  const { stdout } = await execFileAsync(
    process.execPath,
    [
      path.resolve('src/cli.mjs'),
      'run',
      '--artifact', artifact,
      '--contract', contractPath,
      '--provider', providerName,
      '--out', outDir
    ],
    { cwd: path.resolve('.'), timeout: 60000 }
  );
  const totalMs = Math.round((performance.now() - t0) * 100) / 100;
  const parsed = JSON.parse(stdout);
  const manifest = JSON.parse(await fs.readFile(path.join(parsed.dir, 'manifest.json'), 'utf8'));
  return {
    stack,
    run_id: manifest.runId,
    provider: providerName,
    artifact_sha256: manifest.artifactBefore.sha256,
    contract_sha256: manifest.contractSha256,
    mode: 'cold',
    sample: sampleIdx,
    total_ms: totalMs,
    build_ms: 0,
    load_ms: manifest.timings.loadMs,
    interaction_ms: manifest.timings.interactionMs,
    screenshot_ms: manifest.timings.screenshotMs,
    status: parsed.ok ? 'PASS' : 'FAIL',
    evidence_id: manifest.runId
  };
}

async function runWarmInProcess(stack, artifact, provider, contract, outDir, sampleIdx) {
  const t0 = performance.now();
  const { dir, runId, manifest } = await runContract({
    artifact,
    contract,
    outDir,
    provider,
    repeat: 1,
    trace: 'off'
  });
  const gate = await evaluateGate(dir);
  const totalMs = Math.round((performance.now() - t0) * 100) / 100;
  return {
    stack,
    run_id: runId,
    provider: provider.name,
    artifact_sha256: manifest.artifactBefore.sha256,
    contract_sha256: manifest.contractSha256,
    mode: 'warm',
    sample: sampleIdx,
    total_ms: totalMs,
    build_ms: 0,
    load_ms: manifest.timings.loadMs,
    interaction_ms: manifest.timings.interactionMs,
    screenshot_ms: manifest.timings.screenshotMs,
    status: gate.ok ? 'PASS' : 'FAIL',
    evidence_id: runId
  };
}

function summarize(rows) {
  const nums = rows.map((r) => r.total_ms).sort((a, b) => a - b);
  const mid = Math.floor(nums.length / 2);
  const median = nums.length % 2 === 0 ? Math.round(((nums[mid - 1] + nums[mid]) / 2) * 100) / 100 : nums[mid];
  return {
    n: rows.length,
    pass: rows.filter((r) => r.status === 'PASS').length,
    minMs: nums[0],
    medianMs: median,
    maxMs: nums[nums.length - 1]
  };
}

async function benchMcpWarmPool(artifact, mocks = []) {
  const toolset = createMcpToolset();
  try {
    const t0 = performance.now();
    const cold = JSON.parse(
      (await toolset.callTool('mp_launch', { artifact, provider: 'headless-logic', mocks })).content[0].text
    );
    const coldMs = Math.round((performance.now() - t0) * 100) / 100;
    await toolset.callTool('mp_close', { sessionId: cold.sessionId });

    const t1 = performance.now();
    const warm = JSON.parse(
      (await toolset.callTool('mp_launch', { artifact, provider: 'headless-logic', mocks })).content[0].text
    );
    const warmMs = Math.round((performance.now() - t1) * 100) / 100;
    await toolset.callTool('mp_close', { sessionId: warm.sessionId });

    return {
      coldLaunchMs: coldMs,
      warmPoolLaunchMs: warmMs,
      warmPoolHit: Boolean(warm.warmPoolHit),
      snapshotCompressionRatio: warm.snapshotStats?.compressionRatio ?? null,
      rawWxmlBytes: warm.snapshotStats?.rawBytes ?? null,
      semanticSnapshotBytes: warm.snapshotStats?.snapshotBytes ?? null
    };
  } finally {
    await toolset.closeAll();
  }
}

const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-bench-3stack-'));
try {
  const contract8ac = JSON.parse(await fs.readFile(CONTRACT_8AC, 'utf8'));
  const contractVis = JSON.parse(await fs.readFile(CONTRACT_VIS, 'utf8'));
  const uniV3VisualContract = {
    ...UNIAPP_V3_CONTRACT,
    cases: [
      {
        ...UNIAPP_V3_CONTRACT.cases[0],
        steps: [...UNIAPP_V3_CONTRACT.cases[0].steps, { op: 'layoutAssert', check: 'noHorizontalOverflow' }]
      }
    ]
  };

  const coldN = QUICK ? 1 : 3;
  const warmN = QUICK ? 2 : 5;
  const visN = QUICK ? 1 : 3;
  const allRows = [];

  // Stack 1: Native WeChat
  const nativeHl = [];
  for (let i = 1; i <= warmN; i++) {
    const r = await runWarmInProcess('native', NATIVE_ARTIFACT, createHeadlessLogicProvider(), NATIVE_CONTRACT, outDir, i);
    nativeHl.push(r);
    allRows.push(r);
  }

  // Stack 2: Taro 4 React (8-AC logic + visual)
  const taroHlCold = [];
  for (let i = 1; i <= coldN; i++) {
    const r = await runColdSubprocess('taro', TARO_ARTIFACT, 'headless-logic', CONTRACT_8AC, outDir, i);
    taroHlCold.push(r);
    allRows.push(r);
  }
  const taroHlWarm = [];
  for (let i = 1; i <= warmN; i++) {
    const r = await runWarmInProcess('taro', TARO_ARTIFACT, createHeadlessLogicProvider(), contract8ac, outDir, i);
    taroHlWarm.push(r);
    allRows.push(r);
  }
  const taroBvWarm = [];
  for (let i = 1; i <= visN; i++) {
    const r = await runWarmInProcess('taro', TARO_ARTIFACT, createBrowserVisualProvider(), contractVis, outDir, i);
    taroBvWarm.push(r);
    allRows.push(r);
  }

  // Stack 3: Real UniApp Vue 3 + Pinia + Scoped Slots
  const uni3HlWarm = [];
  for (let i = 1; i <= warmN; i++) {
    const r = await runWarmInProcess('uniapp-vue3', UNIAPP_V3_ARTIFACT, createHeadlessLogicProvider(), UNIAPP_V3_CONTRACT, outDir, i);
    uni3HlWarm.push(r);
    allRows.push(r);
  }
  const uni3BvWarm = [];
  for (let i = 1; i <= visN; i++) {
    const r = await runWarmInProcess('uniapp-vue3', UNIAPP_V3_ARTIFACT, createBrowserVisualProvider(), uniV3VisualContract, outDir, i);
    uni3BvWarm.push(r);
    allRows.push(r);
  }

  // MCP Warm Pool & Snapshot Compression benchmarks
  const mcpTaro = await benchMcpWarmPool(TARO_ARTIFACT, [
    { urlRegex: 'tab=all', response: { code: 0, hasMore: false, items: [{ id: 'W1', title: '基准工单', status: 'pending', owner: '王工', priority: 'high' }] } }
  ]);
  const mcpUni3 = await benchMcpWarmPool(UNIAPP_V3_ARTIFACT, [
    { urlRegex: '/orders', response: { items: [{ id: 'WO-101', title: '核心网关扩容', status: 'pending', priority: 'high', amount: 8800, owner: '陈工' }] } }
  ]);

  if (!NO_WRITE) {
    await fs.mkdir(path.dirname(REPORT_CSV), { recursive: true });
    await fs.writeFile(
      REPORT_CSV,
      toCsv(
        ['stack', 'run_id', 'provider', 'artifact_sha256', 'contract_sha256', 'mode', 'sample', 'total_ms', 'build_ms', 'load_ms', 'interaction_ms', 'screenshot_ms', 'status', 'evidence_id'],
        allRows
      )
    );
  }

  console.log(
    JSON.stringify(
      {
        mode: QUICK ? 'quick' : 'full',
        stacks: {
          native: { headlessLogicWarm: summarize(nativeHl) },
          taro: {
            headlessLogicCold: summarize(taroHlCold),
            headlessLogicWarm: summarize(taroHlWarm),
            browserVisualWarm: summarize(taroBvWarm),
            mcp: mcpTaro
          },
          uniappVue3: {
            headlessLogicWarm: summarize(uni3HlWarm),
            browserVisualWarm: summarize(uni3BvWarm),
            mcp: mcpUni3
          }
        },
        allPassed: allRows.every((r) => r.status === 'PASS')
      },
      null,
      2
    )
  );
} finally {
  await fs.rm(outDir, { recursive: true, force: true });
}
