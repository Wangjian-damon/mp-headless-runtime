import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { redactString } from '../core/redaction.mjs';
import { registerCleanup } from '../core/lifecycle.mjs';

const UNSAFE_META_RE = /[;&|$`<>()\n\r\0]/;
const DISALLOWED_SHELL_BINS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'csh',
  'tcsh',
  'fish',
  'ash',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
  'wsl',
  'wsl.exe'
]);
const TAIL_LIMIT = 4000;
const BUFFER_CAP = 16000;
const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_TIMEOUT_MS = 600_000;

function makeUnsafeCommandError(message) {
  const err = new Error(message);
  err.code = 'UNSAFE_BUILD_COMMAND';
  return err;
}

export function parseSafeBuildCommand(command) {
  if (typeof command !== 'string') {
    throw makeUnsafeCommandError('buildCommand must be a non-empty string.');
  }
  if (command.includes('\0')) {
    throw makeUnsafeCommandError('buildCommand contains disallowed NUL byte.');
  }
  const raw = command.trim();
  if (!raw) {
    throw makeUnsafeCommandError('buildCommand must not be empty.');
  }
  if (UNSAFE_META_RE.test(raw)) {
    throw makeUnsafeCommandError(
      'buildCommand contains disallowed shell metacharacters (;&|$`<>() or newlines). Pass a single direct build command without shell chaining.'
    );
  }

  const tokens = [];
  let current = '';
  let quote = null;
  let hasToken = false;

  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === ' ' || ch === '\t') {
      if (hasToken) {
        tokens.push(current);
        current = '';
        hasToken = false;
      }
      continue;
    }
    current += ch;
    hasToken = true;
  }

  if (quote) {
    throw makeUnsafeCommandError('buildCommand contains an unclosed quote.');
  }
  if (hasToken) {
    tokens.push(current);
  }
  if (tokens.length === 0 || !tokens[0]) {
    throw makeUnsafeCommandError('buildCommand must resolve to an executable and optional arguments.');
  }

  const [bin, ...args] = tokens;
  const baseBin = path.basename(bin).toLowerCase();
  if (DISALLOWED_SHELL_BINS.has(baseBin)) {
    throw makeUnsafeCommandError(
      `buildCommand disallows shell wrapper executable "${bin}". Pass the direct build tool (e.g. npm, pnpm, yarn, node, taro, vite) instead.`
    );
  }
  return { raw, bin, args };
}

function isDisallowedBroadRoot(absPath) {
  const parsed = path.parse(absPath);
  if (absPath === parsed.root) return true;
  const sysTmp = path.resolve(os.tmpdir());
  const candidates = new Set([sysTmp, '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp']);
  try {
    candidates.add(fs.realpathSync(sysTmp));
  } catch {
    // ignore
  }
  if (candidates.has(absPath)) return true;
  try {
    if (candidates.has(fs.realpathSync(absPath))) return true;
  } catch {
    // ignore
  }
  return false;
}

function isContainedOrCloseProjectAncestor(candidate, projectRoot) {
  if (candidate === projectRoot || candidate.startsWith(`${projectRoot}${path.sep}`)) {
    return true;
  }
  if (isDisallowedBroadRoot(candidate)) {
    return false;
  }
  // Allow parent project root when artifact is a compiled output subdir (e.g. <proj>/dist/weapp)
  const relToProject = path.relative(candidate, projectRoot);
  if (relToProject && !relToProject.startsWith('..') && !path.isAbsolute(relToProject)) {
    const depth = relToProject.split(path.sep).filter(Boolean).length;
    if (depth >= 1 && depth <= 3) {
      return true;
    }
  }
  return false;
}

export function resolveBuildCwd(buildCwd, projectRoot = null) {
  const hasProjectRoot = typeof projectRoot === 'string' && projectRoot.trim().length > 0;
  const base = hasProjectRoot ? path.resolve(projectRoot) : process.cwd();
  if (typeof buildCwd !== 'string' || !buildCwd.trim()) {
    return base;
  }
  const resolved = path.resolve(base, buildCwd.trim());
  if (!hasProjectRoot) {
    return resolved;
  }
  if (!isContainedOrCloseProjectAncestor(resolved, base)) {
    const err = new Error(
      `buildCwd "${resolved}" escapes project root "${base}". Keep buildCwd inside the project workspace.`
    );
    err.code = 'UNSAFE_BUILD_CWD';
    throw err;
  }
  try {
    if (fs.existsSync(resolved) && fs.existsSync(base)) {
      const realResolved = fs.realpathSync(resolved);
      const realBase = fs.realpathSync(base);
      if (!isContainedOrCloseProjectAncestor(realResolved, realBase)) {
        const err = new Error(
          `buildCwd "${resolved}" resolves via symlink to "${realResolved}", outside project root "${realBase}".`
        );
        err.code = 'UNSAFE_BUILD_CWD';
        throw err;
      }
    }
  } catch (err) {
    if (err?.code === 'UNSAFE_BUILD_CWD') throw err;
  }
  return resolved;
}

function normalizeTail(bufferStr) {
  if (!bufferStr) return '';
  const sliced = bufferStr.length > TAIL_LIMIT ? bufferStr.slice(-TAIL_LIMIT) : bufferStr;
  return redactString(sliced, { maxStringLength: 0 });
}

function appendBounded(current, chunk) {
  const next = current + chunk.toString('utf8');
  return next.length > BUFFER_CAP ? next.slice(-BUFFER_CAP) : next;
}

function terminateProcessTree(child, signal = 'SIGTERM') {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        shell: false,
        stdio: 'ignore'
      });
      if (typeof killer.unref === 'function') killer.unref();
    } catch {
      // Ignore taskkill spawn error; fall through to direct kill.
    }
    try {
      child.kill();
    } catch {
      // Ignore already-exited errors.
    }
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    try {
      child.kill(signal);
    } catch {
      // Ignore already-exited errors.
    }
  }
}

export function runSafeBuildCommand({ command, cwd, projectRoot, timeoutMs } = {}) {
  const parsed = parseSafeBuildCommand(command);
  const resolvedCwd = resolveBuildCwd(cwd, projectRoot);
  const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0
    ? Math.max(50, Math.min(Math.floor(Number(timeoutMs)), MAX_TIMEOUT_MS))
    : DEFAULT_TIMEOUT_MS;

  const normalizedBin =
    process.platform === 'win32' && /^(?:npm|npx|pnpm|yarn)$/i.test(parsed.bin)
      ? `${parsed.bin}.cmd`
      : parsed.bin;

  const startedAt = Date.now();

  if (!fs.existsSync(resolvedCwd) || !fs.statSync(resolvedCwd).isDirectory()) {
    return Promise.resolve({
      ok: false,
      command: parsed.raw,
      bin: normalizedBin,
      args: parsed.args,
      cwd: resolvedCwd,
      exitCode: null,
      signal: null,
      timedOut: false,
      durationMs: Date.now() - startedAt,
      stdoutTail: '',
      stderrTail: `Build working directory does not exist: ${resolvedCwd}`,
      error: 'BUILD_CWD_NOT_FOUND'
    });
  }

  return new Promise((resolve) => {
    let stdoutBuf = '';
    let stderrBuf = '';
    let timedOut = false;
    let settled = false;
    let killTimer = null;

    const child = spawn(normalizedBin, parsed.args, {
      cwd: resolvedCwd,
      shell: false,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
      env: process.env
    });

    const onProcessExit = () => {
      terminateProcessTree(child, 'SIGKILL');
    };
    process.once('exit', onProcessExit);
    const unregisterCleanup = registerCleanup('mcp:build-runner', () => {
      terminateProcessTree(child, 'SIGTERM');
    });

    const sigkillDelayMs = Math.min(1500, Math.max(250, effectiveTimeout));
    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminateProcessTree(child, 'SIGTERM');
      killTimer = setTimeout(() => {
        terminateProcessTree(child, 'SIGKILL');
      }, sigkillDelayMs);
      if (typeof killTimer.unref === 'function') killTimer.unref();
    }, effectiveTimeout);
    if (typeof timeoutTimer.unref === 'function') timeoutTimer.unref();

    function cleanupTimers() {
      clearTimeout(timeoutTimer);
      if (killTimer) clearTimeout(killTimer);
      process.off('exit', onProcessExit);
      unregisterCleanup();
    }

    function finish({ exitCode = null, signal = null, spawnError = null }) {
      if (settled) return;
      settled = true;
      cleanupTimers();
      const stdoutTail = normalizeTail(stdoutBuf);
      const rawStderr = spawnError
        ? [stderrBuf, spawnError.message].filter(Boolean).join('\n')
        : stderrBuf;
      const stderrTail = normalizeTail(rawStderr);
      const ok = !timedOut && !spawnError && exitCode === 0;
      resolve({
        ok,
        command: parsed.raw,
        bin: normalizedBin,
        args: parsed.args,
        cwd: resolvedCwd,
        exitCode,
        signal,
        timedOut,
        durationMs: Date.now() - startedAt,
        stdoutTail,
        stderrTail,
        ...(ok
          ? {}
          : {
              error: timedOut
                ? 'BUILD_TIMEOUT'
                : spawnError
                  ? 'BUILD_SPAWN_ERROR'
                  : 'BUILD_FAILED'
            })
      });
    }

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        stdoutBuf = appendBounded(stdoutBuf, chunk);
      });
    }
    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        stderrBuf = appendBounded(stderrBuf, chunk);
      });
    }

    child.once('error', (err) => {
      finish({ exitCode: null, signal: null, spawnError: err });
    });

    child.once('close', (code, signal) => {
      finish({ exitCode: code, signal: signal || null, spawnError: null });
    });
  });
}
