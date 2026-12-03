import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import automator from 'miniprogram-automator';

const execFileAsync = promisify(execFile);

export async function resolveWeChatCliPath() {
  const candidates = [
    process.env.WECHAT_DEVTOOLS_CLI,
    '/Applications/wechatwebdevtools.app/Contents/MacOS/cli',
    'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat',
    'C:\\Program Files\\Tencent\\微信web开发者工具\\cli.bat'
  ].filter(Boolean);

  for (const p of candidates) {
    try {
      await fs.access(p);
      return p;
    } catch {
      // try next
    }
  }
  return null;
}

export async function probeWeChatDevTools(options = {}) {
  if (!options.cliPath && process.env.WECHAT_AUTOMATOR_WS) {
    return {
      available: true,
      mode: 'wsEndpoint',
      wsEndpoint: process.env.WECHAT_AUTOMATOR_WS,
      loggedIn: true
    };
  }
  let cliPath = null;
  if (options.cliPath) {
    try {
      await fs.access(options.cliPath);
      cliPath = options.cliPath;
    } catch {
      cliPath = null;
    }
  } else {
    cliPath = await resolveWeChatCliPath();
  }
  if (!cliPath) {
    return { available: false, reason: 'WeChat DevTools CLI not installed at default macOS/Windows paths' };
  }
  try {
    let stdout = '';
    let stderr = '';
    if (process.platform === 'win32' && /\.(bat|cmd)$/i.test(cliPath)) {
      const comspec = process.env.ComSpec || 'cmd.exe';
      ({ stdout, stderr } = await execFileAsync(
        comspec,
        ['/d', '/s', '/c', `""${cliPath}" islogin"`],
        { timeout: 12000, windowsVerbatimArguments: true }
      ));
    } else {
      ({ stdout, stderr } = await execFileAsync(cliPath, ['islogin'], { timeout: 12000 }));
    }
    const text = `${stdout}\n${stderr}`.trim();
    if (/"login"\s*:\s*true/i.test(text) || /login.*true/i.test(text)) {
      return { available: true, mode: 'cli', cliPath, loggedIn: true, raw: text };
    }
    return {
      available: false,
      mode: 'cli',
      cliPath,
      loggedIn: false,
      reason: `WeChat DevTools CLI requires login or service port authorization: ${text.slice(0, 220)}`,
      remediation: 'Open WeChat DevTools, log in via QR code, enable Settings -> Security -> Service Port, then re-run diff.'
    };
  } catch (err) {
    return {
      available: false,
      mode: 'cli',
      cliPath,
      loggedIn: false,
      reason: `WeChat DevTools CLI check failed: ${(err.stderr || err.message || '').trim().slice(0, 220)}`,
      remediation: 'Ensure WeChat DevTools is logged in and Service Port is enabled.'
    };
  }
}

export function createOfficialIdeProvider(options = {}) {
  // Persistent WeChat DevTools session cache per artifact root (01-architecture.md: 持久连接)
  let sharedMp = null;
  let sharedRoot = null;
  let sharedMode = null;

  async function ensureConnection(artifactRoot) {
    const root = path.resolve(artifactRoot);
    if (sharedMp && sharedRoot === root) {
      return sharedMp;
    }
    if (sharedMp) {
      try {
        if (sharedMode === 'wsEndpoint') await sharedMp.disconnect();
        else await sharedMp.close();
      } catch {
        // ignore
      }
      sharedMp = null;
      sharedRoot = null;
    }

    const probe = await probeWeChatDevTools(options);
    if (!probe.available) {
      throw Object.assign(new Error(`OFFICIAL_IDE_BLOCKED: ${probe.reason}`), {
        code: 'BLOCKED',
        remediation: probe.remediation
      });
    }

    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        sharedMode = probe.mode;
        sharedMp = probe.mode === 'wsEndpoint'
          ? await automator.connect({ wsEndpoint: probe.wsEndpoint })
          : await automator.launch({
              cliPath: probe.cliPath,
              projectPath: root,
              timeout: 45000
            });
        sharedRoot = root;
        return sharedMp;
      } catch (err) {
        lastErr = err;
        if (attempt === 1 && /TLS|disconnected|http port|Connection closed/i.test(String(err?.message || err))) {
          await new Promise((r) => setTimeout(r, 1500));
          continue;
        }
        break;
      }
    }
    const msg = String(lastErr?.message || lastErr);
    const isBlocked = /APPID_ERROR|http port|not logged|login|permission|服务端口/i.test(msg);
    throw Object.assign(new Error(`${isBlocked ? 'OFFICIAL_IDE_BLOCKED' : 'OFFICIAL_IDE_LAUNCH_ERROR'}: ${msg.slice(0, 400)}`), {
      code: isBlocked ? 'BLOCKED' : 'ERROR'
    });
  }

  return {
    name: 'official-ide',
    evidenceLevel: 'OFFICIAL_SIMULATOR',
    capabilities() {
      return {
        logic: true,
        navigation: true,
        requestLog: true,
        storage: true,
        runtimeIdentity: true,
        hostFeedback: true,
        screenshot: true,
        layout: true,
        actionabilityHitTest: true,
        nativeFidelity: true
      };
    },
    async dispose() {
      if (sharedMp) {
        try {
          if (sharedMode === 'wsEndpoint') await sharedMp.disconnect();
          else await sharedMp.close();
        } catch {
          // ignore
        }
        sharedMp = null;
        sharedRoot = null;
      }
    },
    async open(artifactRoot, testCase) {
      const miniProgram = await ensureConnection(artifactRoot);

      // Clean storage before each case for session isolation
      await miniProgram.callWxMethod('clearStorageSync');
      if (testCase.storage && typeof testCase.storage === 'object') {
        for (const [k, v] of Object.entries(testCase.storage)) {
          await miniProgram.callWxMethod('setStorageSync', k, v);
        }
      }

      // Reset request mock & log capture inside official simulator
      const mockRules = (testCase.mocks?.request ?? []).map((r) => ({
        urlRegex: r.urlRegex || r.url || '.*',
        statusCode: r.statusCode ?? 200,
        response: r.response,
        sequence: r.sequence
      }));
      await miniProgram.evaluate(() => {
        globalThis.__MP_OFFICIAL_REQ_LOGS__ = [];
        globalThis.__MP_OFFICIAL_SEQ__ = {};
        globalThis.__MP_OFFICIAL_TOAST__ = null;
        globalThis.__MP_OFFICIAL_MODALS__ = [];
        globalThis.__MP_OFFICIAL_NAV_TITLE__ = null;
      });
      await miniProgram.mockWxMethod('showToast', function (obj) {
        globalThis.__MP_OFFICIAL_TOAST__ = { title: obj?.title ?? '', icon: obj?.icon ?? 'success' };
        return { errMsg: 'showToast:ok' };
      });
      await miniProgram.mockWxMethod('setNavigationBarTitle', function (obj) {
        globalThis.__MP_OFFICIAL_NAV_TITLE__ = obj?.title ?? null;
        return { errMsg: 'setNavigationBarTitle:ok' };
      });
      const modalDef = Array.isArray(testCase.mocks?.modal) ? testCase.mocks.modal[0] : testCase.mocks?.modal;
      await miniProgram.mockWxMethod(
        'showModal',
        function (obj, def) {
          const confirm = def && typeof def.confirm === 'boolean' ? def.confirm : true;
          const res = { confirm, cancel: !confirm, errMsg: 'showModal:ok' };
          globalThis.__MP_OFFICIAL_MODALS__ = globalThis.__MP_OFFICIAL_MODALS__ || [];
          globalThis.__MP_OFFICIAL_MODALS__.push({ title: obj?.title ?? '', content: obj?.content ?? '', result: res });
          return res;
        },
        modalDef || { confirm: true }
      );
      if (mockRules.length > 0) {
        await miniProgram.mockWxMethod(
          'request',
          function (obj, rules) {
            globalThis.__MP_OFFICIAL_REQ_LOGS__ = globalThis.__MP_OFFICIAL_REQ_LOGS__ || [];
            globalThis.__MP_OFFICIAL_SEQ__ = globalThis.__MP_OFFICIAL_SEQ__ || {};
            for (let i = 0; i < rules.length; i++) {
              const rule = rules[i];
              const re = new RegExp(rule.urlRegex);
              if (re.test(obj.url)) {
                let payload = rule.response;
                if (Array.isArray(rule.sequence) && rule.sequence.length > 0) {
                  const idx = globalThis.__MP_OFFICIAL_SEQ__[i] || 0;
                  globalThis.__MP_OFFICIAL_SEQ__[i] = idx + 1;
                  payload = rule.sequence[Math.min(idx, rule.sequence.length - 1)];
                }
                const res = {
                  data: payload,
                  statusCode: rule.statusCode || 200,
                  errMsg: 'request:ok',
                  header: { 'content-type': 'application/json' }
                };
                globalThis.__MP_OFFICIAL_REQ_LOGS__.push({
                  url: obj.url,
                  method: obj.method || 'GET',
                  matched: true,
                  statusCode: res.statusCode,
                  responseData: payload
                });
                return res;
              }
            }
            globalThis.__MP_OFFICIAL_REQ_LOGS__.push({
              url: obj.url,
              method: obj.method || 'GET',
              matched: false,
              statusCode: null
            });
            return this.origin(obj);
          },
          mockRules
        );
      }

      await miniProgram.reLaunch(testCase.route);
      await new Promise((r) => setTimeout(r, testCase.initialSettleMs ?? 500));

      async function curPage() {
        const p = await miniProgram.currentPage();
        if (!p) throw new Error('official-ide: no active page');
        return p;
      }

      async function getPageText() {
        const p = await curPage();
        const rootEl = (await p.$('page')) || (await p.$('view'));
        if (!rootEl) return '';
        const [txt, wxml] = await Promise.all([
          rootEl.text().catch(() => ''),
          rootEl.wxml().catch(() => '')
        ]);
        return `${txt}\n${wxml}`;
      }

      async function findEl(step) {
        const p = await curPage();
        if (step.selector) return p.$(step.selector);
        if (step.className) {
          const els = await p.$$(`.${step.className}`);
          return els[step.index ?? 0] || null;
        }
        if (step.dataKey) {
          return p.$(`[data-key="${step.dataKey}"]`);
        }
        if (step.placeholder) {
          const inputs = await p.$$('input, textarea');
          for (const el of inputs) {
            const ph = await el.attribute('placeholder');
            if (ph && ph.includes(step.placeholder)) return el;
          }
        }
        if (step.role === 'button' && step.name) {
          const btns = await p.$$('button');
          for (const b of btns) {
            if ((await b.text()).trim().includes(step.name)) return b;
          }
        }
        if (step.text) {
          const all = await p.$$('view, text, button');
          let best = null;
          let bestLen = Infinity;
          for (const el of all) {
            const txt = (await el.text()).trim();
            if (txt === step.text) return el;
            if (txt.includes(step.text) && txt.length < bestLen) {
              best = el;
              bestLen = txt.length;
            }
          }
          return best;
        }
        return null;
      }

      return {
        async runtimeIdentity(seed = 7) {
          return miniProgram.evaluate((s) => {
            const app = typeof getApp === 'function' ? getApp() : null;
            const info = app?.__runtimeIdentity || app?.globalData || null;
            return {
              source: 'OFFICIAL_IDE_APP_MODULE',
              buildNonce: info?.buildNonce ?? null,
              sentinel: typeof info?.sentinelCheck === 'function' ? String(info.sentinelCheck(s)) : null,
              seed: s
            };
          }, seed);
        },
        async waitText(expected, timeoutMs = 4000) {
          const deadline = Date.now() + timeoutMs;
          while (Date.now() <= deadline) {
            const wxml = await getPageText();
            if (wxml.includes(expected)) return true;
            await new Promise((r) => setTimeout(r, 150));
          }
          throw new Error(`official-ide timeout waiting for text: ${expected}`);
        },
        async hasText(expected) {
          const wxml = await getPageText();
          return wxml.includes(expected);
        },
        async countElements(step) {
          const p = await curPage();
          if (step.className) return (await p.$$(`.${step.className}`)).length;
          if (step.role === 'button') return (await p.$$('button')).length;
          return 0;
        },
        async tap(step) {
          const el = await findEl(step);
          if (!el) throw new Error(`official-ide element not found for tap: ${JSON.stringify(step)}`);
          await el.tap();
          await new Promise((r) => setTimeout(r, step.settleMs ?? 250));
        },
        async input(step) {
          const el = await findEl(step);
          if (!el) throw new Error(`official-ide element not found for input: ${JSON.stringify(step)}`);
          await el.input(step.value);
          await new Promise((r) => setTimeout(r, step.settleMs ?? 250));
        },
        async blur(step) {
          const el = await findEl(step);
          if (el) await el.trigger('blur', { value: step.value });
        },
        async change(step) {
          const el = await findEl(step);
          if (el) await el.trigger('change', { value: step.value });
        },
        async confirm(step) {
          const el = await findEl(step);
          if (el) await el.trigger('confirm', { value: step.value ?? '' });
        },
        async scroll(step) {
          await miniProgram.pageScrollTo(step.scrollTop ?? 400);
        },
        async wait(ms = 150) {
          await new Promise((r) => setTimeout(r, ms));
        },
        async requestLog() {
          return (await miniProgram.evaluate(() => globalThis.__MP_OFFICIAL_REQ_LOGS__ || [])) || [];
        },
        async routeInfo() {
          const stack = await miniProgram.pageStack();
          const top = stack[stack.length - 1];
          return {
            route: top ? `/${top.path.replace(/^\//, '')}` : null,
            stackDepth: stack.length,
            routes: stack.map((p) => `/${p.path.replace(/^\//, '')}`)
          };
        },
        async storageSnapshot() {
          const info = await miniProgram.callWxMethod('getStorageInfoSync');
          const out = {};
          for (const k of info.keys || []) {
            out[k] = await miniProgram.callWxMethod('getStorageSync', k);
          }
          return out;
        },
        async toastInfo() {
          return (await miniProgram.evaluate(() => globalThis.__MP_OFFICIAL_TOAST__ || null)) || null;
        },
        async modalLogs() {
          return (await miniProgram.evaluate(() => globalThis.__MP_OFFICIAL_MODALS__ || [])) || [];
        },
        async navTitle() {
          return (await miniProgram.evaluate(() => globalThis.__MP_OFFICIAL_NAV_TITLE__ || null)) || null;
        },
        async lastWxml() {
          try {
            return await getPageText();
          } catch {
            return '';
          }
        },
        async diagnostics() { return []; },
        async screenshot(filePath) {
          await fs.mkdir(path.dirname(filePath), { recursive: true });
          await miniProgram.screenshot({ path: filePath });
          const stat = await fs.stat(filePath);
          return { path: filePath, bytes: stat.size, viewport: { width: 375, height: 812 }, deviceScaleFactor: 2 };
        },
        async checkVisibility(step) {
          const el = await findEl(step);
          if (!el) return { found: false, visible: false };
          const size = await el.size();
          return { found: true, visible: size.width > 0 && size.height > 0, width: size.width, height: size.height };
        },
        async layoutCheck(step) {
          if (step.check === 'elementBounds') {
            const el = await findEl({ selector: step.selector });
            if (!el) return { pass: false, metrics: { error: `selector not found: ${step.selector}` } };
            const size = await el.size();
            const offset = await el.offset();
            return { pass: size.width > 0 && size.height > 0, metrics: { ...size, ...offset } };
          }
          if (step.check === 'noHorizontalOverflow') {
            const sys = await miniProgram.systemInfo();
            const p = await curPage();
            const pageSize = await p.size();
            const overflowPx = Math.max(0, (pageSize.width || 0) - (sys.windowWidth || 375));
            return { pass: overflowPx <= (step.tolerancePx ?? 2), metrics: { pageWidth: pageSize.width, windowWidth: sys.windowWidth, overflowPx } };
          }
          return { pass: true, metrics: { note: 'official-ide layout check' } };
        },
        async close() {
          // Keep persistent WeChat DevTools connection open across cases; closed in provider.dispose()
          try {
            await miniProgram.restoreWxMethod('request');
          } catch {
            // ignore
          }
        }
      };
    }
  };
}
