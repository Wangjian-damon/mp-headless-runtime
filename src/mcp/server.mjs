import { getRuntimeMetadata } from '../core/runtime-meta.mjs';
import { runCleanups } from '../core/lifecycle.mjs';
import { createMcpToolset } from './tools.mjs';

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);

function raceWithTimeout(promise, ms) {
  const effectiveMs = Math.max(20, Number(ms) || 5000);
  let timer = null;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(resolve, effectiveMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([Promise.resolve(promise).catch(() => {}), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

/**
 * Starts a zero-dependency, standards-compliant MCP (Model Context Protocol) JSON-RPC 2.0
 * stdio server supporting both newline-delimited JSON (MCP standard) and Content-Length framing.
 */
export async function startMcpStdioServer({
  input = process.stdin,
  output = process.stdout,
  maxFrameBytes = 16 * 1024 * 1024,
  shutdownTimeoutMs = 5000
} = {}) {
  const runtimeMeta = await getRuntimeMetadata();
  const toolset = createMcpToolset();

  let framingMode = 'ndjson'; // automatically switches to 'lsp' if Content-Length headers arrive
  let rawBuf = Buffer.alloc(0);
  let closed = false;
  let shutdownPromise = null;

  const sendMessage = (msg) => {
    if (closed || output.destroyed || output.writableEnded) return;
    const payload = JSON.stringify(msg);
    try {
      if (framingMode === 'lsp') {
        const byteLen = Buffer.byteLength(payload, 'utf8');
        output.write(`Content-Length: ${byteLen}\r\n\r\n${payload}`);
      } else {
        output.write(`${payload}\n`);
      }
    } catch (err) {
      if (err?.code === 'EPIPE' || err?.code === 'ERR_STREAM_DESTROYED' || err?.code === 'ERR_STREAM_WRITE_AFTER_END') {
        closed = true;
        void shutdown();
        return;
      }
      throw err;
    }
  };

  const sendResult = (id, result) => sendMessage({ jsonrpc: '2.0', id, result });
  const sendError = (id, code, message, data) =>
    sendMessage({ jsonrpc: '2.0', id, error: { code, message, ...(data !== undefined ? { data } : {}) } });

  async function handleJsonRpc(msg) {
    if (!msg || typeof msg !== 'object') return;
    const { id, method, params } = msg;
    const isNotification = id === undefined || id === null;

    try {
      if (method === 'initialize') {
        const requested = params?.protocolVersion;
        const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.has(requested) ? requested : '2024-11-05';
        sendResult(id, {
          protocolVersion,
          capabilities: {
            tools: { listChanged: false }
          },
          serverInfo: {
            name: runtimeMeta.name || 'mp-headless-runtime',
            version: runtimeMeta.version || '0.14.0'
          },
          instructions:
            'WeChat Mini Program Playwright-grade headless runtime & AI coding fast-loop MCP server (14 tools). Typical loop: mp_launch (supports headless-logic / browser-visual / hybrid + device presets) -> edit & rebuild code -> mp_reload (auto-invalidates stale cache while keeping Chromium warm and returns semantic diff) -> mp_act / mp_screenshot / mp_ux_audit -> mp_verify_gate (contract or .spec.ts/.spec.mjs). Always inspect handoff.handoffRequired and hand off Skyline, strict native components, or real payment/hardware flows to official-ide or physical devices instead of faking coverage.'
        });
        return;
      }

      if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
        return;
      }

      if (method === 'ping') {
        if (!isNotification) sendResult(id, {});
        return;
      }

      if (method === 'tools/list') {
        sendResult(id, { tools: toolset.toolDefinitions });
        return;
      }

      if (method === 'tools/call') {
        const toolName = params?.name;
        const toolArgs = params?.arguments ?? {};
        if (typeof toolName !== 'string' || !toolName) {
          sendError(id, -32602, 'tools/call requires non-empty params.name');
          return;
        }
        const res = await toolset.callTool(toolName, toolArgs);
        sendResult(id, res);
        return;
      }

      if (method === 'resources/list') {
        sendResult(id, { resources: [] });
        return;
      }

      if (method === 'prompts/list') {
        sendResult(id, { prompts: [] });
        return;
      }

      if (!isNotification) {
        sendError(id, -32601, `Method not found: ${method}`);
      }
    } catch (err) {
      if (!isNotification) {
        sendError(id, -32603, String(err?.message || err));
      }
    }
  }

  let processingChain = Promise.resolve();
  const enqueueMessage = (jsonText) => {
    const trimmed = jsonText.trim();
    if (!trimmed) return;
    processingChain = processingChain.then(async () => {
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch (err) {
        sendError(null, -32700, `Parse error: ${err.message}`);
        return;
      }
      await handleJsonRpc(parsed);
    });
  };

  function drainBuffer() {
    while (rawBuf.length > 0) {
      // Skip leading blank CR/LF between messages
      let offset = 0;
      while (offset < rawBuf.length && (rawBuf[offset] === 0x0d || rawBuf[offset] === 0x0a)) {
        offset += 1;
      }
      if (offset > 0) rawBuf = rawBuf.subarray(offset);
      if (rawBuf.length === 0) break;

      // Detect LSP / legacy MCP header framing regardless of header order (e.g. Content-Type before Content-Length)
      const firstByte = rawBuf[0];
      const looksLikeJsonStart = firstByte === 0x7b /* '{' */ || firstByte === 0x5b /* '[' */;
      const headProbe = looksLikeJsonStart ? '' : rawBuf.subarray(0, Math.min(rawBuf.length, 64)).toString('ascii');
      const isLspHeader =
        !looksLikeJsonStart &&
        (/^[A-Za-z][A-Za-z0-9-]*:\s*/.test(headProbe) ||
          (rawBuf.indexOf(0x0a) === -1 && /^[A-Za-z][A-Za-z0-9-]*$/.test(headProbe)));

      if (isLspHeader) {
        const sepIdx = rawBuf.indexOf('\r\n\r\n');
        if (sepIdx === -1) {
          if (rawBuf.length > maxFrameBytes) {
            sendError(null, -32600, `Invalid Request: frame exceeds maxFrameBytes (${maxFrameBytes})`);
            rawBuf = Buffer.alloc(0);
          }
          break; // wait for complete header
        }
        const headerStr = rawBuf.subarray(0, sepIdx).toString('ascii');
        const m = /(?:^|\r\n)content-length:\s*(\d+)\s*(?:\r\n|$)/i.exec(headerStr);
        if (!m) {
          rawBuf = rawBuf.subarray(sepIdx + 4);
          continue;
        }
        const contentLen = Number(m[1]);
        if (!Number.isSafeInteger(contentLen) || contentLen < 0 || contentLen > maxFrameBytes) {
          sendError(null, -32600, `Invalid Request: Content-Length exceeds maxFrameBytes (${maxFrameBytes})`);
          rawBuf = Buffer.alloc(0);
          return;
        }
        const bodyStart = sepIdx + 4;
        if (rawBuf.length < bodyStart + contentLen) break; // wait for complete body
        framingMode = 'lsp';
        const bodyText = rawBuf.subarray(bodyStart, bodyStart + contentLen).toString('utf8');
        rawBuf = rawBuf.subarray(bodyStart + contentLen);
        enqueueMessage(bodyText);
        continue;
      }

      // Standard MCP stdio newline-delimited JSON
      const nlIdx = rawBuf.indexOf(0x0a);
      if (nlIdx === -1) {
        if (rawBuf.length > maxFrameBytes) {
          sendError(null, -32600, `Invalid Request: frame exceeds maxFrameBytes (${maxFrameBytes})`);
          rawBuf = Buffer.alloc(0);
        }
        break;
      }
      if (nlIdx > maxFrameBytes) {
        sendError(null, -32600, `Invalid Request: frame exceeds maxFrameBytes (${maxFrameBytes})`);
        rawBuf = rawBuf.subarray(nlIdx + 1);
        continue;
      }
      const line = rawBuf.subarray(0, nlIdx).toString('utf8');
      rawBuf = rawBuf.subarray(nlIdx + 1);
      enqueueMessage(line);
    }
  }

  let onOutputError;
  let onInputError;
  let onInputData;
  let onInputEnd;
  let onSigint;
  let onSigterm;

  const detachListeners = () => {
    output.off?.('error', onOutputError);
    input.off?.('error', onInputError);
    input.off?.('data', onInputData);
    input.off?.('end', onInputEnd);
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  };

  const shutdown = () => {
    if (shutdownPromise) return shutdownPromise;
    shutdownPromise = (async () => {
      detachListeners();
      await raceWithTimeout(processingChain, Math.min(2000, shutdownTimeoutMs));
      closed = true;
      await raceWithTimeout(toolset.closeAll(), shutdownTimeoutMs);
      await raceWithTimeout(
        runCleanups('mcp-shutdown', { timeoutMs: Math.min(1500, shutdownTimeoutMs) }),
        Math.min(1500, shutdownTimeoutMs)
      );
    })();
    return shutdownPromise;
  };

  onOutputError = () => {
    closed = true;
    void shutdown();
  };

  onInputError = () => {
    void shutdown();
  };

  onInputData = (chunk) => {
    rawBuf = Buffer.concat([rawBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    drainBuffer();
  };

  onInputEnd = () => {
    if (rawBuf.length > 0) {
      if (rawBuf.length <= maxFrameBytes) {
        enqueueMessage(rawBuf.toString('utf8'));
      } else {
        sendError(null, -32600, `Invalid Request: frame exceeds maxFrameBytes (${maxFrameBytes})`);
      }
      rawBuf = Buffer.alloc(0);
    }
    void shutdown();
  };

  onSigint = () => {
    void shutdown().finally(() => process.exit(0));
  };

  onSigterm = () => {
    void shutdown().finally(() => process.exit(0));
  };

  output.on('error', onOutputError);
  input.on('error', onInputError);
  input.on('data', onInputData);
  input.on('end', onInputEnd);
  process.once('SIGINT', onSigint);
  process.once('SIGTERM', onSigterm);

  return { shutdown, toolset };
}
