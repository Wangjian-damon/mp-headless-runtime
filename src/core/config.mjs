import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_CONFIG_FILENAMES = [
  'mp-test.config.mjs',
  'mp-test.config.js',
  'mp-test.config.json',
  'mp-gate.config.mjs',
  'mp-gate.config.json'
];

/**
 * Identity helper for IDE / TypeScript autocomplete in `mp-test.config.mjs`.
 */
export function defineConfig(config) {
  return config;
}

/**
 * Normalizes Playwright-style trace mode strings or booleans.
 * Supports: 'on' | 'off' | 'retain-on-failure' | 'on-first-retry' | true | false | undefined.
 */
export function normalizeTraceMode(trace, fallbackMode = 'off') {
  if (trace === undefined || trace === null) return fallbackMode;
  if (trace === true || trace === 'true' || trace === 'on') return 'on';
  if (trace === false || trace === 'false' || trace === 'off') return 'off';
  const normalized = String(trace).trim().toLowerCase();
  if (
    normalized === 'on' ||
    normalized === 'off' ||
    normalized === 'retain-on-failure' ||
    normalized === 'on-first-retry'
  ) {
    return normalized;
  }
  throw new Error(
    `invalid trace mode: ${trace} (expected on | off | retain-on-failure | on-first-retry)`
  );
}

/**
 * Parses `--shard K/N` (1-based index, total >= 1).
 */
export function parseShardSpec(shardSpec) {
  if (!shardSpec) return null;
  if (typeof shardSpec === 'object' && shardSpec !== null) {
    const index = Number(shardSpec.index);
    const total = Number(shardSpec.total);
    if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || index < 1 || index > total) {
      throw new Error(`invalid shard spec: ${JSON.stringify(shardSpec)} (expected 1 <= index <= total)`);
    }
    return { index, total };
  }
  const match = /^(\d+)\s*\/\s*(\d+)$/.exec(String(shardSpec).trim());
  if (!match) {
    throw new Error(`invalid --shard value: ${shardSpec} (expected K/N, e.g. 1/4)`);
  }
  const index = Number(match[1]);
  const total = Number(match[2]);
  if (!Number.isInteger(index) || !Number.isInteger(total) || total < 1 || index < 1 || index > total) {
    throw new Error(`invalid --shard range: ${shardSpec} (expected 1 <= K <= N)`);
  }
  return { index, total };
}

function resolveRelativeFromBase(baseDir, maybePath) {
  if (typeof maybePath !== 'string' || !maybePath.trim()) return maybePath;
  if (path.isAbsolute(maybePath)) return maybePath;
  return path.resolve(baseDir, maybePath);
}

/**
 * Loads `mp-test.config.{mjs,js,json}` (either explicit path or auto-discovered from cwd).
 * Returns `{ configPath, configDir, config }` or `null` when auto-discovery finds no config.
 */
export async function loadTestConfig({ configPath = null, cwd = process.cwd() } = {}) {
  let resolvedPath = null;
  if (configPath) {
    resolvedPath = path.resolve(cwd, configPath);
    await fs.access(resolvedPath);
  } else {
    for (const candidate of DEFAULT_CONFIG_FILENAMES) {
      const abs = path.resolve(cwd, candidate);
      try {
        await fs.access(abs);
        resolvedPath = abs;
        break;
      } catch {
        // try next
      }
    }
  }
  if (!resolvedPath) return null;

  const ext = path.extname(resolvedPath).toLowerCase();
  let raw;
  if (ext === '.json') {
    raw = JSON.parse(await fs.readFile(resolvedPath, 'utf8'));
  } else if (ext === '.mjs' || ext === '.js') {
    const mod = await import(`${pathToFileURL(resolvedPath).href}?t=${Date.now()}`);
    raw = mod.default ?? mod.config ?? mod;
  } else {
    throw new Error(`unsupported config extension: ${ext} (expected .json, .mjs, or .js)`);
  }

  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error(`config file must export an object: ${resolvedPath}`);
  }

  return {
    configPath: resolvedPath,
    configDir: path.dirname(resolvedPath),
    config: raw
  };
}

/**
 * Merges top-level config, selected `project` entry (if `--project NAME` is specified),
 * and returns normalized run options with paths resolved relative to `configDir`.
 */
export function resolveProjectRunConfig(loaded, projectName = null) {
  if (!loaded) return {};
  const { config, configDir } = loaded;
  let projectCfg = {};
  if (projectName) {
    const projects = Array.isArray(config.projects) ? config.projects : [];
    const found = projects.find((p) => p && p.name === projectName);
    if (!found) {
      const names = projects.map((p) => p?.name).filter(Boolean).join(', ') || '(none)';
      throw new Error(`unknown --project "${projectName}" in ${loaded.configPath}; available: ${names}`);
    }
    projectCfg = found;
  }

  const merged = {
    ...config,
    ...projectCfg,
    sharedStorage: {
      ...(config.sharedStorage || {}),
      ...(projectCfg.sharedStorage || {})
    },
    sharedMocks: {
      request: [
        ...(config.sharedMocks?.request || []),
        ...(projectCfg.sharedMocks?.request || [])
      ],
      wxApi: {
        ...(config.sharedMocks?.wxApi || {}),
        ...(projectCfg.sharedMocks?.wxApi || {})
      },
      ...(projectCfg.sharedMocks?.modal !== undefined
        ? { modal: projectCfg.sharedMocks.modal }
        : config.sharedMocks?.modal !== undefined
        ? { modal: config.sharedMocks.modal }
        : {}),
      ...(projectCfg.sharedMocks?.actionSheet !== undefined
        ? { actionSheet: projectCfg.sharedMocks.actionSheet }
        : config.sharedMocks?.actionSheet !== undefined
        ? { actionSheet: config.sharedMocks.actionSheet }
        : {})
    }
  };
  delete merged.projects;

  return {
    ...merged,
    projectName: projectName || projectCfg.name || null,
    configPath: loaded.configPath,
    artifact: resolveRelativeFromBase(configDir, merged.artifact),
    contract: resolveRelativeFromBase(configDir, merged.contract),
    testDir: resolveRelativeFromBase(configDir, merged.testDir),
    outDir: resolveRelativeFromBase(configDir, merged.outDir),
    replayMocksPath: resolveRelativeFromBase(configDir, merged.replayMocksPath),
    recordMocksPath: resolveRelativeFromBase(configDir, merged.recordMocksPath)
  };
}
