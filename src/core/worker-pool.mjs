import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { registerCleanup } from './lifecycle.mjs';

const WORKER_ENTRY_PATH = fileURLToPath(new URL('./worker-entry.mjs', import.meta.url));

function makeSyntheticOutcome({ tc, iteration, evidenceLevel, status, code, message, kind }) {
  return {
    caseResult: {
      caseId: tc.id,
      ac: tc.ac,
      route: tc.route,
      iteration,
      attempt: 0,
      retryCount: 0,
      flaky: false,
      expectedFail: null,
      status,
      evidenceLevel,
      runtimeIdentity: null,
      steps: [],
      assertions: [],
      screenshots: [],
      networkLogs: [],
      storageFinal: {},
      pageDataFinal: null,
      tracePath: null,
      diagnostics: [],
      unhandledRejections: [],
      cleanupWarning: null,
      errorMessage: message,
      errorStack: null,
      lastWxmlSnippet: null,
      extractedVars: {},
      durationMs: 0
    },
    rawNetworkLogs: [],
    events: [
      {
        id: randomUUID(),
        at: new Date().toISOString(),
        caseId: tc.id,
        iteration,
        kind,
        ...(code ? { code } : {}),
        message
      }
    ],
    assertionRows: [],
    evidenceIndex: [],
    runtimeIdentities: []
  };
}

/**
 * Multi-core child-process worker pool with dynamic work-stealing over Node IPC.
 * Each worker runs in its own V8 process (true CPU parallelism for heavy WXML renders)
 * and reuses a warm cachedProject + Chromium instance across all tasks assigned to it.
 */
export async function runTasksInWorkerPool({
  tasks,
  workerCount,
  initPayload,
  evidenceLevel,
  globalDeadline,
  globalTimeoutMs,
  maxFailures
}) {
  const taskOutputs = new Array(tasks.length);
  const workerGlobalEvents = [];
  const workerPids = [];
  let totalLoadMs = 0;
  let totalInteractionMs = 0;
  let totalScreenshotMs = 0;
  let nextIdx = 0;
  let nonPassingCount = 0;
  let completedCount = 0;

  const actualWorkers = Math.max(1, Math.min(workerCount, tasks.length));
  const activeChildren = new Set();
  const unregisterPoolCleanup = registerCleanup('worker-pool', async () => {
    const victims = [...activeChildren];
    activeChildren.clear();
    for (const child of victims) {
      try {
        if (!child.killed && child.exitCode === null) child.kill('SIGTERM');
      } catch {
        // ignore
      }
    }
    if (victims.length === 0) return;
    await new Promise((resolve) => {
      const t = setTimeout(() => {
        for (const child of victims) {
          try {
            if (child.exitCode === null) child.kill('SIGKILL');
          } catch {
            // ignore
          }
        }
        resolve();
      }, 800);
      if (typeof t.unref === 'function') t.unref();
    });
  });

  function takeNextTaskOrFinishLocally() {
    while (nextIdx < tasks.length) {
      const idx = nextIdx;
      nextIdx += 1;
      const task = tasks[idx];
      if (Date.now() >= globalDeadline) {
        taskOutputs[idx] = makeSyntheticOutcome({
          tc: task.tc,
          iteration: task.iteration,
          evidenceLevel,
          status: 'ERROR',
          code: 'GLOBAL_TIMEOUT',
          message: `GLOBAL_TIMEOUT: exceeded ${globalTimeoutMs}ms`,
          kind: 'error'
        });
        nonPassingCount += 1;
        completedCount += 1;
        continue;
      }
      if (maxFailures > 0 && nonPassingCount >= maxFailures) {
        taskOutputs[idx] = makeSyntheticOutcome({
          tc: task.tc,
          iteration: task.iteration,
          evidenceLevel,
          status: 'SKIPPED',
          code: 'MAX_FAILURES_REACHED',
          message: `SKIPPED: maxFailures (${maxFailures}) reached`,
          kind: 'skipped'
        });
        completedCount += 1;
        continue;
      }
      return { taskIndex: idx, ...task };
    }
    return null;
  }

  const workerPromises = Array.from({ length: actualWorkers }, () => {
    return new Promise((resolve, reject) => {
      const child = fork(WORKER_ENTRY_PATH, [], {
        stdio: ['ignore', 'ignore', 'pipe', 'ipc'],
        env: process.env
      });
      activeChildren.add(child);
      if (child.stderr) {
        child.stderr.on('data', (chunk) => {
          process.stderr.write(chunk);
        });
      }

      let inFlight = null;
      let shuttingDown = false;
      let settled = false;
      let shutdownTimer = null;
      const done = (err) => {
        if (settled) return;
        settled = true;
        if (shutdownTimer) {
          clearTimeout(shutdownTimer);
          shutdownTimer = null;
        }
        if (err) reject(err);
        else resolve();
      };

      const dispatchNext = () => {
        const next = takeNextTaskOrFinishLocally();
        if (!next) {
          shuttingDown = true;
          shutdownTimer = setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // ignore
            }
            done();
          }, 10000);
          if (typeof shutdownTimer.unref === 'function') shutdownTimer.unref();
          try {
            child.send({ type: 'shutdown' });
          } catch {
            done();
          }
          return;
        }
        inFlight = next;
        child.send({
          type: 'run-task',
          taskIndex: next.taskIndex,
          iteration: next.iteration,
          tc: next.tc
        });
      };

      child.on('message', (msg) => {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'ready') {
          if (msg.pid) workerPids.push(msg.pid);
          dispatchNext();
          return;
        }
        if (msg.type === 'init-error') {
          done(new Error(`WORKER_INIT_ERROR: ${msg.message}`));
          return;
        }
        if (msg.type === 'task-result') {
          inFlight = null;
          taskOutputs[msg.taskIndex] = msg.out;
          completedCount += 1;
          if (msg.timingsDelta) {
            totalLoadMs += msg.timingsDelta.loadMs || 0;
            totalInteractionMs += msg.timingsDelta.interactionMs || 0;
            totalScreenshotMs += msg.timingsDelta.screenshotMs || 0;
          }
          const st = msg.out?.caseResult?.status;
          if (st && st !== 'PASS' && st !== 'FLAKY' && st !== 'EXPECTED_FAIL') {
            nonPassingCount += 1;
          }
          dispatchNext();
          return;
        }
        if (msg.type === 'task-error') {
          const failedTask = inFlight || { taskIndex: msg.taskIndex, ...tasks[msg.taskIndex] };
          inFlight = null;
          taskOutputs[failedTask.taskIndex] = makeSyntheticOutcome({
            tc: failedTask.tc,
            iteration: failedTask.iteration,
            evidenceLevel,
            status: 'ERROR',
            code: 'WORKER_TASK_ERROR',
            message: `WORKER_TASK_ERROR: ${msg.message}`,
            kind: 'error'
          });
          nonPassingCount += 1;
          completedCount += 1;
          dispatchNext();
          return;
        }
        if (msg.type === 'shutdown-ack') {
          if (Array.isArray(msg.globalEvents)) {
            workerGlobalEvents.push(...msg.globalEvents);
          }
        }
      });

      child.on('error', (err) => {
        if (inFlight) {
          taskOutputs[inFlight.taskIndex] = makeSyntheticOutcome({
            tc: inFlight.tc,
            iteration: inFlight.iteration,
            evidenceLevel,
            status: 'ERROR',
            code: 'WORKER_IPC_ERROR',
            message: `WORKER_IPC_ERROR: ${err.message}`,
            kind: 'error'
          });
          inFlight = null;
          nonPassingCount += 1;
          completedCount += 1;
        }
        done();
      });

      child.on('exit', (code, signal) => {
        activeChildren.delete(child);
        if (!shuttingDown && inFlight) {
          taskOutputs[inFlight.taskIndex] = makeSyntheticOutcome({
            tc: inFlight.tc,
            iteration: inFlight.iteration,
            evidenceLevel,
            status: 'ERROR',
            code: 'WORKER_CRASHED',
            message: `WORKER_CRASHED: exit=${code} signal=${signal || 'none'}`,
            kind: 'error'
          });
          inFlight = null;
          nonPassingCount += 1;
          completedCount += 1;
        }
        done();
      });

      child.send({
        type: 'init',
        payload: {
          ...initPayload,
          globalDeadline: Number.isFinite(globalDeadline) ? globalDeadline : null
        }
      });
    });
  });

  try {
    await Promise.all(workerPromises);
  } finally {
    unregisterPoolCleanup();
  }

  // Drain any remaining tasks if all workers terminated early
  while (nextIdx < tasks.length) {
    const idx = nextIdx;
    nextIdx += 1;
    const task = tasks[idx];
    if (!taskOutputs[idx]) {
      taskOutputs[idx] = makeSyntheticOutcome({
        tc: task.tc,
        iteration: task.iteration,
        evidenceLevel,
        status: 'ERROR',
        code: 'WORKER_POOL_EXHAUSTED',
        message: 'WORKER_POOL_EXHAUSTED: no active workers remained to execute task',
        kind: 'error'
      });
    }
  }

  return {
    taskOutputs,
    globalEvents: workerGlobalEvents,
    timings: {
      loadMs: totalLoadMs,
      interactionMs: totalInteractionMs,
      screenshotMs: totalScreenshotMs
    },
    workerPids
  };
}
