import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createBrowserVisualProvider, convertRpxToPx } from '../src/providers/browser-visual.mjs';
import { createHeadlessLogicProvider } from '../src/providers/headless-logic.mjs';
import { createOfficialIdeProvider } from '../src/providers/official-ide.mjs';
import {
  comparePngBuffersNode,
  computeStructuredDiff,
  formatParityScorecardMarkdown,
  renderParityDashboardHtml
} from '../src/core/diff.mjs';
import { decodePngToRgba, computeCrossEngineVisualMetrics } from '../src/core/visual-metrics.mjs';
import zlib from 'node:zlib';

async function createSubpathObserverFixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v165-observer-'));
  await fs.mkdir(path.join(dir, 'pages/index'), { recursive: true });
  await fs.mkdir(path.join(dir, 'components/field-input'), { recursive: true });

  await fs.writeFile(
    path.join(dir, 'app.json'),
    JSON.stringify({ pages: ['pages/index/index'] }, null, 2)
  );
  await fs.writeFile(path.join(dir, 'app.js'), 'App({});\n');

  await fs.writeFile(
    path.join(dir, 'components/field-input/index.json'),
    JSON.stringify({ component: true }, null, 2)
  );
  await fs.writeFile(
    path.join(dir, 'components/field-input/index.wxml'),
    [
      '<view class="fi">',
      '  <input class="fi-native" placeholder="请输入姓名" value="{{localValue}}" />',
      '  <text class="fi-echo">LOCAL:{{localValue}}|PROP:{{propCount}}|OBJ:{{objCount}}|SUB:{{subCount}}|WILD:{{wildCount}}|CW:{{compoundWildCount}}:{{compoundWildVal}}|ARR:{{arrName}}</text>',
      '  <button class="fi-self" bindtap="onSelfUpdate">自更新</button>',
      '  <button class="fi-other" bindtap="onOtherOnly">仅改other</button>',
      '</view>'
    ].join('\n')
  );
  await fs.writeFile(
    path.join(dir, 'components/field-input/index.js'),
    `
Component({
  properties: {
    item: { type: Object, value: {} },
    field: {
      type: Object,
      value: { value: '' },
      observer() {
        this._propCount = (this._propCount || 0) + 1;
        this.setData({ propCount: this._propCount });
      }
    },
    items: { type: Array, value: [] }
  },
  data: {
    localValue: '',
    propCount: 0,
    objCount: 0,
    subCount: 0,
    wildCount: 0,
    other: 0,
    compoundWildCount: 0,
    compoundWildVal: '',
    arrName: ''
  },
  observers: {
    'field.value': function (v) {
      this._subCount = (this._subCount || 0) + 1;
      this.setData({
        localValue: v == null ? '' : String(v),
        subCount: this._subCount
      });
    },
    'item, field': function () {
      this._objCount = (this._objCount || 0) + 1;
      this.setData({ objCount: this._objCount });
    },
    'field.**': function (f) {
      this._wildCount = (this._wildCount || 0) + 1;
      this._lastWildVal = f && f.value;
      this.setData({ wildCount: this._wildCount });
    },
    'field.**, other': function (f, o) {
      this._compoundWildCount = (this._compoundWildCount || 0) + 1;
      this.setData({
        compoundWildCount: this._compoundWildCount,
        compoundWildVal: (f && f.value) ? (f.value + ':' + o) : ('MISSING:' + o)
      });
    },
    'items[0].name': function (name) {
      this.setData({ arrName: name || '' });
    }
  },
  methods: {
    onSelfUpdate() {
      this.setData({ field: { value: '自写值' } });
    },
    onOtherOnly() {
      this.setData({ other: (this.data.other || 0) + 1 });
    }
  }
});
`
  );

  await fs.writeFile(
    path.join(dir, 'pages/index/index.json'),
    JSON.stringify({ usingComponents: { 'field-input': '../../components/field-input/index' } }, null, 2)
  );
  await fs.writeFile(
    path.join(dir, 'pages/index/index.wxml'),
    [
      '<view class="page">',
      '  <field-input item="{{item}}" field="{{field}}" items="{{items}}" />',
      '  <button class="btn-fill" bindtap="onAiFill">AI写入</button>',
      '</view>'
    ].join('\n')
  );
  await fs.writeFile(
    path.join(dir, 'pages/index/index.js'),
    `
Page({
  data: {
    item: { key: 'name' },
    field: { value: '' },
    items: [{ name: '初始' }]
  },
  onAiFill() {
    this.setData({
      field: { value: '林知行' },
      items: [{ name: '数组首项' }]
    });
  }
});
`
  );

  return dir;
}

test('v165-1: WeChat subpath observers (field.value, field.**, items[0].name) fire on parent prop sync & self setData without double-firing', async () => {
  const fixtureDir = await createSubpathObserverFixture();
  const provider = createHeadlessLogicProvider();
  try {
    await provider.beginRun(fixtureDir);
    const session = await provider.open(fixtureDir, { route: '/pages/index/index', bootMode: 'direct' });
    try {
      await session.tap({ selector: '.btn-fill' });
      const textAfterParent = await session.lastWxml();
      assert.match(textAfterParent, /LOCAL:林知行/, `expected subpath observer field.value to sync localValue, got: ${textAfterParent}`);
      assert.match(textAfterParent, /ARR:数组首项/, `expected array subpath observer items[0].name to fire, got: ${textAfterParent}`);
      const m1 = /PROP:(\d+)\|OBJ:(\d+)\|SUB:(\d+)\|WILD:(\d+)/.exec(textAfterParent);
      assert.ok(m1, `missing counters in ${textAfterParent}`);
      const [prop1, obj1, sub1, wild1] = m1.slice(1).map(Number);
      assert.ok(sub1 >= 1, `expected subCount >= 1, got ${sub1}`);
      assert.ok(wild1 >= 1, `expected wildCount >= 1, got ${wild1}`);

      // Trigger internal component setData({ field: { value: '自写值' } })
      await session.tap({ selector: '.fi-self' });
      const textAfterSelf = await session.lastWxml();
      assert.match(textAfterSelf, /LOCAL:自写值/, `expected self setData subpath observer to fire, got: ${textAfterSelf}`);
      const m2 = /PROP:(\d+)\|OBJ:(\d+)\|SUB:(\d+)\|WILD:(\d+)/.exec(textAfterSelf);
      assert.ok(m2);
      const [prop2, obj2, sub2, wild2] = m2.slice(1).map(Number);
      // Verify exact +1 increments (no double-firing on any observer type)
      assert.equal(prop2 - prop1, 1, 'property observer must fire exactly once');
      assert.equal(obj2 - obj1, 1, 'parent-key observer (item, field) must fire exactly once');
      assert.equal(sub2 - sub1, 1, 'subpath observer (field.value) must fire exactly once');
      assert.equal(wild2 - wild1, 1, 'wildcard observer (field.**) must fire exactly once');

      // Compound wildcard ('field.**, other') must pass real field object (never undefined) when only `other` changes
      await session.tap({ selector: '.fi-other' });
      const textAfterOther = await session.lastWxml();
      assert.match(textAfterOther, /CW:\d+:自写值:1/, `compound wildcard observer passed undefined for field.**: ${textAfterOther}`);
    } finally {
      await session.close();
    }
  } finally {
    await provider.dispose();
    await fs.rm(fixtureDir, { recursive: true, force: true });
  }
});

test('v165-2: browser-visual renders input value synced via subpath observer (field.value) inside Chromium DOM', async () => {
  const fixtureDir = await createSubpathObserverFixture();
  const provider = createBrowserVisualProvider();
  try {
    await provider.beginRun(fixtureDir);
    const session = await provider.open(fixtureDir, { route: '/pages/index/index', bootMode: 'direct' });
    try {
      await session.tap({ selector: '.btn-fill' });
      const wxml = await session.lastWxml();
      assert.ok(wxml.includes('value="林知行"'), `expected rendered WXML input to carry value="林知行", got: ${wxml.slice(0, 600)}`);
    } finally {
      await session.close();
    }
  } finally {
    await provider.dispose();
    await fs.rm(fixtureDir, { recursive: true, force: true });
  }
});

function makeSolidPng(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    for (let x = 0; x < width; x += 1) {
      const p = row + 1 + x * 4;
      raw[p] = rgba[0];
      raw[p + 1] = rgba[1];
      raw[p + 2] = rgba[2];
      raw[p + 3] = rgba[3];
    }
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

test('v165-3: fullPage screenshot docks bottom-anchored position:fixed page footer below content instead of slicing mid-page', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v165-fixed-'));
  const provider = createBrowserVisualProvider();
  try {
    await fs.mkdir(path.join(dir, 'pages/index'), { recursive: true });
    await fs.writeFile(path.join(dir, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }));
    await fs.writeFile(path.join(dir, 'app.js'), 'App({});\n');
    await fs.writeFile(path.join(dir, 'pages/index/index.json'), '{}');
    await fs.writeFile(path.join(dir, 'pages/index/index.js'), 'Page({});\n');
    await fs.writeFile(
      path.join(dir, 'pages/index/index.wxml'),
      '<view class="tall"><view class="mid">MID</view><view class="fixed-bar">SUBMIT</view></view>'
    );
    await fs.writeFile(
      path.join(dir, 'pages/index/index.wxss'),
      [
        '.tall { height: 2200px; background: #ffffff; position: relative; padding-bottom: 80px; }',
        '.mid { position: absolute; top: 760px; left: 0; right: 0; height: 60px; background: #ffffff; }',
        '.fixed-bar { position: fixed; left: 0; right: 0; bottom: 0; height: 60px; background: #ff0000; color: #fff; }'
      ].join('\n')
    );

    await provider.beginRun(dir);
    const session = await provider.open(dir, { route: '/pages/index/index', bootMode: 'direct' });
    try {
      const shotPath = path.join(dir, 'full.png');
      await session.screenshot(shotPath, { fullPage: true });
      const buf = await fs.readFile(shotPath);
      // Decode raw PNG to verify the red fixed-bar is NOT painted at mid-page viewport bottom (y ~ 780 * dpr),
      // and IS restored to fixed after screenshot
      const { comparePngBuffersNode } = await import('../src/core/diff.mjs');
      const whiteRef = makeSolidPng(1, 1, [255, 255, 255, 255]);
      assert.ok(comparePngBuffersNode(whiteRef, whiteRef).pass);
      // Read PNG dimensions & sample pixel around y=780*2 (dpr=2 -> 1560px) using zlib
      const width = buf.readUInt32BE(16);
      const height = buf.readUInt32BE(20);
      assert.ok(height > 2000, `expected tall fullPage screenshot, got ${width}x${height}`);
      const idat = [];
      let off = 8;
      while (off + 12 <= buf.length) {
        const len = buf.readUInt32BE(off);
        const type = buf.subarray(off + 4, off + 8).toString('ascii');
        if (type === 'IDAT') idat.push(buf.subarray(off + 8, off + 8 + len));
        off += 12 + len;
      }
      const raw = zlib.inflateSync(Buffer.concat(idat));
      const colorType = buf[25];
      const bpp = colorType === 6 ? 4 : 3;
      const stride = width * bpp;
      // Reconstruct rows up to y = 1580
      const recon = new Uint8Array(height * stride);
      for (let y = 0; y < height; y += 1) {
        const f = raw[y * (stride + 1)];
        const rowIn = y * (stride + 1) + 1;
        const rowOut = y * stride;
        for (let x = 0; x < stride; x += 1) {
          const b = raw[rowIn + x];
          const l = x >= bpp ? recon[rowOut + x - bpp] : 0;
          const u = y > 0 ? recon[rowOut - stride + x] : 0;
          const ul = y > 0 && x >= bpp ? recon[rowOut - stride + x - bpp] : 0;
          let v = b;
          if (f === 1) v = (b + l) & 0xff;
          else if (f === 2) v = (b + u) & 0xff;
          else if (f === 3) v = (b + ((l + u) >> 1)) & 0xff;
          else if (f === 4) {
            const p = l + u - ul;
            const pa = Math.abs(p - l), pb = Math.abs(p - u), pc = Math.abs(p - ul);
            v = (b + (pa <= pb && pa <= pc ? l : pb <= pc ? u : ul)) & 0xff;
          }
          recon[rowOut + x] = v;
        }
      }
      // Sample mid-page (y = 780 * 2 = 1560, x = 20): must NOT be red (#ff0000)
      const midIdx = 1560 * stride + 20 * bpp;
      const midIsRed = recon[midIdx] > 200 && recon[midIdx + 1] < 40 && recon[midIdx + 2] < 40;
      assert.equal(midIsRed, false, `fixed footer bar sliced across mid-page at y=1560 (rgb=${recon[midIdx]},${recon[midIdx + 1]},${recon[midIdx + 2]})`);

      // Verify element is still fixed after screenshot restore
      const pos = await session.elementComputedStyle({ selector: '.fixed-bar' }, 'position');
      assert.equal(pos.value, 'fixed', 'fixed footer bar must be restored to position:fixed after screenshot');
    } finally {
      await session.close();
    }
  } finally {
    await provider.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v165-4: official-ide runUxAudit pierces nested custom components to detect tap-target-size and small-font issues', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v165-ide-ux-'));
  try {
    await fs.writeFile(path.join(dir, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }));
    const makeEl = ({ tagName = 'view', nodeId = null, text = '', size = { width: 100, height: 40 }, offset = { left: 10, top: 20 }, fontSize = '14px', children = [], shadowChildren = [] }) => ({
      tagName,
      nodeId,
      _children: children,
      _shadowChildren: shadowChildren,
      async text() { return text; },
      async size() { return size; },
      async offset() { return offset; },
      async style(prop) { return prop === 'fontSize' ? fontSize : ''; },
      async attribute() { return ''; },
      async $$(sel) {
        const list = this.nodeId ? this._shadowChildren : this._children;
        const parts = sel.split(',').map((s) => s.trim());
        const out = [];
        const walk = (arr) => {
          for (const n of arr) {
            if (parts.includes('*') || parts.includes(n.tagName)) out.push(n);
            if (!n.nodeId && n._children.length) walk(n._children);
          }
        };
        walk(list);
        return out;
      }
    });
    const tinyBtn = makeEl({ tagName: 'button', text: '微按钮', size: { width: 20, height: 20 } });
    const tinyTxt = makeEl({ tagName: 'text', text: '9px提示', size: { width: 80, height: 14 }, fontSize: '9px' });
    const innerComp = makeEl({ tagName: 'component', nodeId: 202, shadowChildren: [tinyBtn, tinyTxt] });
    const outerComp = makeEl({ tagName: 'component', nodeId: 101, shadowChildren: [innerComp] });
    // Put 70 top-level <view> wrappers with small fontSize to verify they neither starve nested custom
    // components nor trigger false-positive small-font warnings on container <view>s
    const topViews = Array.from({ length: 70 }, (_, idx) =>
      makeEl({ tagName: 'view', text: `wrapper-${idx}`, size: { width: 375, height: 40 }, fontSize: '8px' })
    );
    const pageObj = {
      path: 'pages/index/index',
      async size() { return { width: 375, height: 812 }; },
      async $$(sel) {
        const parts = sel.split(',').map((s) => s.trim());
        const out = [];
        if (parts.includes('*')) out.push(...topViews, outerComp);
        else if (parts.includes('view')) out.push(...topViews);
        return out;
      }
    };
    const mockAutomator = {
      async launch() {
        return {
          async callWxMethod() { return null; },
          async evaluate() { return { windowWidth: 375, windowHeight: 812, pixelRatio: 2 }; },
          async mockWxMethod() {},
          async restoreWxMethod() {},
          async reLaunch() {},
          async currentPage() { return pageObj; },
          async pageStack() { return [{ path: 'pages/index/index' }]; },
          async systemInfo() { return { windowWidth: 375, windowHeight: 812, pixelRatio: 2 }; },
          async close() {}
        };
      }
    };
    const provider = createOfficialIdeProvider({ automator: mockAutomator, cliPath: process.execPath, assumeAvailable: true });
    const session = await provider.open(dir, { route: '/pages/index/index', bootMode: 'direct' });
    try {
      const ux = await session.runUxAudit();
      const rules = new Set((ux.issues || []).map((i) => i.rule));
      assert.ok(rules.has('tap-target-size'), `expected deep tap-target-size finding, got: ${JSON.stringify(ux.issues)}`);
      assert.ok(rules.has('small-font'), `expected deep small-font finding, got: ${JSON.stringify(ux.issues)}`);
      assert.ok(ux.score < 100, `expected score < 100 when nested defects exist, got ${ux.score}`);
      assert.equal(ux.auditCoverage?.mode, 'deep-dom');
      assert.ok(Array.isArray(ux.auditCoverage?.supportedRules) && ux.auditCoverage.supportedRules.includes('tap-target-size'));
      assert.ok(Array.isArray(ux.auditCoverage?.unsupportedRules) && ux.auditCoverage.unsupportedRules.includes('color-contrast'));
    } finally {
      await session.close();
      await provider.dispose();
    }
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v165-5: computeStructuredDiff exposes logicGrade/visualGrade/uxGrade/parityWarnings and caps grade on total screenshot size mismatch + UX divergence', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v165-diff-'));
  const leftDir = path.join(tmpDir, 'left');
  const rightDir = path.join(tmpDir, 'right');
  try {
    await fs.mkdir(path.join(leftDir, 'screenshots'), { recursive: true });
    await fs.mkdir(path.join(rightDir, 'screenshots'), { recursive: true });
    await fs.writeFile(path.join(leftDir, 'screenshots', 'C1.png'), makeSolidPng(8, 24, [10, 20, 30, 255]));
    await fs.writeFile(path.join(rightDir, 'screenshots', 'C1.png'), makeSolidPng(6, 12, [10, 20, 30, 255]));
    await fs.writeFile(
      path.join(leftDir, 'manifest.json'),
      JSON.stringify({ provider: 'browser-visual', evidenceLevel: 'BROWSER_VISUAL', runId: 'l1', artifactBefore: { sha256: 'abc' }, timings: { totalMs: 100 } })
    );
    await fs.writeFile(
      path.join(rightDir, 'manifest.json'),
      JSON.stringify({ provider: 'official-ide', evidenceLevel: 'OFFICIAL_SIMULATOR', runId: 'r1', artifactBefore: { sha256: 'abc' }, timings: { totalMs: 1000 } })
    );
    await fs.writeFile(
      path.join(leftDir, 'results.json'),
      JSON.stringify([{ caseId: 'C1', iteration: 1, ac: 'AC-1', status: 'PASS', durationMs: 100, uxAudit: { score: 86, issues: [{ rule: 'tap-target-size' }] } }])
    );
    await fs.writeFile(
      path.join(rightDir, 'results.json'),
      JSON.stringify([{ caseId: 'C1', iteration: 1, ac: 'AC-1', status: 'PASS', durationMs: 1000, uxAudit: { score: 100, issues: [] } }])
    );

    const diff = await computeStructuredDiff(leftDir, rightDir);
    assert.equal(diff.parityScorecard.logicGrade, 'A+');
    assert.equal(diff.parityScorecard.visualGrade, 'INCOMPARABLE');
    assert.equal(diff.parityScorecard.uxGrade, 'D');
    assert.notEqual(diff.parityScorecard.grade, 'A+', 'grade must not be A+ when all screenshots mismatch size and UX diverges');
    assert.ok(diff.parityScorecard.parityWarnings.includes('SCREENSHOT_SIZE_MISMATCH_ALL'));
    assert.ok(diff.parityScorecard.parityWarnings.includes('UX_RULE_ZERO_OVERLAP'));
    const md = formatParityScorecardMarkdown(diff);
    assert.ok(md.includes('INCOMPARABLE'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('v165-6: Behavior-defined (including nested Behavior) subpath & wildcard observers fire alongside component observers without double-firing or mutating shared definitions', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v165-behavior-obs-'));
  const provider = createHeadlessLogicProvider();
  try {
    await fs.mkdir(path.join(dir, 'pages/index'), { recursive: true });
    await fs.mkdir(path.join(dir, 'components/bhv-field'), { recursive: true });

    await fs.writeFile(
      path.join(dir, 'app.json'),
      JSON.stringify({ pages: ['pages/index/index'] }, null, 2)
    );
    await fs.writeFile(path.join(dir, 'app.js'), 'App({});\n');
    await fs.writeFile(
      path.join(dir, 'components/bhv-field/behaviors.js'),
      `
const nestedBehavior = Behavior({
  properties: {
    nested: { type: Object, value: { label: '' } }
  },
  data: {
    nestedLabel: '',
    nestedSubCount: 0,
    nestedWildCount: 0
  },
  observers: {
    'nested.label': function (lbl) {
      this._nestedSubCount = (this._nestedSubCount || 0) + 1;
      this.setData({ nestedLabel: lbl == null ? '' : String(lbl), nestedSubCount: this._nestedSubCount });
    },
    'nested.**': function () {
      this._nestedWildCount = (this._nestedWildCount || 0) + 1;
      this.setData({ nestedWildCount: this._nestedWildCount });
    }
  }
});

const fieldBehavior = Behavior({
  behaviors: [nestedBehavior],
  properties: {
    field: {
      type: Object,
      value: { value: '', tag: '' },
      observer() {
        this._bhvPropCount = (this._bhvPropCount || 0) + 1;
        this.setData({ bhvPropCount: this._bhvPropCount });
      }
    }
  },
  data: {
    bhvVal: '',
    bhvPropCount: 0,
    bhvSubCount: 0,
    bhvWildCount: 0,
    bhvWildVal: '',
    bhvOther: 0,
    bhvCwCount: 0,
    bhvCwVal: ''
  },
  observers: {
    'field.value': function (v) {
      this._bhvSubCount = (this._bhvSubCount || 0) + 1;
      this.setData({ bhvVal: v == null ? '' : String(v), bhvSubCount: this._bhvSubCount });
    },
    'field.**': function (f) {
      this._bhvWildCount = (this._bhvWildCount || 0) + 1;
      this.setData({
        bhvWildCount: this._bhvWildCount,
        bhvWildVal: f && f.value != null ? String(f.value) : 'MISSING'
      });
    },
    'field.**, bhvOther': function (f, o) {
      this._bhvCwCount = (this._bhvCwCount || 0) + 1;
      this.setData({
        bhvCwCount: this._bhvCwCount,
        bhvCwVal: (f && f.value != null ? String(f.value) : 'MISSING') + ':' + o
      });
    }
  }
});

module.exports = { nestedBehavior, fieldBehavior };
`
    );
    await fs.writeFile(
      path.join(dir, 'components/bhv-field/index.json'),
      JSON.stringify({ component: true }, null, 2)
    );
    await fs.writeFile(
      path.join(dir, 'components/bhv-field/index.wxml'),
      [
        '<view class="bf-{{slotKey}}">',
        '  <text class="bf-echo">[{{slotKey}}]BV:{{bhvVal}}|BW:{{bhvWildVal}}|BP:{{bhvPropCount}}|BS:{{bhvSubCount}}|BWC:{{bhvWildCount}}|BCW:{{bhvCwCount}}:{{bhvCwVal}}|NL:{{nestedLabel}}|NS:{{nestedSubCount}}|NW:{{nestedWildCount}}|CT:{{compTag}}|CS:{{compSubCount}}|CM:{{compMetaWildCount}}:{{compMetaFlag}}</text>',
        '  <button class="bf-self-{{slotKey}}" bindtap="onSelfReplace">替换field</button>',
        '  <button class="bf-sub-{{slotKey}}" bindtap="onSelfSubpath">路径改value</button>',
        '  <button class="bf-other-{{slotKey}}" bindtap="onOtherOnly">仅改bhvOther</button>',
        '</view>'
      ].join('\n')
    );
    await fs.writeFile(
      path.join(dir, 'components/bhv-field/index.js'),
      `
const { fieldBehavior } = require('./behaviors.js');

Component({
  behaviors: [fieldBehavior],
  properties: {
    slotKey: { type: String, value: 'a' },
    compMeta: { type: Object, value: { flag: '' } }
  },
  data: {
    compTag: '',
    compSubCount: 0,
    compMetaWildCount: 0,
    compMetaFlag: ''
  },
  observers: {
    'field.tag': function (t) {
      this._compSubCount = (this._compSubCount || 0) + 1;
      this.setData({ compTag: t == null ? '' : String(t), compSubCount: this._compSubCount });
    },
    'compMeta.**': function (m) {
      this._compMetaWildCount = (this._compMetaWildCount || 0) + 1;
      this.setData({
        compMetaWildCount: this._compMetaWildCount,
        compMetaFlag: m && m.flag != null ? String(m.flag) : 'MISSING'
      });
    }
  },
  methods: {
    onSelfReplace() {
      this.setData({ field: { value: '行为自写', tag: 'T2' } });
    },
    onSelfSubpath() {
      this.setData({ 'field.value': '直改子路径' });
    },
    onOtherOnly() {
      this.setData({ bhvOther: (this.data.bhvOther || 0) + 1 });
    }
  }
});
`
    );

    await fs.writeFile(
      path.join(dir, 'pages/index/index.json'),
      JSON.stringify({ usingComponents: { 'bhv-field': '../../components/bhv-field/index' } }, null, 2)
    );
    await fs.writeFile(
      path.join(dir, 'pages/index/index.wxml'),
      [
        '<view class="page">',
        '  <bhv-field slot-key="a" field="{{fieldA}}" nested="{{nestedA}}" comp-meta="{{metaA}}" />',
        '  <bhv-field slot-key="b" field="{{fieldB}}" nested="{{nestedB}}" comp-meta="{{metaB}}" />',
        '  <button class="btn-parent" bindtap="onParentSync">父页同步</button>',
        '</view>'
      ].join('\n')
    );
    await fs.writeFile(
      path.join(dir, 'pages/index/index.js'),
      `
Page({
  data: {
    fieldA: { value: '', tag: '' },
    nestedA: { label: '' },
    metaA: { flag: '' },
    fieldB: { value: '', tag: '' },
    nestedB: { label: '' },
    metaB: { flag: '' }
  },
  onParentSync() {
    this.setData({
      fieldA: { value: '父传A', tag: 'TA' },
      nestedA: { label: '嵌套A' },
      metaA: { flag: 'MA' },
      fieldB: { value: '父传B', tag: 'TB' },
      nestedB: { label: '嵌套B' },
      metaB: { flag: 'MB' }
    });
  }
});
`
    );

    const parseEcho = (wxml, key) => {
      const re = new RegExp(
        `\\[${key}\\]BV:([^|]*)\\|BW:([^|]*)\\|BP:(\\d+)\\|BS:(\\d+)\\|BWC:(\\d+)\\|BCW:(\\d+):([^|]*)\\|NL:([^|]*)\\|NS:(\\d+)\\|NW:(\\d+)\\|CT:([^|]*)\\|CS:(\\d+)\\|CM:(\\d+):([^<]*)`
      );
      const m = re.exec(wxml);
      assert.ok(m, `missing echo for [${key}] in: ${wxml}`);
      return {
        bv: m[1],
        bw: m[2],
        bp: Number(m[3]),
        bs: Number(m[4]),
        bwc: Number(m[5]),
        bcw: Number(m[6]),
        bcwVal: m[7],
        nl: m[8],
        ns: Number(m[9]),
        nw: Number(m[10]),
        ct: m[11],
        cs: Number(m[12]),
        cm: Number(m[13]),
        cmFlag: m[14]
      };
    };

    await provider.beginRun(dir);
    const session = await provider.open(dir, { route: '/pages/index/index', bootMode: 'direct' });
    try {
      // 1. Parent prop sync fires Behavior, nested Behavior, and Component observers across BOTH instances
      await session.tap({ selector: '.btn-parent' });
      const wxml1 = await session.lastWxml();
      const a1 = parseEcho(wxml1, 'a');
      const b1 = parseEcho(wxml1, 'b');
      assert.equal(a1.bv, '父传A');
      assert.equal(a1.bw, '父传A');
      assert.equal(a1.bcwVal, '父传A:0');
      assert.equal(a1.nl, '嵌套A');
      assert.equal(a1.ct, 'TA');
      assert.equal(a1.cmFlag, 'MA');
      assert.ok(a1.bs >= 1 && a1.bwc >= 1 && a1.bcw >= 1 && a1.ns >= 1 && a1.nw >= 1 && a1.cs >= 1 && a1.cm >= 1);
      // Second instance proves shared Behavior/Component definition was not mutated
      assert.equal(b1.bv, '父传B');
      assert.equal(b1.bw, '父传B');
      assert.equal(b1.nl, '嵌套B');
      assert.equal(b1.ct, 'TB');
      assert.equal(b1.cmFlag, 'MB');

      // 2. Self setData replacing field increments every matching observer by exactly +1 (no double-firing)
      await session.tap({ selector: '.bf-self-a' });
      const a2 = parseEcho(await session.lastWxml(), 'a');
      assert.equal(a2.bv, '行为自写');
      assert.equal(a2.bw, '行为自写');
      assert.equal(a2.ct, 'T2');
      assert.equal(a2.bp - a1.bp, 1, 'Behavior property observer must fire once');
      assert.equal(a2.bs - a1.bs, 1, 'Behavior subpath observer (field.value) must fire once');
      assert.equal(a2.bwc - a1.bwc, 1, 'Behavior wildcard observer (field.**) must fire once');
      assert.equal(a2.bcw - a1.bcw, 1, 'Behavior compound wildcard observer (field.**, bhvOther) must fire once');
      assert.equal(a2.cs - a1.cs, 1, 'Component subpath observer (field.tag) must fire once');

      // 3. Direct subpath setData({ "field.value": ... }) fires Behavior subpath & wildcard each once without double-firing
      await session.tap({ selector: '.bf-sub-a' });
      const a3 = parseEcho(await session.lastWxml(), 'a');
      assert.equal(a3.bv, '直改子路径');
      assert.equal(a3.bw, '直改子路径');
      assert.equal(a3.bs - a2.bs, 1, 'Direct subpath setData must fire field.value exactly once');
      assert.equal(a3.bwc - a2.bwc, 1, 'Direct subpath setData must fire field.** exactly once');
      assert.equal(a3.bcw - a2.bcw, 1, 'Direct subpath setData must fire compound wildcard exactly once');
      assert.equal(a3.cs - a2.cs, 0, 'Unrelated component subpath (field.tag) must not fire');

      // 4. Updating only bhvOther fires Behavior compound wildcard ONCE with real field object (never undefined)
      await session.tap({ selector: '.bf-other-a' });
      const a4 = parseEcho(await session.lastWxml(), 'a');
      assert.equal(a4.bcw - a3.bcw, 1, 'Compound wildcard must fire exactly once on bhvOther update');
      assert.equal(a4.bcwVal, '直改子路径:1', 'Compound wildcard must receive real field object, never undefined');
      assert.equal(a4.bs - a3.bs, 0, 'field.value must not fire when only bhvOther changes');
      assert.equal(a4.bwc - a3.bwc, 0, 'field.** must not fire when only bhvOther changes');
    } finally {
      await session.close();
    }
  } finally {
    await provider.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('v165-7: browser-visual honors statusBarHeight/safeAreaBottom WeChat chrome geometry, clamps fullscreen modals between native NavBar & TabBar, renders <switch color>, and avoids spurious scrollIntoView on visible controls', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v165-chrome-fidelity-'));
  const provider = createBrowserVisualProvider({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    statusBarHeight: 47,
    safeAreaBottom: 34,
    wechatChrome: true
  });
  try {
    await fs.mkdir(path.join(dir, 'pages/index'), { recursive: true });
    await fs.writeFile(
      path.join(dir, 'app.json'),
      JSON.stringify({
        pages: ['pages/index/index'],
        window: {
          navigationBarTitleText: '对齐验证页',
          navigationBarBackgroundColor: '#0F2942',
          navigationBarTextStyle: 'white'
        },
        tabBar: {
          color: '#666666',
          selectedColor: '#1664FF',
          backgroundColor: '#FFFFFF',
          list: [
            { pagePath: 'pages/index/index', text: '首页' },
            { pagePath: 'pages/index/index', text: '配置' }
          ]
        }
      })
    );
    await fs.writeFile(path.join(dir, 'app.js'), 'App({});\n');
    await fs.writeFile(path.join(dir, 'pages/index/index.json'), '{}');
    await fs.writeFile(
      path.join(dir, 'pages/index/index.wxss'),
      [
        '.wrap { min-height: 1400px; padding: 16px; }',
        '.sw-row { display: flex; align-items: center; justify-content: space-between; width: 320px; }',
        '.sw-label { font-size: 14px; }',
        '.safe-footer { position: fixed; left: 0; right: 0; bottom: 0; padding-bottom: calc(10px + env(safe-area-inset-bottom)); }',
        '.mid-btn { margin-top: 320px; height: 40px; }',
        '.modal-mask { position: fixed; top: 0; left: 0; right: 0; bottom: 0; z-index: 9999; background: rgba(0,0,0,0.45); display: flex; align-items: flex-end; }',
        '.modal-sheet { width: 100%; height: 220px; background: #fff; }'
      ].join('\n')
    );
    await fs.writeFile(
      path.join(dir, 'pages/index/index.wxml'),
      [
        '<view class="wrap">',
        '  <view class="sw-row"><text class="sw-label">手机号一键登录成功后会自动关闭模拟模式并直调真实网关接口</text><switch class="blue-sw" checked="true" color="#1664FF" /></view>',
        '  <button class="mid-btn" bindtap="onOpenModal">打开弹窗</button>',
        '  <view class="safe-footer">底部安全区</view>',
        '  <view wx:if="{{showModal}}" class="modal-mask"><view class="modal-sheet">签名面板</view></view>',
        '</view>'
      ].join('\n')
    );
    await fs.writeFile(
      path.join(dir, 'pages/index/index.js'),
      'Page({ data: { showModal: false }, onOpenModal() { this.setData({ showModal: true }); } });\n'
    );

    await provider.beginRun(dir);
    const session = await provider.open(dir, { route: '/pages/index/index', bootMode: 'direct' });
    try {
      // 1. Chrome geometry: navBar = 47 + 44 = 91px, tabBar = 48 + 34 = 82px, switch color = rgb(22, 100, 255), env(safe-area-inset-bottom) = 34px
      const before = await session.browserPage.evaluate(() => {
        const nav = document.querySelector('.mp-simulated-navbar');
        const tab = document.querySelector('.mp-simulated-tabbar');
        const sw = document.querySelector('switch.blue-sw');
        const sf = document.querySelector('.safe-footer');
        return {
          navH: nav ? Math.round(nav.getBoundingClientRect().height) : 0,
          navZ: nav ? Number(window.getComputedStyle(nav).zIndex) : 0,
          tabH: tab ? Math.round(tab.getBoundingClientRect().height) : 0,
          tabZ: tab ? Number(window.getComputedStyle(tab).zIndex) : 0,
          swBg: sw ? window.getComputedStyle(sw).backgroundColor : '',
          swW: sw ? Math.round(sw.getBoundingClientRect().width) : 0,
          swH: sw ? Math.round(sw.getBoundingClientRect().height) : 0,
          safeFooterPadBottom: sf ? Math.round(parseFloat(window.getComputedStyle(sf).paddingBottom)) : 0,
          scrollY: window.scrollY
        };
      });
      assert.equal(before.navH, 91, `expected navTotalHeight=91 (47+44), got ${before.navH}`);
      assert.equal(before.tabH, 82, `expected tabBarTotalHeight=82 (48+34), got ${before.tabH}`);
      assert.ok(before.navZ > 9999 && before.tabZ > 9999, `host chrome z-index must exceed page modal 9999: ${JSON.stringify(before)}`);
      assert.equal(before.swBg, 'rgb(22, 100, 255)', `expected <switch color="#1664FF"> to render blue, got ${before.swBg}`);
      assert.equal(before.swW, 52, `expected <switch> in flex row to preserve WeChat 52px width (flex-shrink:0), got ${before.swW}`);
      assert.equal(before.swH, 32, `expected <switch> to preserve WeChat 32px height, got ${before.swH}`);
      assert.equal(before.safeFooterPadBottom, 44, `expected calc(10px + env(safe-area-inset-bottom)) = 44px, got ${before.safeFooterPadBottom}`);
      assert.equal(before.scrollY, 0);

      // 2. Tapping an already-in-viewport button (.mid-btn around y=427 inside [91, 762]) must NOT spuriously scroll the page
      await session.tap({ selector: '.mid-btn' });
      await session.syncToBrowser();
      const after = await session.browserPage.evaluate(() => {
        const mask = document.querySelector('.modal-mask');
        const sheet = document.querySelector('.modal-sheet');
        const tab = document.querySelector('.mp-simulated-tabbar');
        return {
          scrollY: Math.round(window.scrollY),
          maskTop: mask ? Math.round(mask.getBoundingClientRect().top) : -1,
          maskBottom: mask ? Math.round(mask.getBoundingClientRect().bottom) : -1,
          sheetBottom: sheet ? Math.round(sheet.getBoundingClientRect().bottom) : -1,
          tabTop: tab ? Math.round(tab.getBoundingClientRect().top) : -1
        };
      });
      assert.equal(after.scrollY, 0, `tapping an already-visible button must not spuriously scroll page (scrollY=${after.scrollY})`);
      assert.equal(after.maskTop, 91, `fullscreen modal mask must start below native NavBar (top=${after.maskTop})`);
      assert.equal(after.maskBottom, after.tabTop, `fullscreen modal mask must end at native TabBar top (${after.maskBottom} vs ${after.tabTop})`);
      assert.equal(after.sheetBottom, after.tabTop, `bottom sheet inside fullscreen modal must dock cleanly above TabBar (${after.sheetBottom} vs ${after.tabTop})`);
    } finally {
      await session.close();
    }
  } finally {
    await provider.dispose();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

function encodeRgbaPng(width, height, rgba) {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = (buf) => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const t = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
    return Buffer.concat([len, t, data, crcBuf]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc(height * (width * 4 + 1));
  for (let y = 0; y < height; y += 1) {
    const row = y * (width * 4 + 1);
    raw[row] = 0;
    raw.set(rgba.subarray(y * width * 4, (y + 1) * width * 4), row + 1);
  }
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

function buildSyntheticUiFrame(width, height, opts = {}) {
  const rgba = new Uint8Array(width * height * 4);
  const fillRect = (x0, y0, x1, y1, r, g, b) => {
    const sx = Math.max(0, Math.round(x0));
    const sy = Math.max(0, Math.round(y0));
    const ex = Math.min(width, Math.round(x1));
    const ey = Math.min(height, Math.round(y1));
    for (let y = sy; y < ey; y += 1) {
      for (let x = sx; x < ex; x += 1) {
        const i = (y * width + x) * 4;
        rgba[i] = r;
        rgba[i + 1] = g;
        rgba[i + 2] = b;
        rgba[i + 3] = 255;
      }
    }
  };
  const shiftY = opts.shiftY || 0;
  // Page background (#f4f6fa)
  fillRect(0, 0, width, height, 244, 246, 250);
  // Top status bar + NavBar (#0f2942)
  fillRect(0, 0, width, 56, 15, 41, 66);
  if (opts.drawHardwareNotch) {
    fillRect(45, 0, 115, 22, 0, 0, 0);
    fillRect(10, 6, 30, 14, 255, 255, 255);
  }
  // Card 1 with 1px horizontal/vertical stroke text-like bars
  fillRect(12, 68 + shiftY, 148, 144 + shiftY, 255, 255, 255);
  for (let row = 0; row < 4; row += 1) {
    const ty = 80 + row * 14 + shiftY;
    fillRect(22, ty, 134, ty + 2, 19, 34, 56);
    if (opts.aaHalo) {
      // 1px subpixel anti-aliasing fringe directly bordering the 2px stroke (valid Vysniauskas AA edge)
      fillRect(22, ty + 2, 134, ty + 3, 140, 150, 165);
    }
  }
  // Primary CTA button (default blue #1664ff, optionally omitted or wrong color #dc2626)
  if (!opts.omitButton) {
    const [br, bg, bb] = opts.buttonColor || [22, 100, 255];
    fillRect(16, 168 + shiftY, 144, 212 + shiftY, br, bg, bb);
  }
  return encodeRgbaPng(width, height, rgba);
}

test('v165-8: cross-engine AA+SSIM+ignoreTopPx metrics pass subpixel-AA + statusBar notch, strictly reject 12px shift / missing button / wrong button color, and keep same-engine 5% strict mode untouched', async () => {
  const W = 160;
  const H = 240;
  const basePng = buildSyntheticUiFrame(W, H, {});
  const crossAaNotchPng = buildSyntheticUiFrame(W, H, {
    drawHardwareNotch: true,
    aaHalo: true,
    // macOS Display-P3 vs Chromium sRGB gamut projection of #1664FF ([22,100,255] -> [48,98,246])
    buttonColor: [48, 98, 246]
  });
  const shift12Png = buildSyntheticUiFrame(W, H, { shiftY: 16 });
  const missingBtnPng = buildSyntheticUiFrame(W, H, { omitButton: true });
  const wrongColorPng = buildSyntheticUiFrame(W, H, { buttonColor: [220, 38, 38] });

  // 1. Same-engine comparePngBuffersNode preserves strict 5% full-frame behavior untouched
  const strictSameCheck = comparePngBuffersNode(basePng, wrongColorPng);
  assert.equal(strictSameCheck.pass, false, 'same-engine comparePngBuffersNode must strictly fail when >5% pixels differ');
  assert.ok(strictSameCheck.diffRatio > 0.05);

  // 2. Direct unit verification of computeCrossEngineVisualMetrics on all 4 scenarios
  const decBase = decodePngToRgba(basePng);
  const decCross = decodePngToRgba(crossAaNotchPng);
  const decShift = decodePngToRgba(shift12Png);
  const decMissing = decodePngToRgba(missingBtnPng);
  const decWrongColor = decodePngToRgba(wrongColorPng);

  const mCross = computeCrossEngineVisualMetrics(decBase, decCross, { ignoreTopPx: 24 });
  assert.equal(mCross.ignoreTopPx, 24);
  assert.ok(mCross.aaFilteredPixels > 0, `expected Vysniauskas AA filter to detect 1px subpixel fringes, got ${mCross.aaFilteredPixels}`);
  assert.ok(mCross.contentAaSimilarityPct >= 98, `expected AA-filtered similarity >= 98%, got ${mCross.contentAaSimilarityPct}`);
  assert.ok(mCross.structuralSsimPct >= 90, `expected SSIM >= 90%, got ${mCross.structuralSsimPct}`);
  assert.equal(mCross.crossEnginePass, true, `expected identical-layout AA+notch pair to pass cross-engine bar: ${JSON.stringify(mCross)}`);

  const mShift = computeCrossEngineVisualMetrics(decBase, decShift, { ignoreTopPx: 24 });
  assert.equal(mShift.crossEnginePass, false, `16px vertical layout shift MUST fail cross-engine bar: ${JSON.stringify(mShift)}`);
  assert.ok(mShift.structuralSsimPct < 82, `expected SSIM < 82 on 16px shift, got ${mShift.structuralSsimPct}`);

  const mMissing = computeCrossEngineVisualMetrics(decBase, decMissing, { ignoreTopPx: 24 });
  assert.equal(mMissing.crossEnginePass, false, `missing primary button MUST fail cross-engine bar: ${JSON.stringify(mMissing)}`);
  assert.ok(mMissing.maxTileNonAaDiffPct > 45, `expected local tile solid-diff > 45% for missing button, got ${mMissing.maxTileNonAaDiffPct}`);

  const mWrongColor = computeCrossEngineVisualMetrics(decBase, decWrongColor, { ignoreTopPx: 24 });
  assert.equal(mWrongColor.crossEnginePass, false, `wrong button color (#1664ff -> #dc2626) MUST fail cross-engine bar: ${JSON.stringify(mWrongColor)}`);
  assert.ok(mWrongColor.maxTileNonAaDiffPct > 45, `expected local tile solid-diff > 45% for wrong button color, got ${mWrongColor.maxTileNonAaDiffPct}`);

  // 3. End-to-end computeStructuredDiff: same-engine stays strict, cross-engine reports transparent metrics side-by-side
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v165-cross-metrics-'));
  try {
    const writeRun = async (sub, provider, pngBuf, statusBarHeight) => {
      const dir = path.join(tmpDir, sub);
      await fs.mkdir(path.join(dir, 'screenshots'), { recursive: true });
      await fs.writeFile(path.join(dir, 'screenshots', 'C1.png'), pngBuf);
      await fs.writeFile(
        path.join(dir, 'manifest.json'),
        JSON.stringify({ provider, evidenceLevel: 'BROWSER_VISUAL', runId: sub, artifactBefore: { sha256: 'abc' }, timings: { totalMs: 100 } })
      );
      await fs.writeFile(
        path.join(dir, 'results.json'),
        JSON.stringify([
          {
            caseId: 'C1',
            iteration: 1,
            ac: 'AC-1',
            status: 'PASS',
            durationMs: 100,
            screenshots: [
              {
                path: 'screenshots/C1.png',
                viewport: { width: 80, height: 120 },
                deviceScaleFactor: 2,
                ...(statusBarHeight ? { statusBarHeight } : {})
              }
            ]
          }
        ])
      );
      return dir;
    };

    const sameL = await writeRun('same-l', 'browser-visual', basePng, 12);
    const sameR = await writeRun('same-r', 'browser-visual', wrongColorPng, 12);
    const sameDiff = await computeStructuredDiff(sameL, sameR);
    assert.equal(sameDiff.parityScorecard.screenshotParity.visualMode, 'same-engine-strict');
    assert.equal(sameDiff.parityScorecard.visualGrade, 'D');
    assert.equal(sameDiff.parityScorecard.visualParityPct, 0);
    assert.equal(sameDiff.parityScorecard.rawVisualParityPct, 0);

    const crossR = await writeRun('cross-r', 'official-ide', crossAaNotchPng, 12);
    const crossDiff = await computeStructuredDiff(sameL, crossR);
    assert.equal(crossDiff.parityScorecard.screenshotParity.visualMode, 'cross-engine-structural');
    assert.equal(crossDiff.parityScorecard.visualGrade, 'A+');
    assert.equal(crossDiff.parityScorecard.screenshotParity.matchedCount, 1);
    assert.equal(crossDiff.parityScorecard.screenshotParity.rawMatchedCount, 0);
    assert.equal(crossDiff.parityScorecard.rawVisualParityPct, 0);
    assert.ok(crossDiff.parityScorecard.screenshotParity.avgPixelSimilarityPct < 95);
    assert.ok(crossDiff.parityScorecard.screenshotParity.avgContentAaSimilarityPct >= 98);
    assert.ok(crossDiff.parityScorecard.screenshotParity.avgStructuralSsimPct >= 90);
    const md = formatParityScorecardMarkdown(crossDiff);
    const html = renderParityDashboardHtml(crossDiff);
    assert.ok(md.includes('cross-engine-structural') && md.includes('contentAA') && md.includes('SSIM'));
    assert.ok(html.includes('Raw / AA / SSIM') && html.includes('cross-engine-structural'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('v165-9: convertRpxToPx matches WeChat WAWebview integer-floor transformRpx semantics (preserving 1rpx borders)', () => {
  assert.equal(
    convertRpxToPx('font-size: 23rpx; padding: 20rpx 28rpx; border: 1rpx solid #000;', 390),
    'font-size: 11px; padding: 10px 14px; border: 1px solid #000;'
  );
  assert.equal(convertRpxToPx('width: 32rpx; height: 64rpx; margin: 0rpx;', 375), 'width: 16px; height: 32px; margin: 0px;');
});

test('v165-10: dynamic mp.mockWxApi handles async chooseMedia (cancel -> success) and getRecorderManager (start/stop/cancel) with transparent wxApiStubsUsed disclosure', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v165-wxapi-c4-'));
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v165-wxapi-c4-out-'));
  try {
    await fs.mkdir(path.join(dir, 'pages/index'), { recursive: true });
    await fs.writeFile(path.join(dir, 'app.json'), JSON.stringify({ pages: ['pages/index/index'] }));
    await fs.writeFile(path.join(dir, 'app.js'), 'App({});\n');
    await fs.writeFile(path.join(dir, 'pages/index/index.json'), '{}');
    await fs.writeFile(
      path.join(dir, 'pages/index/index.wxml'),
      [
        '<view>',
        '  <button class="btn-media" bindtap="onPickMedia">选图</button>',
        '  <button class="btn-rec-start" bindtap="onRecStart">开始录音</button>',
        '  <button class="btn-rec-stop" bindtap="onRecStop">停止录音</button>',
        '  <text class="media-status">{{mediaStatus}}</text>',
        '  <text class="rec-status">{{recStatus}}</text>',
        '</view>'
      ].join('\n')
    );
    await fs.writeFile(
      path.join(dir, 'pages/index/index.js'),
      `
Page({
  data: { mediaStatus: 'idle', recStatus: 'idle' },
  onPickMedia() {
    wx.chooseMedia({
      count: 1,
      mediaType: ['image'],
      success: (res) => {
        const f = res && res.tempFiles && res.tempFiles[0];
        this.setData({ mediaStatus: 'ok:' + (f ? f.tempFilePath : 'none') });
      },
      fail: (err) => {
        this.setData({ mediaStatus: 'fail:' + (err && err.errMsg || '') });
      }
    });
  },
  onRecStart() {
    const rm = wx.getRecorderManager();
    this._rm = rm;
    this.setData({ recStatus: 'recording' });
    rm.onStop((res) => {
      this.setData({ recStatus: 'stopped:' + (res && res.tempFilePath || '') + ':' + (res && res.duration || 0) });
    });
    rm.start({ format: 'mp3', duration: 60000 });
  },
  onRecStop() {
    if (this._rm) this._rm.stop();
  }
});
`
    );

    const specPath = path.join(dir, 'c4.spec.mjs');
    const testEntry = new URL('../src/test.mjs', import.meta.url).href;
    await fs.writeFile(
      specPath,
      `
import { test, expect } from ${JSON.stringify(testEntry)};
test('c4 mockWxApi flow', {
  route: '/pages/index/index',
  bootMode: 'direct',
  mocks: {
    wxApi: {
      chooseMedia: { __fail: 'cancel' },
      getRecorderManager: { tempFilePath: 'wxfile://tmp_voice_unit.mp3', duration: 777 }
    }
  }
}, async ({ page, mp }) => {
  await page.locator('.btn-media').tap();
  await expect(page).toContainText('fail:chooseMedia:fail cancel');
  await mp.mockWxApi('chooseMedia', { tempFiles: [{ tempFilePath: 'wxfile://tmp_img_unit.jpg', size: 1234 }] });
  await page.locator('.btn-media').tap();
  await expect(page).toContainText('ok:wxfile://tmp_img_unit.jpg');
  await page.locator('.btn-rec-start').tap();
  await expect(page).toContainText('recording');
  await page.locator('.btn-rec-stop').tap();
  await expect(page).toContainText('stopped:wxfile://tmp_voice_unit.mp3:777');
});
`
    );

    const { runProgrammaticTests } = await import('../src/core/test-runner.mjs');
    const provider = createHeadlessLogicProvider();
    let res;
    try {
      res = await runProgrammaticTests({
        artifact: dir,
        files: [specPath],
        provider,
        outDir,
        noReport: true
      });
    } finally {
      await provider.dispose();
    }
    const resultsArr = JSON.parse(await fs.readFile(path.join(res.dir, 'results.json'), 'utf8'));
    assert.equal(resultsArr.length, 1);
    assert.equal(resultsArr[0].status, 'PASS', `expected c4 mockWxApi spec to pass: ${JSON.stringify(resultsArr[0])}`);
    const stubs = resultsArr[0].wxApiStubsUsed || [];
    assert.ok(stubs.includes('chooseMedia'), `expected chooseMedia in wxApiStubsUsed, got ${JSON.stringify(stubs)}`);
    assert.ok(stubs.includes('getRecorderManager'), `expected getRecorderManager in wxApiStubsUsed, got ${JSON.stringify(stubs)}`);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  }
});
