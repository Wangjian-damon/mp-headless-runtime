import { createHeadlessLogicProvider } from '../providers/headless-logic.mjs';
import { createBrowserVisualProvider } from '../providers/browser-visual.mjs';
import { createTaskExecutor } from './runner.mjs';
import { loadTestConfig, resolveProjectRunConfig } from './config.mjs';

// Keep stdout clean; redirect any mini-program console output to stderr
console.log = (...args) => console.error(...args);
console.info = (...args) => console.error(...args);
console.debug = (...args) => console.error(...args);
console.warn = (...args) => console.error(...args);

let provider = null;
let executor = null;
let exiting = false;

function createWorkerProvider(spec) {
  if (spec?.name === 'browser-visual') {
    return createBrowserVisualProvider(spec.options || {});
  }
  return createHeadlessLogicProvider();
}

function sendIpc(msg) {
  if (typeof process.send !== 'function' || !process.connected) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    try {
      process.send(msg, () => resolve());
    } catch {
      resolve();
    }
  });
}

async function shutdown(code = 0) {
  if (exiting) return;
  exiting = true;
  try {
    executor?.removeRejectionListener();
  } catch {
    // ignore
  }
  if (provider && typeof provider.dispose === 'function') {
    try {
      await provider.dispose();
    } catch {
      // ignore
    }
  }
  process.exit(code);
}

process.once('SIGINT', () => {
  void shutdown(130);
});
process.once('SIGTERM', () => {
  void shutdown(143);
});

process.on('message', async (msg) => {
  if (!msg || typeof msg !== 'object') return;

  if (msg.type === 'init') {
    try {
      const cfg = msg.payload;
      provider = createWorkerProvider(cfg.providerSpec);
      if (typeof provider.beginRun === 'function') {
        await provider.beginRun(cfg.root);
      }

      let requestCodec = null;
      if (cfg.configPath) {
        try {
          const loaded = await loadTestConfig({ configPath: cfg.configPath });
          const resolved = resolveProjectRunConfig(loaded, cfg.projectName || null);
          if (resolved?.requestCodec && typeof resolved.requestCodec === 'object') {
            requestCodec = resolved.requestCodec;
          }
        } catch {
          // ignore if config cannot be reloaded inside worker
        }
      }

      executor = createTaskExecutor({
        root: cfg.root,
        dir: cfg.dir,
        runId: cfg.runId,
        provider,
        caps: provider.capabilities(),
        effectiveContract: cfg.effectiveContract,
        runtimeOptions: cfg.runtimeOptions,
        traceMode: cfg.traceMode,
        retries: cfg.retries,
        caseTimeoutMs: cfg.caseTimeoutMs,
        globalTimeoutMs: cfg.globalTimeoutMs,
        globalDeadline: cfg.globalDeadline === null ? Infinity : cfg.globalDeadline,
        maxFailures: 0, // Master coordinates global fail-fast across all workers
        expectedRuntimeNonce: cfg.expectedRuntimeNonce,
        strictMocks: cfg.strictMocks,
        updateBaselines: cfg.updateBaselines,
        updateSnapshots: cfg.updateSnapshots,
        uxAudit: cfg.uxAudit || false,
        requestCodec
      });
      executor.installRejectionListener();
      process.send?.({ type: 'ready', pid: process.pid });
    } catch (err) {
      process.send?.({
        type: 'init-error',
        message: String(err?.message || err),
        stack: err?.stack || null
      });
      await shutdown(1);
    }
    return;
  }

  if (msg.type === 'run-task') {
    if (!executor) {
      process.send?.({
        type: 'task-error',
        taskIndex: msg.taskIndex,
        message: 'worker received run-task before init completed'
      });
      return;
    }
    try {
      const beforeTimings = executor.getTimings();
      const out = await executor.executeTask({ iteration: msg.iteration, tc: msg.tc });
      const afterTimings = executor.getTimings();
      process.send?.({
        type: 'task-result',
        taskIndex: msg.taskIndex,
        out,
        timingsDelta: {
          loadMs: afterTimings.loadMs - beforeTimings.loadMs,
          interactionMs: afterTimings.interactionMs - beforeTimings.interactionMs,
          screenshotMs: afterTimings.screenshotMs - beforeTimings.screenshotMs
        }
      });
    } catch (err) {
      process.send?.({
        type: 'task-error',
        taskIndex: msg.taskIndex,
        message: String(err?.message || err),
        stack: err?.stack || null
      });
    }
    return;
  }

  if (msg.type === 'shutdown') {
    const globalEvents = executor ? executor.getGlobalEvents() : [];
    await sendIpc({ type: 'shutdown-ack', globalEvents });
    await shutdown(0);
  }
});
