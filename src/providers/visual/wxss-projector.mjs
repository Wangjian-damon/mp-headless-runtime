import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import { createBrowserVirtualFiles } from '../../core/simulator-adapter.mjs';
import { resolveMiniprogramRootReadOnly } from '../../core/artifact-resolver.mjs';
import { createVirtualNpmResolver } from '../../core/shims/module-overlay.mjs';
import { parseJsonLenient } from '../../core/json-lenient.mjs';

const IMAGE_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml'
};

const FONT_MIME = {
  '.ttf': 'font/ttf',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.otf': 'font/otf',
  '.eot': 'application/vnd.ms-fontobject'
};

async function resolveMiniprogramRoot(projectRoot) {
  try {
    const info = await resolveMiniprogramRootReadOnly(projectRoot);
    return info.miniprogramRoot;
  } catch {
    return projectRoot;
  }
}

const MAX_VISITED_DIRS = 2000;
const WALK_IO_CONCURRENCY = 32;

const VISUAL_TEXT_EXTS = new Set(['.wxss', '.wxml', '.json', '.css']);
const SCRIPT_META_EXTS = new Set(['.js', '.wxs']);

/**
 * Map-compatible lazy Data URI store for local image/font assets.
 * During `loadVirtualFilesAndAssets()`, only file metadata (`abs`, `mime`, `size`, `mtimeNs`)
 * is indexed — ZERO disk reads or Base64 encodings happen until `.get(rel)` is actually
 * requested for an asset referenced by the active page's WXML/WXSS.
 */
class LazyAssetDataUriMap extends Map {
  constructor() {
    super();
    this._meta = new Map();
    this._loadedKeys = new Set();
  }

  registerLazy(rel, cacheEntry) {
    this._meta.set(rel, cacheEntry);
    if (typeof cacheEntry.value === 'string') {
      this._loadedKeys.add(rel);
    }
    return this;
  }

  getLoadedCount() {
    return this._loadedKeys.size;
  }

  get size() {
    return this._meta.size;
  }

  has(rel) {
    return this._meta.has(rel);
  }

  get(rel) {
    const entry = this._meta.get(rel);
    if (!entry) return undefined;
    if (typeof entry.value === 'string') {
      return entry.value;
    }
    if (!entry.abs || !entry.mime) return undefined;
    try {
      const buf = fsSync.readFileSync(entry.abs);
      const uri = `data:${entry.mime};base64,${buf.toString('base64')}`;
      entry.value = uri;
      this._loadedKeys.add(rel);
      return uri;
    } catch {
      return undefined;
    }
  }

  set(rel, uri) {
    this._meta.set(rel, { value: uri });
    if (typeof uri === 'string') {
      this._loadedKeys.add(rel);
    }
    return this;
  }

  delete(rel) {
    this._loadedKeys.delete(rel);
    return this._meta.delete(rel);
  }

  clear() {
    this._loadedKeys.clear();
    this._meta.clear();
  }

  keys() {
    return this._meta.keys();
  }

  *entries() {
    for (const rel of this._meta.keys()) {
      const val = this.get(rel);
      if (val !== undefined) yield [rel, val];
    }
  }

  *values() {
    for (const rel of this._meta.keys()) {
      const val = this.get(rel);
      if (val !== undefined) yield val;
    }
  }

  [Symbol.iterator]() {
    return this.entries();
  }

  forEach(callback, thisArg) {
    for (const [k, v] of this.entries()) {
      callback.call(thisArg, v, k, this);
    }
  }
}

export async function loadVirtualFilesAndAssets(root, prevCache = null) {
  const mpRoot = await resolveMiniprogramRoot(root);
  const textEntries = [];
  const seenRels = new Set();
  const assetDataUris = new LazyAssetDataUriMap();
  const nextCache = new Map();
  const changedFiles = [];
  const visitedRealDirs = new Set();
  const discoveredFiles = [];
  let reusedFiles = 0;
  let reloadedFiles = 0;

  async function walk(dir, baseDir = mpRoot, relPrefix = '') {
    if (visitedRealDirs.size >= MAX_VISITED_DIRS) return;
    let realDir = dir;
    try {
      realDir = await fs.realpath(dir);
    } catch {
      return;
    }
    if (visitedRealDirs.has(realDir)) return;
    visitedRealDirs.add(realDir);

    let entries = [];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs = [];
    for (const e of entries) {
      if (e.name === '.DS_Store' || e.name === 'node_modules' || e.name === '.git') continue;
      const abs = path.join(dir, e.name);
      let isFile = e.isFile();
      if (e.isDirectory()) {
        subdirs.push(abs);
        continue;
      } else if (e.isSymbolicLink()) {
        try {
          const linkSt = await fs.stat(abs);
          if (linkSt.isDirectory()) {
            subdirs.push(abs);
            continue;
          }
          isFile = linkSt.isFile();
        } catch {
          continue;
        }
      }
      if (!isFile) continue;

      const subRel = path.relative(baseDir, abs).split(path.sep).join('/');
      const rel = relPrefix ? `${relPrefix}/${subRel}` : subRel;
      if (seenRels.has(rel)) continue;
      const ext = path.extname(e.name).toLowerCase();
      const isText = VISUAL_TEXT_EXTS.has(ext);
      const isScriptMeta = SCRIPT_META_EXTS.has(ext);
      const imgMime = IMAGE_MIME[ext] || null;
      const fontMime = FONT_MIME[ext] || null;
      if (!isText && !isScriptMeta && !imgMime && !fontMime) continue;

      seenRels.add(rel);
      discoveredFiles.push({
        abs,
        rel,
        isText,
        isScriptMeta,
        mime: imgMime || fontMime,
        maxBytes: imgMime ? 1024 * 1024 : fontMime ? 2 * 1024 * 1024 : Infinity
      });
    }

    for (let i = 0; i < subdirs.length; i += WALK_IO_CONCURRENCY) {
      const batch = subdirs.slice(i, i + WALK_IO_CONCURRENCY);
      await Promise.all(batch.map((sub) => walk(sub, baseDir, relPrefix)));
    }
  }
  await walk(mpRoot);

  // Virtual miniprogram_npm projection for native projects that ran `npm install` without WeChat DevTools "构建 npm"
  const virtualNpm = createVirtualNpmResolver(mpRoot);
  for (const pkg of virtualNpm.listPackages()) {
    if (!pkg.mpDir) continue;
    await walk(pkg.mpDir, pkg.mpDir, `miniprogram_npm/${pkg.name}`);
  }

  // Process discovered files with bounded I/O concurrency:
  //  - .wxss/.wxml/.json/.css -> read into virtualFiles (reused from prevCache if mtime+size unchanged)
  //  - .js/.wxs -> stat-only metadata for incremental change detection (ZERO readFile, ZERO virtualFiles bloat)
  //  - images/fonts -> stat-only lazy registration (ZERO readFile or Base64 encoding until actually referenced)
  const activeRels = new Set();
  for (let i = 0; i < discoveredFiles.length; i += WALK_IO_CONCURRENCY) {
    const batch = discoveredFiles.slice(i, i + WALK_IO_CONCURRENCY);
    await Promise.all(
      batch.map(async (item) => {
        let st;
        try {
          st = await fs.stat(item.abs, { bigint: true });
        } catch {
          return;
        }
        const size = Number(st.size);
        const mtimeNs = st.mtimeNs.toString();
        const expectedKind = item.isText ? 'text' : item.isScriptMeta ? 'script-meta' : 'asset';
        const prev = prevCache?.get(item.rel);
        if (prev && prev.kind === expectedKind && prev.size === size && prev.mtimeNs === mtimeNs) {
          activeRels.add(item.rel);
          reusedFiles += 1;
          nextCache.set(item.rel, prev);
          if (item.isText) {
            textEntries.push([item.rel, prev.value]);
          } else if (expectedKind === 'asset') {
            assetDataUris.registerLazy(item.rel, prev);
          }
          return;
        }

        if (item.isText) {
          let txt;
          try {
            txt = await fs.readFile(item.abs, 'utf8');
          } catch {
            return;
          }
          activeRels.add(item.rel);
          reloadedFiles += 1;
          if (prevCache) changedFiles.push(item.rel);
          textEntries.push([item.rel, txt]);
          nextCache.set(item.rel, { kind: 'text', size, mtimeNs, value: txt });
        } else if (item.isScriptMeta) {
          activeRels.add(item.rel);
          reloadedFiles += 1;
          if (prevCache) changedFiles.push(item.rel);
          nextCache.set(item.rel, { kind: 'script-meta', abs: item.abs, size, mtimeNs, value: null });
        } else if (size <= item.maxBytes) {
          activeRels.add(item.rel);
          reloadedFiles += 1;
          if (prevCache) changedFiles.push(item.rel);
          const lazyEntry = {
            kind: 'asset',
            abs: item.abs,
            mime: item.mime,
            size,
            mtimeNs,
            value: null
          };
          assetDataUris.registerLazy(item.rel, lazyEntry);
          nextCache.set(item.rel, lazyEntry);
        }
      })
    );
  }

  let removedFiles = 0;
  if (prevCache) {
    for (const oldRel of prevCache.keys()) {
      if (!activeRels.has(oldRel)) {
        removedFiles += 1;
        changedFiles.push(oldRel);
      }
    }
  }

  const virtualFiles = createBrowserVirtualFiles(textEntries);
  virtualFiles.__mpRoot = mpRoot;
  virtualFiles.__scriptMetaPaths = nextCache;
  virtualFiles.__styleIsolationCache = new Map();

  return {
    mpRoot,
    virtualFiles,
    assetDataUris,
    fileCache: nextCache,
    stats: {
      totalFiles: nextCache.size,
      reusedFiles,
      reloadedFiles,
      removedFiles,
      changedFiles
    }
  };
}

export const WECHAT_BASE_STYLESHEET = `
  html, body {
    margin: 0;
    padding: 0;
    background: #f5f6fa;
    font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", Arial, sans-serif;
  }
  page:not([data-sim-component]) {
    display: block;
    min-height: 100vh;
    width: 100%;
    box-sizing: border-box;
  }
  page[data-sim-component] {
    display: block;
    box-sizing: border-box;
  }
  block {
    display: contents;
  }
  view, scroll-view, form, picker, navigator, rich-text {
    display: block;
    box-sizing: border-box;
  }
  swiper {
    display: block;
    position: relative;
    height: 150px;
    overflow: hidden;
    box-sizing: border-box;
  }
  swiper-item {
    display: block;
    width: 100%;
    height: 100%;
    box-sizing: border-box;
  }
  swiper-item[data-mp-swiper-inactive="true"] {
    display: none !important;
  }
  scroll-view[scroll-y] {
    overflow-y: auto;
  }
  scroll-view[scroll-x] {
    overflow-x: auto;
  }
  text {
    display: inline;
  }
  img {
    display: inline-block;
    max-width: 100%;
    overflow: hidden;
  }
  img[mode="aspectFit"] {
    object-fit: contain;
  }
  img[mode="aspectFill"] {
    object-fit: cover;
  }
  img[mode="scaleToFill"] {
    object-fit: fill;
  }
  img[mode="widthFix"] {
    height: auto !important;
  }
  img[mode="heightFix"] {
    width: auto !important;
  }
  img[mode="center"] {
    object-fit: none;
    object-position: center;
  }
  img[mode="top"] {
    object-fit: none;
    object-position: top;
  }
  img[mode="bottom"] {
    object-fit: none;
    object-position: bottom;
  }
  img[mode="left"] {
    object-fit: none;
    object-position: left;
  }
  img[mode="right"] {
    object-fit: none;
    object-position: right;
  }
  button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    box-sizing: border-box;
    padding: 6px 12px;
    font-size: 13px;
    line-height: 1.4;
    border: 1px solid #d0d3d6;
    border-radius: 6px;
    background: #ffffff;
    color: #1f2329;
    cursor: pointer;
  }
  button[type="primary"] {
    background: #07c160;
    border-color: #07c160;
    color: #ffffff;
  }
  button[type="warn"] {
    background: #fa5151;
    border-color: #fa5151;
    color: #ffffff;
  }
  button[plain="true"], button[plain=""] {
    background: transparent;
  }
  button[type="primary"][plain="true"], button[type="primary"][plain=""] {
    color: #07c160;
    border-color: #07c160;
  }
  button[type="warn"][plain="true"], button[type="warn"][plain=""] {
    color: #fa5151;
    border-color: #fa5151;
  }
  button[size="mini"] {
    padding: 3px 10px;
    font-size: 12px;
  }
  button[disabled] {
    opacity: 0.55;
    cursor: not-allowed;
  }
  radio, checkbox {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    cursor: pointer;
    vertical-align: middle;
  }
  radio::before, checkbox::before {
    content: "";
    display: inline-block;
    width: 18px;
    height: 18px;
    box-sizing: border-box;
    border: 1.5px solid #cbd5e1;
    background: #ffffff;
    flex-shrink: 0;
  }
  radio::before {
    border-radius: 50%;
  }
  checkbox::before {
    border-radius: 4px;
  }
  radio[checked="true"]::before, radio[checked=""]::before,
  checkbox[checked="true"]::before, checkbox[checked=""]::before {
    background: #07c160;
    border-color: #07c160;
    box-shadow: inset 0 0 0 3px #ffffff;
  }
  mp-progress {
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    box-sizing: border-box;
  }
  input, textarea {
    display: block;
    box-sizing: border-box;
    font-family: inherit;
    border: none;
    outline: none;
    background: transparent;
  }
  textarea {
    resize: none;
  }
  input {
    min-height: 30px;
  }
  /* Realistic default representation for WeChat <switch> and <slider> tags (matches WAWebview wx-switch-input 52x32) */
  switch {
    display: inline-block;
    position: relative;
    width: 52px;
    height: 32px;
    flex-shrink: 0;
    border-radius: 16px;
    border: 1px solid #dfdfdf;
    background: #ffffff;
    vertical-align: middle;
    cursor: pointer;
    box-sizing: border-box;
  }
  switch::after {
    content: "";
    position: absolute;
    top: 1px;
    left: 1px;
    width: 28px;
    height: 28px;
    border-radius: 50%;
    background: #ffffff;
    box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
  }
  switch[checked="true"], switch[checked=""] {
    background: var(--mp-switch-color, #07c160);
    border-color: var(--mp-switch-color, #07c160);
  }
  switch[checked="true"]::after, switch[checked=""]::after {
    left: 21px;
  }
  slider {
    display: block;
    height: 24px;
    position: relative;
    background: linear-gradient(to bottom, transparent 10px, #d9e0e8 10px, #d9e0e8 14px, transparent 14px);
    border-radius: 4px;
  }
  icon {
    display: inline-block;
    width: 16px;
    height: 16px;
    vertical-align: middle;
  }
  canvas {
    display: block;
    width: 300px;
    height: 150px;
    box-sizing: border-box;
  }
  map {
    display: block;
    position: relative;
    width: 100%;
    height: 240px;
    overflow: hidden;
    background: #e6eff6;
    box-sizing: border-box;
  }
  mp-video {
    display: block;
    position: relative;
    width: 100%;
    height: 225px;
    background: #0f172a;
    color: #ffffff;
    overflow: hidden;
    box-sizing: border-box;
  }
  cover-view {
    display: block;
    box-sizing: border-box;
  }
  [hidden]:not([hidden="false"]):not([hidden="0"]) {
    display: none !important;
  }
  .mp-virtual-host {
    display: contents !important;
  }
`;

function resolveLocalAsset(src, routeDir, assetDataUris, depsOut = null) {
  if (!src || /^(https?:|data:|blob:)/i.test(src)) return src;
  const clean = src.split('?')[0].split('#')[0];
  const candidates = [];
  if (clean.startsWith('/')) {
    candidates.push(clean.slice(1));
  } else {
    candidates.push(path.posix.normalize(path.posix.join(routeDir, clean)));
    candidates.push(clean.replace(/^\.\//, ''));
  }
  for (const key of candidates) {
    if (assetDataUris.has(key)) {
      const val = assetDataUris.get(key);
      if (val !== undefined) {
        depsOut?.add(key);
        return val;
      }
    }
  }
  // Fallback: match by unique basename suffix without eagerly encoding non-matching assets
  const suffix = clean.replace(/^(\.\.\/)+/, '').replace(/^\/+/, '');
  for (const k of assetDataUris.keys()) {
    if (k.endsWith(`/${suffix}`) || k === suffix) {
      const val = assetDataUris.get(k);
      if (val !== undefined) {
        depsOut?.add(k);
        return val;
      }
    }
  }
  return src;
}

/**
 * Converts WeChat `rpx` units to CSS `px` using WeChat `WAWebview.js` `transformRpx`
 * integer-floor semantics (`floor(|v| * viewportWidth / 750 + 1e-4)`, preserving
 * non-zero sub-1px values such as `1rpx` borders as `1px`).
 */
export function convertRpxToPx(css, viewportWidth = 375) {
  if (typeof css !== 'string' || !/rpx\b/i.test(css)) return css;
  const scale = viewportWidth / 750;
  return css.replace(/(-?\d*\.?\d+)rpx\b/gi, (_, num) => {
    const val = Number(num);
    if (!Number.isFinite(val) || val === 0) return '0px';
    const sign = val < 0 ? -1 : 1;
    const floored = Math.floor(Math.abs(val) * scale + 1e-4);
    return `${sign * (floored === 0 ? 1 : floored)}px`;
  });
}

export function scaleCssFontSizes(css, fontScale = 1) {
  if (typeof css !== 'string' || !Number.isFinite(fontScale) || fontScale === 1) return css;
  return css.replace(/(\bfont-size\s*:\s*)(\d*\.?\d+)px\b/gi, (_, prefix, num) => {
    const scaled = Math.round(Number(num) * fontScale * 100) / 100;
    return `${prefix}${scaled}px`;
  });
}

const EXTERNAL_CLASS_ATTR_RE = /^(?:[a-z][a-z0-9_-]*-class|t-class(?:-[a-z0-9_-]+)?|ext-class)$/i;

/**
 * Projects WeChat component `externalClasses` (e.g. Vant `custom-class`, TDesign `t-class`,
 * WeUI `ext-class`, or any custom name declared in `Component({ externalClasses })`) from
 * `<page data-sim-component="..." data-sim-scope="...">` host attributes onto matching
 * child elements within the same component scope.
 */
export function projectExternalClasses(html, externalClassesByScope = null, externalClassValuesByScope = null) {
  if (typeof html !== 'string' || !html.includes('data-sim-component=')) return html;
  const scopeClassMaps = new Map();

  // Pass 1: Collect external-class attribute bindings from each component host tag
  // plus runtime-resolved bindings (e.g. UniApp Vue 3 u-p virtual props / $vm.$attrs)
  // and parent Vue scoped CSS tokens (data-v-*) so `.hdr-tag.data-v-xxxx` matches inside the child.
  html.replace(/<page(\s[^>]*?data-sim-component="[^"]+"[^>]*?)>/gi, (full, attrsStr) => {
    const scopeMatch = /\bdata-sim-scope="([^"]+)"/.exec(attrsStr);
    if (!scopeMatch) return full;
    const scopeId = scopeMatch[1];
    const declaredSet = externalClassesByScope?.get(scopeId) || null;
    const runtimeMap = externalClassValuesByScope?.get(scopeId) || null;
    const hostClsMatch = /\bclass="([^"]+)"/.exec(attrsStr);
    const parentVueScopes = hostClsMatch
      ? hostClsMatch[1].split(/\s+/).filter((t) => /^data-v-[a-z0-9_-]+$/i.test(t))
      : [];
    const bindings = new Map();
    const attach = (attrName, attrVal) => {
      const trimmed = String(attrVal || '').trim();
      if (!trimmed) return;
      const merged = parentVueScopes.length > 0 ? `${trimmed} ${parentVueScopes.join(' ')}` : trimmed;
      bindings.set(attrName, merged);
    };
    for (const m of attrsStr.matchAll(/\b([A-Za-z][A-Za-z0-9_-]*)="([^"]+)"/g)) {
      const attrName = m[1];
      const attrVal = m[2].trim();
      if (!attrVal || attrName === 'class' || attrName.startsWith('data-sim-')) continue;
      if ((declaredSet && declaredSet.has(attrName)) || EXTERNAL_CLASS_ATTR_RE.test(attrName)) {
        attach(attrName, attrVal);
      }
    }
    if (runtimeMap instanceof Map) {
      for (const [attrName, attrVal] of runtimeMap.entries()) {
        if (!bindings.has(attrName)) {
          attach(attrName, attrVal);
        }
      }
    }
    if (bindings.size > 0) {
      scopeClassMaps.set(scopeId, bindings);
    }
    return full;
  });

  if (scopeClassMaps.size === 0) return html;

  // Pass 2: Append bound external class values to child elements in the same component scope
  return html.replace(/<([A-Za-z][A-Za-z0-9:_-]*)(\s[^>]*?\bclass="[^"]+"[^>]*?)>/gi, (full, tagName, attrsStr) => {
    const scopeMatch = /\bdata-sim-scope="([^"]+)"/.exec(attrsStr);
    if (!scopeMatch) return full;
    const bindings = scopeClassMaps.get(scopeMatch[1]);
    if (!bindings) return full;
    const nextAttrs = attrsStr.replace(/\bclass="([^"]+)"/, (clsFull, clsVal) => {
      const tokens = clsVal.split(/\s+/).filter(Boolean);
      const extras = [];
      for (const tok of tokens) {
        const mapped = bindings.get(tok);
        if (mapped) {
          for (const extraTok of mapped.split(/\s+/).filter(Boolean)) {
            if (!tokens.includes(extraTok) && !extras.includes(extraTok)) {
              extras.push(extraTok);
            }
          }
        }
      }
      if (extras.length === 0) return clsFull;
      return `class="${tokens.concat(extras).join(' ')}"`;
    });
    return nextAttrs === attrsStr ? full : `<${tagName}${nextAttrs}>`;
  });
}

function escapeHtmlAttr(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function formatMediaTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, '0')}:${String(rem).padStart(2, '0')}`;
}

function renderMapSvgOverlay(snap) {
  const lat = Number(snap?.latitude ?? 39.908823);
  const lng = Number(snap?.longitude ?? 116.39747);
  const scale = Number(snap?.scale ?? 16);
  const region = snap?.region || {
    southwest: { latitude: lat - 0.01, longitude: lng - 0.012 },
    northeast: { latitude: lat + 0.01, longitude: lng + 0.012 }
  };
  const minLat = region.southwest.latitude;
  const maxLat = region.northeast.latitude;
  const minLng = region.southwest.longitude;
  const maxLng = region.northeast.longitude;
  const W = 400;
  const H = 260;

  const project = (ptLat, ptLng) => {
    const x = maxLng === minLng ? W / 2 : ((Number(ptLng) - minLng) / (maxLng - minLng)) * W;
    const y = maxLat === minLat ? H / 2 : ((maxLat - Number(ptLat)) / (maxLat - minLat)) * H;
    return [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
  };

  const gridLines = [];
  for (let gx = 40; gx < W; gx += 40) {
    gridLines.push(`<line x1="${gx}" y1="0" x2="${gx}" y2="${H}" stroke="#d5e3ee" stroke-width="1" />`);
  }
  for (let gy = 40; gy < H; gy += 40) {
    gridLines.push(`<line x1="0" y1="${gy}" x2="${W}" y2="${gy}" stroke="#d5e3ee" stroke-width="1" />`);
  }

  const circlesSvg = (snap?.circles || []).map((c) => {
    const [cx, cy] = project(c.latitude ?? lat, c.longitude ?? lng);
    const metersPerPx = Math.max(1, (Math.abs(maxLat - minLat) * 111000) / H);
    const r = Math.max(8, Math.min(120, Math.round((Number(c.radius) || 200) / metersPerPx)));
    const fill = escapeHtmlAttr(c.fillColor || 'rgba(37,99,235,0.16)');
    const stroke = escapeHtmlAttr(c.color || '#2563eb');
    return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" stroke="${stroke}" stroke-width="${Number(c.strokeWidth) || 1.5}" />`;
  }).join('');

  const polylinesSvg = (snap?.polyline || []).map((pl) => {
    const pts = (pl.points || [])
      .map((p) => project(p.latitude, p.longitude).join(','))
      .join(' ');
    if (!pts) return '';
    const stroke = escapeHtmlAttr(pl.color || '#16a34a');
    const width = Number(pl.width) || 3;
    const dash = pl.dottedLine ? ' stroke-dasharray="6,4"' : '';
    return `<polyline points="${pts}" fill="none" stroke="${stroke}" stroke-width="${width}" stroke-linecap="round" stroke-linejoin="round"${dash} />`;
  }).join('');

  const markersSvg = (snap?.markers || []).map((m, i) => {
    const [mx, my] = project(m.latitude ?? lat, m.longitude ?? lng);
    const label = escapeHtmlAttr(m.callout?.content || m.label?.content || m.title || `#${m.id ?? i + 1}`);
    const markerId = escapeHtmlAttr(m.id ?? i);
    return `<g class="mp-map-marker" data-marker-id="${markerId}" transform="translate(${mx},${my})">
      <circle cx="0" cy="-12" r="8" fill="#ef4444" stroke="#ffffff" stroke-width="2" />
      <path d="M-4,-6 L0,2 L4,-6 Z" fill="#ef4444" />
      <rect x="-42" y="-38" width="84" height="18" rx="4" fill="rgba(15,23,42,0.84)" />
      <text x="0" y="-26" text-anchor="middle" fill="#ffffff" font-size="10" font-family="sans-serif">${label.slice(0, 14)}</text>
    </g>`;
  }).join('');

  return `<div class="mp-map-stage" style="position:absolute;inset:0;width:100%;height:100%;pointer-events:none;">
    <svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" style="width:100%;height:100%;display:block;background:#eef5fa;">
      ${gridLines.join('')}
      <rect x="24" y="20" width="90" height="48" rx="6" fill="#d8ecd8" opacity="0.7" />
      <rect x="275" y="165" width="96" height="58" rx="8" fill="#d8ecd8" opacity="0.7" />
      <path d="M0,120 Q160,105 400,138" fill="none" stroke="#ffffff" stroke-width="6" />
      <path d="M180,0 Q195,130 215,260" fill="none" stroke="#ffffff" stroke-width="5" />
      ${circlesSvg}
      ${polylinesSvg}
      <circle cx="${W / 2}" cy="${H / 2}" r="4" fill="#2563eb" stroke="#ffffff" stroke-width="2" />
      ${markersSvg}
    </svg>
    <div style="position:absolute;left:8px;bottom:8px;background:rgba(15,23,42,0.72);color:#f8fafc;font-size:10px;padding:2px 7px;border-radius:4px;font-family:monospace;">
      ${lat.toFixed(4)}, ${lng.toFixed(4)} · z${scale} · markers:${(snap?.markers || []).length}
    </div>
  </div>`;
}

function renderVideoPlayerOverlay(snap, routeDir, assetDataUris) {
  const paused = snap ? snap.paused !== false : true;
  const ended = Boolean(snap?.ended);
  const current = Number(snap?.currentTime ?? 0);
  const duration = Math.max(1, Number(snap?.duration ?? 60));
  const pct = Math.max(0, Math.min(100, Math.round((current / duration) * 1000) / 10));
  const rate = Number(snap?.playbackRate ?? 1);
  const posterSrc = snap?.poster ? resolveLocalAsset(snap.poster, routeDir, assetDataUris) : '';
  const statusLabel = ended ? 'ENDED' : paused ? 'PAUSED' : 'PLAYING';
  const danmuHtml = (snap?.danmuList || [])
    .slice(-3)
    .map(
      (d, idx) =>
        `<div class="mp-video-danmu" style="position:absolute;top:${18 + idx * 22}px;right:14px;color:${escapeHtmlAttr(d.color || '#ffffff')};font-size:12px;font-weight:600;text-shadow:0 1px 2px rgba(0,0,0,0.8);">${escapeHtmlAttr(d.text)}</div>`
    )
    .join('');

  return `<div class="mp-video-stage" data-video-status="${statusLabel}" style="position:absolute;inset:0;width:100%;height:100%;display:flex;flex-direction:column;justify-content:space-between;background:${posterSrc ? `url('${escapeHtmlAttr(posterSrc)}') center/cover no-repeat` : 'linear-gradient(135deg,#0f172a 0%,#1e293b 100%)'};">
    <div style="display:flex;justify-content:space-between;padding:8px 10px;font-size:10px;color:#e2e8f0;background:linear-gradient(180deg,rgba(0,0,0,0.55),transparent);">
      <span>${escapeHtmlAttr(statusLabel)}${rate !== 1 ? ` · ${rate}x` : ''}${snap?.fullScreen ? ' · FULLSCREEN' : ''}</span>
      <span>${escapeHtmlAttr(snap?.videoId || 'video')}</span>
    </div>
    ${danmuHtml}
    <div style="display:flex;align-items:center;justify-content:center;flex:1;">
      <div style="width:44px;height:44px;border-radius:999px;background:rgba(15,23,42,0.68);border:1.5px solid rgba(255,255,255,0.8);display:flex;align-items:center;justify-content:center;font-size:16px;color:#ffffff;">
        ${paused || ended ? '▶' : '❚❚'}
      </div>
    </div>
    <div style="padding:8px 10px;background:linear-gradient(0deg,rgba(0,0,0,0.72),transparent);font-size:11px;color:#f8fafc;">
      <div style="height:4px;background:rgba(255,255,255,0.28);border-radius:999px;overflow:hidden;margin-bottom:5px;">
        <div style="height:100%;width:${pct}%;background:#07c160;"></div>
      </div>
      <div style="display:flex;justify-content:space-between;font-family:monospace;font-size:10px;">
        <span>${formatMediaTime(current)} / ${formatMediaTime(duration)}</span>
        <span>${pct.toFixed(0)}%</span>
      </div>
    </div>
  </div>`;
}

export function sanitizeWxmlToHtml(
  wxml,
  routeDir,
  assetDataUris,
  viewportWidth = 375,
  externalClassesByScope = null,
  { externalClassValuesByScope = null, virtualHostScopes = null, mapSnapshots = null, videoSnapshots = null, fontScale = 1 } = {}
) {
  let html = wxml
    .replace(/<(?:image|cover-image)(\s[^>]*?)\/>/g, '<img$1 />')
    .replace(/<(?:image|cover-image)\s*\/>/g, '<img />')
    .replace(/<(?:image|cover-image)(\s[^>]*?)>/g, '<img$1>')
    .replace(/<(?:image|cover-image)>/g, '<img>')
    .replace(/<\/(?:image|cover-image)>/g, '')
    .replace(/<canvas(\s[^>]*?)\/>/gi, '<canvas$1></canvas>')
    .replace(/<canvas\s*\/>/gi, '<canvas></canvas>')
    .replace(/<input(\s[^>]*?)><\/input>/g, '<input$1 />')
    // WXML/Taro serializes falsy disabled/hidden as "false" or "0"; strip falsy attrs while preserving truthy bare `disabled=""`
    .replace(/\sdisabled="(?:false|0)"/gi, '')
    .replace(/\shidden="(?:false|0)"/gi, '');

  // Project <map> to include live clean-room SVG projection overlay (preserving attributes & cover-view children)
  let mapAutoIdx = 0;
  html = html.replace(/<map(\s[^>]*?)?\/>|<map(\s[^>]*?)?>([\s\S]*?)<\/map>/gi, (_full, selfAttrs, openAttrs, inner) => {
    const attrs = selfAttrs ?? openAttrs ?? '';
    const idMatch = /\bid="([^"]+)"/.exec(attrs);
    const mapId = idMatch ? idMatch[1] : `__map_${mapAutoIdx++}`;
    const snap = mapSnapshots?.[mapId] || Object.values(mapSnapshots || {})[0] || {
      mapId,
      latitude: Number(/\blatitude="([^"]+)"/.exec(attrs)?.[1] || 39.908823),
      longitude: Number(/\blongitude="([^"]+)"/.exec(attrs)?.[1] || 116.39747),
      scale: Number(/\bscale="([^"]+)"/.exec(attrs)?.[1] || 16),
      markers: [],
      polyline: [],
      circles: []
    };
    return `<map${attrs}>${renderMapSvgOverlay(snap)}${inner || ''}</map>`;
  });

  // Project <video> to <mp-video> custom element so Chromium renders live playback state & controls offline
  let videoAutoIdx = 0;
  html = html.replace(/<video(\s[^>]*?)?\/>|<video(\s[^>]*?)?>([\s\S]*?)<\/video>/gi, (_full, selfAttrs, openAttrs, inner) => {
    const attrs = selfAttrs ?? openAttrs ?? '';
    const idMatch = /\bid="([^"]+)"/.exec(attrs);
    const vid = idMatch ? idMatch[1] : `__video_${videoAutoIdx++}`;
    const snap = videoSnapshots?.[vid] || Object.values(videoSnapshots || {})[0] || {
      videoId: vid,
      poster: /\bposter="([^"]+)"/.exec(attrs)?.[1] || '',
      paused: true,
      currentTime: 0,
      duration: Number(/\bduration="([^"]+)"/.exec(attrs)?.[1] || 60),
      playbackRate: 1,
      danmuList: []
    };
    return `<mp-video${attrs}>${renderVideoPlayerOverlay(snap, routeDir, assetDataUris)}${inner || ''}</mp-video>`;
  });

  // Project <swiper current="N"> so only the active <swiper-item> renders instead of stacking slides vertically
  html = html.replace(/<swiper(\s[^>]*?)?>([\s\S]*?)<\/swiper>/gi, (_full, attrs = '', inner = '') => {
    const curMatch = /\bcurrent="(\d+)"/.exec(attrs);
    const activeIdx = curMatch ? Number(curMatch[1]) : 0;
    let slideIdx = 0;
    const nextInner = inner.replace(/<swiper-item(\s[^>]*?)?>/gi, (itemFull, itemAttrs = '') => {
      const isInactive = slideIdx !== activeIdx;
      slideIdx += 1;
      if (!isInactive) return itemFull;
      return `<swiper-item${itemAttrs} data-mp-swiper-inactive="true">`;
    });
    return `<swiper${attrs}>${nextInner}</swiper>`;
  });

  // Project <progress percent="N"> to <mp-progress> with authentic WeChat progress track & bar
  html = html.replace(/<progress(\s[^>]*?)?\/>|<progress(\s[^>]*?)?>([\s\S]*?)<\/progress>/gi, (_full, selfAttrs, openAttrs) => {
    const attrs = selfAttrs ?? openAttrs ?? '';
    const rawPct = Number(/\bpercent="([^"]+)"/.exec(attrs)?.[1] ?? 0);
    const pct = Number.isFinite(rawPct) ? Math.max(0, Math.min(100, rawPct)) : 0;
    const activeColor = escapeHtmlAttr(
      /\bactiveColor="([^"]+)"/i.exec(attrs)?.[1] || /\bcolor="([^"]+)"/i.exec(attrs)?.[1] || '#07c160'
    );
    const bgColor = escapeHtmlAttr(/\bbackgroundColor="([^"]+)"/i.exec(attrs)?.[1] || '#ebebeb');
    const strokeW = Math.max(2, Number(/\bstroke-width="([^"]+)"/i.exec(attrs)?.[1] ?? 4) || 4);
    const showInfo = /\bshow-info(?:="(?:true|1|)")?(?=[\s/>]|$)/i.test(attrs);
    return `<mp-progress${attrs}><div style="flex:1;height:${strokeW}px;background:${bgColor};border-radius:999px;overflow:hidden;"><div style="width:${pct}%;height:100%;background:${activeColor};"></div></div>${showInfo ? `<span style="font-size:12px;color:#475569;min-width:34px;text-align:right;">${Math.round(pct)}%</span>` : ''}</mp-progress>`;
  });

  // Project WeChat `<switch color="...">` onto CSS custom property `--mp-switch-color`
  html = html.replace(/<switch(\s[^>]*?)(\/?)>/gi, (full, attrs = '', selfClose = '') => {
    const colorMatch = /\bcolor="([^"]+)"/i.exec(attrs);
    if (!colorMatch) return full;
    const rawColor = colorMatch[1].trim();
    if (!/^[#a-zA-Z0-9(),.\s%-]+$/.test(rawColor)) return full;
    const varDecl = `--mp-switch-color:${rawColor};`;
    if (/\bstyle=(["'])([\s\S]*?)\1/i.test(attrs)) {
      const nextAttrs = attrs.replace(/\bstyle=(["'])([\s\S]*?)\1/i, (_s, q, val) => {
        const sep = val && !val.trim().endsWith(';') ? ';' : '';
        return `style=${q}${val}${sep}${varDecl}${q}`;
      });
      return `<switch${nextAttrs}${selfClose}>`;
    }
    return `<switch${attrs} style="${varDecl}"${selfClose}>`;
  });

  html = projectExternalClasses(html, externalClassesByScope, externalClassValuesByScope);

  if (virtualHostScopes && virtualHostScopes.size > 0) {
    html = html.replace(/<page(\s[^>]*?data-sim-component="[^"]+"[^>]*?)>/gi, (full, attrsStr) => {
      const scopeMatch = /\bdata-sim-scope="([^"]+)"/.exec(attrsStr);
      if (!scopeMatch || !virtualHostScopes.has(scopeMatch[1])) return full;
      if (/\bclass="([^"]*)"/.test(attrsStr)) {
        return `<page${attrsStr.replace(/\bclass="([^"]*)"/, (_, cls) => `class="${cls ? `${cls} ` : ''}mp-virtual-host"`)}>`;
      }
      return `<page class="mp-virtual-host"${attrsStr}>`;
    });
  }

  // Convert inline `style="...rpx..."`, `env(safe-area-inset-*)`, and inline local url(...) assets
  // (critical for dynamic form / parser / trees components whose sizing & layout rely on inline rpx / safe-area styles)
  html = html.replace(/\bstyle=(["'])([\s\S]*?)\1/gi, (full, quote, styleVal) => {
    let next = styleVal;
    if (/rpx\b/i.test(next)) {
      next = convertRpxToPx(next, viewportWidth);
    }
    if (/safe-area-inset/i.test(next)) {
      next = rewriteSafeAreaEnvVars(next);
    }
    if (fontScale !== 1 && Number.isFinite(fontScale)) {
      next = scaleCssFontSizes(next, fontScale);
    }
    if (/url\(/i.test(next) && assetDataUris) {
      next = inlineCssUrls(next, routeDir, assetDataUris, { urlQuote: quote === '"' ? "'" : '"' });
    }
    return next === styleVal ? full : `style=${quote}${next}${quote}`;
  });

  // Inline local <img src="..."> paths into base64 data URIs
  html = html.replace(/<img(\s[^>]*?)src="([^"]+)"([^>]*?)>/gi, (full, pre, src, post) => {
    const resolved = resolveLocalAsset(src, routeDir, assetDataUris);
    return `<img${pre}src="${resolved}"${post}>`;
  });
  return html;
}

/**
 * Rewrites CSS `env(safe-area-inset-*)` and legacy `constant(safe-area-inset-*)`
 * to `--mp-safe-*` CSS variables populated from the active device profile /
 * `--status-bar-height` / `--safe-bottom` options (headless Chromium always
 * evaluates native `env(safe-area-inset-*)` to `0px`).
 */
export function rewriteSafeAreaEnvVars(css) {
  if (!css || !/safe-area-inset-/i.test(css)) return css;
  return css.replace(
    /\b(?:env|constant)\(\s*safe-area-inset-(top|bottom|left|right)(?:\s*,\s*([^)]+))?\s*\)/gi,
    (_m, side, fallback) => {
      const prop = `--mp-safe-${side.toLowerCase()}`;
      const fb = fallback && fallback.trim() ? fallback.trim() : '0px';
      return `var(${prop}, ${fb})`;
    }
  );
}

export function rewriteWechatCssTags(css) {
  // Rewrite `page` selector to only match root page (not <page data-sim-component="...">),
  // `image` / `cover-image` tag selector to `img`, `video` tag selector to `mp-video`,
  // and `env(safe-area-inset-*)` / `constant(safe-area-inset-*)` to `--mp-safe-*`.
  return rewriteSafeAreaEnvVars(
    css
      .replace(/(^|[\s},>+~])page(?=$|[\s{,:.\[#>+~])/g, '$1page:not([data-sim-component])')
      .replace(/(^|[\s},>+~])(?:image|cover-image)(?=$|[\s{,:.\[#>+~])/g, '$1img')
      .replace(/(^|[\s},>+~])video(?=$|[\s{,:.\[#>+~])/g, '$1mp-video')
  );
}

function rewriteHostSelectors(css, alias) {
  if (!alias) return css;
  const hostSel = `[data-sim-component="${alias}"]`;
  return css
    .replace(/:host\(\s*([^)]+)\s*\)/g, (_, inner) => `${hostSel}${inner.trim()}`)
    .replace(/:host\b/g, hostSel);
}

function expandWxssImports(virtualFiles, cssText, filePath, seen = new Set(), depsOut = null) {
  const normFile = filePath.replace(/^\//, '');
  if (seen.has(normFile)) return '';
  seen.add(normFile);
  depsOut?.add(normFile);
  const baseDir = path.posix.dirname(normFile);
  return cssText.replace(/@import\s+(['"])([^'"]+)\1\s*;?/g, (_, _q, importTarget) => {
    let target = importTarget.trim();
    if (!target.endsWith('.wxss') && !target.endsWith('.css')) target += '.wxss';
    const resolved = target.startsWith('/')
      ? target.slice(1)
      : path.posix.normalize(path.posix.join(baseDir, target));
    depsOut?.add(resolved);
    const imported = virtualFiles.get(resolved);
    if (typeof imported !== 'string') return '';
    return expandWxssImports(virtualFiles, imported, resolved, new Set(seen), depsOut);
  });
}

export function collectWxssImportDeps(virtualFiles, filePath, depsOut = new Set()) {
  const normFile = String(filePath || '').replace(/^\//, '');
  const cssText = virtualFiles.get(normFile);
  if (typeof cssText === 'string') {
    expandWxssImports(virtualFiles, cssText, normFile, new Set(), depsOut);
  }
  return depsOut;
}

function splitTopLevelSelectors(prelude) {
  const parts = [];
  let start = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let quote = null;
  for (let idx = 0; idx < prelude.length; idx += 1) {
    const ch = prelude[idx];
    if (quote) {
      if (ch === '\\') {
        idx += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      parenDepth += 1;
    } else if (ch === ')' && parenDepth > 0) {
      parenDepth -= 1;
    } else if (ch === '[') {
      bracketDepth += 1;
    } else if (ch === ']' && bracketDepth > 0) {
      bracketDepth -= 1;
    } else if (ch === ',' && parenDepth === 0 && bracketDepth === 0) {
      parts.push(prelude.slice(start, idx));
      start = idx + 1;
    }
  }
  parts.push(prelude.slice(start));
  return parts;
}

function findNextTopLevelChar(str, startIdx, endIdx, targetChar) {
  let quote = null;
  for (let idx = startIdx; idx < endIdx; idx += 1) {
    const ch = str[idx];
    if (quote) {
      if (ch === '\\') {
        idx += 1;
      } else if (ch === quote) {
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === targetChar) {
      return idx;
    }
  }
  return -1;
}

function scopeComponentCss(css, alias) {
  const hostSel = `[data-sim-component="${alias}"]`;
  // Strip comments first so braces/selectors parse cleanly
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '');
  let out = '';
  let i = 0;
  const len = clean.length;

  function transformBlock(startIdx, endIdx) {
    let res = '';
    let pos = startIdx;
    while (pos < endIdx) {
      // Skip whitespace
      while (pos < endIdx && /\s/.test(clean[pos])) {
        res += clean[pos++];
      }
      if (pos >= endIdx) break;
      const braceIdx = findNextTopLevelChar(clean, pos, endIdx, '{');
      const semiIdx = findNextTopLevelChar(clean, pos, endIdx, ';');
      if (braceIdx === -1 || braceIdx >= endIdx) {
        res += clean.slice(pos, endIdx);
        break;
      }
      if (semiIdx !== -1 && semiIdx < braceIdx) {
        res += clean.slice(pos, semiIdx + 1);
        pos = semiIdx + 1;
        continue;
      }
      const prelude = clean.slice(pos, braceIdx).trim();
      // Find matching closing brace while skipping quoted CSS string literals (e.g. content: "}")
      let depth = 1;
      let cursor = braceIdx + 1;
      let quote = null;
      while (cursor < endIdx && depth > 0) {
        const ch = clean[cursor];
        if (quote) {
          if (ch === '\\') {
            cursor += 2;
            continue;
          }
          if (ch === quote) quote = null;
        } else if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '{') {
          depth += 1;
        } else if (ch === '}') {
          depth -= 1;
        }
        cursor += 1;
      }
      const bodyStart = braceIdx + 1;
      const bodyEnd = cursor - 1;

      if (prelude.startsWith('@keyframes') || prelude.startsWith('@-webkit-keyframes') || prelude.startsWith('@font-face')) {
        res += `${prelude} {${clean.slice(bodyStart, bodyEnd)}}`;
      } else if (prelude.startsWith('@media') || prelude.startsWith('@supports')) {
        res += `${prelude} {${transformBlock(bodyStart, bodyEnd)}}`;
      } else if (prelude.startsWith('@')) {
        res += `${prelude} {${clean.slice(bodyStart, bodyEnd)}}`;
      } else {
        const scopedPrelude = splitTopLevelSelectors(prelude)
          .map((sel) => {
            const s = sel.trim();
            if (!s) return s;
            if (s.includes(hostSel) || s.startsWith('page:not(')) return s;
            // For class / id / attribute / functional pseudo selectors, match both component host and descendants
            if (/^(?:[.#\[]|:(?:is|where|not)\()/.test(s)) {
              return `${hostSel}${s}, ${hostSel} ${s}`;
            }
            return `${hostSel} ${s}`;
          })
          .join(', ');
        res += `${scopedPrelude} {${clean.slice(bodyStart, bodyEnd)}}`;
      }
      pos = cursor;
    }
    return res;
  }

  out = transformBlock(i, len);
  return out;
}

export function inlineCssUrls(css, baseDir, assetDataUris, { urlQuote = '"', depsOut = null } = {}) {
  return css.replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (full, _quote, rawUrl) => {
    const resolved = resolveLocalAsset(rawUrl.trim(), baseDir, assetDataUris, depsOut);
    return `url(${urlQuote}${resolved}${urlQuote})`;
  });
}

function resolveComponentStyleIsolation(virtualFiles, resolvedStem, depsOut = null) {
  const isoCache = virtualFiles.__styleIsolationCache;
  depsOut?.add(`${resolvedStem}.json`);
  depsOut?.add(`${resolvedStem}.js`);
  if (isoCache && isoCache.has(resolvedStem)) {
    return isoCache.get(resolvedStem);
  }
  let result = 'isolated';
  const compJsonRaw = virtualFiles.get(`${resolvedStem}.json`);
  if (typeof compJsonRaw === 'string') {
    try {
      const compCfg = parseJsonLenient(compJsonRaw);
      if (typeof compCfg?.styleIsolation === 'string') {
        result = compCfg.styleIsolation.trim();
        isoCache?.set(resolvedStem, result);
        return result;
      }
    } catch {
      // ignore invalid JSON
    }
  }
  let compJsRaw = virtualFiles.get(`${resolvedStem}.js`);
  if (typeof compJsRaw !== 'string') {
    const metaEntry = virtualFiles.__scriptMetaPaths?.get(`${resolvedStem}.js`);
    let candidateAbs = metaEntry?.abs || null;
    if (!candidateAbs && virtualFiles.__mpRoot) {
      const rootAbs = path.resolve(virtualFiles.__mpRoot);
      const resolvedAbs = path.resolve(rootAbs, `${resolvedStem}.js`);
      if (resolvedAbs === rootAbs || resolvedAbs.startsWith(`${rootAbs}${path.sep}`)) {
        candidateAbs = resolvedAbs;
      }
    }
    if (candidateAbs) {
      try {
        compJsRaw = fsSync.readFileSync(candidateAbs, 'utf8');
      } catch {
        compJsRaw = null;
      }
    }
  }
  if (typeof compJsRaw === 'string') {
    const m = /styleIsolation\s*:\s*['"](shared|apply-shared|isolated|page-isolated|page-apply-shared|page-shared)['"]/.exec(compJsRaw);
    if (m) result = m[1];
  }
  isoCache?.set(resolvedStem, result);
  return result;
}

export function collectComponentStyles(virtualFiles, route, viewportWidth, assetDataUris, depsOut = null) {
  const visited = new Set();
  const chunks = [];
  const convertRpx = (css) => convertRpxToPx(css, viewportWidth);

  function visit(baseRoute) {
    const norm = baseRoute.replace(/^\//, '').replace(/\.(json|wxss|wxml|js)$/, '');
    if (visited.has(norm)) return;
    visited.add(norm);
    depsOut?.add(`${norm}.json`);
    const jsonRaw = virtualFiles.get(`${norm}.json`);
    if (!jsonRaw || typeof jsonRaw !== 'string') return;
    let cfg = null;
    try {
      cfg = parseJsonLenient(jsonRaw);
    } catch {
      return;
    }
    const using = cfg.usingComponents || {};
    for (const [alias, target] of Object.entries(using)) {
      if (typeof target !== 'string' || target.startsWith('plugin://')) continue;
      const trimmed = target.trim();
      if (!trimmed) continue;
      const relBase = trimmed.startsWith('/')
        ? trimmed.slice(1)
        : path.posix.normalize(path.posix.join(path.posix.dirname(norm), trimmed));
      const candidates = [relBase, `${relBase}/index`];
      if (!trimmed.startsWith('/') && !trimmed.startsWith('.')) {
        candidates.push(trimmed, `${trimmed}/index`, `miniprogram_npm/${trimmed}`, `miniprogram_npm/${trimmed}/index`);
      }
      const resolved =
        candidates.find(
          (c) => virtualFiles.has(`${c}.wxss`) || virtualFiles.has(`${c}.json`) || virtualFiles.has(`${c}.wxml`)
        ) || relBase;
      const wxssPath = `${resolved}.wxss`;
      const wxss = virtualFiles.get(wxssPath);
      const dedupKey = `wxss:${alias}:${resolved}`;
      if (typeof wxss === 'string' && !visited.has(dedupKey)) {
        visited.add(dedupKey);
        const expanded = expandWxssImports(virtualFiles, wxss, wxssPath, new Set(), depsOut);
        const baseCss = inlineCssUrls(
          rewriteWechatCssTags(rewriteHostSelectors(convertRpx(expanded), alias)),
          path.posix.dirname(resolved),
          assetDataUris,
          { depsOut }
        );
        const isolation = resolveComponentStyleIsolation(virtualFiles, resolved, depsOut);
        const isShared = isolation === 'shared' || isolation === 'page-shared';
        const converted = isShared ? baseCss : scopeComponentCss(baseCss, alias);
        chunks.push(`/* component [data-sim-component="${alias}" isolation=${isolation}]: ${wxssPath} */\n${converted}`);
      }
      visit(resolved);
    }
  }
  visit('app');
  visit(route);
  // Implicit custom-tab-bar component mounted by WeChat when app.json sets tabBar.custom = true
  try {
    const appJsonRaw = virtualFiles.get('app.json');
    if (typeof appJsonRaw === 'string') {
      const appCfg = parseJsonLenient(appJsonRaw);
      if (appCfg?.tabBar?.custom) {
        const ctbWxssPath = 'custom-tab-bar/index.wxss';
        const ctbWxss = virtualFiles.get(ctbWxssPath);
        if (typeof ctbWxss === 'string' && !visited.has('wxss:custom-tab-bar')) {
          visited.add('wxss:custom-tab-bar');
          const expanded = expandWxssImports(virtualFiles, ctbWxss, ctbWxssPath, new Set(), depsOut);
          const baseCss = inlineCssUrls(
            rewriteWechatCssTags(rewriteHostSelectors(convertRpx(expanded), 'custom-tab-bar')),
            'custom-tab-bar',
            assetDataUris,
            { depsOut }
          );
          chunks.push(`/* custom-tab-bar: ${ctbWxssPath} */\n${baseCss}`);
        }
        visit('custom-tab-bar/index');
      }
    }
  } catch {
    // ignore invalid app.json
  }
  return chunks.join('\n');
}
