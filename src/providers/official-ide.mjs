import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import defaultAutomator from 'miniprogram-automator';
import { comparePngInBrowser } from '../core/png-diff.mjs';
import { buildUxScorecard } from '../core/ux-audit.mjs';
import { redactSensitiveData, redactString } from '../core/redaction.mjs';
import { resolveBrowserLaunchOptions, launchChromiumWithGuidance } from './browser-visual.mjs';
import {
  collectCustomComponentScopes,
  collectPageVisibleText,
  findElementDeep,
  querySelectorAllDeep,
  resolveNativeInputDeep
} from './official/automator-dom-bridge.mjs';

const execFileAsync = promisify(execFile);

export async function resolveWeChatCliPath() {
  const home = os.homedir();
  const candidates = [
    process.env.WECHAT_DEVTOOLS_CLI,
    '/Applications/wechatwebdevtools.app/Contents/MacOS/cli',
    path.join(home, 'Applications/wechatwebdevtools.app/Contents/MacOS/cli'),
    'C:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat',
    'C:\\Program Files\\Tencent\\微信web开发者工具\\cli.bat',
    'D:\\Program Files (x86)\\Tencent\\微信web开发者工具\\cli.bat',
    'D:\\Program Files\\Tencent\\微信web开发者工具\\cli.bat'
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
  const wsEndpoint = options.wsEndpoint || (!options.cliPath ? process.env.WECHAT_AUTOMATOR_WS : null);
  if (wsEndpoint) {
    return {
      available: true,
      mode: 'wsEndpoint',
      wsEndpoint: String(wsEndpoint),
      loggedIn: true
    };
  }
  const envPort = options.port || (!options.cliPath ? process.env.WECHAT_AUTOMATOR_PORT : null);
  if (envPort && Number.isFinite(Number(envPort)) && Number(envPort) > 0) {
    return {
      available: true,
      mode: 'wsEndpoint',
      wsEndpoint: `ws://127.0.0.1:${Number(envPort)}`,
      loggedIn: true
    };
  }
  if (options.automator && options.assumeAvailable) {
    return {
      available: true,
      mode: 'injected',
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
  const automator = options.automator || defaultAutomator;
  // Persistent WeChat DevTools session cache per artifact root (01-architecture.md: 持久连接)
  let sharedMp = null;
  let sharedRoot = null;
  let sharedMode = null;
  let diffBrowser = null;
  let diffPage = null;

  async function ensureDiffPage() {
    if (diffPage && !diffPage.isClosed()) return diffPage;
    const launchOpts = await resolveBrowserLaunchOptions();
    diffBrowser = await launchChromiumWithGuidance(launchOpts);
    const ctx = await diffBrowser.newContext({ viewport: { width: 375, height: 812 } });
    diffPage = await ctx.newPage();
    return diffPage;
  }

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

    const trustProject =
      options.trustProject !== undefined
        ? Boolean(options.trustProject)
        : process.env.WECHAT_DEVTOOLS_TRUST_PROJECT !== 'false';
    const launchTimeout = Number(options.timeout) > 0 ? Number(options.timeout) : 45000;

    let lastErr = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      try {
        sharedMode = probe.mode;
        sharedMp =
          probe.mode === 'wsEndpoint'
            ? await automator.connect({ wsEndpoint: probe.wsEndpoint })
            : probe.mode === 'injected'
            ? await automator.launch({ projectPath: root, trustProject })
            : await automator.launch({
                cliPath: probe.cliPath,
                projectPath: root,
                trustProject,
                timeout: launchTimeout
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
      if (diffBrowser) {
        try {
          await diffBrowser.close();
        } catch {
          // ignore
        }
        diffBrowser = null;
        diffPage = null;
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
        globalThis.__MP_OFFICIAL_WX_STUBS__ = [];
        globalThis.__MP_OFFICIAL_RECORDER_MGR__ = null;
      });
      const mockedWxApis = new Set();
      const applyOfficialWxApiMock = async (apiName, mockSpec) => {
        if (!apiName || apiName === 'request') return;
        mockedWxApis.add(apiName);
        if (apiName === 'getRecorderManager') {
          await miniProgram.mockWxMethod(
            'getRecorderManager',
            function (spec) {
              const s = spec && typeof spec === 'object' ? spec : {};
              const recordHit = () => {
                globalThis.__MP_OFFICIAL_WX_STUBS__ = globalThis.__MP_OFFICIAL_WX_STUBS__ || [];
                if (!globalThis.__MP_OFFICIAL_WX_STUBS__.includes('getRecorderManager')) {
                  globalThis.__MP_OFFICIAL_WX_STUBS__.push('getRecorderManager');
                }
              };
              recordHit();
              if (!globalThis.__MP_OFFICIAL_RECORDER_MGR__) {
                const listeners = { start: null, pause: null, resume: null, stop: null, frameRecorded: null, error: null, interruptionBegin: null, interruptionEnd: null };
                let startedAt = 0;
                let fmt = 'mp3';
                const emit = (ev, payload) => {
                  const fn = listeners[ev];
                  if (typeof fn !== 'function') return;
                  try { fn(payload); } catch {}
                };
                globalThis.__MP_OFFICIAL_RECORDER_MGR__ = {
                  _spec: s,
                  start(opts) {
                    recordHit();
                    fmt = (opts && opts.format) || 'mp3';
                    const cur = this._spec || {};
                    if (cur.__fail) {
                      emit('error', { errMsg: 'operateRecorder:fail ' + cur.__fail });
                      return;
                    }
                    startedAt = Date.now();
                    emit('start', {});
                  },
                  pause() { emit('pause', {}); },
                  resume() { emit('resume', {}); },
                  stop() {
                    recordHit();
                    const cur = this._spec || {};
                    const duration = typeof cur.duration === 'number' ? cur.duration : (startedAt > 0 ? Math.max(100, Date.now() - startedAt) : 1000);
                    startedAt = 0;
                    emit('stop', {
                      tempFilePath: cur.tempFilePath || ('wxfile://tmp_recorder_mock_' + Date.now() + '.' + fmt),
                      duration,
                      fileSize: typeof cur.fileSize === 'number' ? cur.fileSize : 4096
                    });
                  },
                  onStart(cb) { listeners.start = typeof cb === 'function' ? cb : null; },
                  onPause(cb) { listeners.pause = typeof cb === 'function' ? cb : null; },
                  onResume(cb) { listeners.resume = typeof cb === 'function' ? cb : null; },
                  onStop(cb) { listeners.stop = typeof cb === 'function' ? cb : null; },
                  onFrameRecorded(cb) { listeners.frameRecorded = typeof cb === 'function' ? cb : null; },
                  onError(cb) { listeners.error = typeof cb === 'function' ? cb : null; },
                  onInterruptionBegin(cb) { listeners.interruptionBegin = typeof cb === 'function' ? cb : null; },
                  onInterruptionEnd(cb) { listeners.interruptionEnd = typeof cb === 'function' ? cb : null; }
                };
              } else {
                globalThis.__MP_OFFICIAL_RECORDER_MGR__._spec = s;
              }
              return globalThis.__MP_OFFICIAL_RECORDER_MGR__;
            },
            mockSpec && typeof mockSpec === 'object' ? mockSpec : {}
          );
          return;
        }
        await miniProgram.mockWxMethod(
          apiName,
          function (obj, spec, name) {
            globalThis.__MP_OFFICIAL_WX_STUBS__ = globalThis.__MP_OFFICIAL_WX_STUBS__ || [];
            if (!globalThis.__MP_OFFICIAL_WX_STUBS__.includes(name)) {
              globalThis.__MP_OFFICIAL_WX_STUBS__.push(name);
            }
            if (spec && spec.__fail) {
              return { errMsg: name + ':fail ' + spec.__fail };
            }
            if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
              return Object.assign({ errMsg: name + ':ok' }, spec);
            }
            return spec;
          },
          mockSpec ?? {},
          apiName
        );
      };
      if (testCase.mocks?.wxApi && typeof testCase.mocks.wxApi === 'object') {
        for (const [apiName, mockSpec] of Object.entries(testCase.mocks.wxApi)) {
          await applyOfficialWxApiMock(apiName, mockSpec);
        }
      }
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

      const sessionConsoleLogs = [];
      const sessionDiagnostics = [];
      const MAX_OFFICIAL_LOGS = 500;
      const MAX_OFFICIAL_DIAGS = 200;
      const formatConsoleArg = (arg) => {
        if (typeof arg === 'string') return redactString(arg);
        if (arg && typeof arg === 'object') {
          if (typeof arg.value === 'string') return redactString(arg.value);
          if (typeof arg.description === 'string') return redactString(arg.description);
          try {
            return redactString(JSON.stringify(redactSensitiveData(arg)));
          } catch {
            return redactString(String(arg));
          }
        }
        return redactString(String(arg ?? ''));
      };
      const onConsole = (msg) => {
        const level = String(msg?.type || 'log').toLowerCase();
        const rawArgs = Array.isArray(msg?.args) ? msg.args : msg?.text !== undefined ? [msg.text] : [];
        const text = rawArgs.map(formatConsoleArg).join(' ').trim();
        const ts = Date.now();
        if (sessionConsoleLogs.length < MAX_OFFICIAL_LOGS) {
          sessionConsoleLogs.push({ level, text, ts });
        }
        if ((level === 'warn' || level === 'warning' || level === 'error') && sessionDiagnostics.length < MAX_OFFICIAL_DIAGS) {
          sessionDiagnostics.push({
            type: level === 'error' ? 'console.error' : 'console.warn',
            message: text.slice(0, 1000),
            ts
          });
        }
      };
      const onException = (err) => {
        if (sessionDiagnostics.length >= MAX_OFFICIAL_DIAGS) return;
        let rawMsg = 'unknown exception';
        if (typeof err === 'string') rawMsg = err;
        else if (err?.message || err?.description) rawMsg = err.message || err.description;
        else if (err) {
          try {
            rawMsg = JSON.stringify(redactSensitiveData(err));
          } catch {
            rawMsg = String(err);
          }
        }
        sessionDiagnostics.push({
          type: 'exception',
          message: redactString(String(rawMsg)).slice(0, 1000),
          ts: Date.now()
        });
      };
      const unbindSessionListeners = () => {
        if (typeof miniProgram.off === 'function') {
          miniProgram.off('console', onConsole);
          miniProgram.off('exception', onException);
        } else if (typeof miniProgram.removeListener === 'function') {
          miniProgram.removeListener('console', onConsole);
          miniProgram.removeListener('exception', onException);
        }
      };
      if (typeof miniProgram.on === 'function') {
        miniProgram.on('console', onConsole);
        miniProgram.on('exception', onException);
      }

      // WeChat DevTools 2.x can still be initializing its cold WebView right after WebSocket connects,
      // transiently throwing `getPageMetaByWebviewId(...)` / `rawPath` errors on the first reLaunch.
      try {
        const TRANSIENT_RELAUNCH_RE = /getPageMetaByWebviewId|rawPath|no active page|webview/i;
        let lastLaunchErr = null;
        for (let attempt = 1; attempt <= 5; attempt += 1) {
          try {
            await miniProgram.reLaunch(testCase.route);
            lastLaunchErr = null;
            break;
          } catch (err) {
            lastLaunchErr = err;
            if (attempt < 5 && TRANSIENT_RELAUNCH_RE.test(String(err?.message || err))) {
              await new Promise((r) => setTimeout(r, 500 * attempt));
              continue;
            }
            throw err;
          }
        }
        if (lastLaunchErr) throw lastLaunchErr;
      } catch (err) {
        unbindSessionListeners();
        throw err;
      }
      await new Promise((r) => setTimeout(r, testCase.initialSettleMs ?? 500));

      let cachedWindowMetrics = null;
      async function getWindowMetrics() {
        if (cachedWindowMetrics) return cachedWindowMetrics;
        let info = null;
        try {
          info = await miniProgram.evaluate(() =>
            typeof wx !== 'undefined' && typeof wx.getWindowInfo === 'function' ? wx.getWindowInfo() : null
          );
        } catch {
          info = null;
        }
        if (!info || !info.windowWidth) {
          info = await miniProgram.systemInfo().catch(() => null);
        }
        cachedWindowMetrics = info || { windowWidth: 375, windowHeight: 812, pixelRatio: 2 };
        return cachedWindowMetrics;
      }

      async function curPage() {
        const p = await miniProgram.currentPage();
        if (!p) throw new Error('official-ide: no active page');
        return p;
      }

      async function getPageText() {
        const p = await curPage();
        return collectPageVisibleText(p);
      }

      async function findEl(step) {
        const p = await curPage();
        return findElementDeep(p, step);
      }

      async function findElWithWait(step, timeoutMs = step?.timeoutMs ?? 4000) {
        const el = await findEl(step);
        if (el || timeoutMs <= 0) return el;
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
          await new Promise((r) => setTimeout(r, 120));
          const retry = await findEl(step);
          if (retry) return retry;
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
            if (await this.hasText(expected, { exact: false })) return true;
            await new Promise((r) => setTimeout(r, 150));
          }
          throw new Error(`official-ide timeout waiting for text: ${expected}`);
        },
        async hasText(expected, opts = {}) {
          const visibleText = await getPageText();
          if (expected instanceof RegExp) {
            expected.lastIndex = 0;
            return expected.test(visibleText);
          }
          const needle = String(expected);
          if (visibleText.includes(needle)) return true;
          if (opts?.exact === false) {
            const normText = visibleText.replace(/\s+/g, ' ');
            const normNeedle = needle.replace(/\s+/g, ' ');
            return normText.includes(normNeedle);
          }
          return false;
        },
        async countElements(step) {
          const p = await curPage();
          if (step.selector) return (await querySelectorAllDeep(p, step.selector)).length;
          if (step.id) return (await querySelectorAllDeep(p, `#${step.id}`)).length;
          if (step.className) return (await querySelectorAllDeep(p, `.${step.className}`)).length;
          if (step.role === 'button') return (await querySelectorAllDeep(p, 'button')).length;
          return 0;
        },
        async tap(step) {
          const el = await findElWithWait(step);
          if (!el) throw new Error(`official-ide element not found for tap: ${JSON.stringify(step)}`);
          await el.tap();
          await new Promise((r) => setTimeout(r, step.settleMs ?? 250));
        },
        async longpress(step) {
          const el = await findElWithWait(step);
          if (!el) throw new Error(`official-ide element not found for longpress: ${JSON.stringify(step)}`);
          if (typeof el.longpress === 'function') await el.longpress();
          else await el.trigger('longpress', step.detail ?? {});
          await new Promise((r) => setTimeout(r, step.settleMs ?? 250));
        },
        async trigger(step) {
          const el = await findElWithWait(step);
          if (!el) throw new Error(`official-ide element not found for trigger: ${JSON.stringify(step)}`);
          await el.trigger(step.event, step.detail ?? {});
          await new Promise((r) => setTimeout(r, step.settleMs ?? 200));
        },
        async switchTab(step) {
          await miniProgram.switchTab(step.route);
          await new Promise((r) => setTimeout(r, step.settleMs ?? 300));
        },
        async back(step = {}) {
          const delta = Number.isInteger(step.delta) && step.delta >= 1 ? step.delta : 1;
          for (let i = 0; i < delta; i += 1) {
            await miniProgram.navigateBack();
          }
          await new Promise((r) => setTimeout(r, step.settleMs ?? 250));
        },
        async resolveTarget(step) {
          const el = await findEl(step);
          if (!el) return null;
          const textContent = await el.text().catch(() => '');
          return {
            nodeId: el.id || null,
            tagName: el.tagName || 'view',
            textContent: String(textContent || '').trim(),
            attributes: {}
          };
        },
        async input(step) {
          const rawEl = await findElWithWait(step);
          const el = await resolveNativeInputDeep(rawEl);
          if (!el) throw new Error(`official-ide element not found for input: ${JSON.stringify(step)}`);
          await el.input(step.value);
          await new Promise((r) => setTimeout(r, step.settleMs ?? 250));
        },
        async blur(step) {
          const rawEl = await findElWithWait(step);
          const el = await resolveNativeInputDeep(rawEl);
          if (el) {
            await el.trigger('blur', { value: step.value });
            await new Promise((r) => setTimeout(r, step.settleMs ?? 200));
          }
        },
        async change(step) {
          const el = await findElWithWait(step);
          if (el) {
            await el.trigger('change', { value: step.value });
            await new Promise((r) => setTimeout(r, step.settleMs ?? 200));
          }
        },
        async confirm(step) {
          const rawEl = await findElWithWait(step);
          const el = await resolveNativeInputDeep(rawEl);
          if (el) {
            await el.trigger('confirm', { value: step.value ?? '' });
            await new Promise((r) => setTimeout(r, step.settleMs ?? 200));
          }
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
        async pageDataSnapshot() {
          try {
            const p = await curPage();
            return typeof p.data === 'function' ? await p.data() : null;
          } catch {
            return null;
          }
        },
        async setWxApiMock(apiName, mockSpec) {
          await applyOfficialWxApiMock(apiName, mockSpec);
        },
        async setDataTelemetry() { return []; },
        async usedWxStubs() {
          return (await miniProgram.evaluate(() => globalThis.__MP_OFFICIAL_WX_STUBS__ || []).catch(() => [])) || [];
        },
        async usedBuiltInStubs() { return []; },
        async tabBarSnapshot() { return null; },
        async diagnostics() { return sessionDiagnostics.map((d) => ({ ...d })); },
        async consoleLogs() { return sessionConsoleLogs.map((l) => ({ ...l })); },
        async setKeyboardHeight(heightPx = 0) {
          const next = Math.max(0, Math.round(Number(heightPx) || 0));
          if (next === 0) {
            await miniProgram.callWxMethod('hideKeyboard').catch(() => {});
          }
          return { height: next, simulated: next === 0 };
        },
        async screenshot(filePath) {
          await fs.mkdir(path.dirname(filePath), { recursive: true });
          await miniProgram.screenshot({ path: filePath });
          const stat = await fs.stat(filePath);
          const sys = await getWindowMetrics();
          const hasSafeArea = Boolean(sys?.safeArea && sys?.screenHeight);
          const safeBottom = hasSafeArea
            ? Math.max(0, Math.round(sys.screenHeight - sys.safeArea.bottom))
            : null;
          return {
            path: filePath,
            bytes: stat.size,
            viewport: { width: sys?.windowWidth || 375, height: sys?.windowHeight || 812 },
            deviceScaleFactor: sys?.pixelRatio || 2,
            ...(sys?.screenWidth && sys?.screenHeight
              ? { screen: { width: sys.screenWidth, height: sys.screenHeight } }
              : {}),
            ...(typeof sys?.statusBarHeight === 'number'
              ? { statusBarHeight: sys.statusBarHeight }
              : {}),
            ...(safeBottom !== null ? { safeAreaBottom: safeBottom } : {})
          };
        },
        async elementBoundingBox(step) {
          const el = await findEl(step);
          if (!el) return null;
          const [size, offset, sys] = await Promise.all([
            el.size().catch(() => null),
            el.offset().catch(() => ({ left: 0, top: 0 })),
            getWindowMetrics()
          ]);
          if (!size || size.width <= 0 || size.height <= 0) return null;
          const x = Math.round((offset?.left ?? 0) * 10) / 10;
          const y = Math.round((offset?.top ?? 0) * 10) / 10;
          const width = Math.round(size.width * 10) / 10;
          const height = Math.round(size.height * 10) / 10;
          const vw = sys?.windowWidth || 375;
          const vh = sys?.windowHeight || 812;
          return {
            x,
            y,
            width,
            height,
            inViewport: x + width > 0 && y + height > 0 && x < vw && y < vh
          };
        },
        async elementComputedStyle(step, propertyName) {
          const el = await findEl(step);
          if (!el) return { found: false, value: null };
          const val = typeof el.style === 'function' ? await el.style(String(propertyName || '')).catch(() => '') : '';
          return { found: true, value: String(val ?? '').trim() };
        },
        async elementState(step) {
          const el = await findEl(step);
          if (!el) {
            return { found: false, visible: false, disabled: false, checked: false, inViewport: false, value: '', text: '', attributes: {}, boundingBox: null };
          }
          const [box, text, val, disabledAttr, checkedAttr] = await Promise.all([
            this.elementBoundingBox(step),
            el.text().catch(() => ''),
            typeof el.value === 'function' ? el.value().catch(() => '') : Promise.resolve(''),
            typeof el.attribute === 'function' ? el.attribute('disabled').catch(() => null) : Promise.resolve(null),
            typeof el.attribute === 'function' ? el.attribute('checked').catch(() => null) : Promise.resolve(null)
          ]);
          const visible = Boolean(box && box.width > 0 && box.height > 0);
          return {
            found: true,
            nodeId: el.id || null,
            visible,
            inViewport: Boolean(box?.inViewport),
            disabled: disabledAttr !== null && disabledAttr !== 'false' && disabledAttr !== false,
            checked: checkedAttr !== null && checkedAttr !== 'false' && checkedAttr !== false && checkedAttr !== '0',
            value: String(val ?? ''),
            text: String(text || '').trim(),
            attributes: {},
            boundingBox: box
          };
        },
        async elementScreenshot(step, filePath) {
          const box = await this.elementBoundingBox(step);
          if (!box || box.width <= 0 || box.height <= 0) {
            throw new Error(`official-ide elementScreenshot: element has zero bounds for ${JSON.stringify(step)}`);
          }
          await this.screenshot(filePath);
          const sys = await getWindowMetrics();
          const dpr = Number(sys?.pixelRatio) || 2;
          let croppedBytes = null;
          try {
            const fullBuf = await fs.readFile(filePath);
            const fullUri = `data:image/png;base64,${fullBuf.toString('base64')}`;
            const helperPage = await ensureDiffPage();
            const croppedDataUrl = await helperPage.evaluate(async ({ uri, rect, scale }) => {
              const img = await new Promise((resolve, reject) => {
                const im = new Image();
                im.onload = () => resolve(im);
                im.onerror = () => reject(new Error('Failed to decode screenshot for crop'));
                im.src = uri;
              });
              const rawSx = Math.round(rect.x * scale);
              const rawSy = Math.round(rect.y * scale);
              if (rawSx >= img.width || rawSy >= img.height) return null;
              const sx = Math.max(0, rawSx);
              const sy = Math.max(0, rawSy);
              const sw = Math.min(img.width - sx, Math.max(1, Math.round(rect.width * scale)));
              const sh = Math.min(img.height - sy, Math.max(1, Math.round(rect.height * scale)));
              if (sw <= 0 || sh <= 0) return null;
              const canvas = document.createElement('canvas');
              canvas.width = sw;
              canvas.height = sh;
              const ctx = canvas.getContext('2d');
              ctx.drawImage(img, sx, sy, sw, sh, 0, 0, sw, sh);
              return canvas.toDataURL('image/png');
            }, { uri: fullUri, rect: box, scale: dpr });
            if (croppedDataUrl && croppedDataUrl.startsWith('data:image/png;base64,')) {
              const croppedBuf = Buffer.from(croppedDataUrl.slice('data:image/png;base64,'.length), 'base64');
              await fs.writeFile(filePath, croppedBuf);
              croppedBytes = croppedBuf.length;
            }
          } catch {
            // fall back safely if bounds exceed image size or helper browser unavailable
          }
          const stat = await fs.stat(filePath);
          return {
            path: filePath,
            bytes: croppedBytes ?? stat.size,
            boundingBox: box,
            viewport: { width: sys?.windowWidth || 375, height: sys?.windowHeight || 812 },
            deviceScaleFactor: dpr
          };
        },
        async compareScreenshots(baselinePath, currentPath, diffOutPath, opts = {}) {
          const sys = await getWindowMetrics();
          const dpr = Number(sys?.pixelRatio) || 2;
          let maskRects = Array.isArray(opts.maskRects) ? [...opts.maskRects] : [];
          if (Array.isArray(opts.mask) && opts.mask.length > 0) {
            const p = await curPage();
            for (const item of opts.mask) {
              if (typeof item === 'string' && item.trim()) {
                const els = await p.$$(item).catch(() => []);
                for (const el of els) {
                  const [sz, off] = await Promise.all([
                    el.size().catch(() => null),
                    el.offset().catch(() => ({ left: 0, top: 0 }))
                  ]);
                  if (sz && sz.width > 0 && sz.height > 0) {
                    maskRects.push({
                      x: (off?.left || 0) * dpr,
                      y: (off?.top || 0) * dpr,
                      width: sz.width * dpr,
                      height: sz.height * dpr
                    });
                  }
                }
              } else if (item && typeof item === 'object' && typeof item.width === 'number' && typeof item.height === 'number') {
                maskRects.push({
                  x: (Number(item.x) || 0) * dpr,
                  y: (Number(item.y) || 0) * dpr,
                  width: item.width * dpr,
                  height: item.height * dpr
                });
              }
            }
          }
          const helperPage = await ensureDiffPage();
          return comparePngInBrowser(helperPage, baselinePath, currentPath, diffOutPath, {
            ...opts,
            maskRects
          });
        },
        async runUxAudit(opts = {}) {
          const minTap = opts.minTapTargetPx ?? 36;
          const severeTap = opts.severeTapTargetPx ?? 24;
          const minFont = opts.minFontSizePx ?? 11;
          const [sys, p, reqLogs] = await Promise.all([
            getWindowMetrics(),
            curPage(),
            this.requestLog().catch(() => [])
          ]);
          const vw = Number(sys?.windowWidth) || 375;
          const vh = Number(sys?.windowHeight) || 812;
          const safeBottom =
            opts.safeAreaBottom ??
            (sys?.safeArea && sys?.screenHeight ? Math.max(0, sys.screenHeight - sys.safeArea.bottom) : 0);

          const issues = [];
          let checkedInteractive = 0;
          let checkedTextNodes = 0;
          let checkedImages = 0;

          const pageSize = await p.size().catch(() => ({ width: vw, height: vh }));
          if (pageSize && pageSize.width > vw + 2) {
            issues.push({
              rule: 'horizontal-overflow',
              category: 'layout',
              severity: 'error',
              selector: 'page',
              text: '',
              rect: { x: 0, y: 0, width: pageSize.width, height: Math.min(vh, pageSize.height || vh) },
              message: `微信官方模拟器页面宽度 ${Math.round(pageSize.width)}px 超出视口宽度 ${vw}px`,
              suggestion: '检查固定宽度/负外边距，或使用 width: 100% / box-sizing: border-box。',
              metrics: { right: Math.round(pageSize.width), viewportWidth: vw, overflowPx: Math.round(pageSize.width - vw) }
            });
          }

          // Single-pass bounded scope collection avoids repeating 3× BFS RPCs and prevents
          // top-level layout wrappers from starving nested custom components.
          const scopes = await collectCustomComponentScopes(p, { maxDepth: 6, maxScopes: 96 }).catch(() => [p]);
          const collectAcrossScopes = async (selector, { totalLimit, perScopeCap }) => {
            const perScopeLists = await Promise.all(
              scopes.map((sc) =>
                typeof sc.$$ === 'function' ? sc.$$(selector).catch(() => []) : Promise.resolve([])
              )
            );
            const seen = new Set();
            const out = [];
            for (const list of perScopeLists) {
              let taken = 0;
              for (const el of list) {
                if (!el) continue;
                const key = el.id || el;
                if (seen.has(key)) continue;
                seen.add(key);
                out.push(el);
                taken += 1;
                if (out.length >= totalLimit) return out;
                if (taken >= perScopeCap) break;
              }
            }
            return out;
          };
          const mapBatched = async (items, batchSize, worker) => {
            const results = [];
            for (let i = 0; i < items.length; i += batchSize) {
              const chunk = items.slice(i, i + batchSize);
              const chunkRes = await Promise.all(chunk.map(worker));
              results.push(...chunkRes);
            }
            return results;
          };

          const [interactiveEls, textEls, imageEls] = await Promise.all([
            collectAcrossScopes('button, navigator, input, textarea', { totalLimit: 60, perScopeCap: 12 }),
            // Query leaf <text> nodes only so outer container <view> wrappers cannot trigger false small-font alerts
            collectAcrossScopes('text', { totalLimit: 60, perScopeCap: 8 }),
            collectAcrossScopes('image', { totalLimit: 30, perScopeCap: 6 })
          ]);

          const interactiveMetrics = await mapBatched(interactiveEls, 10, async (el) => {
            const [sz, off, txt] = await Promise.all([
              el.size().catch(() => null),
              el.offset().catch(() => ({ left: 0, top: 0 })),
              el.text().catch(() => '')
            ]);
            return { el, sz, off, txt };
          });
          for (const { el, sz, off, txt } of interactiveMetrics) {
            if (!sz || sz.width <= 0 || sz.height <= 0) continue;
            checkedInteractive += 1;
            const rect = {
              x: Math.round((off?.left ?? 0) * 10) / 10,
              y: Math.round((off?.top ?? 0) * 10) / 10,
              width: Math.round(sz.width * 10) / 10,
              height: Math.round(sz.height * 10) / 10
            };
            const sel = el.tagName || 'button';
            if (rect.x + rect.width > vw + 2) {
              issues.push({
                rule: 'horizontal-overflow',
                category: 'layout',
                severity: 'error',
                selector: sel,
                text: String(txt || '').trim().slice(0, 32),
                rect,
                message: `交互元素「${sel}」右边界 ${Math.round(rect.x + rect.width)}px 超出视口宽度 ${vw}px`,
                suggestion: '收窄按钮宽度或调整父容器 flex 换行。',
                metrics: { right: Math.round(rect.x + rect.width), viewportWidth: vw }
              });
            }
            const minSide = Math.min(rect.width, rect.height);
            if (minSide < minTap) {
              issues.push({
                rule: 'tap-target-size',
                category: 'touch',
                severity: minSide < severeTap ? 'error' : 'warning',
                selector: sel,
                text: String(txt || '').trim().slice(0, 32),
                rect,
                message: `交互热区「${sel}」仅 ${Math.round(rect.width)}×${Math.round(rect.height)}px（建议 >= ${minTap}px）`,
                suggestion: '增大 padding 或设置 min-height >= 36px 提升移动端点击命中率。',
                metrics: { width: rect.width, height: rect.height, minTapTargetPx: minTap }
              });
            }
            if (safeBottom > 0 && rect.y + rect.height > vh - safeBottom + 2 && rect.y < vh) {
              issues.push({
                rule: 'safe-area-overlap',
                category: 'layout',
                severity: 'warning',
                selector: sel,
                text: String(txt || '').trim().slice(0, 32),
                rect,
                message: `交互元素「${sel}」侵入底部安全区（safeAreaBottom=${safeBottom}px）`,
                suggestion: '为底部固定栏或按钮增加 padding-bottom: env(safe-area-inset-bottom)。'
              });
            }
          }

          const textMetrics = await mapBatched(textEls, 10, async (el) => {
            const [sz, off, txt, fsStr] = await Promise.all([
              el.size().catch(() => null),
              el.offset().catch(() => ({ left: 0, top: 0 })),
              el.text().catch(() => ''),
              typeof el.style === 'function' ? el.style('fontSize').catch(() => '') : Promise.resolve('')
            ]);
            return { el, sz, off, txt, fsStr };
          });
          for (const { el, sz, off, txt, fsStr } of textMetrics) {
            const cleanTxt = String(txt || '').trim();
            if (!sz || sz.width <= 0 || sz.height <= 0 || !cleanTxt) continue;
            checkedTextNodes += 1;
            const fontPx = parseFloat(String(fsStr || ''));
            if (Number.isFinite(fontPx) && fontPx > 0 && fontPx < minFont) {
              issues.push({
                rule: 'small-font',
                category: 'readability',
                severity: 'warning',
                selector: el.tagName || 'text',
                text: cleanTxt.slice(0, 32),
                rect: {
                  x: Math.round((off?.left ?? 0) * 10) / 10,
                  y: Math.round((off?.top ?? 0) * 10) / 10,
                  width: Math.round(sz.width * 10) / 10,
                  height: Math.round(sz.height * 10) / 10
                },
                message: `文本字号仅 ${fontPx}px（低于可读阈值 ${minFont}px）`,
                suggestion: '正文建议 >= 13px，辅助标注建议 >= 11px。',
                metrics: { fontSizePx: fontPx, minFontSizePx: minFont }
              });
            }
          }

          const imageMetrics = await mapBatched(imageEls, 10, async (el) => {
            const [sz, src] = await Promise.all([
              el.size().catch(() => null),
              typeof el.attribute === 'function' ? el.attribute('src').catch(() => '') : Promise.resolve('')
            ]);
            return { sz, src };
          });
          for (const { sz, src } of imageMetrics) {
            checkedImages += 1;
            if (src && (!sz || sz.width <= 0 || sz.height <= 0)) {
              issues.push({
                rule: 'broken-image',
                category: 'media',
                severity: 'error',
                selector: 'image',
                text: String(src).slice(0, 40),
                rect: null,
                message: `图片资源「${String(src).slice(0, 40)}」在微信模拟器中渲染尺寸为 0×0`,
                suggestion: '检查图片路径、域名白名单或显式宽高样式。'
              });
            }
          }

          const card = buildUxScorecard({
            domAudit: {
              viewport: { width: vw, height: vh },
              checked: {
                interactive: checkedInteractive,
                textNodes: checkedTextNodes,
                images: checkedImages
              },
              issues: issues.slice(0, 60)
            },
            setDataLog: [],
            requestLogs: Array.isArray(reqLogs) ? reqLogs : [],
            options: opts
          });
          card.auditCoverage = {
            mode: 'deep-dom',
            supportedRules: ['horizontal-overflow', 'tap-target-size', 'safe-area-overlap', 'small-font', 'broken-image'],
            unsupportedRules: ['color-contrast', 'setdata-high-frequency', 'redundant-setdata', 'large-setdata']
          };
          return card;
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
            const sys = await getWindowMetrics();
            const p = await curPage();
            const pageSize = await p.size();
            const overflowPx = Math.max(0, (pageSize.width || 0) - (sys.windowWidth || 375));
            return { pass: overflowPx <= (step.tolerancePx ?? 2), metrics: { pageWidth: pageSize.width, windowWidth: sys.windowWidth, overflowPx } };
          }
          return {
            pass: false,
            unsupported: true,
            metrics: {
              error: `UNSUPPORTED_LAYOUT_CHECK: official-ide does not support "${step.check}" (supported: noHorizontalOverflow, elementBounds)`
            }
          };
        },
        async close() {
          // Unbind per-session console/exception listeners before returning persistent connection
          unbindSessionListeners();
          // Keep persistent WeChat DevTools connection open across cases; closed in provider.dispose()
          try {
            await miniProgram.restoreWxMethod('request');
          } catch {
            // ignore
          }
          for (const apiName of mockedWxApis) {
            try {
              await miniProgram.restoreWxMethod(apiName);
            } catch {
              // ignore
            }
          }
        }
      };
    }
  };
}
