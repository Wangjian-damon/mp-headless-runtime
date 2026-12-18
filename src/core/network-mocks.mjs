import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { redactSensitiveData, redactUrl } from './redaction.mjs';

export { redactSensitiveData };

export function isHostAllowed(urlStr, allowHosts = []) {
  if (!Array.isArray(allowHosts) || allowHosts.length === 0) return false;
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    return false;
  }
  const hostname = parsed.hostname.toLowerCase();
  const hostWithPort = parsed.host.toLowerCase();

  for (const rawPattern of allowHosts) {
    const pattern = String(rawPattern || '').trim().toLowerCase();
    if (!pattern) continue;
    if (pattern === '*') return true;
    if (pattern.startsWith('*.')) {
      const suffix = pattern.slice(1); // ".example.com"
      if (hostname.endsWith(suffix) && hostname.length > suffix.length) return true;
    } else if (hostname === pattern || hostWithPort === pattern) {
      return true;
    }
  }
  return false;
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeMethod(m) {
  return String(m || 'GET').toUpperCase();
}

export function matchesExplicitRule(rule, option) {
  const method = normalizeMethod(option?.method);
  if (rule.method && normalizeMethod(rule.method) !== method) return false;
  const url = String(option?.url || '');
  if (rule.urlRegex) {
    return new RegExp(rule.urlRegex).test(url);
  }
  if (rule.url instanceof RegExp) {
    return rule.url.test(url);
  }
  if (typeof rule.url === 'string') {
    return url === rule.url || url.includes(rule.url);
  }
  return false;
}

/**
 * Wraps session.getWx() to support:
 * 1) Real async HTTP passthrough (JSON, text, and enableChunked SSE streaming)
 *    with mandatory allowHosts guardrail;
 * 2) Custom wxApiMocks stubs for native/enterprise APIs not natively implemented.
 */
export function installSessionInterceptors(session, {
  networkMode = 'mock',
  allowHosts = [],
  explicitRules = [],
  passthroughLogs = [],
  mockRequestTimings = [],
  wxApiMocks = null,
  usedWxStubs = []
} = {}) {
  const wx = typeof session.getWx === 'function' ? session.getWx() : session.moduleLoader?.wx;
  if (!wx) return;

  // 1. Optional wxApiMocks (e.g. getLocation, scanCode, enterprise SDK hooks)
  if (wxApiMocks && typeof wxApiMocks === 'object') {
    for (const [apiName, mockSpec] of Object.entries(wxApiMocks)) {
      if (!apiName || apiName === 'request') continue;
      const isSync = apiName.endsWith('Sync');
      wx[apiName] = (option = {}) => {
        if (!usedWxStubs.includes(apiName)) usedWxStubs.push(apiName);
        if (mockSpec && mockSpec.__fail) {
          const err = { errMsg: `${apiName}:fail ${mockSpec.__fail}` };
          if (isSync) throw new Error(err.errMsg);
          option?.fail?.(err);
          option?.complete?.(err);
          return undefined;
        }
        const payload = (mockSpec && typeof mockSpec === 'object' && !Array.isArray(mockSpec))
          ? { errMsg: `${apiName}:ok`, ...mockSpec }
          : mockSpec;
        if (isSync) return payload;
        queueMicrotask(() => {
          option?.success?.(payload);
          option?.complete?.(payload);
        });
        return payload;
      };
    }
  }

  // 2. Wrap wx.request for timing telemetry (mock + passthrough) and optional real HTTP passthrough
  if (typeof wx.request === 'function') {
    const originalRequest = wx.request.bind(wx);
    const invokeTimedOriginal = (option = {}) => {
      const url = String(option.url || '');
      const method = normalizeMethod(option.method);
      const startedAt = Date.now();
      const t0 = performance.now();
      const matchedExplicit = explicitRules.find((r) => matchesExplicitRule(r, option));
      if (matchedExplicit && matchedExplicit.error && !option.enableChunked) {
        const errText =
          typeof matchedExplicit.error === 'string'
            ? matchedExplicit.error
            : matchedExplicit.error?.message || 'mock network error';
        const errObj = {
          errMsg: errText.startsWith('request:fail') ? errText : `request:fail ${errText}`
        };
        const delayMs = Number.isFinite(matchedExplicit.delay) ? Math.max(0, Math.trunc(matchedExplicit.delay)) : 0;
        const logEntry = {
          url,
          method,
          header: { ...(option.header || {}) },
          data: option.data ?? null,
          matched: true,
          statusCode: null,
          responseData: null,
          error: errObj.errMsg,
          startedAt,
          endedAt: Date.now(),
          durationMs: 0
        };
        passthroughLogs.push(logEntry);
        const deliver = () => {
          logEntry.endedAt = Date.now();
          logEntry.durationMs = Math.round((performance.now() - t0) * 10) / 10;
          option.fail?.(errObj);
          option.complete?.(errObj);
        };
        if (delayMs > 0) {
          setTimeout(deliver, delayMs);
        } else {
          queueMicrotask(deliver);
        }
        return {
          abort() {},
          onHeadersReceived() {},
          offHeadersReceived() {},
          onChunkReceived() {},
          offChunkReceived() {}
        };
      }
      const timingRec = { url, method, startedAt, endedAt: startedAt, durationMs: 0 };
      mockRequestTimings.push(timingRec);
      let finalized = false;
      const finishTiming = () => {
        if (finalized) return;
        finalized = true;
        timingRec.endedAt = Date.now();
        timingRec.durationMs = Math.round((performance.now() - t0) * 10) / 10;
      };
      const wrappedOption = {
        ...option,
        success(res) {
          finishTiming();
          option.success?.(res);
        },
        fail(err) {
          finishTiming();
          option.fail?.(err);
        },
        complete(res) {
          finishTiming();
          option.complete?.(res);
        }
      };
      const ret = originalRequest(wrappedOption);
      // If simulator resolved synchronously without invoking callbacks (e.g. fire-and-forget), ensure non-negative end
      if (!finalized) {
        timingRec.endedAt = Date.now();
        timingRec.durationMs = Math.round((performance.now() - t0) * 10) / 10;
      }
      return ret;
    };

    wx.request = (option = {}) => {
      if (networkMode !== 'passthrough') {
        return invokeTimedOriginal(option);
      }

      const url = String(option.url || '');
      const method = normalizeMethod(option.method);

      // Explicit mocks always take precedence so tests can selectively override endpoints
      if (explicitRules.some((r) => matchesExplicitRule(r, option))) {
        return invokeTimedOriginal(option);
      }

      const reqStartedAt = Date.now();
      const reqPerfStart = performance.now();

      if (!isHostAllowed(url, allowHosts)) {
        const err = {
          errMsg: `request:fail PASSTHROUGH_HOST_BLOCKED: host for "${url}" is not in allowHosts (${JSON.stringify(allowHosts)})`
        };
        passthroughLogs.push({
          url,
          method,
          header: { ...(option.header || {}) },
          data: option.data ?? null,
          matched: false,
          passthrough: true,
          blocked: true,
          statusCode: null,
          responseData: null,
          startedAt: reqStartedAt,
          endedAt: Date.now(),
          durationMs: 0
        });
        queueMicrotask(() => {
          option.fail?.(err);
          option.complete?.(err);
        });
        return {
          abort() {},
          onHeadersReceived() {},
          offHeadersReceived() {},
          onChunkReceived() {},
          offChunkReceived() {}
        };
      }

      const controller = new AbortController();
      const headersListeners = new Set();
      const chunkListeners = new Set();
      const task = {
        abort() {
          controller.abort();
        },
        onHeadersReceived(fn) {
          if (typeof fn === 'function') headersListeners.add(fn);
        },
        offHeadersReceived(fn) {
          headersListeners.delete(fn);
        },
        onChunkReceived(fn) {
          if (typeof fn === 'function') chunkListeners.add(fn);
        },
        offChunkReceived(fn) {
          chunkListeners.delete(fn);
        }
      };

      const fetchHeaders = { ...(option.header || {}) };
      const hasBody = method !== 'GET' && method !== 'HEAD' && option.data !== undefined && option.data !== null;
      let fetchBody;
      let finalUrl = url;

      if (method === 'GET' && option.data && typeof option.data === 'object') {
        try {
          const u = new URL(url);
          for (const [k, v] of Object.entries(option.data)) {
            if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
          }
          finalUrl = u.toString();
        } catch {
          // leave url unchanged
        }
      } else if (hasBody) {
        if (typeof option.data === 'string' || option.data instanceof ArrayBuffer || ArrayBuffer.isView(option.data)) {
          fetchBody = option.data;
        } else {
          fetchBody = JSON.stringify(option.data);
          const hasCt = Object.keys(fetchHeaders).some((k) => k.toLowerCase() === 'content-type');
          if (!hasCt) fetchHeaders['content-type'] = 'application/json';
        }
      }

      (async () => {
        try {
          const resp = await fetch(finalUrl, {
            method,
            headers: fetchHeaders,
            body: fetchBody,
            signal: controller.signal
          });

          const respHeader = {};
          resp.headers.forEach((v, k) => {
            respHeader[k] = v;
          });
          for (const fn of headersListeners) {
            try {
              fn({ header: respHeader, statusCode: resp.status });
            } catch {
              // ignore listener errors
            }
          }

          if (option.enableChunked && resp.body && typeof resp.body.getReader === 'function') {
            const reader = resp.body.getReader();
            const recordedChunks = [];
            const decoder = new TextDecoder();
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              const ab = value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
              recordedChunks.push({ data: decoder.decode(value, { stream: true }), delay: 5 });
              for (const fn of chunkListeners) {
                try {
                  fn({ data: ab });
                } catch {
                  // ignore
                }
              }
            }
            passthroughLogs.push({
              url: finalUrl,
              method,
              header: fetchHeaders,
              data: option.data ?? null,
              matched: true,
              passthrough: true,
              statusCode: resp.status,
              responseHeader: respHeader,
              responseData: '',
              chunks: recordedChunks,
              startedAt: reqStartedAt,
              endedAt: Date.now(),
              durationMs: Math.round((performance.now() - reqPerfStart) * 10) / 10
            });
            const resObj = { data: '', statusCode: resp.status, header: respHeader, errMsg: 'request:ok' };
            option.success?.(resObj);
            option.complete?.(resObj);
            return;
          }

          const rawText = await resp.text();
          let parsedData = rawText;
          const ct = (respHeader['content-type'] || '').toLowerCase();
          if (option.dataType !== 'text' && (ct.includes('json') || /^[\s]*[\[{]/.test(rawText))) {
            try {
              parsedData = JSON.parse(rawText);
            } catch {
              parsedData = rawText;
            }
          }

          passthroughLogs.push({
            url: finalUrl,
            method,
            header: fetchHeaders,
            data: option.data ?? null,
            matched: true,
            passthrough: true,
            statusCode: resp.status,
            responseHeader: respHeader,
            responseData: parsedData,
            startedAt: reqStartedAt,
            endedAt: Date.now(),
            durationMs: Math.round((performance.now() - reqPerfStart) * 10) / 10
          });
          const resObj = {
            data: parsedData,
            statusCode: resp.status,
            header: respHeader,
            errMsg: 'request:ok'
          };
          option.success?.(resObj);
          option.complete?.(resObj);
        } catch (err) {
          passthroughLogs.push({
            url: finalUrl,
            method,
            header: fetchHeaders,
            data: option.data ?? null,
            matched: false,
            passthrough: true,
            statusCode: null,
            responseData: null,
            error: String(err?.message || err),
            startedAt: reqStartedAt,
            endedAt: Date.now(),
            durationMs: Math.round((performance.now() - reqPerfStart) * 10) / 10
          });
          const failObj = { errMsg: `request:fail ${err?.message || err}` };
          option.fail?.(failObj);
          option.complete?.(failObj);
        }
      })();

      return task;
    };
  }
}

/**
 * Converts recorded networkLogs from a run into a redacted, deterministic
 * replayable mock fixture JSON structure.
 */
export function buildRecordedMocksFixture(results = [], { redact = true } = {}) {
  const grouped = new Map();

  for (const r of results) {
    for (const entry of r.networkLogs || []) {
      if (!entry.url || entry.blocked || entry.statusCode == null) continue;
      const method = normalizeMethod(entry.method);
      let urlKey = entry.url;
      let urlRegex = escapeRegex(entry.url);
      try {
        const parsed = new URL(entry.url);
        // Strip dynamic host/port into pathname + sorted query so replay works across staging/CI
        const pathAndQuery = `${parsed.pathname}${parsed.search}`;
        urlKey = `${method} ${pathAndQuery}`;
        urlRegex = escapeRegex(pathAndQuery);
      } catch {
        urlKey = `${method} ${entry.url}`;
      }

      const payload = redact ? redactSensitiveData(entry.responseData) : entry.responseData;
      const chunks = Array.isArray(entry.chunks)
        ? entry.chunks.map((c) => ({ data: redact ? redactSensitiveData(c.data) : c.data, delay: c.delay ?? 5 }))
        : undefined;
      const header = redact ? redactSensitiveData(entry.responseHeader || { 'content-type': 'application/json' }) : (entry.responseHeader || { 'content-type': 'application/json' });

      if (!grouped.has(urlKey)) {
        grouped.set(urlKey, {
          urlRegex,
          method,
          statusCode: entry.statusCode ?? 200,
          header,
          ...(chunks ? { chunks, response: '' } : { response: payload }),
          _responses: [payload]
        });
      } else {
        const existing = grouped.get(urlKey);
        if (!chunks) {
          existing._responses.push(payload);
        }
      }
    }
  }

  const rules = [...grouped.values()].map((item) => {
    const { _responses, ...rest } = item;
    // If multiple distinct responses were observed for the same endpoint, preserve them as a sequence
    if (_responses.length > 1) {
      const serialized = _responses.map((x) => JSON.stringify(x));
      if (new Set(serialized).size > 1) {
        return { ...rest, sequence: _responses };
      }
    }
    return rest;
  });

  return {
    schemaVersion: 1,
    recordedAt: new Date().toISOString(),
    redacted: Boolean(redact),
    ruleCount: rules.length,
    rules
  };
}

export async function loadReplayMocks(filePath) {
  const abs = path.resolve(filePath);
  const raw = JSON.parse(await fs.readFile(abs, 'utf8'));
  const rules = Array.isArray(raw) ? raw : Array.isArray(raw.rules) ? raw.rules : [];
  return { path: abs, rules };
}

/**
 * Summarizes unmatched wx.request calls across case results or raw request logs and
 * emits deduplicated, ready-to-paste mock rule templates to accelerate onboarding.
 */
export function buildMissingMockSuggestions(resultsOrLogs = []) {
  const grouped = new Map();
  const pushLog = (entry, caseId = null) => {
    if (!entry || entry.matched !== false || !entry.url) return;
    const method = normalizeMethod(entry.method);
    let urlPattern = escapeRegex(String(entry.url).split('?')[0]);
    let displayPath = String(entry.url).split('?')[0];
    try {
      const parsed = new URL(entry.url);
      displayPath = parsed.pathname || entry.url;
      urlPattern = escapeRegex(displayPath);
    } catch {
      // keep fallback
    }
    const key = `${method} ${displayPath}`;
    if (!grouped.has(key)) {
      grouped.set(key, {
        method,
        pathname: displayPath,
        sampleUrl: redactUrl(String(entry.url)),
        count: 1,
        caseIds: caseId ? [caseId] : [],
        suggestedMock: {
          urlRegex: urlPattern,
          method,
          response: { code: 0, data: {} }
        }
      });
    } else {
      const item = grouped.get(key);
      item.count += 1;
      if (caseId && !item.caseIds.includes(caseId) && item.caseIds.length < 10) {
        item.caseIds.push(caseId);
      }
    }
  };

  for (const item of resultsOrLogs || []) {
    if (item && Array.isArray(item.networkLogs)) {
      for (const log of item.networkLogs) pushLog(log, item.caseId || null);
    } else {
      pushLog(item, null);
    }
  }

  const unmatched = [...grouped.values()].sort((a, b) => b.count - a.count);
  return {
    totalUnmatchedEndpoints: unmatched.length,
    totalUnmatchedCalls: unmatched.reduce((acc, u) => acc + u.count, 0),
    endpoints: unmatched.slice(0, 30),
    suggestedMocks: unmatched.slice(0, 30).map((u) => u.suggestedMock)
  };
}
