import fs from 'node:fs/promises';
import path from 'node:path';
import { resolveMiniprogramRootReadOnly } from './artifact-resolver.mjs';

const NATIVE_COMPONENT_TAGS = [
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

const NATIVE_WX_APIS = [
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
          for (const api of NATIVE_WX_APIS) {
            if (new RegExp(`\\bwx\\.${api}\\b|\\bTaro\\.${api}\\b`).test(content)) {
              if (!nativeApis.has(api)) nativeApis.set(api, []);
              nativeApis.get(api).push(rel);
            }
          }
        } else if (ext === '.json') {
          scannedFiles += 1;
          try {
            const cfg = JSON.parse(await fs.readFile(abs, 'utf8'));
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
      return JSON.parse(raw);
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

  async function scanUnit(baseRelPath, visited = new Set()) {
    const cleanBase = String(baseRelPath || '').replace(/^\/+/, '').replace(/\.(wxml|js|json|wxss)$/i, '');
    if (!cleanBase || visited.has(cleanBase)) {
      return { skyline: false, strictComponents: [], bridgedComponents: [], nativeApis: [], plugins: [], complexParsers: [] };
    }
    visited.add(cleanBase);

    const strictComponents = new Set();
    const bridgedComponents = new Set();
    const nativeApis = new Set();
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

    const js = await readTextSafe(`${cleanBase}.js`);
    if (js) {
      for (const api of NATIVE_WX_APIS) {
        if (new RegExp(`\\bwx\\.${api}\\b|\\bTaro\\.${api}\\b`).test(js)) {
          nativeApis.add(api);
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
          plugins.add(target);
          continue;
        }
        if (COMPLEX_PARSER_COMPONENT_RE.test(alias) || COMPLEX_PARSER_COMPONENT_RE.test(target)) {
          complexParsers.add(alias);
        }
        const compRel = target.startsWith('/')
          ? target.slice(1)
          : path.posix.normalize(path.posix.join(baseDir, target));
        const sub = await scanUnit(compRel, visited);
        if (sub.skyline) skyline = true;
        for (const c of sub.strictComponents) strictComponents.add(c);
        for (const c of sub.bridgedComponents) bridgedComponents.add(c);
        for (const a of sub.nativeApis) nativeApis.add(a);
        for (const pl of sub.plugins) plugins.add(pl);
        for (const cp of sub.complexParsers || []) complexParsers.add(cp);
      }
    }

    return {
      skyline,
      strictComponents: [...strictComponents],
      bridgedComponents: [...bridgedComponents],
      nativeApis: [...nativeApis],
      plugins: [...plugins],
      complexParsers: [...complexParsers]
    };
  }

  const routes = {};
  let strictOfficialRoutes = 0;
  let bridgedRoutes = 0;
  let cleanRoutes = 0;

  for (const r of routePaths) {
    const info = await scanUnit(r, new Set());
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
