import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createOfficialIdeProvider } from '../src/providers/official-ide.mjs';
import { createHybridProvider } from '../src/providers/hybrid.mjs';
import { runProgrammaticTests } from '../src/core/test-runner.mjs';

/**
 * Minimal in-memory mock of WeChat miniprogram-automator Element / Page / MiniProgram
 * with multi-level custom-component shadow trees (`tagName: 'component', nodeId: N`).
 */
function makeMockEl({
  id = '',
  tagName = 'view',
  nodeId = null,
  classes = [],
  attrs = {},
  text = '',
  wxml = '',
  children = [],
  shadowChildren = [],
  onTap = null,
  onInput = null,
  onTrigger = null
}) {
  const el = {
    id,
    tagName,
    nodeId,
    classes,
    attrs,
    _text: text,
    _wxml: wxml,
    _children: children,
    _shadowChildren: shadowChildren,
    _tapped: 0,
    _inputs: [],
    _triggers: [],
    async text() {
      const own = typeof this._text === 'function' ? this._text() : this._text;
      if (own) return own;
      const parts = [];
      for (const ch of [...this._children, ...this._shadowChildren]) {
        const t = await ch.text();
        if (t) parts.push(t);
      }
      return parts.join('\n');
    },
    async wxml() {
      return typeof this._wxml === 'function' ? this._wxml() : this._wxml;
    },
    async attribute(name) {
      return this.attrs[name] ?? null;
    },
    async size() {
      return { width: 120, height: 40 };
    },
    async offset() {
      return { left: 10, top: 20 };
    },
    async style() {
      return '';
    },
    async tap() {
      this._tapped += 1;
      if (onTap) await onTap(this);
    },
    async input(val) {
      this._inputs.push(val);
      if (onInput) await onInput(val, this);
    },
    async trigger(ev, detail) {
      this._triggers.push({ event: ev, detail });
      if (onTrigger) await onTrigger(ev, detail, this);
    },
    async $(selector) {
      const all = await this.$$(selector);
      return all[0] || null;
    },
    async $$(selector) {
      const scope = this.nodeId ? this._shadowChildren : this._children;
      return queryScope(scope, selector);
    }
  };
  return el;
}

function matchesSingleSelector(el, sel) {
  const s = sel.trim();
  if (!s) return false;
  if (s === '*') return true;
  if (s.startsWith('#')) return el.id === s.slice(1);
  if (s.startsWith('.')) return el.classes.includes(s.slice(1));
  const attrMatch = /^\[([a-zA-Z0-9_-]+)="([^"]*)"\]$/.exec(s);
  if (attrMatch) return String(el.attrs[attrMatch[1]] ?? '') === attrMatch[2];
  return el.tagName === s;
}

function queryScope(nodes, selectorStr) {
  const parts = String(selectorStr)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const out = [];
  const walk = (list) => {
    for (const node of list) {
      if (parts.some((p) => matchesSingleSelector(node, p))) {
        out.push(node);
      }
      // Mirror real miniprogram-automator: stop at custom-component shadow boundary
      if (!node.nodeId && Array.isArray(node._children) && node._children.length > 0) {
        walk(node._children);
      }
    }
  };
  walk(nodes);
  return out;
}

function makeMockAutomator(state) {
  const launchCalls = [];
  const automator = {
    launchCalls,
    async launch(opts) {
      launchCalls.push(opts);
      const storage = new Map();
      const miniProgram = {
        async callWxMethod(name, ...args) {
          if (name === 'clearStorageSync') storage.clear();
          else if (name === 'setStorageSync') storage.set(args[0], args[1]);
          else if (name === 'getStorageInfoSync') return { keys: [...storage.keys()] };
          else if (name === 'getStorageSync') return storage.get(args[0]);
          return null;
        },
        async evaluate(fn, ...args) {
          return fn(...args);
        },
        async mockWxMethod() {},
        async restoreWxMethod() {},
        async reLaunch(route) {
          state.route = route;
        },
        async switchTab(route) {
          state.route = route;
        },
        async currentPage() {
          const roots = state.getRoots();
          return {
            path: String(state.route || '/pages/index/index').replace(/^\//, ''),
            async $(sel) {
              const all = await this.$$(sel);
              return all[0] || null;
            },
            async $$(sel) {
              if (sel === 'page') return [];
              return queryScope(roots, sel);
            },
            async data() {
              return state.pageData || {};
            },
            async size() {
              return { width: 375, height: 812 };
            }
          };
        },
        async pageStack() {
          return [{ path: String(state.route || '/pages/index/index').replace(/^\//, '') }];
        },
        async systemInfo() {
          return { windowWidth: 375, windowHeight: 812, pixelRatio: 2 };
        },
        async screenshot({ path: outPath }) {
          await fs.writeFile(outPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
        },
        async close() {}
      };
      return miniProgram;
    }
  };
  return automator;
}

test('v162-1: official-ide passes trustProject:true by default and respects explicit trustProject:false', async () => {
  const state = { route: '/pages/index/index', getRoots: () => [makeMockEl({ tagName: 'view', text: '首页' })] };
  const mockAuto = makeMockAutomator(state);

  const p1 = createOfficialIdeProvider({ automator: mockAuto, cliPath: process.execPath, assumeAvailable: true });
  const s1 = await p1.open(process.cwd(), { id: 'T1', route: '/pages/index/index' });
  await s1.close();
  await p1.dispose();
  assert.equal(mockAuto.launchCalls[0].trustProject, true);

  const mockAuto2 = makeMockAutomator(state);
  const p2 = createOfficialIdeProvider({
    automator: mockAuto2,
    cliPath: process.execPath,
    assumeAvailable: true,
    trustProject: false
  });
  const s2 = await p2.open(process.cwd(), { id: 'T2', route: '/pages/index/index' });
  await s2.close();
  await p2.dispose();
  assert.equal(mockAuto2.launchCalls[0].trustProject, false);

  const prevEnv = process.env.WECHAT_DEVTOOLS_TRUST_PROJECT;
  process.env.WECHAT_DEVTOOLS_TRUST_PROJECT = 'false';
  try {
    const mockAuto3 = makeMockAutomator(state);
    const p3 = createOfficialIdeProvider({ automator: mockAuto3, assumeAvailable: true });
    const s3 = await p3.open(process.cwd(), { id: 'T3', route: '/pages/index/index' });
    await s3.close();
    await p3.dispose();
    assert.equal(mockAuto3.launchCalls[0].trustProject, false);

    const mockAuto4 = makeMockAutomator(state);
    const p4 = createOfficialIdeProvider({ automator: mockAuto4, assumeAvailable: true, trustProject: true });
    const s4 = await p4.open(process.cwd(), { id: 'T4', route: '/pages/index/index' });
    await s4.close();
    await p4.dispose();
    assert.equal(mockAuto4.launchCalls[0].trustProject, true);
  } finally {
    if (prevEnv === undefined) delete process.env.WECHAT_DEVTOOLS_TRUST_PROJECT;
    else process.env.WECHAT_DEVTOOLS_TRUST_PROJECT = prevEnv;
  }
});

test('v162-2: official-ide pierces nested custom components for selector, placeholder, text, input auto-drill & avoids WXML attr false positives', async () => {
  let modalOpen = false;
  let typedVal = '';
  let blurredVal = '';

  const nativeInput = makeMockEl({
    tagName: 'input',
    attrs: { placeholder: '输入 18 位，如 11010519491231002X' },
    onInput(v) {
      typedVal = v;
    },
    onTrigger(ev, detail) {
      if (ev === 'blur') blurredVal = detail?.value ?? '';
    }
  });
  const tdInput = makeMockEl({
    id: 'td-idcard',
    tagName: 'component',
    nodeId: 40,
    shadowChildren: [makeMockEl({ tagName: 'view', children: [nativeInput] })]
  });
  const eqPiChip = makeMockEl({
    tagName: 'view',
    classes: ['fui-uni__chip'],
    text: '等额本息',
    onTap() {
      setTimeout(() => {
        modalOpen = true;
      }, 120);
    }
  });
  const addBtn = makeMockEl({
    tagName: 'view',
    classes: ['fui-list__add'],
    attrs: { 'data-key': 'add-first' },
    text: '+ 新增一项'
  });
  const addBtnSecond = makeMockEl({
    tagName: 'view',
    classes: ['fui-list__add'],
    attrs: { 'data-key': 'add-second' },
    text: '+ 新增二项'
  });
  const submitRoleBtn = makeMockEl({
    tagName: 'button',
    text: '提交申请'
  });
  const formItem = makeMockEl({
    tagName: 'component',
    nodeId: 30,
    shadowChildren: [tdInput, eqPiChip, addBtn, addBtnSecond, submitRoleBtn]
  });
  const formGroup = makeMockEl({
    tagName: 'component',
    nodeId: 20,
    shadowChildren: [formItem]
  });
  const formRender = makeMockEl({
    id: 'pp-form-render',
    tagName: 'component',
    nodeId: 10,
    // Raw WXML includes internal raw code attribute "equal_pi", while visible text only shows "等额本息"
    wxml: '<view data-code="equal_pi">等额本息</view>',
    shadowChildren: [formGroup]
  });
  const confirmModalBtn = makeMockEl({
    tagName: 'view',
    classes: ['modal-ok'],
    text: '确认签署'
  });

  const reviewBtn = makeMockEl({
    id: 'pp-btn-review',
    tagName: 'view',
    classes: ['pp-pill'],
    text: '审阅'
  });

  const state = {
    route: '/pages/pure-preview/index',
    getRoots() {
      const rootKids = [
        makeMockEl({ tagName: 'text', text: '通用全能力综合预览表' }),
        reviewBtn,
        formRender
      ];
      if (modalOpen) {
        rootKids.push(makeMockEl({ tagName: 'view', children: [confirmModalBtn] }));
      }
      return [
        makeMockEl({
          tagName: 'view',
          classes: ['pp-page'],
          wxml: '<view data-raw="equal_pi">通用全能力综合预览表</view>',
          children: rootKids
        })
      ];
    }
  };

  const mockAuto = makeMockAutomator(state);
  const provider = createOfficialIdeProvider({ automator: mockAuto, assumeAvailable: true });
  const session = await provider.open(process.cwd(), { id: 'T-DEEP', route: '/pages/pure-preview/index', initialSettleMs: 10 });
  try {
    // 1) Visible text matches inside nested custom components, WITHOUT false-matching raw WXML attribute "equal_pi"
    assert.equal(await session.hasText('通用全能力综合预览表'), true);
    assert.equal(await session.hasText('等额本息', { exact: false }), true);
    assert.equal(await session.hasText(/等额本息/g), true);
    assert.equal(await session.hasText(/等额本息/g), true);
    assert.equal(await session.hasText('equal_pi', { exact: false }), false);
    assert.equal(await session.waitText(/通用全能力/, 1000), true);

    // 1b) Direct & deep `{ id }` locator (generated by `page.locator('#id')`) and `{ within }` scoping
    await session.tap({ id: 'pp-btn-review', settleMs: 10 });
    assert.equal(reviewBtn._tapped, 1);
    await session.input({ id: 'td-idcard', value: '110105194912310029', settleMs: 10 });
    assert.equal(typedVal, '110105194912310029');
    await session.tap({ within: { id: 'pp-form-render' }, text: '等额本息', settleMs: 10 });
    assert.equal(eqPiChip._tapped, 1);

    // 2) Deep selector pierce into 3-level nested custom component
    await session.tap({ selector: '.fui-list__add', settleMs: 10 });
    assert.equal(addBtn._tapped, 1);

    // 3) Deep placeholder pierce + native <input> input & blur
    await session.input({ placeholder: '输入 18 位，如 11010519491231002X', value: '110105194912310021', settleMs: 10 });
    await session.blur({ placeholder: '输入 18 位，如 11010519491231002X', value: '110105194912310021', settleMs: 10 });
    assert.equal(typedVal, '110105194912310021');
    assert.equal(blurredVal, '110105194912310021');

    // 4) Custom-component host selector auto-drills into inner <input>
    await session.input({ selector: '#td-idcard', value: '11010519491231002X', settleMs: 10 });
    assert.equal(typedVal, '11010519491231002X');

    // 5) Deep getByText tap triggers async modal (120ms), and auto-waiting tap finds "确认签署" cleanly
    await session.tap({ text: '等额本息', settleMs: 10 });
    assert.equal(eqPiChip._tapped, 2);
    await session.tap({ text: '确认签署', settleMs: 10, timeoutMs: 1500 });
    assert.equal(confirmModalBtn._tapped, 1);

    // 6) nth: -1 (.last()) resolves last match, out-of-bounds returns null (never falls back to [0]),
    //    className/dataKey/role work deeply, and cyclic within terminates safely
    await session.tap({ selector: '.fui-list__add', nth: -1, settleMs: 10 });
    assert.equal(addBtnSecond._tapped, 1);
    assert.equal(addBtn._tapped, 1);
    assert.equal(await session.resolveTarget({ selector: '.fui-list__add', nth: 9 }), null);
    assert.equal(await session.resolveTarget({ placeholder: '输入 18 位', nth: 9 }), null);
    assert.equal(await session.resolveTarget({ text: '等额本息', nth: 9 }), null);
    await session.tap({ className: 'fui-list__add', nth: -1, settleMs: 10 });
    assert.equal(addBtnSecond._tapped, 2);
    await session.tap({ dataKey: 'add-second', settleMs: 10 });
    assert.equal(addBtnSecond._tapped, 3);
    await session.tap({ role: 'button', name: '提交申请', settleMs: 10 });
    assert.equal(submitRoleBtn._tapped, 1);

    const cyclic = { id: 'pp-form-render' };
    cyclic.within = cyclic;
    assert.equal(await session.resolveTarget(cyclic), null);
  } finally {
    await session.close();
    await provider.dispose();
  }
});

test('v162-3: hybrid provider routes officialRoutes to official-ide and remaining pages to browser-visual', async () => {
  const rootDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v162-hybrid-'));
  const outDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-v162-hybrid-out-'));
  await fs.mkdir(path.join(rootDir, 'pages/fast'), { recursive: true });
  await fs.mkdir(path.join(rootDir, 'pages/native'), { recursive: true });
  await fs.writeFile(path.join(rootDir, 'app.json'), JSON.stringify({ pages: ['pages/fast/index', 'pages/native/index'] }));
  await fs.writeFile(path.join(rootDir, 'app.js'), 'App({});');
  await fs.writeFile(path.join(rootDir, 'pages/fast/index.json'), '{}');
  await fs.writeFile(path.join(rootDir, 'pages/fast/index.js'), 'Page({ data: { title: "FAST_OK" } });');
  await fs.writeFile(path.join(rootDir, 'pages/fast/index.wxml'), '<view>{{title}}</view>');
  await fs.writeFile(path.join(rootDir, 'pages/native/index.json'), '{}');
  await fs.writeFile(path.join(rootDir, 'pages/native/index.js'), 'Page({ data: { title: "NATIVE_OK" } });');
  await fs.writeFile(path.join(rootDir, 'pages/native/index.wxml'), '<view>{{title}}</view>');

  const state = {
    route: '/pages/native/index',
    getRoots: () => [makeMockEl({ tagName: 'view', text: 'NATIVE_OFFICIAL_OK' })]
  };
  const mockAuto = makeMockAutomator(state);
  const officialProvider = createOfficialIdeProvider({ automator: mockAuto, assumeAvailable: true });
  const hybrid = createHybridProvider({
    officialRoutes: ['/pages/native/index'],
    officialProvider,
    primaryProvider: 'headless-logic'
  });

  try {
    const res = await runProgrammaticTests({
      artifact: rootDir,
      provider: hybrid,
      outDir,
      defineSuite(t, exp) {
        t('fast route stays headless', { route: '/pages/fast/index', bootMode: 'direct' }, async ({ page }) => {
          await exp(page).toContainText('FAST_OK');
        });
        t('native route escalates to official-ide', { route: '/pages/native/index', bootMode: 'direct' }, async ({ page }) => {
          await exp(page).toContainText('NATIVE_OFFICIAL_OK');
        });
      }
    });
    assert.equal(res.results.length, 2);
    assert.ok(res.results.every((r) => r.status === 'PASS'));
    const summary = hybrid.getRoutingSummary();
    assert.equal(summary.headlessCount, 1);
    assert.equal(summary.officialCount, 1);
  } finally {
    await hybrid.dispose();
    await fs.rm(rootDir, { recursive: true, force: true });
    await fs.rm(outDir, { recursive: true, force: true });
  }
});
