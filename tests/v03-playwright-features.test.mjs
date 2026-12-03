import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { runContract } from '../src/core/runner.mjs';
import { evaluateGate } from '../src/core/gate.mjs';
import { generateHtmlReport } from '../src/core/html-report.mjs';
import { createBrowserVisualProvider } from '../src/providers/browser-visual.mjs';

const execFileAsync = promisify(execFile);
const TARO_ARTIFACT = path.resolve('fixtures/taro-app/dist/weapp');
const CONTRACT_8AC = path.resolve('fixtures/contracts/taro-8ac.json');

test('v0.3: browser-visual actionability hit-test detects obscured button (no click-through)', async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-hittest-'));
  const contract = {
    schemaVersion: 2,
    name: 'hit-test-obscured-check',
    requirements: ['ACT-01'],
    cases: [
      {
        id: 'TC-OBSCURED-BTN',
        ac: 'ACT-01',
        route: '/pages/index/index',
        injectVisualHtml: '<div class="blocking-modal" style="position:fixed;inset:0;z-index:9999;background:rgba(0,0,0,0.45)">遮罩层</div>',
        mocks: {
          request: [
            {
              urlRegex: 'tab=all&page=1',
              response: {
                code: 0,
                hasMore: false,
                items: [{ id: 'WO-1', title: '测试工单', status: 'pending', owner: '张工', priority: 'high' }]
              }
            }
          ]
        },
        steps: [
          { op: 'waitText', expected: '测试工单' },
          { op: 'tap', role: 'button', name: '待处理' },
          { op: 'text', expected: '测试工单' }
        ]
      }
    ]
  };

  try {
    const run = await runContract({
      artifact: TARO_ARTIFACT,
      contract,
      outDir,
      provider: createBrowserVisualProvider()
    });
    const gate = await evaluateGate(run.dir);
    assert.equal(gate.ok, false);
    assert.equal(run.results[0].status, 'FAIL');
    assert.match(run.results[0].errorMessage, /ACTIONABILITY_OBSCURED/);
    assert.match(run.results[0].errorMessage, /blocking-modal/);

    // Verify failure trace screenshot was captured & embedded into HTML report
    const html = await generateHtmlReport(run.dir);
    assert.ok(html.includes('ACTIONABILITY_OBSCURED'));
    assert.ok(html.includes('data:image/png;base64,'));
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('v0.3: visible/hidden, elementCount, scroll, incremental --ac filter, and interactive report.html', async () => {
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v03-ui-'));
  const contract = {
    schemaVersion: 2,
    name: 'v03-ui-interactions',
    requirements: ['UI-01'],
    cases: [
      {
        id: 'TC-UI-SCROLL-VIS',
        ac: 'UI-01',
        route: '/pages/index/index',
        mocks: {
          request: [
            {
              urlRegex: 'tab=all&page=1',
              response: {
                code: 0,
                hasMore: false,
                items: [
                  { id: 'WO-1', title: '工单甲', status: 'pending', owner: '张工', priority: 'high' },
                  { id: 'WO-2', title: '工单乙', status: 'done', owner: '李工', priority: 'normal' }
                ]
              }
            }
          ]
        },
        steps: [
          { op: 'waitText', expected: '工单甲' },
          { op: 'visible', selector: '.item-card' },
          { op: 'hidden', selector: '.empty-box' },
          { op: 'elementCount', className: 'item-card', expected: 2 },
          { op: 'scroll', scrollTop: 120 },
          { op: 'tap', role: 'button', name: '切换视图' },
          { op: 'waitText', expected: '精简视图' },
          { op: 'hidden', selector: '.item-card__meta' }
        ]
      }
    ]
  };

  try {
    const run = await runContract({
      artifact: TARO_ARTIFACT,
      contract,
      outDir,
      provider: createBrowserVisualProvider()
    });
    const gate = await evaluateGate(run.dir);
    assert.equal(gate.ok, true, JSON.stringify(gate.reasons));

    // Also test incremental CLI --ac AC02 with browser-visual & HTML report generation
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        path.resolve('src/cli.mjs'),
        'run',
        '--artifact', TARO_ARTIFACT,
        '--contract', CONTRACT_8AC,
        '--provider', 'browser-visual',
        '--ac', 'AC02',
        '--out', outDir
      ],
      { timeout: 30000 }
    );
    const cliRes = JSON.parse(stdout);
    assert.equal(cliRes.ok, true);
    assert.equal(cliRes.layerVerdict, 'PASS_INCREMENTAL_FILTERED');
    assert.equal(cliRes.summary.cases, 1);
    const html = await fs.readFile(cliRes.htmlReport, 'utf8');
    assert.ok(html.includes('TC-AC02-TAB-FILTER'));
    assert.ok(html.includes('tab=pending&amp;page=1'));
    assert.ok(html.includes('data:image/png;base64,'));
  } finally {
    await fs.rm(outDir, { recursive: true, force: true });
  }
});

test('v0.3: inspect CLI discovers pages, buttons, inputs, requests on compiled weapp artifact', async () => {
  const { stdout } = await execFileAsync(
    process.execPath,
    [path.resolve('src/cli.mjs'), 'inspect', '--artifact', TARO_ARTIFACT],
    { timeout: 20000 }
  );
  const info = JSON.parse(stdout);
  assert.equal(info.totalPages, 2);
  assert.equal(info.inspectedRoute, '/pages/index/index');
  assert.ok(info.discoveredButtons.some((b) => b.text === '待处理'));
  assert.equal(info.discoveredInputCount, 1);
  assert.equal(info.diagnosticsCount, 0);
});
