import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveMiniprogramRootReadOnly } from './artifact-resolver.mjs';
import { parseJsonLenient } from './json-lenient.mjs';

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

export function detectNativeApisInJs(jsSource) {
  const { scanCode } = sanitizeJsForStaticScan(jsSource);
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

export function extractLocalJsImports(jsSource) {
  if (typeof jsSource !== 'string' || !jsSource) return [];
  const { commentFree } = sanitizeJsForStaticScan(jsSource);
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
 * against the live set of supported `wx` functions from the runtime + fidelity shims.
 */
export async function scanArtifactWxApiGaps(artifactRoot, supportedApiNames) {
  const mpRoot = await resolveMpRoot(path.resolve(artifactRoot));
  const supportedSet = new Set(supportedApiNames || []);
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

  return {
    totalDetectedApis: allDetected.length,
    supportedCount: supportedApis.length,
    missingCount: missingApis.length,
    missingApis
  };
}

/**
 * Per-route risk classification used by `--provider hybrid` to route only strict
 * native/Skyline/hardware/payment routes to `official-ide` while keeping standard
 * business & headless-bridged (canvas/map/video) routes on fast local headless execution.
 */
export async function analyzeArtifactRiskByRoute(artifactRoot) {
  const mpRoot = await resolveMpRoot(path.resolve(artifactRoot));
  const readTextSafe = async (relPath) => {
    try {
      return await fs.readFile(path.join(mpRoot, relPath), 'utf8');
    } catch {
      return null;
    }
  };
  const readJsonSafe = async (relPath) => {
    const raw = await readTextSafe(relPath);
    if (!raw) return null;
    try {
      return parseJsonLenient(raw);
    } catch {
      return null;
    }
  };

  const appJson = (await readJsonSafe('app.json')) || {};
  const globalSkyline = String(appJson.renderer || '').toLowerCase() === 'skyline';
  const globalUsing = appJson.usingComponents && typeof appJson.usingComponents === 'object' ? appJson.usingComponents : {};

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

  async function scanJsModuleGraph(relJsPath, visitedJs = new Set(), depth = 0) {
    const cleanRel = String(relJsPath || '').replace(/^\/+/, '');
    if (!cleanRel || depth > MAX_JS_GRAPH_DEPTH) return [];
    if (SKIP_BUNDLE_JS_FILES.has(cleanRel) || cleanRel.startsWith('miniprogram_npm/')) return [];
    if (visitedJs.has(cleanRel)) return [];
    visitedJs.add(cleanRel);

    const js = await readTextSafe(cleanRel);
    if (!js) return [];

    const hits = [];
    for (const api of detectNativeApisInJs(js)) {
      hits.push({ api, file: cleanRel });
    }

    const baseDir = path.posix.dirname(cleanRel);
    const specs = extractLocalJsImports(js);
    for (const spec of specs) {
      if (spec.startsWith('plugin://')) continue;
      const candidateBases = [];
      if (spec.startsWith('/')) {
        candidateBases.push(spec.slice(1));
      } else if (spec.startsWith('./') || spec.startsWith('../')) {
        candidateBases.push(path.posix.normalize(path.posix.join(baseDir, spec)));
      } else {
        // WeChat bare local path (e.g. require('utils/pay'))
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
          const subHits = await scanJsModuleGraph(matchedChild, visitedJs, depth + 1);
          hits.push(...subHits);
          break;
        }
      }
    }
    return hits;
  }

  async function scanUnit(baseRelPath, visited = new Set(), visitedJs = new Set()) {
    const cleanBase = String(baseRelPath || '').replace(/^\/+/, '').replace(/\.(wxml|js|json|wxss)$/i, '');
    if (!cleanBase || visited.has(cleanBase)) {
      return {
        skyline: false,
        strictComponents: [],
        bridgedComponents: [],
        nativeApis: [],
        nativeApiDetails: [],
        plugins: [],
        complexParsers: []
      };
    }
    visited.add(cleanBase);

    const strictComponents = new Set();
    const bridgedComponents = new Set();
    const nativeApis = new Set();
    const nativeApiDetailMap = new Map();
    const plugins = new Set();
    const complexParsers = new Set();
    let skyline = false;

    const wxml = await readTextSafe(`${cleanBase}.wxml`);
    if (wxml) {
      for (const tag of NATIVE_COMPONENT_TAGS) {
        if (new RegExp(`<${tag}(?:\\s|>|/)`, 'i').test(wxml)) {
          if (STRICT_NATIVE_COMPONENTS.has(tag)) strictComponents.add(tag);
          else if (HEADLESS_BRIDGED_COMPONENTS.has(tag)) bridgedComponents.add(tag);
        }
      }
    }

    const jsHits = await scanJsModuleGraph(`${cleanBase}.js`, visitedJs, 0);
    for (const h of jsHits) {
      nativeApis.add(h.api);
      nativeApiDetailMap.set(`${h.api}|${h.file}`, h);
    }

    const cfg = await readJsonSafe(`${cleanBase}.json`);
    if (cfg && typeof cfg === 'object') {
      if (String(cfg.renderer || '').toLowerCase() === 'skyline') skyline = true;
      const mergedUsing = { ...globalUsing, ...(cfg.usingComponents || {}) };
      const baseDir = path.posix.dirname(cleanBase);
      for (const [alias, target] of Object.entries(mergedUsing)) {
        if (typeof target !== 'string') continue;
        if (target.startsWith('plugin://')) {
          plugins.add(target);
          continue;
        }
        if (COMPLEX_PARSER_COMPONENT_RE.test(alias) || COMPLEX_PARSER_COMPONENT_RE.test(target)) {
          complexParsers.add(alias);
        }
        const compRel = target.startsWith('/')
          ? target.slice(1)
          : path.posix.normalize(path.posix.join(baseDir, target));
        const sub = await scanUnit(compRel, visited, visitedJs);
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
    }

    return {
      skyline,
      strictComponents: [...strictComponents],
      bridgedComponents: [...bridgedComponents],
      nativeApis: [...nativeApis],
      nativeApiDetails: [...nativeApiDetailMap.values()],
      plugins: [...plugins],
      complexParsers: [...complexParsers]
    };
  }

  const routes = {};
  let strictOfficialRoutes = 0;
  let bridgedRoutes = 0;
  let cleanRoutes = 0;

  for (const r of routePaths) {
    const info = await scanUnit(r, new Set(), new Set());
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

  return {
    globalSkyline,
    routes,
    summary: {
      totalRoutes: routePaths.size,
      strictOfficialRoutes,
      bridgedRoutes,
      cleanRoutes
    }
  };
}
