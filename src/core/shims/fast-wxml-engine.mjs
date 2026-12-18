/**
 * Fast Cached WXML Template Parser, Include/Import Graph & WXS Loader
 * (`src/core/shims/fast-wxml-engine.mjs`).
 */

import path from "node:path";
import vm from "node:vm";
import {
  BLOCKED_MEMBER_KEYS,
  registerWxsExports,
  findFirstMustacheEnd,
  findMustacheSpans,
  isMustacheOnlyValue,
  compileWxmlExpression,
  evalWxmlAst,
  evalWxmlExpression,
  compileInterpolationPlan,
  evalAttributePlan,
  evalTemplateDataPlan
} from "./fast-wxml-expr.mjs";

export {
  findMustacheSpans,
  isMustacheOnlyValue,
  compileWxmlExpression,
  evalWxmlAst,
  evalWxmlExpression,
  compileInterpolationPlan,
  evalAttributePlan,
  evalTemplateDataPlan
};

const wxsLoaderByOwner = new WeakMap();
const wxsRevisionByOwner = new WeakMap();
const parsedDocCacheBySource = new WeakMap();
const templateStateCacheBySource = new WeakMap();

const NAMED_ENTITIES = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: "\"",
  apos: "'",
  nbsp: "\u00a0"
};

function decodeXmlEntities(text) {
  if (typeof text !== "string" || !text.includes("&")) return text;
  return text.replace(/&(?:#x([0-9a-fA-F]+)|#(\d+)|([a-zA-Z]+));/g, (full, hex, dec, named) => {
    if (hex) {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    if (dec) {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : full;
    }
    return NAMED_ENTITIES[named] ?? full;
  });
}

// ============================================================================
// 4. Fast Zero-Dependency WXML Template Parser
// ============================================================================

function parseOpeningTagAttributes(attrStr) {
  const attribs = {};
  let valueless = null;
  const len = attrStr.length;
  let i = 0;

  while (i < len) {
    while (i < len && attrStr.charCodeAt(i) <= 32) i += 1;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(attrStr[i])) i += 1;
    const name = attrStr.slice(nameStart, i);
    if (!name) {
      i += 1;
      continue;
    }

    let j = i;
    while (j < len && attrStr.charCodeAt(j) <= 32) j += 1;

    if (j < len && attrStr[j] === '=') {
      j += 1;
      while (j < len && attrStr.charCodeAt(j) <= 32) j += 1;
      let rawVal = '';
      if (j < len && (attrStr[j] === '"' || attrStr[j] === "'")) {
        const quote = attrStr[j];
        j += 1;
        const valStart = j;
        let inMustache = false;
        let innerQuote = '';
        while (j < len) {
          const ch = attrStr[j];
          if (!inMustache && ch === '{' && attrStr[j + 1] === '{') {
            inMustache = true;
            j += 2;
            continue;
          }
          if (inMustache) {
            if (ch === '\\' && j + 1 < len) {
              j += 2;
              continue;
            }
            if (innerQuote) {
              if (ch === innerQuote) innerQuote = '';
              j += 1;
              continue;
            }
            if (ch === '}' && attrStr[j + 1] === '}') {
              inMustache = false;
              j += 2;
              continue;
            }
            if (ch === '"' || ch === "'" || ch === '`') {
              innerQuote = ch;
              j += 1;
              continue;
            }
            j += 1;
            continue;
          }
          if (ch === quote) break;
          j += 1;
        }
        rawVal = decodeXmlEntities(attrStr.slice(valStart, j));
        if (j < len && attrStr[j] === quote) j += 1;
      } else {
        const valStart = j;
        while (j < len && !/[\s/>]/.test(attrStr[j])) j += 1;
        rawVal = decodeXmlEntities(attrStr.slice(valStart, j));
      }
      attribs[name] = rawVal;
      i = j;
    } else {
      attribs[name] = '';
      if (!valueless) valueless = new Set();
      valueless.add(name);
      i = j;
    }
  }

  return { attribs, valueless };
}

function annotateParsedTag(node) {
  const attribs = node.attribs;
  if (!attribs) return;
  const plans = Object.create(null);
  let hasDynamic = false;
  const keys = Object.keys(attribs);
  for (let i = 0; i < keys.length; i += 1) {
    const k = keys[i];
    const v = attribs[k];
    if (typeof v === 'string' && v.includes('{{')) {
      plans[k] = compileInterpolationPlan(v);
      hasDynamic = true;
    }
  }
  node._attrPlans = hasDynamic ? plans : null;
  if (attribs['wx:if'] != null) {
    node._wxIfAst = compileWxmlExpression(attribs['wx:if']);
  } else if (attribs['wx:elif'] != null) {
    node._wxElifAst = compileWxmlExpression(attribs['wx:elif']);
  }
  if (attribs['wx:for'] != null) {
    node._wxForPlan = compileInterpolationPlan(attribs['wx:for']);
  }
}

export function parseWxmlTemplateDocument(source) {
  const wrapped = `<page>${String(source ?? '')}</page>`;
  const len = wrapped.length;
  const docRoot = { type: 'root', children: [] };
  const stack = [docRoot];
  let i = 0;

  const pushText = (rawText) => {
    if (!rawText) return;
    if (!rawText.includes('{{') && !/\S/.test(rawText)) return;
    const decoded = decodeXmlEntities(rawText);
    const parent = stack[stack.length - 1];
    const node = {
      type: 'text',
      data: decoded,
      _textPlan: decoded.includes('{{') ? compileInterpolationPlan(decoded) : null
    };
    parent.children.push(node);
  };

  while (i < len) {
    const lt = wrapped.indexOf('<', i);
    if (lt === -1) {
      pushText(wrapped.slice(i));
      break;
    }

    // Preserve text-level `{{ ... }}` so `<` inside mustache expressions is never misparsed as a tag
    const mustache = wrapped.indexOf('{{', i);
    if (mustache !== -1 && mustache < lt) {
      const mEnd = findFirstMustacheEnd(wrapped, mustache);
      if (mEnd !== -1) {
        // Merge with surrounding text chunk up to next real tag
        let nextStop = mEnd;
        while (nextStop < len) {
          const nextLt = wrapped.indexOf('<', nextStop);
          if (nextLt === -1) {
            nextStop = len;
            break;
          }
          const nextM = wrapped.indexOf('{{', nextStop);
          if (nextM !== -1 && nextM < nextLt) {
            const nextMEnd = findFirstMustacheEnd(wrapped, nextM);
            if (nextMEnd !== -1) {
              nextStop = nextMEnd;
              continue;
            }
          }
          nextStop = nextLt;
          break;
        }
        pushText(wrapped.slice(i, nextStop));
        i = nextStop;
        continue;
      }
    }

    if (lt > i) {
      pushText(wrapped.slice(i, lt));
    }

    // Comment <!-- ... -->
    if (wrapped.startsWith('<!--', lt)) {
      const end = wrapped.indexOf('-->', lt + 4);
      i = end === -1 ? len : end + 3;
      continue;
    }

    const ch1 = wrapped[lt + 1];
    if (!ch1) {
      pushText('<');
      break;
    }

    // Declaration / PI <!...> / <?...>
    if (ch1 === '!' || ch1 === '?') {
      const gt = wrapped.indexOf('>', lt + 2);
      i = gt === -1 ? len : gt + 1;
      continue;
    }

    // Closing tag </name>
    if (ch1 === '/') {
      const gt = wrapped.indexOf('>', lt + 2);
      if (gt === -1) break;
      const closeName = wrapped.slice(lt + 2, gt).trim();
      for (let s = stack.length - 1; s >= 1; s -= 1) {
        if (stack[s].name === closeName) {
          stack.length = s;
          break;
        }
      }
      i = gt + 1;
      continue;
    }

    // Literal `<` not starting a valid tag name
    if (!/[A-Za-z]/.test(ch1)) {
      pushText('<');
      i = lt + 1;
      continue;
    }

    // Scan opening tag respecting quoted attribute values and `{{ ... }}`
    let nameEnd = lt + 1;
    while (nameEnd < len && /[A-Za-z0-9:_-]/.test(wrapped[nameEnd])) nameEnd += 1;
    const tagName = wrapped.slice(lt + 1, nameEnd);

    let cur = nameEnd;
    let quote = '';
    let inMustache = false;
    while (cur < len) {
      const ch = wrapped[cur];
      if (quote) {
        if (!inMustache && ch === '{' && wrapped[cur + 1] === '{') {
          inMustache = true;
          cur += 2;
          continue;
        }
        if (inMustache && ch === '}' && wrapped[cur + 1] === '}') {
          inMustache = false;
          cur += 2;
          continue;
        }
        if (inMustache && ch === '\\' && cur + 1 < len) {
          cur += 2;
          continue;
        }
        if (ch === quote) {
          quote = '';
          inMustache = false;
        }
      } else {
        if (ch === '"' || ch === "'") {
          quote = ch;
        } else if (ch === '>') {
          break;
        }
      }
      cur += 1;
    }

    if (cur >= len) {
      pushText(wrapped.slice(lt));
      break;
    }

    let rawAttrSlice = wrapped.slice(nameEnd, cur);
    let selfClosing = false;
    const trimmedEnd = rawAttrSlice.trimEnd();
    if (trimmedEnd.endsWith('/')) {
      selfClosing = true;
      rawAttrSlice = trimmedEnd.slice(0, -1);
    }

    const { attribs, valueless } = parseOpeningTagAttributes(rawAttrSlice);
    const tagNode = {
      type: 'tag',
      name: tagName,
      attribs,
      children: [],
      ...(valueless ? { attributeForms: valueless } : {})
    };
    annotateParsedTag(tagNode);

    stack[stack.length - 1].children.push(tagNode);
    i = cur + 1;

    // Special raw-body handling for <wxs ...>...</wxs>
    if (tagName === 'wxs' && !selfClosing) {
      const closeRe = /<\/wxs\s*>/gi;
      closeRe.lastIndex = i;
      const m = closeRe.exec(wrapped);
      if (m) {
        const body = wrapped.slice(i, m.index);
        if (body) {
          tagNode.children.push({ type: 'text', data: body, _textPlan: null });
        }
        i = m.index + m[0].length;
      }
      continue;
    }

    if (!selfClosing) {
      stack.push(tagNode);
    }
  }

  return docRoot;
}

// ============================================================================
// 5. Cached WXS Loader & Template Import/Include State Graph
// ============================================================================


export const WXS_LOAD_TIMEOUT_MS = 500;
export const WXS_CALL_TIMEOUT_MS = 250;

function makeWxsFatalError(message, code = 'MP_WXS_SECURITY_ERROR', cause = null) {
  const err = new Error(message);
  err.code = code;
  err.fatalWxsError = true;
  if (cause) err.cause = cause;
  return err;
}

function classifyWxsVmError(err, phase = 'execution') {
  if (err?.fatalWxsError) return err;
  const msg = String(err?.message || err || '');
  if (/timed out/i.test(msg)) {
    return makeWxsFatalError(`WXS ${phase} timed out: ${msg}`, 'MP_WXS_TIMEOUT_ERROR', err);
  }
  if (/Code generation from strings disallowed/i.test(msg) || /Wasm code generation disallowed/i.test(msg)) {
    return makeWxsFatalError(`WXS sandbox security violation (${phase}): ${msg}`, 'MP_WXS_SECURITY_ERROR', err);
  }
  return err;
}

function resolveProjectContainedPath(projectRoot, ownerFilePath, src, kind) {
  const resolved = src.startsWith('/')
    ? path.resolve(projectRoot, src.slice(1))
    : path.resolve(path.dirname(ownerFilePath), src);
  if (projectRoot) {
    const rootAbs = path.resolve(projectRoot);
    const rel = path.relative(rootAbs, resolved);
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      throw makeWxsFatalError(
        `WXS/WXML ${kind} path escapes project root: ${String(src)}`,
        'MP_WXS_SECURITY_ERROR'
      );
    }
  }
  return resolved;
}

const WXS_VM_BOOTSTRAP_SOURCE = `
(function(hostRequireBridge) {
  var __callTarget = null;
  var __callThis = undefined;
  var __callArgs = null;
  var __pendingFactory = null;
  var __pendingMod = null;
  var __pendingOwnerPath = '';
  var __reqOut = undefined;
  var __vmOwned = new WeakSet();

  function __cloneIntoVm(v, seen) {
    if (v === null || (typeof v !== 'object' && typeof v !== 'function')) return v;
    if (typeof v === 'function') return undefined;
    if (__vmOwned.has(v)) return v;
    if (!seen) seen = new WeakMap();
    if (seen.has(v)) return seen.get(v);
    var tag = Object.prototype.toString.call(v);
    if (tag === '[object Date]') return new Date(v.getTime());
    if (tag === '[object RegExp]') return new RegExp(v.source, v.flags);
    if (Array.isArray(v)) {
      var arr = new Array(v.length);
      seen.set(v, arr);
      for (var i = 0; i < v.length; i += 1) {
        arr[i] = __cloneIntoVm(v[i], seen);
      }
      return arr;
    }
    var obj = {};
    seen.set(v, obj);
    var keys = Object.keys(v);
    for (var j = 0; j < keys.length; j += 1) {
      var k = keys[j];
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
      obj[k] = __cloneIntoVm(v[k], seen);
    }
    return obj;
  }

  function __getDate() {
    return Reflect.construct(Date, arguments);
  }

  function __getRegExp() {
    return Reflect.construct(RegExp, arguments);
  }

  function __markVmOwned(v, seen) {
    if (v === null || (typeof v !== 'object' && typeof v !== 'function')) return;
    if (!seen) seen = new WeakSet();
    if (seen.has(v)) return;
    seen.add(v);
    __vmOwned.add(v);
    if (typeof v === 'object') {
      var keys = Object.keys(v);
      for (var i = 0; i < keys.length; i += 1) {
        __markVmOwned(v[keys[i]], seen);
      }
    }
  }

  function __createModule() {
    var mod = { exports: {} };
    __vmOwned.add(mod);
    __vmOwned.add(mod.exports);
    return mod;
  }

  function __makeRequire(ownerPath) {
    return function require(request) {
      if (typeof request !== 'string') {
        throw new Error('WXS require must reference a relative .wxs file: ' + String(request));
      }
      var prevOut = __reqOut;
      __reqOut = undefined;
      var errMsg = hostRequireBridge(ownerPath, request);
      var loaded = __reqOut;
      __reqOut = prevOut;
      if (errMsg !== null) {
        throw new Error(String(errMsg));
      }
      return loaded;
    };
  }

  function __runPendingModule() {
    var factory = __pendingFactory;
    var mod = __pendingMod;
    var ownerPath = __pendingOwnerPath;
    __pendingFactory = null;
    __pendingMod = null;
    __pendingOwnerPath = '';
    if (typeof factory !== 'function' || !mod) return undefined;
    var req = __makeRequire(ownerPath);
    factory(mod, mod.exports, req, __getDate, __getRegExp);
    __markVmOwned(mod.exports);
    return mod.exports;
  }

  function __runExportedCall() {
    var fn = __callTarget;
    var th = __callThis;
    var args = __callArgs;
    __callTarget = null;
    __callThis = undefined;
    __callArgs = null;
    if (typeof fn !== 'function' || !args) return undefined;
    var cloned = new Array(args.length);
    for (var i = 0; i < args.length; i += 1) {
      cloned[i] = __cloneIntoVm(args[i]);
    }
    var safeThis = th === undefined || th === null ? undefined : (__vmOwned.has(th) ? th : __cloneIntoVm(th));
    return fn.apply(safeThis, cloned);
  }

  Object.defineProperty(globalThis, '__mpWxsInvoke', {
    configurable: false,
    enumerable: false,
    writable: false,
    value: __runExportedCall
  });
  Object.defineProperty(globalThis, '__mpWxsExecModule', {
    configurable: false,
    enumerable: false,
    writable: false,
    value: __runPendingModule
  });

  return {
    createModule: __createModule,
    setReqOut: function(val) {
      __reqOut = val;
    },
    setPendingModule: function(factory, mod, ownerPath) {
      __pendingFactory = factory;
      __pendingMod = mod;
      __pendingOwnerPath = String(ownerPath || '');
    },
    clearPendingModule: function() {
      __pendingFactory = null;
      __pendingMod = null;
      __pendingOwnerPath = '';
    },
    setCallState: function(fn, th, args) {
      __callTarget = fn;
      __callThis = th;
      __callArgs = args;
    },
    clearCallState: function() {
      __callTarget = null;
      __callThis = undefined;
      __callArgs = null;
    }
  };
})
`;

const WXS_VM_BOOTSTRAP_SCRIPT = new vm.Script(WXS_VM_BOOTSTRAP_SOURCE, {
  filename: 'mp-wxs-sandbox-bootstrap.js'
});
const WXS_VM_INVOKE_SCRIPT = new vm.Script('__mpWxsInvoke()', {
  filename: 'mp-wxs-sandbox-invoke.js'
});
const WXS_VM_EXEC_MODULE_SCRIPT = new vm.Script('__mpWxsExecModule()', {
  filename: 'mp-wxs-sandbox-exec-module.js'
});

export function clearFastWxsCache(owner) {
  wxsLoaderByOwner.get(owner)?.clear();
  wxsLoaderByOwner.delete(owner);
  wxsRevisionByOwner.set(owner, (wxsRevisionByOwner.get(owner) ?? 0) + 1);
}

function getFastWxsLoader(owner, artifactSource, projectRoot) {
  let loader = wxsLoaderByOwner.get(owner);
  if (!loader) {
    const cache = new Map();
    const vmSandbox = Object.create(null);
    const vmCtx = vm.createContext(vmSandbox, {
      codeGeneration: { strings: false, wasm: false }
    });

    let pendingRequireFatal = null;
    let loadFn = null;
    let runtime = null;

    const hostRequireBridge = (ownerPath, request) => {
      if (typeof request !== 'string' || !request.startsWith('.') || !request.endsWith('.wxs')) {
        return `WXS require must reference a relative .wxs file: ${String(request)}`;
      }
      let resolved;
      try {
        resolved = resolveProjectContainedPath(projectRoot, ownerPath, request, 'require');
      } catch (err) {
        pendingRequireFatal = err;
        return err.message;
      }
      try {
        const exportsObj = loadFn(resolved);
        runtime.setReqOut(exportsObj);
        return null;
      } catch (err) {
        if (err?.fatalWxsError) {
          pendingRequireFatal = err;
        }
        return String(err?.message || err);
      }
    };

    const bootstrapFactory = WXS_VM_BOOTSTRAP_SCRIPT.runInContext(vmCtx, { timeout: WXS_LOAD_TIMEOUT_MS });
    runtime = bootstrapFactory(hostRequireBridge);

    const sandboxInvoker = (fn, receiver, args) => {
      runtime.setCallState(fn, receiver, args);
      try {
        return WXS_VM_INVOKE_SCRIPT.runInContext(vmCtx, { timeout: WXS_CALL_TIMEOUT_MS });
      } catch (err) {
        throw classifyWxsVmError(err, 'call');
      } finally {
        runtime.clearCallState();
      }
    };

    const load = (filePath, inlineSource) => {
      const cached = cache.get(filePath);
      if (cached) return cached.exports;
      const source = inlineSource ?? artifactSource.readText(filePath);
      if (source == null) throw new Error(`Missing WXS module: ${filePath}`);
      const mod = runtime.createModule();
      cache.set(filePath, mod);
      pendingRequireFatal = null;
      try {
        const script = new vm.Script(
          `(function(module, exports, require, getDate, getRegExp) { ${source}\n})`,
          { filename: filePath }
        );
        const factory = script.runInContext(vmCtx, { timeout: WXS_LOAD_TIMEOUT_MS });
        runtime.setPendingModule(factory, mod, filePath);
        WXS_VM_EXEC_MODULE_SCRIPT.runInContext(vmCtx, { timeout: WXS_LOAD_TIMEOUT_MS });
        if (pendingRequireFatal) {
          const fatal = pendingRequireFatal;
          pendingRequireFatal = null;
          throw fatal;
        }
        registerWxsExports(mod.exports, new Set(), sandboxInvoker);
        return mod.exports;
      } catch (err) {
        cache.delete(filePath);
        if (pendingRequireFatal) {
          const fatal = pendingRequireFatal;
          pendingRequireFatal = null;
          throw fatal;
        }
        throw classifyWxsVmError(err, 'load');
      } finally {
        runtime.clearPendingModule();
      }
    };
    loadFn = load;
    loader = { load, clear: () => cache.clear() };
    wxsLoaderByOwner.set(owner, loader);
  }
  return loader.load;
}

function getParsedDocCached(artifactSource, filePath) {
  const raw = artifactSource.readText(filePath);
  if (raw == null) {
    throw new Error(`Missing template in headless runtime: ${filePath}`);
  }
  let map = parsedDocCacheBySource.get(artifactSource);
  if (!map) {
    map = new Map();
    parsedDocCacheBySource.set(artifactSource, map);
  }
  const hit = map.get(filePath);
  if (hit && hit.raw === raw) {
    return hit;
  }
  const doc = parseWxmlTemplateDocument(raw);
  const root = doc.children?.[0] ?? doc;
  const entry = { raw, doc, root };
  map.set(filePath, entry);
  return entry;
}

function isTemplateDefTag(node) {
  return node?.type === 'tag' && node.name === 'template' && Boolean(node.attribs?.name?.trim());
}

function expandIncludesImmutable(root, filePath, loadTemplate) {
  const owners = new WeakMap();

  const expand = (node, owner, stack, included) => {
    if (!node || typeof node !== 'object') return null;
    if (included && (isTemplateDefTag(node) || node.name === 'wxs')) return null;

    if (node.type === 'tag' && node.name === 'include' && node.attribs?.src) {
      const src = node.attribs.src;
      const loaded = loadTemplate(owner, src.endsWith('.wxml') ? src : `${src}.wxml`);
      if (stack.includes(loaded.filePath)) {
        throw new Error('Circular WXML include is not supported');
      }
      const nextAttribs = { ...node.attribs };
      delete nextAttribs.src;
      const nextChildren = [];
      for (const child of loaded.root.children ?? []) {
        const exp = expand(child, loaded.filePath, [...stack, loaded.filePath], true);
        if (exp) nextChildren.push(exp);
      }
      const blockNode = {
        ...node,
        name: 'block',
        attribs: nextAttribs,
        children: nextChildren
      };
      owners.set(blockNode, owner);
      return blockNode;
    }

    if (node.type === 'tag' && Array.isArray(node.children) && node.children.length > 0) {
      let changed = false;
      const nextChildren = [];
      for (let i = 0; i < node.children.length; i += 1) {
        const child = node.children[i];
        const exp = expand(child, owner, stack, included);
        if (exp !== child) changed = true;
        if (exp) nextChildren.push(exp);
      }
      if (changed) {
        const copy = { ...node, children: nextChildren };
        owners.set(copy, owner);
        return copy;
      }
    }

    owners.set(node, owner);
    return node;
  };

  const expandedRoot = expand(root, filePath, [filePath], false);
  return { expandedRoot, owners };
}

/**
 * Returns the cached expanded template root + `<import>` definitions + `<wxs>` scope bindings
 * for `filePath`. Validates dependency raw strings in O(deps) via `===` pointer comparison
 * so repeated renders cost microseconds instead of re-parsing 58KB–300KB WXML files.
 */
export function getCachedTemplateBundle(artifactSource, moduleLoader, filePath, projectRoot) {
  const wxsRev = wxsRevisionByOwner.get(moduleLoader) ?? 0;
  let bySource = templateStateCacheBySource.get(artifactSource);
  if (!bySource) {
    bySource = new WeakMap();
    templateStateCacheBySource.set(artifactSource, bySource);
  }
  let byLoader = bySource.get(moduleLoader);
  if (!byLoader) {
    byLoader = new Map();
    bySource.set(moduleLoader, byLoader);
  }

  const cached = byLoader.get(filePath);
  if (cached && cached.wxsRev === wxsRev) {
    let fresh = true;
    for (let i = 0; i < cached.deps.length; i += 1) {
      const dep = cached.deps[i];
      if (artifactSource.readText(dep.filePath) !== dep.raw) {
        fresh = false;
        break;
      }
    }
    if (fresh) return cached;
  }

  const depsMap = new Map();
  const trackFile = (fp) => {
    const parsed = getParsedDocCached(artifactSource, fp);
    if (!depsMap.has(fp)) depsMap.set(fp, parsed.raw);
    return parsed;
  };

  const loadWxsFn = getFastWxsLoader(moduleLoader, artifactSource, projectRoot);
  const loadWxsNode = (owner, node) => {
    const src = node.attribs?.src;
    if (src) {
      const resolved = resolveProjectContainedPath(projectRoot, owner, src, 'wxs src');
      const rawWxs = artifactSource.readText(resolved);
      if (rawWxs != null && !depsMap.has(resolved)) depsMap.set(resolved, rawWxs);
      return loadWxsFn(resolved);
    }
    const inlineSource = (node.children ?? []).map((c) => c.data ?? '').join('');
    return loadWxsFn(`${owner}#wxs:${node.attribs?.module}`, inlineSource);
  };

  const loadImport = (owner, src) => {
    const resolved = resolveProjectContainedPath(projectRoot, owner, src, 'template import/include');
    const parsed = trackFile(resolved);
    return { filePath: resolved, root: parsed.root };
  };

  const documents = new Map();
  const definitionScopes = new Map();
  const definitionWxsScopes = new Map();

  const collect = (rawRoot, owner) => {
    const existing = documents.get(owner);
    if (existing) return existing;

    const { expandedRoot, owners } = expandIncludesImmutable(rawRoot, owner, loadImport);
    const definitions = new Map();
    const collectDefs = (n) => {
      if (isTemplateDefTag(n)) {
        const name = n.attribs.name.trim();
        if (name) definitions.set(name, n);
      }
      if (Array.isArray(n.children)) {
        for (let i = 0; i < n.children.length; i += 1) collectDefs(n.children[i]);
      }
    };
    collectDefs(expandedRoot);

    const ownDefinitions = new Map(definitions);
    const state = {
      definitions,
      definitionScopes,
      definitionWxsScopes,
      wxsModules: undefined,
      stack: []
    };
    const docEntry = { expandedRoot, state, exports: ownDefinitions };
    documents.set(owner, docEntry);

    const wxsModules = Object.create(null);
    let hasWxs = false;
    const visit = (child) => {
      const sourceOwner = owners.get(child) ?? owner;
      if (child.type === 'tag' && child.name === 'wxs') {
        const name = child.attribs?.module;
        if (
          !name ||
          !/^[a-z_$][\w$]*$/i.test(name) ||
          BLOCKED_MEMBER_KEYS.has(name)
        ) {
          throw new Error(`Invalid WXS module name in ${owner}: ${String(name)}`);
        }
        if (Object.hasOwn(wxsModules, name)) {
          throw new Error(`Duplicate WXS module in ${owner}: ${name}`);
        }
        wxsModules[name] = loadWxsNode(sourceOwner, child);
        hasWxs = true;
        return;
      }
      if (child.type === 'tag' && child.name === 'import' && child.attribs?.src) {
        const src = child.attribs.src;
        const imported = loadImport(sourceOwner, src.endsWith('.wxml') ? src : `${src}.wxml`);
        const importedDoc = collect(imported.root, imported.filePath);
        for (const [name, def] of importedDoc.exports) {
          state.definitions.set(name, def);
        }
      }
      if (Array.isArray(child.children)) {
        for (let i = 0; i < child.children.length; i += 1) visit(child.children[i]);
      }
    };
    visit(expandedRoot);

    if (hasWxs) state.wxsModules = wxsModules;
    for (const [name, def] of ownDefinitions) {
      state.definitions.set(name, def);
      definitionScopes.set(def, state.definitions);
      if (state.wxsModules) definitionWxsScopes.set(def, state.wxsModules);
    }
    return docEntry;
  };

  const rootParsed = trackFile(filePath);
  const rootDoc = collect(rootParsed.root, filePath);
  const deps = [];
  for (const [fp, raw] of depsMap.entries()) {
    deps.push({ filePath: fp, raw });
  }

  const bundle = {
    wxsRev,
    deps,
    root: rootDoc.expandedRoot,
    templateRenderState: rootDoc.state
  };
  byLoader.set(filePath, bundle);
  return bundle;
}
