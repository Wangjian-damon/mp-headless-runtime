import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  createHeadlessLogicProvider,
  createBrowserVisualProvider,
  computeStructuredDiff,
  comparePngBuffersNode,
  formatParityScorecardMarkdown,
  renderParityDashboardHtml
} from '../src/sdk.mjs';

const execFileAsync = promisify(execFile);

async function writeTree(rootDir, files) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(rootDir, rel);
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, content, 'utf8');
  }
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}

function makeRgbaPng(width, height, pixelFn) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y += 1) {
    const row = y * (1 + width * 4);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const [r, g, b, a] = pixelFn(x, y);
      const px = row + 1 + x * 4;
      raw[px] = r;
      raw[px + 1] = g;
      raw[px + 2] = b;
      raw[px + 3] = a;
    }
  }
  return Buffer.concat([sig, pngChunk('IHDR', ihdr), pngChunk('IDAT', zlib.deflateSync(raw)), pngChunk('IEND', Buffer.alloc(0))]);
}

test('v150-1: two-way model:value and model:checked sync across custom components and handler-free native inputs', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v150-model-'));
  try {
    await writeTree(rootDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'components/field/index.json': '{"component":true}',
      'components/field/index.wxml': '<view><input id="compIn" value="{{value}}" bindinput="onIn" /></view>',
      'components/field/index.js': `Component({
        properties: { value: { type: String, value: '' } },
        methods: { onIn(e) { this.setData({ value: e.detail.value }); } }
      });`,
      'pages/index/index.json': JSON.stringify({ usingComponents: { 'x-field': '/components/field/index' } }),
      'pages/index/index.wxml': `
        <view>
          <x-field id="xf" model:value="{{profile.alias}}" />
          <input id="rawIn" model:value="{{memo}}" />
          <textarea id="rawTa" model:value="{{desc}}" />
          <switch id="rawSw" model:checked="{{enabled}}" />
        </view>
      `,
      'pages/index/index.js': 'Page({ data: { profile: { alias: "init" }, memo: "", desc: "", enabled: false } });'
    });

    const provider = createHeadlessLogicProvider();
    try {
      const sess = await provider.open(rootDir, { id: 'V150-1', ac: 'MODEL', route: '/pages/index/index' });
      try {
        await sess.input({ id: 'compIn', value: 'UpdatedAlias' });
        await sess.input({ id: 'rawIn', value: 'Memo99' });
        await sess.input({ id: 'rawTa', value: 'LongBio' });
        await sess.change({ id: 'rawSw', value: true });
        const d = (await sess.pageDataSnapshot()).data;
        assert.equal(d.profile.alias, 'UpdatedAlias');
        assert.equal(d.memo, 'Memo99');
        assert.equal(d.desc, 'LongBio');
        assert.equal(d.enabled, true);
      } finally {
        await sess.close();
      }
    } finally {
      await provider.dispose();
    }
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('v150-2: wx://form-field and uni://form-field custom controls integrate with <form bindsubmit> & <form bindreset> + Chromium externalClasses/styleIsolation', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v150-ff-'));
  try {
    await writeTree(rootDir, {
      'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
      'app.js': 'App({});',
      'components/wx-ff/index.json': '{"component":true,"styleIsolation":"apply-shared"}',
      'components/wx-ff/index.wxml': '<view class="ff-box custom-class"><text class="page-shared-label">WX</text><input id="wIn" value="{{value}}" bindinput="onIn" /></view>',
      'components/wx-ff/index.js': `Component({
        options: { styleIsolation: 'apply-shared' },
        externalClasses: ['custom-class'],
        behaviors: ['wx://form-field'],
        methods: { onIn(e) { this.setData({ value: e.detail.value }); } }
      });`,
      'components/uni-ff/index.json': '{"component":true}',
      'components/uni-ff/index.wxml': '<view><input id="uIn" value="{{value}}" bindinput="onIn" /></view>',
      'components/uni-ff/index.js': `Component({
        behaviors: ['uni://form-field'],
        properties: { value: { type: String, value: '' } },
        methods: { onIn(e) { this.setData({ value: e.detail.value }); } }
      });`,
      'pages/index/index.json': JSON.stringify({
        usingComponents: { 'wx-ff': '/components/wx-ff/index', 'uni-ff': '/components/uni-ff/index' }
      }),
      'pages/index/index.wxss':
        '.page { padding: 24rpx; background: #ffffff; } .ext-green { background: #16a34a; padding: 16rpx; } .page-shared-label { color: #1d4ed8; font-size: 28rpx; }',
      'pages/index/index.wxml': `
        <view class="page">
          <form bindsubmit="onSub" bindreset="onRes">
            <wx-ff name="wxCode" custom-class="ext-green" model:value="{{wxCode}}" />
            <uni-ff name="uniCode" model:value="{{uniCode}}" />
            <input id="natIn" name="natCode" model:value="{{natCode}}" />
            <button id="subBtn" form-type="submit">Submit</button>
            <button id="resBtn" form-type="reset">Reset</button>
          </form>
        </view>
      `,
      'pages/index/index.js': `Page({
        data: { wxCode: 'W1', uniCode: 'U1', natCode: 'N1', submitted: null, resets: 0 },
        onSub(e) { this.setData({ submitted: e.detail.value }); },
        onRes() { this.setData({ resets: this.data.resets + 1 }); }
      });`
    });

    const hl = createHeadlessLogicProvider();
    try {
      const sess = await hl.open(rootDir, { id: 'V150-2L', ac: 'FF', route: '/pages/index/index' });
      try {
        await sess.input({ id: 'wIn', value: 'WX_200' });
        await sess.input({ id: 'uIn', value: 'UNI_200' });
        await sess.input({ id: 'natIn', value: 'NAT_200' });
        await sess.tap({ id: 'subBtn' });
        const afterSub = (await sess.pageDataSnapshot()).data;
        assert.deepEqual(afterSub.submitted, { wxCode: 'WX_200', uniCode: 'UNI_200', natCode: 'NAT_200' });
        await sess.tap({ id: 'resBtn' });
        const afterRes = (await sess.pageDataSnapshot()).data;
        assert.equal(afterRes.resets, 1);
        assert.equal(afterRes.wxCode, '');
        assert.equal(afterRes.uniCode, '');
      } finally {
        await sess.close();
      }
    } finally {
      await hl.dispose();
    }

    const bv = createBrowserVisualProvider({ device: 'iphone-se' });
    try {
      const vsess = await bv.open(rootDir, { id: 'V150-2V', ac: 'FF', route: '/pages/index/index' });
      try {
        const bg = await vsess.elementComputedStyle({ selector: '.ff-box' }, 'background-color');
        const fg = await vsess.elementComputedStyle({ selector: '.page-shared-label' }, 'color');
        assert.ok(bg.found && bg.value.includes('22, 163, 74'), `externalClasses bg failed: ${JSON.stringify(bg)}`);
        assert.ok(fg.found && fg.value.includes('29, 78, 216'), `styleIsolation apply-shared failed: ${JSON.stringify(fg)}`);
      } finally {
        await vsess.close();
      }
    } finally {
      await bv.dispose();
    }
  } finally {
    await fs.rm(rootDir, { recursive: true, force: true });
  }
});

test('v150-3: comparePngBuffersNode, computeStructuredDiff parityScorecard, dashboard HTML/MD & CLI --left-run/--right-run', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v150-parity-'));
  const leftDir = path.join(tmpDir, 'left');
  const rightDir = path.join(tmpDir, 'right');
  const outHtml = path.join(tmpDir, 'parity.html');
  const outMd = path.join(tmpDir, 'parity.md');
  const cliPath = fileURLToPath(new URL('../src/cli.mjs', import.meta.url));

  try {
    await fs.mkdir(path.join(leftDir, 'screenshots'), { recursive: true });
    await fs.mkdir(path.join(rightDir, 'screenshots'), { recursive: true });

    const pngA = makeRgbaPng(8, 8, () => [10, 100, 200, 255]);
    const pngB = makeRgbaPng(8, 8, (_x, y) => (y < 2 ? [250, 10, 10, 255] : [10, 100, 200, 255]));
    const pngSmall = makeRgbaPng(4, 4, () => [10, 100, 200, 255]);

    assert.equal(comparePngBuffersNode(pngA, pngA).similarityPct, 100);
    const diffAB = comparePngBuffersNode(pngA, pngB, { maxDiffRatio: 0.05 });
    assert.equal(diffAB.diffRatio, 0.25);
    assert.equal(diffAB.similarityPct, 75);
    assert.equal(diffAB.pass, false);
    const diffSize = comparePngBuffersNode(pngA, pngSmall);
    assert.equal(diffSize.sizeMismatch, true);
    assert.equal(diffSize.pass, false);

    await fs.writeFile(path.join(leftDir, 'screenshots', 'TC-1.png'), pngA);
    await fs.writeFile(path.join(rightDir, 'screenshots', 'TC-1.png'), pngA);
    await fs.writeFile(path.join(leftDir, 'screenshots', 'TC-2.png'), pngA);
    await fs.writeFile(path.join(rightDir, 'screenshots', 'TC-2.png'), pngB);

    await fs.writeFile(
      path.join(leftDir, 'manifest.json'),
      JSON.stringify({
        provider: 'browser-visual',
        evidenceLevel: 'VISUAL_SIMULATED',
        runId: 'bv-1',
        artifactBefore: { sha256: 'sha-demo' },
        timings: { totalMs: 200 }
      })
    );
    await fs.writeFile(
      path.join(rightDir, 'manifest.json'),
      JSON.stringify({
        provider: 'official-ide',
        evidenceLevel: 'OFFICIAL_IDE',
        runId: 'ide-1',
        artifactBefore: { sha256: 'sha-demo' },
        timings: { totalMs: 2000 }
      })
    );
    await fs.writeFile(
      path.join(leftDir, 'results.json'),
      JSON.stringify([
        { caseId: 'TC-1', iteration: 1, ac: 'AC-1', status: 'PASS', durationMs: 90, uxAudit: { score: 94, issues: [{ rule: 'tap-target-size' }] } },
        { caseId: 'TC-2', iteration: 1, ac: 'AC-2', status: 'PASS', durationMs: 110, uxAudit: { score: 90, issues: [{ rule: 'small-font' }] } }
      ])
    );
    await fs.writeFile(
      path.join(rightDir, 'results.json'),
      JSON.stringify([
        { caseId: 'TC-1', iteration: 1, ac: 'AC-1', status: 'PASS', durationMs: 900, uxAudit: { score: 92, issues: [{ rule: 'tap-target-size' }] } },
        { caseId: 'TC-2', iteration: 1, ac: 'AC-2', status: 'PASS', durationMs: 1100, uxAudit: { score: 88, issues: [{ rule: 'small-font' }] } }
      ])
    );

    const diff = await computeStructuredDiff(leftDir, rightDir);
    assert.equal(diff.parityScorecard.grade, 'A+');
    assert.equal(diff.parityScorecard.overallParityPct, 100);
    assert.equal(diff.parityScorecard.uxParity.ruleJaccardPct, 100);
    assert.equal(diff.parityScorecard.uxParity.uxScoreDelta, 2);
    assert.equal(diff.parityScorecard.screenshotParity.avgPixelSimilarityPct, 87.5);

    const md = formatParityScorecardMarkdown(diff);
    const html = renderParityDashboardHtml(diff, { title: '<b>XSS<script>1</script></b>' });
    assert.ok(md.includes('Grade `A+`'));
    assert.ok(!html.includes('<script>1</script>'));
    assert.ok(html.includes('&lt;script&gt;1&lt;/script&gt;'));

    // CLI `--left-run` / `--right-run` / `--html` / `--markdown`
    const { stdout } = await execFileAsync(process.execPath, [
      cliPath,
      'diff',
      '--left-run',
      leftDir,
      '--right-run',
      rightDir,
      '--html',
      outHtml,
      '--markdown',
      outMd
    ]);
    const cliDiff = JSON.parse(stdout);
    assert.equal(cliDiff.parityScorecard.grade, 'A+');
    assert.ok((await fs.readFile(outHtml, 'utf8')).includes('Grade A+'));
    assert.ok((await fs.readFile(outMd, 'utf8')).includes('87.5%'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
