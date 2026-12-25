import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { sha256 } from '../evidence.mjs';
import { installSingleWxApiMock } from '../network-mocks.mjs';
import { buildSemanticSnapshot } from '../../mcp/snapshot.mjs';
import { PAGE_SYMBOL, LOCATOR_SYMBOL, ExpectAssertionError } from './programmatic-context.mjs';
import { normalizeSelectorInput, describeLocator, sanitizeIdPart } from './shared-matchers.mjs';

export function buildLocator(ctx, spec) {
  const loc = {
    [LOCATOR_SYMBOL]: true,
    spec,
    locator(childSelectorOrOpts) {
      return buildLocator(ctx, { ...normalizeSelectorInput(childSelectorOrOpts), within: spec });
    },
    within(parentLocatorOrOpts) {
      const parentSpec = parentLocatorOrOpts?.[LOCATOR_SYMBOL]
        ? parentLocatorOrOpts.spec
        : normalizeSelectorInput(parentLocatorOrOpts);
      return buildLocator(ctx, { ...spec, within: parentSpec });
    },
    nth(index) {
      return buildLocator(ctx, { ...spec, nth: index });
    },
    first() {
      return buildLocator(ctx, { ...spec, nth: 0 });
    },
    last() {
      return buildLocator(ctx, { ...spec, nth: -1 });
    },
    filter({ hasText } = {}) {
      return buildLocator(ctx, { ...spec, ...(hasText !== undefined ? { text: hasText } : {}) });
    },
    async tap(opts = {}) {
      return await ctx.runAction('tap', { ...spec, ...opts }, async (session) => {
        const res = await session.tap({ ...spec, ...opts });
        return { actual: 'tapped', extra: { actionability: res ?? null } };
      });
    },
    async click(opts = {}) {
      return await loc.tap(opts);
    },
    async longpress(opts = {}) {
      return await ctx.runAction('longpress', { ...spec, ...opts }, async (session) => {
        await session.longpress({ ...spec, ...opts });
        return { actual: 'longpressed' };
      });
    },
    async fill(value, opts = {}) {
      const strVal = String(value);
      return await ctx.runAction('input', { ...spec, value: strVal, ...opts }, async (session) => {
        const res = await session.input({ ...spec, value: strVal, ...opts });
        return { expected: strVal, actual: strVal, extra: { actionability: res ?? null } };
      });
    },
    async input(value, opts = {}) {
      return await loc.fill(value, opts);
    },
    async blur(value, opts = {}) {
      return await ctx.runAction('blur', { ...spec, ...(value !== undefined ? { value } : {}), ...opts }, async (session) => {
        await session.blur({ ...spec, ...(value !== undefined ? { value } : {}), ...opts });
        return { actual: 'blurred' };
      });
    },
    async change(value, opts = {}) {
      return await ctx.runAction('change', { ...spec, value, ...opts }, async (session) => {
        const res = await session.change({ ...spec, value, ...opts });
        return { expected: value, actual: value, extra: { actionability: res ?? null } };
      });
    },
    async confirm(value = '', opts = {}) {
      const strVal = String(value);
      return await ctx.runAction('confirm', { ...spec, value: strVal, ...opts }, async (session) => {
        await session.confirm({ ...spec, value: strVal, ...opts });
        return { actual: strVal };
      });
    },
    async trigger(event, detail, opts = {}) {
      return await ctx.runAction(
        'trigger',
        { ...spec, event, ...(detail !== undefined ? { detail } : {}), ...opts },
        async (session) => {
          await session.trigger({ ...spec, event, ...(detail !== undefined ? { detail } : {}), ...opts });
          return { actual: `triggered:${event}` };
        }
      );
    },
    async scroll(opts = {}) {
      return await ctx.runAction('scroll', { ...spec, ...opts }, async (session) => {
        await session.scroll({ ...spec, ...opts });
        return { actual: opts.scrollToLower ? 'scrollToLower' : 'scrolled' };
      });
    },
    async count() {
      const session = await ctx.ensureSession();
      return await session.countElements(spec);
    },
    async isVisible() {
      const session = await ctx.ensureSession();
      if (!ctx.caps.layout) {
        throw new ExpectAssertionError(`provider "${ctx.provider.name}" does not support visibility check (layout capability required)`, {
          unsupported: true
        });
      }
      const m = await session.checkVisibility(spec);
      return Boolean(m?.visible);
    },
    async boundingBox() {
      const session = await ctx.ensureSession();
      if (typeof session.elementBoundingBox !== 'function') {
        throw new ExpectAssertionError(`provider "${ctx.provider.name}" does not support boundingBox (layout capability required)`, {
          unsupported: true
        });
      }
      return await session.elementBoundingBox(spec);
    },
    async screenshot(name = null) {
      const session = await ctx.ensureSession();
      if (!ctx.caps.screenshot || typeof session.elementScreenshot !== 'function') {
        throw new ExpectAssertionError(`provider "${ctx.provider.name}" does not support element screenshot`, {
          unsupported: true
        });
      }
      const stepIdx = ctx.nextStepIndex();
      ctx.recordedSteps.push({ op: 'screenshot', ...spec, ...(name ? { name } : {}) });
      const t0 = performance.now();
      const safeName = name ? String(name).replace(/[^a-zA-Z0-9._-]/g, '_') : `${ctx.tc.id}-el-${stepIdx}`;
      const relPath = path.join('screenshots', `${safeName}.png`);
      const absPath = path.join(ctx.dir, relPath);
      const info = await session.elementScreenshot(spec, absPath);
      const hash = sha256(await fs.readFile(absPath));
      ctx.timings.screenshotMs += performance.now() - t0;
      const eid = ctx.recordEvent({
        caseId: ctx.tc.id,
        iteration: ctx.iteration,
        step: stepIdx,
        kind: 'screenshot',
        tag: 'element',
        path: relPath,
        sha256: hash,
        boundingBox: info?.boundingBox || null
      });
      ctx.evidenceIndex.push({ evidenceId: eid, type: 'screenshot', kind: 'element', path: relPath, sha256: hash });
      ctx.caseResult.screenshots.push({ evidenceId: eid, path: relPath, sha256: hash, kind: 'element', boundingBox: info?.boundingBox || null });
      ctx.createdExplicitFiles.push(relPath);
      ctx.caseResult.steps.push({
        index: stepIdx,
        op: 'screenshot',
        target: `${describeLocator(spec)}${name ? ` (${name})` : ''}`,
        status: 'PASS',
        durationMs: Math.round((performance.now() - t0) * 100) / 100,
        expected: null,
        actual: relPath,
        screenshot: { evidenceId: eid, path: relPath, sha256: hash, tag: 'element' },
        detail: info
      });
      return { path: absPath, relPath, sha256: hash, boundingBox: info?.boundingBox || null };
    },
    async getAttribute(attrName) {
      const session = await ctx.ensureSession();
      const st = await session.elementState(spec);
      return st.found ? (st.attributes?.[attrName] ?? null) : null;
    },
    async inputValue() {
      const session = await ctx.ensureSession();
      const st = await session.elementState(spec);
      return st.found ? String(st.value ?? '') : '';
    },
    async textContent() {
      const session = await ctx.ensureSession();
      const st = await session.elementState(spec);
      return st.found ? String(st.text ?? '') : '';
    },
    async isDisabled() {
      const session = await ctx.ensureSession();
      const st = await session.elementState(spec);
      return Boolean(st.found && st.disabled);
    },
    async isChecked() {
      const session = await ctx.ensureSession();
      const st = await session.elementState(spec);
      return Boolean(st.found && st.checked);
    },
    async waitFor({ state = 'attached', timeout = 5000 } = {}) {
      return await ctx.runAction('waitForSelector', { ...spec, state, timeoutMs: timeout }, async (session) => {
        const deadline = Date.now() + timeout;
        let lastCount = 0;
        while (Date.now() <= deadline) {
          lastCount = await session.countElements(spec);
          if (state === 'detached') {
            if (lastCount === 0) return { expected: state, actual: 'detached' };
          } else if (state === 'visible' && ctx.caps.layout && typeof session.checkVisibility === 'function') {
            if (lastCount > 0) {
              const vis = await session.checkVisibility(spec);
              if (vis?.visible) return { expected: state, actual: `visible:${lastCount}` };
            }
          } else if (state === 'hidden' && ctx.caps.layout && typeof session.checkVisibility === 'function') {
            if (lastCount === 0) return { expected: state, actual: 'hidden:0' };
            const vis = await session.checkVisibility(spec);
            if (!vis?.visible) return { expected: state, actual: 'hidden' };
          } else if (lastCount > 0) {
            return { expected: state, actual: `attached:${lastCount}` };
          }
          await new Promise((r) => setTimeout(r, 50));
        }
        throw new Error(`locator.waitFor(${describeLocator(spec)}, state=${state}) timed out after ${timeout}ms (count=${lastCount})`);
      });
    }
  };
  return loc;
}

export function buildPageHandle(ctx) {
  return {
    [PAGE_SYMBOL]: true,
    locator(selectorOrOpts) {
      return buildLocator(ctx, normalizeSelectorInput(selectorOrOpts));
    },
    getByText(text) {
      return buildLocator(ctx, { text: String(text) });
    },
    getByPlaceholder(placeholder) {
      return buildLocator(ctx, { placeholder: String(placeholder) });
    },
    getByRole(role, { name } = {}) {
      return buildLocator(ctx, { role: String(role), ...(name !== undefined ? { name: String(name) } : {}) });
    },
    getById(id) {
      return buildLocator(ctx, { id: String(id).replace(/^#/, '') });
    },
    async goto(route, { mode = 'reLaunch', settleMs = 80 } = {}) {
      const normalized = String(route).startsWith('/') ? String(route) : `/${route}`;
      if (!ctx.session) {
        ctx.initialRoute = normalized;
        await ctx.ensureSession();
        return;
      }
      await ctx.runAction('wait', { ms: settleMs }, async (session) => {
        if (mode === 'navigateTo') session.session.navigateTo(normalized);
        else session.session.reLaunch(normalized);
        await session.wait(settleMs);
        return { actual: normalized };
      });
    },
    async switchTab(route) {
      const normalized = String(route).startsWith('/') ? String(route) : `/${route}`;
      return await ctx.runAction('switchTab', { route: normalized }, async (session) => {
        await session.switchTab({ route: normalized });
        return { actual: normalized };
      });
    },
    async back(delta = 1, opts = {}) {
      return await ctx.runAction('back', { delta, ...opts }, async (session) => {
        await session.back({ delta, ...opts });
        return { actual: `back(${delta})` };
      });
    },
    async waitForText(expected, timeoutMs = 2000) {
      return await ctx.runAction('waitText', { expected: String(expected), timeoutMs }, async (session) => {
        await session.waitText(String(expected), timeoutMs);
        return { expected: String(expected), actual: 'found' };
      });
    },
    async waitForSelector(selectorOrOpts, opts = {}) {
      const loc = buildLocator(ctx, normalizeSelectorInput(selectorOrOpts));
      return await loc.waitFor(opts);
    },
    async wait(ms = 80) {
      return await ctx.runAction('wait', { ms }, async (session) => {
        await session.wait(ms);
        return { actual: `${ms}ms` };
      });
    },
    async setKeyboardHeight(heightPx = 0) {
      const h = Math.max(0, Math.round(Number(heightPx) || 0));
      return await ctx.runAction('setKeyboardHeight', { height: h }, async (session) => {
        if (typeof session.setKeyboardHeight === 'function') {
          await session.setKeyboardHeight(h);
        }
        return { expected: h, actual: h };
      });
    },
    async screenshot(name = null, opts = {}) {
      const session = await ctx.ensureSession();
      const stepIdx = ctx.nextStepIndex();
      const shotStep = { op: 'screenshot' };
      if (opts?.fullPage !== undefined) shotStep.fullPage = Boolean(opts.fullPage);
      if (opts?.includeWeChatChrome !== undefined) shotStep.includeWeChatChrome = Boolean(opts.includeWeChatChrome);
      ctx.recordedSteps.push(shotStep);
      if (!ctx.caps.screenshot) {
        ctx.recordUnsupported(stepIdx, 'screenshot', 'screenshot');
        throw new ExpectAssertionError(`provider "${ctx.provider.name}" lacks screenshot capability`, { unsupported: true });
      }
      const t0 = performance.now();
      const shotName = name
        ? `${sanitizeIdPart(name, 'shot')}-${ctx.tc.id}-iter${ctx.iteration}${ctx.attempt > 0 ? `-a${ctx.attempt}` : ''}-step${stepIdx}.png`
        : `${ctx.tc.id}-iter${ctx.iteration}${ctx.attempt > 0 ? `-a${ctx.attempt}` : ''}-step${stepIdx}.png`;
      const shotRel = path.join('screenshots', shotName);
      const shotAbs = path.join(ctx.dir, shotRel);
      const meta = await session.screenshot(shotAbs, opts);
      ctx.timings.screenshotMs += performance.now() - t0;
      const shotHash = sha256(await fs.readFile(shotAbs));
      const eid = ctx.recordEvent({
        caseId: ctx.tc.id,
        iteration: ctx.iteration,
        step: stepIdx,
        kind: 'screenshot',
        path: shotRel,
        sha256: shotHash,
        viewport: meta.viewport,
        deviceScaleFactor: meta.deviceScaleFactor,
        fontFamily: meta.fontFamily
      });
      ctx.caseResult.screenshots.push({ ...meta, step: stepIdx, evidenceId: eid, path: shotRel, sha256: shotHash });
      ctx.evidenceIndex.push({ evidenceId: eid, type: 'screenshot', path: shotRel, sha256: shotHash });
      ctx.createdExplicitFiles.push(shotRel);
      ctx.caseResult.steps.push({
        index: stepIdx,
        op: 'screenshot',
        target: name || 'screenshot',
        status: 'PASS',
        durationMs: Math.round((performance.now() - t0) * 100) / 100,
        expected: null,
        actual: shotRel,
        screenshot: { evidenceId: eid, path: shotRel, sha256: shotHash, tag: 'explicit' },
        detail: null
      });
      return { path: shotAbs, relPath: shotRel, sha256: shotHash, ...meta };
    },
    async routeInfo() {
      const session = await ctx.ensureSession();
      return await session.routeInfo();
    },
    async pageData() {
      const session = await ctx.ensureSession();
      return await session.pageDataSnapshot();
    },
    async toast() {
      const session = await ctx.ensureSession();
      return await session.toastInfo();
    },
    async modal() {
      const session = await ctx.ensureSession();
      return await session.modalLogs();
    },
    async navTitle() {
      const session = await ctx.ensureSession();
      return await session.navTitle();
    },
    async requests() {
      const session = await ctx.ensureSession();
      const raw = await session.requestLog();
      return ctx.clearedRequestCount > 0 ? raw.slice(ctx.clearedRequestCount) : raw;
    },
    async storage() {
      const session = await ctx.ensureSession();
      return await session.storageSnapshot();
    },
    async snapshot(opts = {}) {
      const session = await ctx.ensureSession();
      const rendered = session.session.renderCurrentPage();
      const routeInfo = await session.routeInfo();
      return buildSemanticSnapshot(rendered, { route: routeInfo.route, ...opts });
    },
    async diagnostics() {
      const session = await ctx.ensureSession();
      return await session.diagnostics();
    },
    async uxAudit(opts = {}) {
      const session = await ctx.ensureSession();
      if (typeof session.runUxAudit !== 'function') {
        throw new ExpectAssertionError(`provider "${ctx.provider.name}" does not support uxAudit (layout capability required)`, {
          unsupported: true
        });
      }
      const res = await session.runUxAudit({ ...opts, interactionMetrics: ctx.interactionMetrics || [] });
      ctx.caseResult.uxAudit = res;
      return res;
    }
  };
}

export function buildMpController(ctx) {
  function buildLiveRule(urlOrRegex, response, opts = {}) {
    const rule = {
      ...(urlOrRegex instanceof RegExp ? { urlRegex: urlOrRegex.source } : { url: String(urlOrRegex) }),
      ...(opts.method ? { method: opts.method } : {}),
      ...(opts.statusCode !== undefined ? { statusCode: opts.statusCode } : {}),
      ...(opts.delay !== undefined ? { delay: opts.delay } : {}),
      ...(opts.header ? { header: opts.header } : {}),
      ...(opts.chunks ? { chunks: opts.chunks } : {}),
      ...(opts.sequence ? { sequence: opts.sequence } : {}),
      ...(opts.error ? { error: opts.error } : {}),
      response
    };
    return rule;
  }

  return {
    async mockRequest(urlOrRegex, response, opts = {}) {
      const rule = buildLiveRule(urlOrRegex, response, opts);
      if (!ctx.session) {
        ctx.pendingMocks.request.push(rule);
        return;
      }
      const pattern = urlOrRegex instanceof RegExp ? urlOrRegex : rule.urlRegex ? new RegExp(rule.urlRegex) : String(urlOrRegex);
      ctx.session.session.mockRequest({
        url: pattern,
        method: opts.method,
        delay: opts.delay ?? 0,
        statusCode: opts.statusCode ?? 200,
        response: () => ({
          data: typeof response === 'function' ? response() : response,
          statusCode: opts.statusCode ?? 200,
          header: opts.header ?? { 'content-type': 'application/json' }
        })
      });
    },
    async route(urlOrRegex, response, opts = {}) {
      return await this.mockRequest(urlOrRegex, response, opts);
    },
    async mockSse(urlOrRegex, chunks, opts = {}) {
      return await this.mockRequest(urlOrRegex, '', { ...opts, chunks });
    },
    async mockModal(def) {
      if (!ctx.session) {
        ctx.pendingMocks.modal = def;
        return;
      }
      ctx.session.session.mockModal(def);
    },
    async mockWxApi(apiName, result) {
      if (!ctx.session) {
        ctx.pendingMocks.wxApi[apiName] = result;
        return;
      }
      if (typeof ctx.session.setWxApiMock === 'function') {
        await ctx.session.setWxApiMock(apiName, result);
        return;
      }
      const wx = typeof ctx.session.session?.getWx === 'function' ? ctx.session.session.getWx() : null;
      if (wx) {
        installSingleWxApiMock(wx, apiName, result);
      }
    },
    async setStorage(kv) {
      if (!kv || typeof kv !== 'object') return;
      if (!ctx.session) {
        Object.assign(ctx.pendingStorage, kv);
        return;
      }
      for (const [k, v] of Object.entries(kv)) {
        ctx.session.session.callWxMethod('setStorageSync', k, v);
      }
    },
    async clearRequests() {
      if (!ctx.session) return;
      const raw = await ctx.session.requestLog();
      ctx.clearedRequestCount = raw.length;
    }
  };
}
