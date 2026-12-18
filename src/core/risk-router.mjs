import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveMiniprogramRootReadOnly } from './artifact-resolver.mjs';
import { parseJsonLenient } from './json-lenient.mjs';
import { BUILT_IN_WX_SHIM_CATALOG } from './shims/runtime-wx-shims.mjs';

export const NATIVE_COMPONENT_TAGS = [
  'map',
  'video',
  'camera',
  'live-player',
  'live-pusher',
  'web-view',
  'canvas',
  'cover-view',
  'ad',
  'official-account'
];

export const HEADLESS_BRIDGED_COMPONENTS = new Set(['map', 'video', 'canvas', 'cover-view']);
export const STRICT_NATIVE_COMPONENTS = new Set([
  'camera',
  'live-player',
  'live-pusher',
  'web-view',
  'ad',
  'official-account'
]);

const COMPLEX_PARSER_COMPONENT_RE = /(?:^|\/|-)(?:mp-html|towxml|wxparse|wx-parse|rich-parser|html-parser|parser)(?:$|\/|-)/i;

export const NATIVE_WX_APIS = [
  'requestPayment',
  'scanCode',
  'openBluetoothAdapter',
  'getRecorderManager',
  'createLivePlayerContext',
  'createLivePusherContext',
  'createCameraContext',
  'openLocation',
  'chooseMedia',
  'requestSubscribeMessage'
];

const NATIVE_WX_API_SET = new Set(NATIVE_WX_APIS);

const SKIP_BUNDLE_JS_FILES = new Set([
  'taro.js',
  'vendors.js',
  'common.js',
  'comp.js',
  'runtime.js',
  'common/vendor.js',
  'app-service.js'
]);

const MAX_JS_GRAPH_DEPTH = 6;

const NATIVE_API_ACCESS_PATTERNS = NATIVE_WX_APIS.map((api) => ({
  api,
  re: new RegExp(
    `\\b(?:wx|Taro|uni)\\s*\\??\\.\\s*${api}\\b|\\b(?:wx|Taro|uni)\\s*(?:\\?\\.)?\\s*\\[\\s*['"]${api}['"]\\s*\\]`
  )
}));

/**
 * Single-pass lexical sanitizer for JS source:
 * - `commentFree`: strips // and /* comments while preserving strings (for import extraction).
 * - `scanCode`: strips comments AND non-bracketed string/template text while preserving
 *   bracket-key string literals (`wx['api']`) and `${...}` template expressions.
 */
function sanitizeJsForStaticScan(jsSource) {
  if (typeof jsSource !== 'string' || !jsSource) {
    return { commentFree: '', scanCode: '' };
  }
  const len = jsSource.length;
  let commentFree = '';
  let scanCode = '';
  let lastNonWs = '';
  const tplBraceStack = [];
  let i = 0;

  while (i < len) {
    const ch = jsSource[i];
    const next = jsSource[i + 1];

    // Single-line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && jsSource[i] !== '\n') i += 1;
      commentFree += ' ';
      scanCode += ' ';
      continue;
    }

    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(jsSource[i] === '*' && jsSource[i + 1] === '/')) i += 1;
      if (i < len) i += 2;
      commentFree += ' ';
      scanCode += ' ';
      continue;
    }

    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      const start = i;
      i += 1;
      while (i < len) {
        if (jsSource[i] === '\\' && i + 1 < len) {
          i += 2;
          continue;
        }
        if (jsSource[i] === quote) {
          i += 1;
          break;
        }
        if (jsSource[i] === '\n') break;
        i += 1;
      }
      const lit = jsSource.slice(start, i);
      commentFree += lit;
      scanCode += lastNonWs === '[' ? lit : '""';
      lastNonWs = '"';
      continue;
    }

    // Template literal
    if (ch === '`') {
      const start = i;
      i += 1;
      let chunk = '`';
      let scanChunk = '""';
      while (i < len) {
        if (jsSource[i] === '\\' && i + 1 < len) {
          chunk += jsSource.slice(i, i + 2);
          i += 2;
          continue;
        }
        if (jsSource[i] === '$' && jsSource[i + 1] === '{') {
          chunk += '${';
          scanChunk += ';(';
          tplBraceStack.push(0);
          i += 2;
          break;
        }
        if (jsSource[i] === '`') {
          chunk += '`';
          i += 1;
          break;
        }
        chunk += jsSource[i];
        i += 1;
      }
      commentFree += chunk;
      scanCode += scanChunk;
      lastNonWs = tplBraceStack.length > 0 ? '(' : '"';
      continue;
    }

    // Track braces inside template `${...}` expressions
    if (tplBraceStack.length > 0) {
      if (ch === '{') {
        tplBraceStack[tplBraceStack.length - 1] += 1;
      } else if (ch === '}') {
        if (tplBraceStack[tplBraceStack.length - 1] === 0) {
          tplBraceStack.pop();
          commentFree += '}';
          scanCode += ')';
          i += 1;
          // Resume scanning rest of template string until next `${` or closing `` ` ``
          while (i < len) {
            if (jsSource[i] === '\\' && i + 1 < len) {
              commentFree += jsSource.slice(i, i + 2);
              i += 2;
              continue;
            }
            if (jsSource[i] === '$' && jsSource[i + 1] === '{') {
              commentFree += '${';
              scanCode += ';(';
              tplBraceStack.push(0);
              i += 2;
              break;
            }
            if (jsSource[i] === '`') {
              commentFree += '`';
              i += 1;
              break;
            }
            commentFree += jsSource[i];
            i += 1;
          }
          lastNonWs = tplBraceStack.length > 0 ? '(' : '"';
          continue;
        }
        tplBraceStack[tplBraceStack.length - 1] -= 1;
      }
    }

    commentFree += ch;
    scanCode += ch;
    if (ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n') {
      lastNonWs = ch;
    }
    i += 1;
  }

  return { commentFree, scanCode };
}

function detectNativeApisFromScanCode(scanCode) {
  if (!scanCode) return [];
  const found = new Set();

  for (const { api, re } of NATIVE_API_ACCESS_PATTERNS) {
    if (re.test(scanCode)) {
      found.add(api);
    }
  }

  // Catch destructuring from wx / Taro / uni: `const { scanCode, openLocation: fn } = wx`
  const destructRe = /\{([^{}]{1,600})\}\s*=\s*(?:wx|Taro|uni)\b/g;
  for (const m of scanCode.matchAll(destructRe)) {
    const inner = m[1];
    for (const part of inner.split(',')) {
      const trimmed = part.trim();
      if (!trimmed || trimmed.startsWith('...')) continue;
      // Extract property key before `:` (alias) or `=` (default)
      const keyToken = trimmed.split(/[:=]/)[0].trim().replace(/^['"]|['"]$/g, '');
      if (NATIVE_WX_API_SET.has(keyToken)) {
        found.add(keyToken);
      }
    }
  }

  return [...found];
}

function extractLocalJsImportsFromCommentFree(commentFree) {
  if (!commentFree) return [];
  const specs = new Set();
  const patterns = [
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\.async\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /(?:^|[;\n])\s*import\s+(?:[^'"\n;]*?\s+from\s+)?['"]([^'"]+)['"]/g,
    /(?:^|[;\n])\s*export\s+(?:[^'"\n;]*?\s+from\s+)['"]([^'"]+)['"]/g
  ];
  for (const re of patterns) {
    for (const m of commentFree.matchAll(re)) {
      const s = String(m[1] || '').trim();
      if (s) specs.add(s);
    }
  }
  return [...specs];
}

function analyzeJsSourceOnce(jsSource) {
  if (typeof jsSource !== 'string' || !jsSource) {
    return { apis: [], imports: [] };
  }
  const { commentFree, scanCode } = sanitizeJsForStaticScan(jsSource);
  return {
    apis: detectNativeApisFromScanCode(scanCode),
    imports: extractLocalJsImportsFromCommentFree(commentFree)
  };
}

export function detectNativeApisInJs(jsSource) {
  const { scanCode } = sanitizeJsForStaticScan(jsSource);
  return detectNativeApisFromScanCode(scanCode);
}

export function extractLocalJsImports(jsSource) {
  if (typeof jsSource !== 'string' || !jsSource) return [];
  const { commentFree } = sanitizeJsForStaticScan(jsSource);
  return extractLocalJsImportsFromCommentFree(commentFree);
}

async function resolveMpRoot(artifactRoot) {
  try {
    const info = await resolveMiniprogramRootReadOnly(artifactRoot);
    return info.miniprogramRoot;
  } catch {
    return artifactRoot;
  }
}

/**
 * Scans the compiled mini-program artifact for platform-native components,
 * high-risk wx.* APIs, Skyline renderer configuration, plugin:// references,
 * custom tabBar, and WXS scripts that headless/Chromium providers cannot verify
 * with full platform fidelity. Returns an auditable risk routing profile.
 */
export async function analyzeArtifactRisk(artifactRoot) {
  const mpRoot = await resolveMpRoot(path.resolve(artifactRoot));
  const nativeComponents = new Map();
  const nativeApis = new Map();
  const pluginsFound = new Map();
  const skylineFiles = [];
  const wxsFiles = [];
  let customTabBarDetected = false;
  let scannedFiles = 0;

  async function walk(dir) {
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === '.DS_Store' || e.name === 'node_modules' || e.name === '.git') continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(abs);
      } else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        const rel = path.relative(mpRoot, abs).split(path.sep).join('/');
        // Skip Taro's generic base.wxml template catalog which declares every tag even if unused
        if (rel === 'base.wxml' || rel === 'taro.js' || rel === 'vendors.js') continue;
        if (ext === '.wxml') {
          scannedFiles += 1;
          const content = await fs.readFile(abs, 'utf8');
          for (const tag of NATIVE_COMPONENT_TAGS) {
            if (new RegExp(`<${tag}(?:\\s|>|/)`, 'i').test(content)) {
              if (!nativeComponents.has(tag)) nativeComponents.set(tag, []);
              nativeComponents.get(tag).push(rel);
            }
          }
        } else if (ext === '.js') {
          scannedFiles += 1;
          const content = await fs.readFile(abs, 'utf8');
          for (const api of detectNativeApisInJs(content)) {
            if (!nativeApis.has(api)) nativeApis.set(api, []);
            nativeApis.get(api).push(rel);
          }
        } else if (ext === '.json') {
          scannedFiles += 1;
          try {
            const cfg = parseJsonLenient(await fs.readFile(abs, 'utf8'));
            if (cfg && typeof cfg === 'object') {
              if (String(cfg.renderer || '').toLowerCase() === 'skyline') {
                skylineFiles.push(rel);
              }
              if (rel === 'app.json' && cfg.tabBar?.custom === true) {
                customTabBarDetected = true;
              }
              if (cfg.plugins && typeof cfg.plugins === 'object') {
                for (const pluginName of Object.keys(cfg.plugins)) {
                  const key = `plugin://${pluginName}`;
                  if (!pluginsFound.has(key)) pluginsFound.set(key, []);
                  pluginsFound.get(key).push(rel);
                }
              }
              if (cfg.usingComponents && typeof cfg.usingComponents === 'object') {
                for (const target of Object.values(cfg.usingComponents)) {
                  if (typeof target === 'string' && target.startsWith('plugin://')) {
                    if (!pluginsFound.has(target)) pluginsFound.set(target, []);
                    pluginsFound.get(target).push(rel);
                  }
                }
              }
            }
          } catch {
            // ignore malformed JSON
          }
        } else if (ext === '.wxs') {
          scannedFiles += 1;
          wxsFiles.push(rel);
        }
      }
    }
  }

  await walk(mpRoot);

  const componentsFound = [...nativeComponents.entries()].map(([tag, files]) => ({
    tag,
    files: files.slice(0, 5)
  }));
  const apisFound = [...nativeApis.entries()].map(([api, files]) => ({
    api,
    files: files.slice(0, 5)
  }));
  const pluginRefs = [...pluginsFound.entries()].map(([plugin, files]) => ({
    plugin,
    files: files.slice(0, 5)
  }));

  const highRiskCount = componentsFound.length + apisFound.length + pluginRefs.length + (skylineFiles.length > 0 ? 1 : 0);
  const requiresOfficialVerify = highRiskCount > 0;
  const riskLevel = highRiskCount >= 3 || skylineFiles.length > 0 ? 'HIGH' : highRiskCount > 0 ? 'MEDIUM' : 'LOW';

  return {
    scannedFiles,
    riskLevel,
    requiresOfficialVerify,
    routingDecision: requiresOfficialVerify ? 'REQUIRES_OFFICIAL_IDE_DIFF' : 'HEADLESS_SUFFICIENT_FOR_PR',
    nativeComponentsFound: componentsFound,
    nativeApisFound: apisFound,
    pluginsFound: pluginRefs,
    skylineDetected: skylineFiles.length > 0,
    skylineFiles: skylineFiles.slice(0, 5),
    wxsFilesCount: wxsFiles.length,
    customTabBarDetected
  };
}

/**
 * Scans compiled `.js` files in the artifact for `wx.<api>(...)` calls and compares them
 * against the live set of supported `wx` functions from the runtime + fidelity shims,
 * also disclosing which detected APIs are served by built-in shims or no-op stubs.
 */
export async function scanArtifactWxApiGaps(artifactRoot, supportedApiNames, builtInShimCatalog = BUILT_IN_WX_SHIM_CATALOG) {
  const mpRoot = await resolveMpRoot(path.resolve(artifactRoot));
  const supportedSet = new Set(supportedApiNames || []);
  const shimMap = new Map(
    (Array.isArray(builtInShimCatalog) ? builtInShimCatalog : []).map((entry) => [entry.api, entry])
  );
  const apiHits = new Map();
  const selfDefinedOnWx = new Set();

  async function walk(dir) {
    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === '.DS_Store' || e.name === 'node_modules' || e.name === '.git') continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) {
        await walk(abs);
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.js')) {
        const rel = path.relative(mpRoot, abs).split(path.sep).join('/');
        if (rel === 'taro.js' || rel === 'vendors.js') continue;
        const content = await fs.readFile(abs, 'utf8');
        for (const defMatch of content.matchAll(/\bwx\.([A-Za-z_$][\w$]*)\s*=(?!=)/g)) {
          selfDefinedOnWx.add(defMatch[1]);
        }
        for (const m of content.matchAll(/\bwx\.([A-Za-z_$][\w$]*)\s*\(/g)) {
          const api = m[1];
          if (!apiHits.has(api)) apiHits.set(api, { api, count: 0, files: new Set() });
          const rec = apiHits.get(api);
          rec.count += 1;
          if (rec.files.size < 5) rec.files.add(rel);
        }
      }
    }
  }

  await walk(mpRoot);

  for (const api of selfDefinedOnWx) supportedSet.add(api);

  const allDetected = [...apiHits.values()].sort((a, b) => b.count - a.count);
  const missingApis = allDetected
    .filter((item) => !supportedSet.has(item.api))
    .map((item) => ({ api: item.api, count: item.count, files: [...item.files] }));
  const supportedApis = allDetected
    .filter((item) => supportedSet.has(item.api))
    .map((item) => item.api);
  const builtInShimsUsed = allDetected
    .filter((item) => shimMap.has(item.api) && !selfDefinedOnWx.has(item.api))
    .map((item) => {
      const meta = shimMap.get(item.api);
      return {
        api: item.api,
        kind: meta.kind,
        count: item.count,
        files: [...item.files],
        note: meta.note
      };
    });
  const noopStubsUsed = builtInShimsUsed.filter((item) => item.kind === 'noop-stub');

  return {
    totalDetectedApis: allDetected.length,
    supportedCount: supportedApis.length,
    missingCount: missingApis.length,
    missingApis,
    builtInShimsCount: builtInShimsUsed.length,
    builtInShimsUsed,
    noopStubsCount: noopStubsUsed.length,
    noopStubsUsed
  };
}

const NATIVE_COMPONENT_TAG_REGEXES = NATIVE_COMPONENT_TAGS.map((tag) => ({
  tag,
  re: new RegExp(`<${tag}(?:\\s|>|/)`, 'i')
}));

const ROUTE_RISK_FINGERPRINT_CACHE = new Map();
const MAX_ROUTE_RISK_CACHE_ENTRIES = 8;

function createArtifactGraphContext(mpRoot) {
  const textCache = new Map();
  const jsonCache = new Map();
  const jsLocalCache = new Map();
  const unitLocalCache = new Map();

  async function readTextSafe(relPath) {
    if (textCache.has(relPath)) return textCache.get(relPath);
    let content = null;
    try {
      content = await fs.readFile(path.join(mpRoot, relPath), 'utf8');
    } catch {
      content = null;
    }
    textCache.set(relPath, content);
    return content;
  }

  async function readJsonSafe(relPath) {
    if (jsonCache.has(relPath)) return jsonCache.get(relPath);
    const raw = await readTextSafe(relPath);
    let parsed = null;
    if (raw) {
      try {
        parsed = parseJsonLenient(raw);
      } catch {
        parsed = null;
      }
    }
    jsonCache.set(relPath, parsed);
    return parsed;
  }

  async function inspectJsFileLocal(cleanRel) {
    if (jsLocalCache.has(cleanRel)) return jsLocalCache.get(cleanRel);
    const js = await readTextSafe(cleanRel);
    if (!js) {
      const empty = { exists: false, hits: [], deps: [] };
      jsLocalCache.set(cleanRel, empty);
      return empty;
    }
    const { apis, imports } = analyzeJsSourceOnce(js);
    const hits = apis.map((api) => ({ api, file: cleanRel }));
    const deps = [];
    const seenDeps = new Set();
    const baseDir = path.posix.dirname(cleanRel);
    for (const spec of imports) {
      if (spec.startsWith('plugin://')) continue;
      const candidateBases = [];
      if (spec.startsWith('/')) {
        candidateBases.push(spec.slice(1));
      } else if (spec.startsWith('./') || spec.startsWith('../')) {
        candidateBases.push(path.posix.normalize(path.posix.join(baseDir, spec)));
      } else {
        candidateBases.push(path.posix.normalize(path.posix.join(baseDir, spec)));
        candidateBases.push(path.posix.normalize(spec));
      }

      for (const baseCand of candidateBases) {
        if (!baseCand || baseCand.startsWith('..') || baseCand.startsWith('miniprogram_npm/')) continue;
        const candidates = baseCand.endsWith('.js')
          ? [baseCand]
          : [`${baseCand}.js`, `${baseCand}/index.js`];
        let matchedChild = null;
        for (const c of candidates) {
          if (SKIP_BUNDLE_JS_FILES.has(c)) continue;
          const childContent = await readTextSafe(c);
          if (childContent !== null) {
            matchedChild = c;
            break;
          }
        }
        if (matchedChild) {
          if (!seenDeps.has(matchedChild)) {
            seenDeps.add(matchedChild);
            deps.push(matchedChild);
          }
          break;
        }
      }
    }
    const info = { exists: true, hits, deps };
    jsLocalCache.set(cleanRel, info);
    return info;
  }

  async function collectDeclaredRoutes() {
    const appJson = (await readJsonSafe('app.json')) || {};
    const globalSkyline = String(appJson.renderer || '').toLowerCase() === 'skyline';
    const globalUsing =
      appJson.usingComponents && typeof appJson.usingComponents === 'object' ? appJson.usingComponents : {};

    const routePaths = new Set();
    for (const p of Array.isArray(appJson.pages) ? appJson.pages : []) {
      if (typeof p === 'string' && p.trim()) routePaths.add(p.trim().replace(/^\/+/, ''));
    }
    for (const sp of [...(appJson.subpackages || []), ...(appJson.subPackages || [])]) {
      const root = String(sp?.root || '').replace(/^\/+|\/+$/g, '');
      for (const p of Array.isArray(sp?.pages) ? sp.pages : []) {
        if (typeof p === 'string' && p.trim()) {
          routePaths.add(`${root ? `${root}/` : ''}${p.trim().replace(/^\/+/, '')}`);
        }
      }
    }
    return { appJson, globalSkyline, globalUsing, routePaths };
  }

  async function inspectUnitLocal(cleanBase, globalUsing) {
    if (unitLocalCache.has(cleanBase)) return unitLocalCache.get(cleanBase);

    const strictComponents = [];
    const bridgedComponents = [];
    const plugins = [];
    const complexParsers = [];
    const childUnits = [];
    let skyline = false;

    const wxml = await readTextSafe(`${cleanBase}.wxml`);
    if (wxml) {
      for (const { tag, re } of NATIVE_COMPONENT_TAG_REGEXES) {
        if (re.test(wxml)) {
          if (STRICT_NATIVE_COMPONENTS.has(tag)) strictComponents.push(tag);
          else if (HEADLESS_BRIDGED_COMPONENTS.has(tag)) bridgedComponents.push(tag);
        }
      }
    }

    const cfg = await readJsonSafe(`${cleanBase}.json`);
    if (cfg && typeof cfg === 'object') {
      if (String(cfg.renderer || '').toLowerCase() === 'skyline') skyline = true;
      const mergedUsing = { ...globalUsing, ...(cfg.usingComponents || {}) };
      const baseDir = path.posix.dirname(cleanBase);
      for (const [alias, target] of Object.entries(mergedUsing)) {
        if (typeof target !== 'string') continue;
        if (target.startsWith('plugin://')) {
          plugins.push(target);
          continue;
        }
        if (COMPLEX_PARSER_COMPONENT_RE.test(alias) || COMPLEX_PARSER_COMPONENT_RE.test(target)) {
          complexParsers.push(alias);
        }
        const compRel = target.startsWith('/')
          ? target.slice(1)
          : path.posix.normalize(path.posix.join(baseDir, target));
        const normalizedComp = compRel.replace(/^\/+/, '').replace(/\.(wxml|js|json|wxss)$/i, '');
        if (normalizedComp && !childUnits.includes(normalizedComp)) {
          childUnits.push(normalizedComp);
        }
      }
    }

    const local = {
      skyline,
      strictComponents,
      bridgedComponents,
      plugins,
      complexParsers,
      childUnits
    };
    unitLocalCache.set(cleanBase, local);
    return local;
  }

  return {
    readTextSafe,
    readJsonSafe,
    inspectJsFileLocal,
    inspectUnitLocal,
    collectDeclaredRoutes
  };
}

/**
 * Per-route risk classification used by `--provider hybrid` to route only strict
 * native/Skyline/hardware/payment routes to `official-ide` while keeping standard
 * business & headless-bridged (canvas/map/video) routes on fast local headless execution.
 *
 * Uses cross-route file/JS/unit memoization to keep cold scans fast on 300+ route artifacts,
 * and supports optional selective `routes` filtering and `fingerprint`-keyed caching.
 */
export async function analyzeArtifactRiskByRoute(artifactRoot, { routes: onlyRoutes = null, fingerprint = null } = {}) {
  const mpRoot = await resolveMpRoot(path.resolve(artifactRoot));
  const hasRouteFilter = Array.isArray(onlyRoutes) && onlyRoutes.length > 0;
  const cacheKey = !hasRouteFilter && fingerprint ? `${mpRoot}::${fingerprint}` : null;
  if (cacheKey && ROUTE_RISK_FINGERPRINT_CACHE.has(cacheKey)) {
    return ROUTE_RISK_FINGERPRINT_CACHE.get(cacheKey);
  }

  const ctx = createArtifactGraphContext(mpRoot);
  const { globalSkyline, globalUsing, routePaths } = await ctx.collectDeclaredRoutes();

  const targetRouteSet = hasRouteFilter
    ? new Set(
        onlyRoutes
          .map((r) => String(r || '').split('?')[0].split('#')[0].trim().replace(/^\/+/, ''))
          .filter(Boolean)
      )
    : null;
  const routesToScan = targetRouteSet
    ? [...targetRouteSet]
    : [...routePaths];

  const jsGraphClosureCache = new Map();
  const unitClosureCache = new Map();

  async function scanJsModuleGraph(relJsPath, stackSet = new Set(), depth = 0) {
    const cleanRel = String(relJsPath || '').replace(/^\/+/, '');
    if (!cleanRel || depth > MAX_JS_GRAPH_DEPTH) return { hits: [], cyclic: false };
    if (SKIP_BUNDLE_JS_FILES.has(cleanRel) || cleanRel.startsWith('miniprogram_npm/')) {
      return { hits: [], cyclic: false };
    }
    if (stackSet.has(cleanRel)) return { hits: [], cyclic: true };

    const memoKey = `${cleanRel}@${depth}`;
    if (jsGraphClosureCache.has(memoKey)) {
      return { hits: jsGraphClosureCache.get(memoKey), cyclic: false };
    }

    stackSet.add(cleanRel);
    try {
      const local = await ctx.inspectJsFileLocal(cleanRel);
      if (!local.exists) {
        jsGraphClosureCache.set(memoKey, []);
        return { hits: [], cyclic: false };
      }

      const hitMap = new Map();
      for (const h of local.hits) hitMap.set(`${h.api}|${h.file}`, h);
      let sawCycle = false;

      if (depth < MAX_JS_GRAPH_DEPTH) {
        for (const child of local.deps) {
          const sub = await scanJsModuleGraph(child, stackSet, depth + 1);
          if (sub.cyclic) sawCycle = true;
          for (const h of sub.hits) hitMap.set(`${h.api}|${h.file}`, h);
        }
      }

      const hits = [...hitMap.values()];
      if (!sawCycle) {
        jsGraphClosureCache.set(memoKey, hits);
      }
      return { hits, cyclic: sawCycle };
    } finally {
      stackSet.delete(cleanRel);
    }
  }

  async function scanUnit(baseRelPath, unitStack = new Set()) {
    const cleanBase = String(baseRelPath || '').replace(/^\/+/, '').replace(/\.(wxml|js|json|wxss)$/i, '');
    if (!cleanBase) {
      return {
        info: {
          skyline: false,
          strictComponents: [],
          bridgedComponents: [],
          nativeApis: [],
          nativeApiDetails: [],
          plugins: [],
          complexParsers: []
        },
        cyclic: false
      };
    }
    if (unitStack.has(cleanBase)) {
      return {
        info: {
          skyline: false,
          strictComponents: [],
          bridgedComponents: [],
          nativeApis: [],
          nativeApiDetails: [],
          plugins: [],
          complexParsers: []
        },
        cyclic: true
      };
    }
    if (unitClosureCache.has(cleanBase)) {
      return { info: unitClosureCache.get(cleanBase), cyclic: false };
    }

    unitStack.add(cleanBase);
    try {
      const local = await ctx.inspectUnitLocal(cleanBase, globalUsing);
      const strictComponents = new Set(local.strictComponents);
      const bridgedComponents = new Set(local.bridgedComponents);
      const nativeApis = new Set();
      const nativeApiDetailMap = new Map();
      const plugins = new Set(local.plugins);
      const complexParsers = new Set(local.complexParsers);
      let skyline = local.skyline;
      let sawCycle = false;

      const jsRes = await scanJsModuleGraph(`${cleanBase}.js`, new Set(), 0);
      for (const h of jsRes.hits) {
        nativeApis.add(h.api);
        nativeApiDetailMap.set(`${h.api}|${h.file}`, h);
      }

      for (const compRel of local.childUnits) {
        const subRes = await scanUnit(compRel, unitStack);
        if (subRes.cyclic) sawCycle = true;
        const sub = subRes.info;
        if (sub.skyline) skyline = true;
        for (const c of sub.strictComponents) strictComponents.add(c);
        for (const c of sub.bridgedComponents) bridgedComponents.add(c);
        for (const a of sub.nativeApis) nativeApis.add(a);
        for (const det of sub.nativeApiDetails || []) {
          nativeApiDetailMap.set(`${det.api}|${det.file}`, det);
        }
        for (const pl of sub.plugins) plugins.add(pl);
        for (const cp of sub.complexParsers || []) complexParsers.add(cp);
      }

      const info = {
        skyline,
        strictComponents: [...strictComponents],
        bridgedComponents: [...bridgedComponents],
        nativeApis: [...nativeApis],
        nativeApiDetails: [...nativeApiDetailMap.values()],
        plugins: [...plugins],
        complexParsers: [...complexParsers]
      };
      if (!sawCycle) {
        unitClosureCache.set(cleanBase, info);
      }
      return { info, cyclic: sawCycle };
    } finally {
      unitStack.delete(cleanBase);
    }
  }

  const routes = {};
  let strictOfficialRoutes = 0;
  let bridgedRoutes = 0;
  let cleanRoutes = 0;

  for (const r of routesToScan) {
    const { info } = await scanUnit(r, new Set());
    const strictReasons = [
      ...(globalSkyline || info.skyline ? ['renderer:skyline'] : []),
      ...info.strictComponents.map((c) => `component:<${c}>`),
      ...info.nativeApis.map((a) => `api:wx.${a}`),
      ...info.plugins.map((p) => `plugin:${p}`)
    ];
    const bridgedReasons = info.bridgedComponents.map((c) => `bridged:<${c}>`);
    const complexParserReasons = (info.complexParsers || []).map((c) => `complex-parser:<${c}>`);
    const routeKey = `/${r}`;
    const requiresOfficialSmart = strictReasons.length > 0;
    const requiresOfficialStrict =
      strictReasons.length > 0 || bridgedReasons.length > 0 || complexParserReasons.length > 0;
    if (requiresOfficialSmart) strictOfficialRoutes += 1;
    else if (bridgedReasons.length > 0) bridgedRoutes += 1;
    else cleanRoutes += 1;

    routes[routeKey] = {
      route: routeKey,
      skyline: globalSkyline || info.skyline,
      strictNativeReasons: strictReasons,
      nativeApiSources: info.nativeApiDetails || [],
      bridgedComponents: info.bridgedComponents,
      bridgedReasons,
      complexParsers: info.complexParsers || [],
      complexParserReasons,
      requiresOfficialSmart,
      requiresOfficialStrict,
      riskLevel: requiresOfficialSmart ? 'HIGH' : bridgedReasons.length > 0 || complexParserReasons.length > 0 ? 'MEDIUM' : 'LOW'
    };
  }

  const result = {
    globalSkyline,
    routes,
    summary: {
      totalRoutes: routesToScan.length,
      totalDeclaredRoutes: routePaths.size,
      strictOfficialRoutes,
      bridgedRoutes,
      cleanRoutes
    }
  };

  if (cacheKey) {
    if (ROUTE_RISK_FINGERPRINT_CACHE.size >= MAX_ROUTE_RISK_CACHE_ENTRIES) {
      const oldestKey = ROUTE_RISK_FINGERPRINT_CACHE.keys().next().value;
      ROUTE_RISK_FINGERPRINT_CACHE.delete(oldestKey);
    }
    ROUTE_RISK_FINGERPRINT_CACHE.set(cacheKey, result);
  }

  return result;
}

/**
 * Matches a mini-program route against one or more exact or glob patterns
 * (e.g. `/packageAllowance/**`, `/pages/profile/*`, `*allowance*`).
 */
export function matchesRoutePattern(route, patterns = []) {
  if (!route || typeof route !== 'string') return false;
  const clean = route.split('?')[0].split('#')[0].trim().replace(/^\/+/, '');
  if (!clean) return false;
  const norm = `/${clean}`;
  const list = Array.isArray(patterns) ? patterns : [patterns];
  for (const raw of list) {
    if (!raw) continue;
    if (raw instanceof RegExp) {
      if (raw.test(norm)) return true;
      continue;
    }
    const pat = String(raw).trim();
    if (!pat) continue;
    const normPat = pat.startsWith('/') || pat.startsWith('*') ? pat : `/${pat}`;
    if (normPat === norm) return true;
    if (normPat.includes('*')) {
      const escaped = normPat
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\/\*\*$/g, '__MP_TRAILING_GLOBSTAR__')
        .replace(/\*\*/g, '__MP_GLOBSTAR__')
        .replace(/\*/g, '[^/]*')
        .replace(/__MP_TRAILING_GLOBSTAR__/g, '(?:/.*)?')
        .replace(/__MP_GLOBSTAR__/g, '.*');
      if (new RegExp(`^${escaped}$`).test(norm)) return true;
    }
  }
  return false;
}

/**
 * Maps a list of changed file paths (relative to project/artifact root or absolute)
 * to the set of declared Mini Program routes affected directly or via component/JS imports.
 */
export async function resolveAffectedRoutesFromChangedFiles(artifactRoot, changedFiles = []) {
  const list = Array.isArray(changedFiles) ? changedFiles.filter((f) => typeof f === 'string' && f.trim()) : [];
  if (list.length === 0) {
    return { routes: [], globalChange: false, normalizedFiles: [] };
  }

  const mpRoot = await resolveMpRoot(path.resolve(artifactRoot));
  const ctx = createArtifactGraphContext(mpRoot);
  const { globalUsing, routePaths } = await ctx.collectDeclaredRoutes();

  const normalizedFiles = [];
  const changedBases = new Set();
  const changedJsFiles = new Set();
  let globalChange = false;

  for (const raw of list) {
    let rel = raw.trim().replace(/\\/g, '/');
    if (path.isAbsolute(raw)) {
      const maybeRel = path.relative(mpRoot, raw).replace(/\\/g, '/');
      if (!maybeRel.startsWith('..')) rel = maybeRel;
    }
    rel = rel
      .replace(/^\.\//, '')
      .replace(/^(?:dist\/weapp|dist\/build\/mp-weixin|src)\//i, '')
      .replace(/^\/+/, '');
    if (!rel) continue;
    normalizedFiles.push(rel);

    if (
      rel === 'app.js' ||
      rel === 'app.ts' ||
      rel === 'app.json' ||
      rel === 'app.wxss' ||
      rel === 'base.wxml' ||
      rel === 'project.config.json'
    ) {
      globalChange = true;
    }
    const base = rel.replace(/\.(?:wxml|wxss|js|ts|mjs|cjs|json|vue|jsx|tsx|scss|less|css)$/i, '');
    if (base) changedBases.add(base);
    if (/\.(?:js|ts|mjs|cjs)$/i.test(rel)) {
      changedJsFiles.add(rel.replace(/\.(?:ts|mjs|cjs)$/i, '.js'));
    } else if (base) {
      changedJsFiles.add(`${base}.js`);
    }
  }

  if (globalChange) {
    return {
      routes: [...routePaths].map((r) => `/${r}`),
      globalChange: true,
      normalizedFiles
    };
  }

  const affectedRoutes = new Set();
  // Direct page match first
  for (const r of routePaths) {
    const base = r.replace(/\.(?:wxml|js|json|wxss)$/i, '');
    if (changedBases.has(base)) {
      affectedRoutes.add(`/${r}`);
    }
  }

  // Reverse dependency traversal for changed components / shared JS modules
  async function collectJsDeps(relJs, visited = new Set(), depth = 0) {
    const cleanRel = String(relJs || '').replace(/^\/+/, '');
    if (!cleanRel || depth > MAX_JS_GRAPH_DEPTH || visited.has(cleanRel)) return false;
    if (SKIP_BUNDLE_JS_FILES.has(cleanRel) || cleanRel.startsWith('miniprogram_npm/')) return false;
    visited.add(cleanRel);
    if (changedJsFiles.has(cleanRel) || changedBases.has(cleanRel.replace(/\.js$/i, ''))) {
      return true;
    }
    const local = await ctx.inspectJsFileLocal(cleanRel);
    if (!local.exists) return false;
    for (const dep of local.deps) {
      if (await collectJsDeps(dep, visited, depth + 1)) return true;
    }
    return false;
  }

  async function unitDependsOnChanged(cleanBase, visitedUnits = new Set(), visitedJs = new Set()) {
    if (!cleanBase || visitedUnits.has(cleanBase)) return false;
    visitedUnits.add(cleanBase);
    if (changedBases.has(cleanBase)) return true;
    if (await collectJsDeps(`${cleanBase}.js`, visitedJs, 0)) return true;
    const local = await ctx.inspectUnitLocal(cleanBase, globalUsing);
    for (const child of local.childUnits) {
      if (await unitDependsOnChanged(child, visitedUnits, visitedJs)) return true;
    }
    return false;
  }

  for (const r of routePaths) {
    const routeKey = `/${r}`;
    if (affectedRoutes.has(routeKey)) continue;
    if (await unitDependsOnChanged(r, new Set(), new Set())) {
      affectedRoutes.add(routeKey);
    }
  }

  return {
    routes: [...affectedRoutes],
    globalChange: false,
    normalizedFiles
  };
}
