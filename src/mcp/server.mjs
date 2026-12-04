import { getRuntimeMetadata } from '../core/runtime-meta.mjs';
import { createMcpToolset } from './tools.mjs';

const SUPPORTED_PROTOCOL_VERSIONS = new Set(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);

/**
 * Starts a zero-dependency, standards-compliant MCP (Model Context Protocol) JSON-RPC 2.0
 * stdio server supporting both newline-delimited JSON (MCP standard) and Content-Length framing.
 */
export async function startMcpStdioServer({ input = process.stdin, output = process.stdout } = {}) {
  const runtimeMeta = await getRuntimeMetadata();
  const toolset = createMcpToolset();

  let framingMode = 'ndjson'; // automatically switches to 'lsp' if Content-Length headers arrive
  let rawBuf = Buffer.alloc(0);
  let closed = false;
  let shuttingDown = false;

  const sendMessage = (msg) => {
    if (closed) return;
    const payload = JSON.stringify(msg);
    if (framingMode === 'lsp') {
      const byteLen = Buffer.byteLength(payload, 'utf8');
      output.write(`Content-Length: ${byteLen}\r\n\r\n${payload}`);
    } else {
      output.write(`${payload}\n`);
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
            'WeChat Mini Program Playwright-grade headless runtime & quality gate MCP server. Call mp_launch to open a compiled mini-program artifact (dist/weapp or native root), inspect UI via mp_snapshot (compact semantic tree with ref IDs e1, e2...), interact via mp_act, inspect live state via mp_inspect_state, capture Chromium screenshots via mp_screenshot, run live UX audits (overflow, tap target size, WCAG contrast, setData payload) via mp_ux_audit (provider=browser-visual), and run SHA-256 sealed quality gates + compact ai-summary.json via mp_verify_gate.'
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

      // Detect Content-Length header framing (LSP / legacy MCP clients)
      if (rawBuf.subarray(0, 15).toString('ascii').toLowerCase().startsWith('content-length:')) {
        const sepIdx = rawBuf.indexOf('\r\n\r\n');
        if (sepIdx === -1) break; // wait for complete header
        const headerStr = rawBuf.subarray(0, sepIdx).toString('ascii');
        const m = /content-length:\s*(\d+)/i.exec(headerStr);
        if (!m) {
          rawBuf = rawBuf.subarray(sepIdx + 4);
          continue;
        }
        const contentLen = Number(m[1]);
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
      if (nlIdx === -1) break;
      const line = rawBuf.subarray(0, nlIdx).toString('utf8');
      rawBuf = rawBuf.subarray(nlIdx + 1);
      enqueueMessage(line);
    }
  }

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    await processingChain.catch(() => {});
    closed = true;
    await toolset.closeAll();
  };

  input.on('data', (chunk) => {
    rawBuf = Buffer.concat([rawBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
    drainBuffer();
  });

  input.on('end', () => {
    if (rawBuf.length > 0) {
      enqueueMessage(rawBuf.toString('utf8'));
      rawBuf = Buffer.alloc(0);
    }
    shutdown().catch(() => {});
  });

  process.once('SIGINT', () => {
    shutdown().finally(() => process.exit(0));
  });
  process.once('SIGTERM', () => {
    shutdown().finally(() => process.exit(0));
  });

  return { shutdown, toolset };
}
