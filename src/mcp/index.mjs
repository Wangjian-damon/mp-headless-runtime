#!/usr/bin/env node
// Reserve stdout exclusively for MCP JSON-RPC frames; redirect all mini-program / runtime logs to stderr.
console.log = (...args) => console.error(...args);
console.info = (...args) => console.error(...args);
console.debug = (...args) => console.error(...args);
console.warn = (...args) => console.error(...args);

const { startMcpStdioServer } = await import('./server.mjs');

startMcpStdioServer().catch((err) => {
  console.error(`[mp-headless-mcp] fatal error: ${err?.stack || err}`);
  process.exit(1);
});
