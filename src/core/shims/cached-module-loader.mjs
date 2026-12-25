/**
 * Clean-Room Single-Realm + Cross-Session `vm.Script` Cached Module Loader
 * (`src/core/shims/cached-module-loader.mjs`).
 *
 * Accelerates multi-case Mini Program execution (without patching `node_modules`):
 *  1. Contextifies the session's `executionContext` ONCE (`vm.createContext`) and runs
 *     every `require()`d module inside that single Realm via `script.runInContext(realm)`,
 *     guaranteeing cross-module `instanceof` consistency (`Array`, `Date`, `Error`, `RegExp`, `Promise`).
 *  2. Caches compiled `vm.Script` instances in a bounded process-wide LRU keyed by
 *     `(resolvedPath, sourceRef | length+sha1)` so heavy bundles (`vendors.js`, `taro.js`,
 *     `common.js`, component `.js`) are parsed & compiled ONCE across a 100-case run while
 *     keeping 100% per-session `moduleCache` and `realm` isolation.
 *  3. Maintains a single unified per-session `moduleCache` across both CJS and ESM modules
 *     so singleton module state (`require('utils/counter')` + `import ... from '/config.js'`)
 *     is strictly preserved.
 */

import vm from 'node:vm';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { transpileEsmToCjs } from './esm-to-cjs.mjs';

const MAX_COMPILED_SCRIPT_CACHE = 512;
const COMPILED_SCRIPT_CACHE = new Map(); // resolvedPath -> { length, hash, script }
// Per-artifactSource O(1) fast-path cache: checks exact string identity (`sourceRef === source`)
// first (zero extra memory when `artifactSource` already memoizes text strings), falling back
// to `length + sha1` so same-length file edits on mutable artifact sources never hit stale cache.
// Automatically GC'd when `cachedProject` / `provider.dispose()` releases `artifactSource`.
const ARTIFACT_SCRIPT_CACHE = new WeakMap(); // artifactSource -> Map<resolvedPath, { sourceRef, length, hash, script }>

function fastContentHash(source) {
  return createHash('sha1').update(source).digest('hex');
}

function getArtifactCacheMap(artifactSource) {
  if (!artifactSource || typeof artifactSource !== 'object') return null;
  let map = ARTIFACT_SCRIPT_CACHE.get(artifactSource);
  if (!map) {
    map = new Map();
    ARTIFACT_SCRIPT_CACHE.set(artifactSource, map);
  }
  return map;
}

function getCachedCompiledScript(artifactSource, resolvedPath, source) {
  const artMap = getArtifactCacheMap(artifactSource);
  let computedHash = null;
  const getHash = () => {
    if (computedHash === null) computedHash = fastContentHash(source);
    return computedHash;
  };
  if (artMap) {
    const artHit = artMap.get(resolvedPath);
    if (artHit) {
      if (artHit.sourceRef === source) {
        return { script: artHit.script, cacheHit: true };
      }
      if (artHit.length === source.length && artHit.hash === getHash()) {
        artHit.sourceRef = source;
        return { script: artHit.script, cacheHit: true };
      }
    }
  }
  const hit = COMPILED_SCRIPT_CACHE.get(resolvedPath);
  if (hit && hit.length === source.length && hit.hash === getHash()) {
    COMPILED_SCRIPT_CACHE.delete(resolvedPath);
    COMPILED_SCRIPT_CACHE.set(resolvedPath, hit);
    if (artMap) {
      artMap.set(resolvedPath, {
        sourceRef: source,
        length: source.length,
        hash: hit.hash,
        script: hit.script
      });
    }
    return { script: hit.script, cacheHit: true };
  }
  return { script: null, cacheHit: false };
}

function putCachedCompiledScript(artifactSource, resolvedPath, source, script) {
  const hash = fastContentHash(source);
  if (COMPILED_SCRIPT_CACHE.has(resolvedPath)) {
    COMPILED_SCRIPT_CACHE.delete(resolvedPath);
  } else if (COMPILED_SCRIPT_CACHE.size >= MAX_COMPILED_SCRIPT_CACHE) {
    const oldestKey = COMPILED_SCRIPT_CACHE.keys().next().value;
    COMPILED_SCRIPT_CACHE.delete(oldestKey);
  }
  COMPILED_SCRIPT_CACHE.set(resolvedPath, {
    length: source.length,
    hash,
    script
  });
  const artMap = getArtifactCacheMap(artifactSource);
  if (artMap) {
    artMap.set(resolvedPath, { sourceRef: source, length: source.length, hash, script });
  }
}

function invalidateCachedCompiledScript(artifactSource, resolvedPath) {
  COMPILED_SCRIPT_CACHE.delete(resolvedPath);
  const artMap = getArtifactCacheMap(artifactSource);
  if (artMap) artMap.delete(resolvedPath);
}

function compileModuleScript(artifactSource, resolvedPath, source) {
  const cached = getCachedCompiledScript(artifactSource, resolvedPath, source);
  if (cached.script) {
    return { script: cached.script, cacheHit: true, transpiledEsm: false };
  }
  const wrap = (body) => `(function (exports, module, require, __filename, __dirname) { ${body}\n})`;
  let script;
  let transpiledEsm = false;
  try {
    script = new vm.Script(wrap(source), { filename: resolvedPath });
  } catch (err) {
    if (err instanceof SyntaxError && /\b(?:import|export)\b/.test(source)) {
      const cjsBody = transpileEsmToCjs(source);
      script = new vm.Script(wrap(cjsBody), { filename: resolvedPath });
      transpiledEsm = true;
    } else {
      throw err;
    }
  }
  putCachedCompiledScript(artifactSource, resolvedPath, source, script);
  return { script, cacheHit: false, transpiledEsm };
}

function resolveMiniProgramModulePath(importer, request, miniprogramRootPath, hasFile) {
  const root = path.normalize(path.resolve(miniprogramRootPath));
  const isInsideRoot = (candidate) => {
    const norm = path.normalize(path.resolve(candidate));
    return norm === root || norm.startsWith(`${root}${path.sep}`);
  };
  const resolveFile = (basePath) => {
    const cands = [basePath, `${basePath}.js`, `${basePath}.json`, path.join(basePath, 'index.js')];
    for (let i = 0; i < cands.length; i += 1) {
      if (isInsideRoot(cands[i]) && hasFile(cands[i])) return cands[i];
    }
    return null;
  };
  if (request.startsWith('.')) {
    return resolveFile(path.resolve(path.dirname(importer), request));
  }
  if (request.startsWith('/')) {
    return resolveFile(path.resolve(root, request.replace(/^\/+/, '')));
  }
  if (
    request.includes('\\') ||
    request.includes(':') ||
    request.split('/').some((part) => !part || part === '.' || part === '..')
  ) {
    return null;
  }
  let directory = path.normalize(path.dirname(importer));
  while (true) {
    const rel = path.relative(root, directory);
    if (rel === '..' || rel.startsWith(`..${path.sep}`)) return null;
    const resolved = resolveFile(path.join(directory, 'miniprogram_npm', request));
    if (resolved) return resolved;
    if (directory === root) return null;
    const parent = path.dirname(directory);
    if (parent === directory) return null;
    directory = parent;
  }
}

/**
 * Installs the Single-Realm + Cross-Session `vm.Script` Cached Module Loader onto a freshly
 * created `HeadlessSession` (before `app.js` / page / component modules execute).
 */
export function installSingleRealmCachedModuleLoader(session) {
  const origLoader = session?.moduleLoader;
  if (!origLoader || typeof origLoader.evaluate !== 'function' || origLoader.__mpCachedLoaderInstalled) {
    return false;
  }

  let origGlobalProxy;
  try {
    origGlobalProxy = origLoader.evaluate('function() { return globalThis; }', []);
  } catch {
    return false;
  }
  if (!origGlobalProxy || typeof origGlobalProxy !== 'object') {
    return false;
  }

  // Copy all runtime globals from the simulator's executionContext proxy into a clean plain
  // sandbox object so `vm.createContext(sandbox)` binds a single V8 Realm where:
  //  - `globalThis.Array === Array`, `globalThis.globalThis === globalThis`
  //  - `App`, `Page`, `Component`, `Behavior`, `wx`, `console`, `setTimeout`, etc. are exact refs
  //  - unavailable Node/browser globals (`window`, `document`, `process`, ...) remain `undefined`
  const sandbox = {};
  for (const key of Object.keys(origGlobalProxy)) {
    if (key === 'globalThis') continue;
    sandbox[key] = origGlobalProxy[key];
  }

  // Track short one-shot setTimeout timers (<= 500ms) for the Adaptive Quiescence Engine while
  // intentionally ignoring setInterval heartbeats and long timers (> 500ms).
  const SHORT_TIMER_THRESHOLD_MS = 500;
  const activeShortTimers = new Set();
  const timerHandleToToken = new Map();
  if (typeof sandbox.setTimeout === 'function' && typeof sandbox.clearTimeout === 'function') {
    const origSetTimeout = sandbox.setTimeout;
    const origClearTimeout = sandbox.clearTimeout;
    sandbox.setTimeout = (handler, delay, ...args) => {
      if (session.isClosed || session.kernel?.scheduler?.closed) {
        return origSetTimeout(handler, delay, ...args);
      }
      const ms = Number(delay);
      const isShort = !Number.isFinite(ms) || ms <= SHORT_TIMER_THRESHOLD_MS;
      if (!isShort || typeof handler !== 'function') {
        return origSetTimeout(handler, delay, ...args);
      }
      const token = {};
      let handleRef = null;
      const wrapped = (...cbArgs) => {
        try {
          return handler(...cbArgs);
        } finally {
          activeShortTimers.delete(token);
          if (handleRef != null) timerHandleToToken.delete(handleRef);
        }
      };
      activeShortTimers.add(token);
      try {
        handleRef = origSetTimeout(wrapped, delay, ...args);
      } catch (err) {
        activeShortTimers.delete(token);
        throw err;
      }
      if (handleRef != null) timerHandleToToken.set(handleRef, token);
      return handleRef;
    };
    sandbox.clearTimeout = (handle) => {
      const token = timerHandleToToken.get(handle);
      if (token) {
        activeShortTimers.delete(token);
        timerHandleToToken.delete(handle);
      }
      return origClearTimeout(handle);
    };
  }

  const realm = vm.createContext(sandbox);
  const registries = session.registries;
  const artifactSource = session.project?.artifactSource;
  const miniprogramRootPath = session.project?.miniprogramRootPath;
  const plugins = session.project?.plugins || [];
  if (!registries || !artifactSource || !miniprogramRootPath) {
    return false;
  }

  const origComponentGlobal = sandbox.Component;

  const moduleCache = new Map();
  const stats = {
    singleRealm: true,
    scriptCacheHits: 0,
    scriptCompiles: 0,
    esmTranspiles: 0,
    modulesExecuted: 0,
    moduleLoadMs: 0
  };

  function executeModule(filePath, loadContext) {
    const resolvedPath = path.resolve(filePath);
    const cached = moduleCache.get(resolvedPath);
    if (cached) return cached;

    const source = artifactSource.readText(resolvedPath);
    if (source == null) {
      throw new TypeError(`Missing module in headless runtime: ${resolvedPath.replaceAll('\\', '/')}`);
    }

    const mod = {
      source,
      componentDefinitions: [],
      exports: {}
    };
    moduleCache.set(resolvedPath, mod);

    const registeredBefore = new Set(registries.components.values());
    const requiredComponentDefs = [];
    const prevLoadContext = registries.currentLoadContext;
    registries.currentLoadContext = loadContext;

    const localRequire = (request) => {
      const requiredPath = resolveMiniProgramModulePath(
        resolvedPath,
        request,
        miniprogramRootPath,
        (cand) => artifactSource.has(cand)
      );
      if (!requiredPath) {
        throw new Error(
          `Cannot resolve require("${request}") from ${resolvedPath.replaceAll('\\', '/')} in headless runtime.`
        );
      }
      if (requiredPath.endsWith('.json')) {
        const content = artifactSource.readText(requiredPath);
        if (content == null) {
          throw new TypeError(`Missing JSON module in headless runtime: ${requiredPath}`);
        }
        return JSON.parse(content);
      }
      const reqMod = executeModule(requiredPath, null);
      if (reqMod.componentDefinitions.length > 0) {
        requiredComponentDefs.push(...reqMod.componentDefinitions);
      }
      return reqMod.exports;
    };
    localRequire.async = (request) => Promise.resolve().then(() => localRequire(request));

    const t0 = performance.now();
    try {
      const { script, cacheHit, transpiledEsm } = compileModuleScript(artifactSource, resolvedPath, source);
      if (cacheHit) stats.scriptCacheHits += 1;
      else stats.scriptCompiles += 1;
      if (transpiledEsm) stats.esmTranspiles += 1;
      stats.modulesExecuted += 1;

      const wrapperFn = script.runInContext(realm);
      wrapperFn(mod.exports, mod, localRequire, resolvedPath, path.dirname(resolvedPath));

      const registeredNow = [...registries.components.values()].filter((d) => !registeredBefore.has(d));
      mod.componentDefinitions = [
        ...new Set([
          ...requiredComponentDefs,
          ...(loadContext?.componentDefinitions ?? []),
          ...registeredNow
        ])
      ];
      return mod;
    } catch (err) {
      moduleCache.delete(resolvedPath);
      throw err;
    } finally {
      stats.moduleLoadMs += performance.now() - t0;
      registries.currentLoadContext = prevLoadContext;
    }
  }

  realm.requirePlugin = (alias) => {
    const plugin = plugins.find((item) => item.alias === alias);
    if (!plugin) throw new Error(`Unknown local plugin "${alias}" in headless runtime.`);
    const main = typeof plugin.config?.main === 'string' && plugin.config.main ? plugin.config.main : 'index.js';
    return executeModule(path.resolve(miniprogramRootPath, plugin.virtualRoot, main), null).exports;
  };

  const cachedLoader = {
    __mpCachedLoaderInstalled: true,
    wx: origLoader.wx,
    warn: origLoader.warn,
    evaluate(source, args = []) {
      const fn = new vm.Script(`(${source})`).runInContext(realm);
      if (typeof fn !== 'function') {
        throw new TypeError('Headless evaluator must be a function or function source string.');
      }
      return fn(...args);
    },
    close() {
      activeShortTimers.clear();
      timerHandleToToken.clear();
      moduleCache.clear();
      if (typeof origLoader.close === 'function') {
        origLoader.close();
      }
    },
    executeAppModule(filePath) {
      executeModule(filePath, { kind: 'app' });
      if (!registries.appDefinition) {
        registries.appDefinition = {};
      }
      return registries.appDefinition;
    },
    executePageModule(filePath, route) {
      const loadCtx = { kind: 'page', route, componentDefinitions: [] };
      const mod = executeModule(filePath, loadCtx);
      const fallbackDef = mod.componentDefinitions.at(-1);
      let definition = registries.pages.get(route);
      if (!definition && fallbackDef && typeof origComponentGlobal === 'function') {
        // Delegate to upstream Component() with `{ kind: 'page', route }` (without
        // `componentDefinitions`) so `@mpcore/simulator`'s internal `normalizeComponentPageDefinition`
        // AND private `registerComponentPageAttachment` WeakMap run faithfully.
        const prevCtx = registries.currentLoadContext;
        registries.currentLoadContext = { kind: 'page', route };
        try {
          origComponentGlobal(fallbackDef);
        } finally {
          registries.currentLoadContext = prevCtx;
        }
        definition = registries.pages.get(route);
      }
      if (!definition) {
        throw new Error(`Page() was not registered for route "${route}" while executing ${filePath.replaceAll('\\', '/')}.`);
      }
      return definition;
    },
    reloadPageModule(filePath, route) {
      const resolvedPath = path.resolve(filePath);
      const previous = moduleCache.get(resolvedPath);
      if (!previous || !registries.pages.has(route)) {
        throw new Error(`Cannot reload a page definition before it is loaded: ${route}`);
      }
      const source = artifactSource.readText(resolvedPath);
      if (source == null) {
        throw new Error(`Missing page script for definition reload: ${route}`);
      }
      if (source === previous.source) return false;
      const prevModules = new Map(moduleCache);
      const prevPages = new Map(registries.pages);
      const prevComponents = new Map(registries.components);
      const prevApp = registries.appDefinition;
      moduleCache.delete(resolvedPath);
      registries.pages.delete(route);
      invalidateCachedCompiledScript(artifactSource, resolvedPath);
      try {
        cachedLoader.executePageModule(resolvedPath, route);
        return true;
      } catch (err) {
        moduleCache.clear();
        for (const [k, v] of prevModules) moduleCache.set(k, v);
        registries.pages.clear();
        for (const [k, v] of prevPages) registries.pages.set(k, v);
        registries.components.clear();
        for (const [k, v] of prevComponents) registries.components.set(k, v);
        registries.appDefinition = prevApp;
        throw err;
      }
    },
    executeComponentModule(filePath, id) {
      const loadedMod = executeModule(filePath, { kind: 'component', route: id });
      let definition = registries.components.get(id);
      if (!definition) {
        const candidate = loadedMod.componentDefinitions.at(-1) ?? loadedMod.exports?.default ?? loadedMod.exports;
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate) && Object.keys(candidate).length > 0) {
          registries.components.set(id, candidate);
          definition = candidate;
        }
      }
      if (!definition) {
        throw new Error(`Component() was not registered for id "${id}" while executing ${filePath.replaceAll('\\', '/')}.`);
      }
      return definition;
    }
  };

  session.moduleLoader = cachedLoader;
  session.__mpVmRealm = realm;
  session.__getActiveShortTimerCount = () => activeShortTimers.size;
  session.__getVmModuleStats = () => ({
    ...stats,
    moduleLoadMs: Math.round(stats.moduleLoadMs * 100) / 100,
    globalScriptCacheSize: COMPILED_SCRIPT_CACHE.size
  });
  return true;
}

export function clearCompiledScriptCache() {
  COMPILED_SCRIPT_CACHE.clear();
}
