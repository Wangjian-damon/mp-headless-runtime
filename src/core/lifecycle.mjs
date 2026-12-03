/**
 * Process lifecycle & graceful signal cleanup registry.
 *
 * Ensures headless Chromium browsers, multi-core worker child processes, and
 * temporary resources are deterministically torn down when the user presses
 * Ctrl+C (SIGINT) or a CI runner sends SIGTERM.
 */

const cleanups = new Map();
let nextCleanupId = 1;
let signalsInstalled = false;
let cleanupPromise = null;

/**
 * Register a teardown callback to run on SIGINT/SIGTERM or explicit shutdown.
 * Returns an idempotent `unregister()` function to call upon normal completion.
 */
export function registerCleanup(label, fn) {
  if (typeof fn !== 'function') return () => {};
  const id = nextCleanupId++;
  cleanups.set(id, { label: String(label || `cleanup-${id}`), fn });
  return () => {
    cleanups.delete(id);
  };
}

/**
 * Number of currently active registered cleanups (for diagnostics & tests).
 */
export function getActiveCleanupCount() {
  return cleanups.size;
}

/**
 * Execute all currently registered cleanups in LIFO order with a bounded timeout.
 * Re-entrant safe: concurrent calls await the same teardown cycle.
 */
export async function runCleanups(reason = 'shutdown', { timeoutMs = 4500 } = {}) {
  if (cleanupPromise) return cleanupPromise;
  const entries = [...cleanups.entries()].reverse();
  cleanups.clear();
  if (entries.length === 0) return { reason, ran: 0, errors: [] };

  cleanupPromise = (async () => {
    const errors = [];
    const runAll = Promise.allSettled(
      entries.map(async ([, entry]) => {
        try {
          await entry.fn(reason);
        } catch (err) {
          errors.push({ label: entry.label, message: String(err?.message || err) });
        }
      })
    );

    let timer = null;
    try {
      await Promise.race([
        runAll,
        new Promise((resolve) => {
          timer = setTimeout(resolve, Math.max(50, timeoutMs));
        })
      ]);
    } finally {
      if (timer) clearTimeout(timer);
      cleanupPromise = null;
    }

    return { reason, ran: entries.length, errors };
  })();

  return cleanupPromise;
}

/**
 * Idempotently install POSIX SIGINT / SIGTERM handlers that drain registered
 * cleanups before exiting with standard signal exit codes (130 / 143).
 */
export function installSignalHandlers() {
  if (signalsInstalled) return;
  signalsInstalled = true;

  const handleSignal = (signal, exitCode) => {
    void runCleanups(signal).finally(() => {
      process.exit(exitCode);
    });
  };

  process.once('SIGINT', () => handleSignal('SIGINT', 130));
  process.once('SIGTERM', () => handleSignal('SIGTERM', 143));
}
