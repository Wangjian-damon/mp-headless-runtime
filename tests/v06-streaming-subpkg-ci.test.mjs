import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createSuite } from '../src/sdk.mjs';
import { generateJUnitXml, generatePrSummary, evaluatePolicyGate } from '../src/core/ci-export.mjs';

const execFileAsync = promisify(execFile);
const TARO_ARTIFACT = path.resolve('fixtures/taro-app/dist/weapp');

test('v0.6: SSE enableChunked streaming (onChunkReceived) renders streamed tokens in headless & browser-visual', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v06-sse-'));
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v06-sse-out-'));
  try {
    await fs.mkdir(path.join(proj, 'pages/chat'), { recursive: true });
    await fs.writeFile(
      path.join(proj, 'project.config.json'),
      JSON.stringify({ miniprogramRoot: './', appid: 'touristappid', compileType: 'miniprogram' })
    );
    await fs.writeFile(path.join(proj, 'app.json'), JSON.stringify({ pages: ['pages/chat/index'] }));
    await fs.writeFile(path.join(proj, 'app.js'), 'App({});');
    await fs.writeFile(path.join(proj, 'pages/chat/index.json'), '{}');
    await fs.writeFile(
      path.join(proj, 'pages/chat/index.wxml'),
      `<view class="chat"><text class="reply">{{reply}}</text><text class="done">{{done ? '流式完成' : '生成中'}}</text><button bindtap="onSend">提问</button></view>`
    );
    await fs.writeFile(
      path.join(proj, 'pages/chat/index.js'),
      `Page({
        data: { reply: '', done: false },
        onSend() {
          const task = wx.request({
            url: 'https://api.example.test/v1/chat/sse',
            method: 'POST',
            enableChunked: true,
            data: { message: '查额度' },
            success: () => this.setData({ done: true })
          });
          if (task && typeof task.onChunkReceived === 'function') {
            task.onChunkReceived((res) => {
              const text = new TextDecoder().decode(new Uint8Array(res.data));
              const lines = text.split('\\n').filter((l) => l.startsWith('data: '));
              const delta = lines.map((l) => l.slice(6)).join('');
              if (delta) this.setData({ reply: this.data.reply + delta });
            });
          }
        }
      });`
    );

    const suite = createSuite('sse-stream-suite').test('TC-SSE-01', 'AC-SSE', '/pages/chat/index', (t) =>
      t
        .mockSse('v1/chat/sse', [
          { data: 'data: 您当前的\n\n', delay: 10 },
          { data: 'data: 授信额度为\n\n', delay: 10 },
          { data: 'data: 50,000元\n\n', delay: 10 }
        ])
        .tapButton('提问')
        .waitText('流式完成')
        .expectText('您当前的授信额度为50,000元')
        .expectRequest('/v1/chat/sse', { method: 'POST', bodyContains: { message: '查额度' } })
    );

    const res = await suite.run({ artifact: proj, outDir, provider: 'headless-logic' });
    assert.equal(res.gate.ok, true, JSON.stringify(res.gate.reasons));
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('v0.6: subpackages routing navigates from main package to subpackage page cleanly', async () => {
  const proj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v06-subpkg-'));
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v06-subpkg-out-'));
  try {
    await fs.mkdir(path.join(proj, 'pages/home'), { recursive: true });
    await fs.mkdir(path.join(proj, 'pkgA/pages/loan'), { recursive: true });
    await fs.writeFile(
      path.join(proj, 'project.config.json'),
      JSON.stringify({ miniprogramRoot: './', appid: 'touristappid', compileType: 'miniprogram' })
    );
    await fs.writeFile(
      path.join(proj, 'app.json'),
      JSON.stringify({
        pages: ['pages/home/index'],
        subpackages: [{ root: 'pkgA', pages: ['pages/loan/index'] }]
      })
    );
    await fs.writeFile(path.join(proj, 'app.js'), 'App({});');
    await fs.writeFile(path.join(proj, 'pages/home/index.json'), '{}');
    await fs.writeFile(path.join(proj, 'pages/home/index.wxml'), '<view><text>主包首页</text><button bindtap="goSub">去分包</button></view>');
    await fs.writeFile(path.join(proj, 'pages/home/index.js'), 'Page({ goSub() { wx.navigateTo({ url: "/pkgA/pages/loan/index?sku=L1" }); } });');
    await fs.writeFile(path.join(proj, 'pkgA/pages/loan/index.json'), '{}');
    await fs.writeFile(path.join(proj, 'pkgA/pages/loan/index.wxml'), '<view><text>分包页:{{sku}}</text></view>');
    await fs.writeFile(path.join(proj, 'pkgA/pages/loan/index.js'), 'Page({ data: { sku: "" }, onLoad(q) { this.setData({ sku: q.sku || "" }); } });');

    const suite = createSuite('subpkg-suite').test('TC-SUBPKG', 'AC-SUB', '/pages/home/index', (t) =>
      t
        .expectText('主包首页')
        .tapButton('去分包')
        .waitText('分包页:L1')
        .expectRoute('/pkgA/pages/loan/index', 2)
        .expectText('分包页:L1')
    );

    const res = await suite.run({ artifact: proj, outDir, provider: 'headless-logic' });
    assert.equal(res.gate.ok, true, JSON.stringify(res.gate.reasons));
  } finally {
    await fs.rm(proj, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('v0.6: inspect --generate-contract produces runnable contract + JUnit XML + PR summary + two-tier policy gate', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v06-ci-'));
  const contractPath = path.join(tmpDir, 'generated.json');
  const specPath = path.join(tmpDir, 'generated.mjs');
  const runsDir = path.join(tmpDir, 'runs');

  try {
    // 1. Auto-scaffold from Taro artifact
    const { stdout: inspOut } = await execFileAsync(
      process.execPath,
      [
        path.resolve('src/cli.mjs'),
        'inspect',
        '--artifact', TARO_ARTIFACT,
        '--generate-contract', contractPath,
        '--generate-spec', specPath
      ],
      { timeout: 20000 }
    );
    const insp = JSON.parse(inspOut);
    assert.equal(insp.generatedContract, contractPath);
    assert.equal(insp.generatedSpec, specPath);
    const specSrc = await fs.readFile(specPath, 'utf8');
    assert.ok(specSrc.includes('createSuite'));

    // 2. Run the auto-generated contract directly via CLI & verify junit.xml + pr-summary.md
    const { stdout: runOut } = await execFileAsync(
      process.execPath,
      [
        path.resolve('src/cli.mjs'),
        'run',
        '--artifact', TARO_ARTIFACT,
        '--contract', contractPath,
        '--provider', 'headless-logic',
        '--out', runsDir
      ],
      { timeout: 20000 }
    );
    const runRes = JSON.parse(runOut);
    assert.equal(runRes.ok, true);
    const junit = await generateJUnitXml(runRes.dir);
    assert.ok(junit.includes('<testsuite '));
    assert.ok(junit.includes('TC-SMOKE-01#1'));
    const prMd = await generatePrSummary(runRes.dir);
    assert.ok(prMd.includes('小程序自动化质量验收单'));
    assert.ok(prMd.includes('机器审计指纹'));
    const reportHtml = await fs.readFile(path.join(runRes.dir, 'report.html'), 'utf8');
    assert.ok(reportHtml.includes('审批与业务总览'));
    assert.ok(reportHtml.includes('开发排错与机器审计'));

    // 3. Policy gate on low-risk artifact passes in BOTH pr and release modes
    const prPolicy = await evaluatePolicyGate({ runDir: runRes.dir, mode: 'pr' });
    assert.equal(prPolicy.ok, true);
    assert.equal(prPolicy.policyVerdict, 'PR_GATE_PASS');
    const relPolicy = await evaluatePolicyGate({ runDir: runRes.dir, mode: 'release' });
    assert.equal(relPolicy.ok, true);
    assert.equal(relPolicy.policyVerdict, 'RELEASE_GATE_PASS_LOW_RISK');

    // 4. Policy gate on high-risk artifact (simulate riskProfile) blocks release without official diff, promotes WITH official MATCH diff
    const highRiskRunDir = path.join(tmpDir, 'high-risk-run');
    await fs.cp(runRes.dir, highRiskRunDir, { recursive: true });
    // Create a clean high-risk run via native fixture
    const nativeProj = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v06-hr-'));
    try {
      await fs.mkdir(path.join(nativeProj, 'pages/index'), { recursive: true });
      await fs.writeFile(path.join(nativeProj, 'project.config.json'), JSON.stringify({ miniprogramRoot: './', appid: 'touristappid', compileType: 'miniprogram' }));
      await fs.writeFile(path.join(nativeProj, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }));
      await fs.writeFile(path.join(nativeProj, 'app.js'), 'App({});');
      await fs.writeFile(path.join(nativeProj, 'pages/index/index.json'), '{}');
      await fs.writeFile(path.join(nativeProj, 'pages/index/index.wxml'), '<view><video src="x.mp4" /><text>视频页</text></view>');
      await fs.writeFile(path.join(nativeProj, 'pages/index/index.js'), 'Page({});');

      const hrSuite = createSuite('hr').test('TC-HR', 'AC-HR', '/pages/index/index', (t) => t.expectText('视频页'));
      const hrRes = await hrSuite.run({ artifact: nativeProj, outDir: runsDir, provider: 'headless-logic' });

      const hrPr = await evaluatePolicyGate({ runDir: hrRes.dir, mode: 'pr' });
      assert.equal(hrPr.ok, true);
      assert.equal(hrPr.policyVerdict, 'PR_GATE_PASS_NEEDS_OFFICIAL_BEFORE_RELEASE');

      const hrRelBlocked = await evaluatePolicyGate({ runDir: hrRes.dir, mode: 'release' });
      assert.equal(hrRelBlocked.ok, false);
      assert.equal(hrRelBlocked.policyVerdict, 'RELEASE_GATE_BLOCKED_MISSING_OFFICIAL_DIFF');

      const mockDiffPath = path.join(tmpDir, 'official-match-diff.json');
      await fs.writeFile(mockDiffPath, JSON.stringify({ status: 'MATCH', right: { evidenceLevel: 'OFFICIAL_SIMULATOR' } }));
      const hrRelPromoted = await evaluatePolicyGate({ runDir: hrRes.dir, diffReportPath: mockDiffPath, mode: 'release' });
      assert.equal(hrRelPromoted.ok, true);
      assert.equal(hrRelPromoted.policyVerdict, 'RELEASE_GATE_PASS_WITH_OFFICIAL_DIFF');
    } finally {
      await fs.rm(nativeProj, { recursive: true, force: true });
    }
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
