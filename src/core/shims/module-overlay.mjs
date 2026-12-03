/**
 * Read-only in-memory WeChat Mini Program module resolution overlay:
 *
 * 1. Virtual `miniprogram_npm` -> `node_modules` mapping:
 *    Native WeChat Mini Programs (e.g. Tencent TDesign Retail, @vant/weapp, weui-miniprogram, dayjs)
 *    rely on WeChat DevTools' "构建 npm" step to copy `node_modules/<pkg>/<pkg.miniprogram || dist || .>`
 *    into `miniprogram_npm/<pkg>/`. On Linux CI (no DevTools), only `node_modules/` exists after `npm ci`.
 *    This overlay resolves missing `miniprogram_npm/<pkg>/...` files directly from `node_modules/`
 *    in memory without EVER modifying the user's artifact directory.
 *
 * 2. WeChat bare local & root-relative JS module specifier normalization:
 *    Real WeChat runtime allows `require('config.js')`, `require('utils/auth')`, and
 *    `require('/utils/auth')` / `import ... from '/config'`. Rewriting verified local specifiers
 *    to canonical `./` or `../` paths in memory preserves singleton moduleCache identity while
 *    leaving npm packages untouched.
 */

import fs from 'node:fs';
import path from 'node:path';

function fileExistsSync(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function dirExistsSync(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function readJsonSyncSafe(p) {
  try {
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function parseNpmPackageAndSubpath(relPosix) {
  const parts = relPosix.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  if (parts[0].startsWith('@')) {
    if (parts.length < 2) return null;
    return {
      pkgName: `${parts[0]}/${parts[1]}`,
      subpath: parts.slice(2).join('/')
    };
  }
  return {
    pkgName: parts[0],
    subpath: parts.slice(1).join('/')
  };
}

/**
 * Creates a cached read-only resolver that maps missing `<root>/miniprogram_npm/<pkg>/<subpath>`
 * paths to real files inside `node_modules/<pkg>/...`.
 */
export function createVirtualNpmResolver(miniprogramRootPath) {
  if (!miniprogramRootPath) {
    return {
      resolve: () => null,
      listPackages: () => []
    };
  }
  const normRoot = path.resolve(miniprogramRootPath);
  const nodeModulesRoots = [];
  let cur = normRoot;
  for (let depth = 0; depth < 3; depth += 1) {
    const nm = path.join(cur, 'node_modules');
    if (dirExistsSync(nm) && !nodeModulesRoots.includes(nm)) {
      nodeModulesRoots.push(nm);
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }

  const pkgMetaCache = new Map();
  const fileResolveCache = new Map();

  function getPackageMeta(pkgName) {
    if (pkgMetaCache.has(pkgName)) return pkgMetaCache.get(pkgName);
    let meta = null;
    for (const nmRoot of nodeModulesRoots) {
      const pkgDir = path.join(nmRoot, ...pkgName.split('/'));
      if (!dirExistsSync(pkgDir)) continue;
      const pkgJson = readJsonSyncSafe(path.join(pkgDir, 'package.json')) || {};
      const mpField =
        typeof pkgJson.miniprogram === 'string' && pkgJson.miniprogram.trim()
          ? pkgJson.miniprogram.trim().replace(/^\.\/+/, '')
          : null;
      const mainField =
        typeof pkgJson.main === 'string' && pkgJson.main.trim()
          ? pkgJson.main.trim().replace(/^\.\/+/, '')
          : null;
      const mpDir = mpField && dirExistsSync(path.join(pkgDir, mpField))
        ? path.join(pkgDir, mpField)
        : null;
      meta = { pkgDir, mpDir, mainField };
      break;
    }
    pkgMetaCache.set(pkgName, meta);
    return meta;
  }

  function resolve(requestedFilePath) {
    if (nodeModulesRoots.length === 0 || typeof requestedFilePath !== 'string') return null;
    if (fileResolveCache.has(requestedFilePath)) return fileResolveCache.get(requestedFilePath);

    const absReq = path.resolve(requestedFilePath);
    const relFromRoot = path.relative(normRoot, absReq).split(path.sep).join('/');
    if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
      fileResolveCache.set(requestedFilePath, null);
      return null;
    }

    // Match either root `miniprogram_npm/...` or nested `<subpkg>/miniprogram_npm/...`
    const npmIdx = relFromRoot === 'miniprogram_npm'
      ? -1
      : relFromRoot.startsWith('miniprogram_npm/')
      ? 0
      : relFromRoot.indexOf('/miniprogram_npm/');
    if (npmIdx === -1) {
      fileResolveCache.set(requestedFilePath, null);
      return null;
    }
    const afterNpm = npmIdx === 0
      ? relFromRoot.slice('miniprogram_npm/'.length)
      : relFromRoot.slice(npmIdx + '/miniprogram_npm/'.length);

    const parsed = parseNpmPackageAndSubpath(afterNpm);
    if (!parsed) {
      fileResolveCache.set(requestedFilePath, null);
      return null;
    }

    const meta = getPackageMeta(parsed.pkgName);
    if (!meta) {
      fileResolveCache.set(requestedFilePath, null);
      return null;
    }

    const candidates = [];
    const sub = parsed.subpath;
    if (sub) {
      if (meta.mpDir) {
        candidates.push(path.join(meta.mpDir, sub));
      }
      candidates.push(path.join(meta.pkgDir, sub));
      // Package root import (`require('dayjs')` probes `miniprogram_npm/dayjs/index.js` or `miniprogram_npm/dayjs.js`)
      if (sub === 'index.js' && meta.mainField) {
        candidates.push(path.join(meta.pkgDir, meta.mainField));
      }
    } else if (meta.mainField) {
      candidates.push(path.join(meta.pkgDir, meta.mainField));
    }

    let resolved = null;
    for (const cand of candidates) {
      if (fileExistsSync(cand)) {
        resolved = cand;
        break;
      }
    }
    fileResolveCache.set(requestedFilePath, resolved);
    return resolved;
  }

  // Handle `miniprogram_npm/<pkg>.js` (e.g. `require('dayjs')` probing `miniprogram_npm/dayjs.js` before `miniprogram_npm/dayjs/index.js`)
  function resolveWithExtFallback(requestedFilePath) {
    const direct = resolve(requestedFilePath);
    if (direct) return direct;
    if (typeof requestedFilePath !== 'string' || !requestedFilePath.endsWith('.js')) return null;
    const withoutExt = requestedFilePath.slice(0, -3);
    const asIndex = resolve(path.join(withoutExt, 'index.js'));
    if (asIndex) {
      fileResolveCache.set(requestedFilePath, asIndex);
      return asIndex;
    }
    return null;
  }

  function listPackages() {
    const out = [];
    const seen = new Set();
    const rootPkgJson =
      readJsonSyncSafe(path.join(normRoot, 'package.json')) ||
      readJsonSyncSafe(path.join(path.dirname(normRoot), 'package.json'));
    const depNames = Object.keys(rootPkgJson?.dependencies || {});
    for (const name of depNames) {
      if (seen.has(name)) continue;
      const meta = getPackageMeta(name);
      if (meta) {
        seen.add(name);
        out.push({ name, ...meta });
      }
    }
    // Fallback when root package.json has no dependencies (e.g. pre-installed node_modules only):
    // scan direct `<normRoot>/node_modules` for Mini Program component packages declaring `miniprogram`.
    const directNm = path.join(normRoot, 'node_modules');
    if (out.length === 0 && dirExistsSync(directNm)) {
      try {
        for (const entry of fs.readdirSync(directNm, { withFileTypes: true })) {
          if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
          const names = [];
          if (entry.name.startsWith('@')) {
            const scopeDir = path.join(directNm, entry.name);
            for (const sub of fs.readdirSync(scopeDir, { withFileTypes: true })) {
              if (sub.isDirectory() && !sub.name.startsWith('.')) {
                names.push(`${entry.name}/${sub.name}`);
              }
            }
          } else {
            names.push(entry.name);
          }
          for (const name of names) {
            if (seen.has(name)) continue;
            const meta = getPackageMeta(name);
            if (meta && meta.mpDir) {
              seen.add(name);
              out.push({ name, ...meta });
            }
          }
        }
      } catch {
        // ignore unreadable node_modules
      }
    }
    return out;
  }

  return {
    resolve: resolveWithExtFallback,
    listPackages
  };
}

function resolveLocalModuleCandidate(baseDir, normRoot, specifier, hasFile) {
  const tryBase = (base) => {
    for (const cand of [base, `${base}.js`, `${base}.json`, path.join(base, 'index.js')]) {
      if (hasFile(cand)) return cand;
    }
    return null;
  };

  if (specifier.startsWith('/')) {
    const rel = specifier.replace(/^\/+/, '');
    if (!rel) return null;
    return tryBase(path.join(normRoot, rel));
  }

  // Bare specifier (e.g. 'config.js' or 'utils/auth'): check importer directory first, then miniprogramRoot
  const localHit = tryBase(path.join(baseDir, specifier)) || tryBase(path.join(normRoot, specifier));
  return localHit;
}

function toPosixRelativeSpecifier(fromDir, targetAbsPath) {
  let rel = path.relative(fromDir, targetAbsPath).split(path.sep).join('/');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  return rel;
}

const JS_MODULE_SPEC_RE =
  /(\brequire\s*(?:\.\s*async\s*)?\(\s*|\bimport\s*\(\s*|(?:^|[;\n])\s*(?:import|export)\s+(?:[^;'"\n]*(?:\n\s*[^;'"\n]*){0,6}\s+from\s+)?)(['"])([^'"\s\r\n]+)\2/g;

/**
 * Rewrites WeChat bare local (`require('config.js')`, `require('utils/auth')`) and root-relative
 * (`require('/utils/auth')`, `import x from '/config/index'`) specifiers inside `.js` modules
 * to canonical relative `./` or `../` paths whenever a real local module exists under the
 * artifact root (and is NOT an npm package in `miniprogram_npm`).
 */
export function rewriteWechatLocalJsSpecifiers(source, filePath, miniprogramRootPath, hasFile) {
  if (typeof source !== 'string' || !source || !miniprogramRootPath) return source;
  if (!source.includes('require') && !source.includes('import') && !source.includes('export')) {
    return source;
  }
  const normRoot = path.resolve(miniprogramRootPath);
  const absFile = path.resolve(filePath);
  const fromDir = path.dirname(absFile);
  // Skip rewriting inside node_modules / miniprogram_npm packages (they use standard npm/relative resolution)
  const relFile = path.relative(normRoot, absFile).split(path.sep).join('/');
  if (relFile.startsWith('miniprogram_npm/') || relFile.includes('/miniprogram_npm/') || relFile.startsWith('..')) {
    return source;
  }

  return source.replace(JS_MODULE_SPEC_RE, (full, prefix, quote, spec) => {
    if (!spec || spec.startsWith('.') || spec.startsWith('plugin://') || spec.startsWith('http://') || spec.startsWith('https://')) {
      return full;
    }
    // Check if an actual miniprogram_npm package matches first (never shadow an installed npm package)
    if (!spec.startsWith('/')) {
      const npmBase = path.join(normRoot, 'miniprogram_npm', spec);
      if (hasFile(npmBase) || hasFile(`${npmBase}.js`) || hasFile(path.join(npmBase, 'index.js'))) {
        return full;
      }
    }
    const localTarget = resolveLocalModuleCandidate(fromDir, normRoot, spec, hasFile);
    if (!localTarget) return full;
    const rewritten = toPosixRelativeSpecifier(fromDir, localTarget);
    return `${prefix}${quote}${rewritten}${quote}`;
  });
}
