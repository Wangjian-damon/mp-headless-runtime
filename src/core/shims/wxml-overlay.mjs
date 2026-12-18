import fs from 'node:fs';
import path from 'node:path';
import { loadProject } from '../simulator-adapter.mjs';
import { transformWxsSemantics } from './wxs-shim.mjs';
import { createVirtualNpmResolver, rewriteWechatLocalJsSpecifiers } from './module-overlay.mjs';
import { parseJsonLenient } from '../json-lenient.mjs';

/**
 * Normalizes a single WXML opening tag's attribute list to match real WeChat `wcc` semantics:
 *  1) Duplicate attribute names use last-wins (real `wcc` behavior) instead of first-wins
 *     (which drops Taro 3.5.7's trailing `id="{{i.uid||i.sid}}"` when `id="{{i.id}}"` appears earlier).
 *  2) If duplicate `id` combines `{{i.id}}` and `{{i.uid||i.sid}}` in either order, merges into
 *     `{{i.id||i.uid||i.sid}}` so populated `i.id` still takes precedence while falling back to `i.uid||i.sid`.
 *  3) For Taro `base.wxml` elements carrying `data-sid="{{i.sid}}"` with a lone `id="{{i.id}}"`,
 *     upgrades to `id="{{i.id||i.uid||i.sid}}"` because Taro's `hydrate` strips `props.id` into `uid`.
 */
const TAP_EVENT_ATTRS = new Set([
  'bindtap',
  'bind:tap',
  'catchtap',
  'catch:tap',
  'mut-bind:tap',
  'mut-bindtap',
  'capture-bind:tap',
  'capture-catch:tap',
  'capture-bindtap',
  'capture-catchtap'
]);

const DYNAMIC_EVENT_ATTR_RE = /^(?:capture-bind:?|capture-catch:?|mut-bind:?|bind:?|catch:?)[A-Za-z][A-Za-z0-9_.:-]*$/;

function isSingleBalancedArrayLiteral(expr) {
  if (typeof expr !== 'string' || !expr.startsWith('[') || !expr.endsWith(']')) return false;
  let quote = '';
  let depth = 0;
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i];
    if (quote) {
      if (ch === '\\' && i + 1 < expr.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    else if (ch === '[') depth += 1;
    else if (ch === ']') {
      depth -= 1;
      if (depth === 0 && i !== expr.length - 1) return false;
    }
  }
  return depth === 0;
}

function splitTopLevelArrayItems(inner) {
  const items = [];
  let start = 0;
  let quote = '';
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      if (ch === '\\' && i + 1 < inner.length) {
        i += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
    } else if (ch === '(') {
      depthParen += 1;
    } else if (ch === ')') {
      depthParen = Math.max(0, depthParen - 1);
    } else if (ch === '[') {
      depthBracket += 1;
    } else if (ch === ']') {
      depthBracket = Math.max(0, depthBracket - 1);
    } else if (ch === '{') {
      depthBrace += 1;
    } else if (ch === '}') {
      depthBrace = Math.max(0, depthBrace - 1);
    } else if (ch === ',' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      items.push(inner.slice(start, i).trim());
      start = i + 1;
    }
  }
  const tail = inner.slice(start).trim();
  if (tail) items.push(tail);
  return items;
}

function flattenWxmlClassArrayItems(inner) {
  const out = [];
  for (const rawItem of splitTopLevelArrayItems(inner)) {
    if (!rawItem) continue;
    if (isSingleBalancedArrayLiteral(rawItem)) {
      out.push(...flattenWxmlClassArrayItems(rawItem.slice(1, -1)));
      continue;
    }
    if (
      (rawItem.startsWith("'") && rawItem.endsWith("'") && !rawItem.slice(1, -1).includes("'")) ||
      (rawItem.startsWith('"') && rawItem.endsWith('"') && !rawItem.slice(1, -1).includes('"'))
    ) {
      const lit = rawItem.slice(1, -1).trim();
      if (lit) out.push(lit);
    } else {
      out.push(`{{(${rawItem})||''}}`);
    }
  }
  return out;
}

/**
 * Rewrites Vue/UniApp compiled WXML array class expressions like
 * `class="{{['order-card', 'data-v-xxx', f && 'order-card--selected']}}"`
 * into standard space-separated WXML `class="order-card data-v-xxx {{(f && 'order-card--selected')||''}}"`
 * so `@mpcore/simulator` does not stringify JS Arrays with commas (`Array.prototype.toString()`).
 */
export function rewriteWxmlClassArrayValue(attrVal) {
  if (typeof attrVal !== 'string') return null;
  const trimmed = attrVal.trim();
  if (!trimmed.startsWith('{{') || !trimmed.endsWith('}}')) return null;
  const expr = trimmed.slice(2, -2).trim();
  if (!isSingleBalancedArrayLiteral(expr)) return null;
  const parts = flattenWxmlClassArrayItems(expr.slice(1, -1));
  return parts.join(' ');
}

function extractUniAppScopedSlotMapFromJs(siblingJs) {
  const propKeyToSlots = new Map();
  if (typeof siblingJs !== 'string' || !siblingJs.includes('name') || !siblingJs.includes('path')) {
    return propKeyToSlots;
  }
  const addEntry = (slotNameRaw, pathExprRaw) => {
    const slotName = slotNameRaw === 'd' ? 'default' : slotNameRaw;
    if (!slotName) return;
    const cleaned = pathExprRaw.replace(/["'`\s]/g, '');
    const m = /(?:\.|\b)([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(cleaned);
    if (!m) return;
    const key = m[1];
    if (!propKeyToSlots.has(key)) propKeyToSlots.set(key, []);
    const arr = propKeyToSlots.get(key);
    if (!arr.includes(slotName)) arr.push(slotName);
  };
  const re1 = /\{\s*(?:["']?name["']?)\s*:\s*["']([^"']+)["']\s*,\s*(?:["']?path["']?)\s*:\s*([^,}]+)/g;
  for (const m of siblingJs.matchAll(re1)) addEntry(m[1], m[2]);
  const re2 = /\{\s*(?:["']?path["']?)\s*:\s*([^,}]+)\s*,\s*(?:["']?name["']?)\s*:\s*["']([^"']+)["']/g;
  for (const m of siblingJs.matchAll(re2)) addEntry(m[2], m[1]);
  return propKeyToSlots;
}

function parseUniAppSlotListAttr(uSVal) {
  if (typeof uSVal !== 'string') return null;
  const trimmed = uSVal.trim();
  const inner =
    trimmed.startsWith('{{') && trimmed.endsWith('}}') ? trimmed.slice(2, -2).trim() : trimmed;
  if (!inner.startsWith('[') || !inner.endsWith(']')) return null;
  const names = [];
  for (const m of inner.matchAll(/['"]([^'"]+)['"]/g)) {
    const n = m[1] === 'd' ? 'default' : m[1];
    if (!names.includes(n)) names.push(n);
  }
  return names.length > 0 ? names : null;
}

/**
 * Resolves UniApp Vue 3 compiled scoped slots `<view wx:for="{{item.a}}" wx:for-item="v1" slot="{{v1.d}}">`
 * into static slot names (`slot="badge"` / `slot="default"`) using sibling `.js` `e.w(..., { name, path })`
 * metadata and enclosing component `u-s` slot declarations so `@mpcore/simulator`'s slot projector
 * mounts scoped-slot subtrees instead of discarding them.
 */
export function resolveUniAppScopedSlotsInWxml(wxml, siblingJs = null) {
  if (typeof wxml !== 'string' || (!wxml.includes('slot="{{') && !wxml.includes("slot='{{"))) {
    return wxml;
  }
  const propKeyToSlots = extractUniAppScopedSlotMapFromJs(siblingJs);
  const tokenRe = /<\/?([A-Za-z][A-Za-z0-9:_-]*)((?:\s+[^<>]*?)?)\s*(\/?)>/g;
  const tokens = [...wxml.matchAll(tokenRe)];

  // Pass 1: build parent/child topology and pre-collect all static `slot="..."` children
  // for every component host carrying `u-s`, regardless of sibling declaration order.
  const staticSlotsByHostTokenIdx = new Map();
  const hostMetaByTokenIdx = new Map();
  const parentIdxByTokenIdx = new Map();
  const pass1Stack = [];
  for (let tIdx = 0; tIdx < tokens.length; tIdx += 1) {
    const m = tokens[tIdx];
    const full = m[0];
    const isClose = full.startsWith('</');
    const tagName = m[1];
    const attrsPart = m[2] || '';
    const isSelfClosing = m[3] === '/';

    if (isClose) {
      for (let k = pass1Stack.length - 1; k >= 0; k -= 1) {
        if (pass1Stack[k].tagName === tagName) {
          pass1Stack.length = k;
          break;
        }
      }
      continue;
    }

    const parent = pass1Stack.length > 0 ? pass1Stack[pass1Stack.length - 1] : null;
    if (parent) parentIdxByTokenIdx.set(tIdx, parent.tIdx);

    const uSMatch = /\bu-s=(?:"([^"]*)"|'([^']*)')/.exec(attrsPart);
    const uSSlots = uSMatch ? parseUniAppSlotListAttr(uSMatch[1] ?? uSMatch[2]) : null;
    if (uSSlots) {
      hostMetaByTokenIdx.set(tIdx, { uSSlots });
      staticSlotsByHostTokenIdx.set(tIdx, new Set());
    }
    if (parent && staticSlotsByHostTokenIdx.has(parent.tIdx)) {
      const staticSlotMatch = /\bslot=(?:"([^"]*)"|'([^']*)')/.exec(attrsPart);
      const staticVal = staticSlotMatch ? (staticSlotMatch[1] ?? staticSlotMatch[2] ?? '') : '';
      if (staticSlotMatch && !staticVal.includes('{{')) {
        staticSlotsByHostTokenIdx.get(parent.tIdx).add(staticVal.trim() || 'default');
      }
    }
    if (!isSelfClosing) {
      pass1Stack.push({ tIdx, tagName });
    }
  }

  // Pass 2: rewrite dynamic `slot="{{...}}"` tags using sibling JS metadata + host `u-s`
  let out = '';
  let lastIndex = 0;
  let changed = false;

  for (let tIdx = 0; tIdx < tokens.length; tIdx += 1) {
    const match = tokens[tIdx];
    const full = match[0];
    const idx = match.index;
    const attrsPart = match[2] || '';

    out += wxml.slice(lastIndex, idx);
    lastIndex = idx + full.length;

    if (full.startsWith('</')) {
      out += full;
      continue;
    }

    let rewritten = full;
    const dynSlotMatch = /\bslot=(?:"(\{\{[^"]+\}\})"|'(\{\{[^']+\}\})')/.exec(attrsPart);
    if (dynSlotMatch) {
      const parentIdx = parentIdxByTokenIdx.get(tIdx);
      const parentMeta = parentIdx !== undefined ? hostMetaByTokenIdx.get(parentIdx) : null;
      const usedSlots = parentIdx !== undefined ? staticSlotsByHostTokenIdx.get(parentIdx) : null;
      const wxForMatch = /\bwx:for=(?:"\{\{([^"]+)\}\}"|'\{\{([^']+)\}\}')/.exec(attrsPart);
      let resolvedSlot = null;
      if (wxForMatch) {
        const forExpr = String(wxForMatch[1] ?? wxForMatch[2] ?? '').trim();
        const keyMatch = /(?:\.|\b)([A-Za-z_$][A-Za-z0-9_$]*)$/.exec(forExpr);
        const candidates = keyMatch ? propKeyToSlots.get(keyMatch[1]) || [] : [];
        if (candidates.length === 1) {
          resolvedSlot = candidates[0];
        } else if (candidates.length > 1 && parentMeta?.uSSlots) {
          const filtered = candidates.filter((c) => parentMeta.uSSlots.includes(c));
          if (filtered.length > 0) resolvedSlot = filtered[0];
        }
      }
      if (!resolvedSlot && parentMeta?.uSSlots) {
        const used = usedSlots || new Set();
        const remaining = parentMeta.uSSlots.filter((s) => s !== 'default' && !used.has(s));
        if (remaining.length === 1) resolvedSlot = remaining[0];
        else if (remaining.length === 0 && parentMeta.uSSlots.includes('default')) resolvedSlot = 'default';
      }
      if (resolvedSlot) {
        const q = dynSlotMatch[1] !== undefined ? '"' : "'";
        rewritten = full.replace(dynSlotMatch[0], `slot=${q}${resolvedSlot}${q}`);
        changed = true;
        if (usedSlots) usedSlots.add(resolvedSlot);
      }
    }

    out += rewritten;
  }

  if (!changed) return wxml;
  out += wxml.slice(lastIndex);
  return out;
}

/**
 * Expands ES6 object shorthand inside WXML `<template is="..." data="{{ a, b, ...c }}"/>`
 * attributes (`data="{{title, buttons, innerShow}}"` -> `data="{{title: title, buttons: buttons, innerShow: innerShow}}"`)
 * so `@mpcore/simulator`'s template data evaluator matches real WeChat `wcc` semantics
 * (used extensively by WeUI `mp-dialog`, `mp-form`, TDesign, and native Mini Programs).
 */
export function rewriteTemplateDataShorthand(attrValue) {
  if (typeof attrValue !== 'string') return null;
  const trimmed = attrValue.trim();
  if (!trimmed.startsWith('{{') || !trimmed.endsWith('}}')) return null;
  const inner = trimmed.slice(2, -2);
  if (!inner.trim()) return null;

  const entries = [];
  let start = 0;
  let depthParen = 0;
  let depthBracket = 0;
  let depthBrace = 0;
  let quote = '';
  for (let idx = 0; idx < inner.length; idx += 1) {
    const ch = inner[idx];
    if (quote) {
      if (ch === '\\' && idx + 1 < inner.length) {
        idx += 1;
        continue;
      }
      if (ch === quote) quote = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === '(') {
      depthParen += 1;
    } else if (ch === ')') {
      depthParen = Math.max(0, depthParen - 1);
    } else if (ch === '[') {
      depthBracket += 1;
    } else if (ch === ']') {
      depthBracket = Math.max(0, depthBracket - 1);
    } else if (ch === '{') {
      depthBrace += 1;
    } else if (ch === '}') {
      depthBrace = Math.max(0, depthBrace - 1);
    } else if (ch === ',' && depthParen === 0 && depthBracket === 0 && depthBrace === 0) {
      entries.push(inner.slice(start, idx));
      start = idx + 1;
    }
  }
  entries.push(inner.slice(start));

  let changed = false;
  const rewritten = entries.map((rawPart) => {
    const part = rawPart.trim();
    if (!part || part.startsWith('...')) return part;
    // Check if entry already has a top-level ':'
    let hasTopColon = false;
    let p = 0;
    let b = 0;
    let c = 0;
    let q = '';
    for (let k = 0; k < part.length; k += 1) {
      const ch = part[k];
      if (q) {
        if (ch === '\\' && k + 1 < part.length) { k += 1; continue; }
        if (ch === q) q = '';
        continue;
      }
      if (ch === '"' || ch === "'") q = ch;
      else if (ch === '(') p += 1;
      else if (ch === ')') p = Math.max(0, p - 1);
      else if (ch === '[') b += 1;
      else if (ch === ']') b = Math.max(0, b - 1);
      else if (ch === '{') c += 1;
      else if (ch === '}') c = Math.max(0, c - 1);
      else if (ch === ':' && p === 0 && b === 0 && c === 0) {
        hasTopColon = true;
        break;
      }
    }
    if (!hasTopColon && /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(part)) {
      changed = true;
      return `${part}: ${part}`;
    }
    return part;
  });

  return changed ? `{{${rewritten.join(', ')}}}` : null;
}

function normalizeOpeningTagAttributes(tagSource) {
  // Fast exit if no attributes at all
  const nameMatch = /^<([A-Za-z][A-Za-z0-9:_-]*)([\s\S]*?)(\/?)>$/.exec(tagSource);
  if (!nameMatch) return tagSource;
  const tagName = nameMatch[1];
  const attrSegment = nameMatch[2];
  const selfClosing = nameMatch[3];
  if (!attrSegment || !attrSegment.trim()) return tagSource;

  const attrs = [];
  let i = 0;
  const len = attrSegment.length;

  while (i < len) {
    while (i < len && /\s/.test(attrSegment[i])) i += 1;
    if (i >= len) break;

    const nameStart = i;
    while (i < len && !/[\s=/>]/.test(attrSegment[i])) i += 1;
    const name = attrSegment.slice(nameStart, i);
    if (!name) {
      i += 1;
      continue;
    }

    let j = i;
    while (j < len && /\s/.test(attrSegment[j])) j += 1;

    if (j < len && attrSegment[j] === '=') {
      j += 1;
      while (j < len && /\s/.test(attrSegment[j])) j += 1;
      let quote = '';
      let value = '';
      if (j < len && (attrSegment[j] === '"' || attrSegment[j] === "'")) {
        quote = attrSegment[j];
        j += 1;
        const valStart = j;
        let inMustache = false;
        while (j < len) {
          const ch = attrSegment[j];
          if (!inMustache && ch === '{' && attrSegment[j + 1] === '{') {
            inMustache = true;
            j += 2;
            continue;
          }
          if (inMustache && ch === '}' && attrSegment[j + 1] === '}') {
            inMustache = false;
            j += 2;
            continue;
          }
          if (inMustache && ch === '\\' && j + 1 < len) {
            j += 2;
            continue;
          }
          if (ch === quote) break;
          j += 1;
        }
        value = attrSegment.slice(valStart, j);
        if (j < len && attrSegment[j] === quote) j += 1;
      } else {
        const valStart = j;
        while (j < len && !/[\s/>]/.test(attrSegment[j])) j += 1;
        value = attrSegment.slice(valStart, j);
      }
      attrs.push({ name, hasValue: true, quote, value, raw: attrSegment.slice(nameStart, j) });
      i = j;
    } else {
      attrs.push({ name, hasValue: false, quote: '', value: '', raw: attrSegment.slice(nameStart, i) });
      i = j;
    }
  }

  if (attrs.length === 0) return tagSource;

  // Detect duplicate attribute names or Taro base.wxml id="{{i.id}}" + data-sid="{{i.sid}}"
  const seenCounts = new Map();
  let hasDuplicates = false;
  let hasTaroDataSid = false;
  for (const a of attrs) {
    const c = (seenCounts.get(a.name) ?? 0) + 1;
    seenCounts.set(a.name, c);
    if (c > 1) hasDuplicates = true;
    if (a.name === 'data-sid' && a.hasValue && /^\{\{\s*i\.sid\s*\}\}$/.test(a.value.trim())) {
      hasTaroDataSid = true;
    }
  }

  const isBareTaroId = (val) => /^\{\{\s*i\.id\s*\}\}$/.test(String(val || '').trim());
  const isTaroUidSid = (val) => /^\{\{\s*i\.uid\s*\|\|\s*i\.sid\s*\}\}$/.test(String(val || '').trim());

  const hasSingleTaroIdUpgrade =
    !hasDuplicates &&
    hasTaroDataSid &&
    attrs.some((a) => a.name === 'id' && a.hasValue && isBareTaroId(a.value));

  const hasDynamicEvent = attrs.some(
    (a) =>
      (TAP_EVENT_ATTRS.has(a.name) || DYNAMIC_EVENT_ATTR_RE.test(a.name)) &&
      a.hasValue &&
      a.value.includes('{{')
  );

  const hasClassArray = attrs.some(
    (a) => a.name === 'class' && a.hasValue && rewriteWxmlClassArrayValue(a.value) !== null
  );

  const isTemplateTag = tagName.toLowerCase() === 'template';
  const hasTemplateShorthand =
    isTemplateTag &&
    attrs.some((a) => a.name === 'data' && a.hasValue && rewriteTemplateDataShorthand(a.value) !== null);

  const hasBooleanAttrNormalize = attrs.some((a) => {
    if (a.name !== 'disabled' && a.name !== 'hidden') return false;
    if (!a.hasValue) return true;
    const t = a.value.trim();
    return t.startsWith('{{') && t.endsWith('}}') && findMustacheEnd(t, 0) === t.length;
  });

  if (
    !hasDuplicates &&
    !hasSingleTaroIdUpgrade &&
    !hasDynamicEvent &&
    !hasClassArray &&
    !hasTemplateShorthand &&
    !hasBooleanAttrNormalize
  ) {
    return tagSource;
  }

  // Track last index for each attribute name (WeChat wcc last-wins semantics)
  const lastIndexByName = new Map();
  const idValues = [];
  for (let idx = 0; idx < attrs.length; idx += 1) {
    lastIndexByName.set(attrs[idx].name, idx);
    if (attrs[idx].name === 'id' && attrs[idx].hasValue) {
      idValues.push(attrs[idx].value.trim());
    }
  }

  const shouldMergeTaroId =
    idValues.length > 1 &&
    idValues.some(isBareTaroId) &&
    idValues.some(isTaroUidSid);

  const outAttrs = [];
  const dynamicEvents = [];
  for (let idx = 0; idx < attrs.length; idx += 1) {
    const a = attrs[idx];
    if (lastIndexByName.get(a.name) !== idx) continue;

    if (a.name === 'id' && a.hasValue && (shouldMergeTaroId || (hasTaroDataSid && isBareTaroId(a.value)))) {
      const q = a.quote || '"';
      outAttrs.push(`id=${q}{{i.id||i.uid||i.sid}}${q}`);
    } else if (a.name === 'class' && a.hasValue) {
      const rewrittenCls = rewriteWxmlClassArrayValue(a.value);
      if (rewrittenCls !== null) {
        let q = a.quote || '"';
        if (rewrittenCls.includes(q)) {
          q = q === '"' ? "'" : '"';
        }
        outAttrs.push(`class=${q}${rewrittenCls}${q}`);
      } else {
        outAttrs.push(a.raw);
      }
    } else if (isTemplateTag && a.name === 'data' && a.hasValue) {
      const rewrittenTplData = rewriteTemplateDataShorthand(a.value);
      if (rewrittenTplData !== null) {
        let q = a.quote || '"';
        if (rewrittenTplData.includes(q)) {
          q = q === '"' ? "'" : '"';
        }
        outAttrs.push(`data=${q}${rewrittenTplData}${q}`);
      } else {
        outAttrs.push(a.raw);
      }
    } else if ((a.name === 'disabled' || a.name === 'hidden') && !a.hasValue) {
      outAttrs.push(`${a.name}="true"`);
    } else if ((a.name === 'disabled' || a.name === 'hidden') && a.hasValue) {
      const trimmedVal = a.value.trim();
      if (
        trimmedVal.startsWith('{{') &&
        trimmedVal.endsWith('}}') &&
        findMustacheEnd(trimmedVal, 0) === trimmedVal.length
      ) {
        const innerExpr = trimmedVal.slice(2, -2).trim();
        const q = a.quote || '"';
        outAttrs.push(innerExpr ? `${a.name}=${q}{{(${innerExpr})?true:false}}${q}` : a.raw);
      } else {
        outAttrs.push(a.raw);
      }
    } else {
      outAttrs.push(a.raw);
      if ((TAP_EVENT_ATTRS.has(a.name) || DYNAMIC_EVENT_ATTR_RE.test(a.name)) && a.hasValue && a.value.includes('{{')) {
        dynamicEvents.push({ name: a.name, value: a.value, quote: a.quote || '"' });
      }
    }
  }

  for (const dyn of dynamicEvents) {
    const helperAttr = `data-mp-ev-${dyn.name.replace(/:/g, '__')}`;
    if (!seenCounts.has(helperAttr)) {
      outAttrs.push(`${helperAttr}=${dyn.quote}${dyn.value}${dyn.quote}`);
    }
  }

  return `<${tagName} ${outAttrs.join(' ')}${selfClosing}>`;
}

function findMustacheEnd(source, openIdx) {
  const len = source.length;
  let p = openIdx + 2;
  let quote = '';
  let braceDepth = 0;
  while (p < len) {
    const ch = source[p];
    if (quote) {
      if (ch === '\\' && p + 1 < len) {
        p += 2;
        continue;
      }
      if (ch === quote) quote = '';
      p += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      p += 1;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      p += 1;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) {
        braceDepth -= 1;
        p += 1;
        continue;
      }
      if (source[p + 1] === '}') {
        return p + 2;
      }
    }
    p += 1;
  }
  return -1;
}

/**
 * Rewrites WXML template text in memory without touching files on disk:
 *  1) Strips WXML comments (`<!-- ... -->`) outside `<wxs>` / `{{ ... }}` / tag attributes,
 *     matching real WeChat `wcc` compilation so comments between `wx:if` / `wx:elif` / `wx:else`
 *     branches never break `@mpcore/simulator`'s `selectConditionalChildren` chain.
 *  2) Normalizes duplicate attributes (last-wins) and Taro 3.5.7 dynamic `id` fidelity.
 *  3) Transforms inline `<wxs>...</wxs>` module bodies via `transformWxsSemantics`.
 */
export function normalizeWxmlFidelity(source, { siblingJs = null } = {}) {
  if (typeof source !== 'string' || source.length === 0) return source;
  // Fast check: only scan if there is at least one `<`
  if (!source.includes('<')) return source;

  let out = '';
  let i = 0;
  const len = source.length;
  let changed = false;

  while (i < len) {
    const lt = source.indexOf('<', i);
    if (lt === -1) {
      out += source.slice(i);
      break;
    }

    // Preserve text-level `{{ ... }}` mustache spans verbatim so `<` or `'<!--'` inside expressions are untouched
    const mustache = source.indexOf('{{', i);
    if (mustache !== -1 && mustache < lt) {
      const mustacheEnd = findMustacheEnd(source, mustache);
      if (mustacheEnd !== -1) {
        out += source.slice(i, mustacheEnd);
        i = mustacheEnd;
        continue;
      }
    }

    if (lt > i) out += source.slice(i, lt);

    // Strip HTML/WXML comment <!-- ... --> (matches real WeChat wcc; prevents breaking wx:if/wx:elif/wx:else chains)
    if (source.startsWith('<!--', lt)) {
      const end = source.indexOf('-->', lt + 4);
      const next = end === -1 ? len : end + 3;
      changed = true;
      i = next;
      continue;
    }

    // Closing tag </...> or declaration <!...> / <?...>
    const ch1 = source[lt + 1];
    if (!ch1) {
      out += '<';
      break;
    }
    if (ch1 === '/' || ch1 === '!' || ch1 === '?') {
      const gt = source.indexOf('>', lt + 1);
      const next = gt === -1 ? len : gt + 1;
      out += source.slice(lt, next);
      i = next;
      continue;
    }
    // Plain-text `<` not starting a tag (e.g. `a < b` or `1<2`)
    if (!/[A-Za-z]/.test(ch1)) {
      out += '<';
      i = lt + 1;
      continue;
    }

    // Scan opening tag respecting quoted attribute values (and escaped quotes inside `{{ ... }}`)
    let cur = lt + 1;
    let quote = '';
    let inMustache = false;
    while (cur < len) {
      const ch = source[cur];
      if (quote) {
        if (!inMustache && ch === '{' && source[cur + 1] === '{') {
          inMustache = true;
          cur += 2;
          continue;
        }
        if (inMustache && ch === '}' && source[cur + 1] === '}') {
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
          inMustache = false;
        } else if (ch === '>') {
          break;
        }
      }
      cur += 1;
    }
    if (cur >= len) {
      out += source.slice(lt);
      break;
    }

    const rawTag = source.slice(lt, cur + 1);
    const normalizedTag = normalizeOpeningTagAttributes(rawTag);
    if (normalizedTag !== rawTag) changed = true;
    out += normalizedTag;
    i = cur + 1;

    // Transform inline <wxs>...</wxs> body for WeChat WXS semantics without parsing JS `<` as WXML tags
    if (/^<wxs\b/i.test(rawTag) && !rawTag.endsWith('/>')) {
      const closeRe = /<\/wxs\s*>/gi;
      closeRe.lastIndex = i;
      const closeMatch = closeRe.exec(source);
      if (closeMatch) {
        const bodyEnd = closeMatch.index;
        const closeEnd = bodyEnd + closeMatch[0].length;
        const rawBody = source.slice(i, bodyEnd);
        const transformedBody = transformWxsSemantics(rawBody);
        if (transformedBody !== rawBody) changed = true;
        out += transformedBody + closeMatch[0];
        i = closeEnd;
      }
    }
  }

  const normalized = changed ? out : source;
  return resolveUniAppScopedSlotsInWxml(normalized, siblingJs);
}

const ROOT_CONFIG_JSON_NAMES = new Set([
  'app.json',
  'project.config.json',
  'project.private.config.json',
  'sitemap.json',
  'ext.json',
  'theme.json'
]);

export function normalizeGlobalUsingComponents(appConfig, miniprogramRootPath, baseSource) {
  const raw = appConfig?.usingComponents;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  let count = 0;
  for (const [alias, target] of Object.entries(raw)) {
    if (typeof target !== 'string' || !target.trim()) continue;
    const trimmed = target.trim();
    if (trimmed.startsWith('/') || trimmed.startsWith('plugin://')) {
      out[alias] = trimmed;
    } else if (trimmed.startsWith('./')) {
      out[alias] = `/${trimmed.slice(2)}`;
    } else {
      // Check if bare path exists locally under miniprogramRoot (relative to root in app.json);
      // otherwise preserve bare npm specifier (e.g. @vant/weapp/...) for miniprogram_npm resolution.
      const isLocal =
        miniprogramRootPath &&
        baseSource &&
        ['.js', '.json', '.wxml', '/index.js', '/index.json', '/index.wxml'].some((suffix) =>
          baseSource.has(path.join(miniprogramRootPath, `${trimmed}${suffix}`))
        );
      out[alias] = isLocal ? `/${trimmed}` : trimmed;
    }
    count += 1;
  }
  return count > 0 ? out : null;
}

/**
 * Wraps an @mpcore/simulator ArtifactSource read-only in memory so:
 *  - `.wxml` files strip comments (preventing `wx:if`/`wx:elif`/`wx:else` chain breaks),
 *    fix duplicate-attribute & Taro 3.5.7 dynamic-id handling, and align inline `<wxs>` semantics.
 *  - `.wxs` files align `.constructor` string names and `getRegExp(...)` escapes with real WeChat WXS.
 *  - Page/component `.json` files inherit global `app.json.usingComponents` (matching real WeChat
 *    Mini Program semantics; local declarations override global ones).
 *  - When `cacheAllReads` is enabled (run-scoped reuse across multiple cases on an immutable artifact),
 *    disk reads (`has`, `readText`, `readBinary`) are cached in memory once per run so a 15MB/386-page
 *    bundle is not re-read from disk 100 times, while binary buffers are sliced on return for immutability.
 */
export function wrapArtifactSourceForWxmlFidelity(
  baseSource,
  { cacheAllReads = false, globalUsingComponents = null, miniprogramRootPath = null } = {}
) {
  const hasCache = new Map();
  const textCache = new Map();
  const binaryCache = new Map();
  const normRoot = miniprogramRootPath ? path.resolve(miniprogramRootPath) : null;
  const virtualNpm = createVirtualNpmResolver(normRoot);

  // Real WeChat allows `tabBar.custom = true` without a physical `custom-tab-bar/index` component
  // (common in UniApp frameworks like unibest/uView/wot-design-uni that hide native tabBar and render
  // their own Vue tabBar inside page layouts). Provide a read-only virtual no-op custom-tab-bar in memory
  // so the simulator does not fail with Missing module while preserving `tabBar.custom = true`.
  const virtualFiles = new Map();
  if (normRoot) {
    try {
      const appJsonRaw = baseSource.readText(path.join(normRoot, 'app.json'));
      const appCfg = typeof appJsonRaw === 'string' ? parseJsonLenient(appJsonRaw) : null;
      if (appCfg?.tabBar?.custom === true) {
        const ctbJs = path.join(normRoot, 'custom-tab-bar', 'index.js');
        if (!baseSource.has(ctbJs) && !virtualNpm.resolve(ctbJs)) {
          virtualFiles.set(ctbJs, 'Component({});\n');
          virtualFiles.set(path.join(normRoot, 'custom-tab-bar', 'index.json'), '{"component":true}\n');
          virtualFiles.set(path.join(normRoot, 'custom-tab-bar', 'index.wxml'), '');
          virtualFiles.set(path.join(normRoot, 'custom-tab-bar', 'index.wxss'), '');
        }
      }
    } catch {
      // ignore invalid app.json
    }
  }

  function hasFileEffective(filePath) {
    if (cacheAllReads && hasCache.has(filePath)) return hasCache.get(filePath);
    let exists = baseSource.has(filePath);
    if (!exists && virtualFiles.size > 0 && typeof filePath === 'string') {
      exists = virtualFiles.has(path.resolve(filePath));
    }
    if (!exists) {
      exists = Boolean(virtualNpm.resolve(filePath));
    }
    if (cacheAllReads) hasCache.set(filePath, exists);
    return exists;
  }

  function readRawTextEffective(filePath) {
    const raw = baseSource.readText(filePath);
    if (raw !== undefined) return raw;
    if (virtualFiles.size > 0 && typeof filePath === 'string') {
      const vHit = virtualFiles.get(path.resolve(filePath));
      if (vHit !== undefined) return vHit;
    }
    const mapped = virtualNpm.resolve(filePath);
    if (!mapped) return undefined;
    try {
      return fs.readFileSync(mapped, 'utf8');
    } catch {
      return undefined;
    }
  }

  function maybeNormalizeJsonText(raw) {
    if (typeof raw !== 'string') return raw;
    try {
      JSON.parse(raw);
      return raw;
    } catch {
      try {
        return JSON.stringify(parseJsonLenient(raw));
      } catch {
        return raw;
      }
    }
  }

  function maybeMergeGlobalUsingComponents(filePath, raw) {
    if (!globalUsingComponents || typeof filePath !== 'string' || !filePath.toLowerCase().endsWith('.json')) {
      return raw;
    }
    if (normRoot) {
      const rel = path.relative(normRoot, path.resolve(filePath)).split(path.sep).join('/');
      if (rel.startsWith('..') || path.isAbsolute(rel)) return raw;
      if (!rel.includes('/') && ROOT_CONFIG_JSON_NAMES.has(rel.toLowerCase())) return raw;
    } else {
      const baseName = path.basename(filePath).toLowerCase();
      if (ROOT_CONFIG_JSON_NAMES.has(baseName)) return raw;
    }
    if (typeof raw === 'string') {
      try {
        const parsed = parseJsonLenient(raw);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const merged = {
            ...parsed,
            usingComponents: {
              ...globalUsingComponents,
              ...(parsed.usingComponents && typeof parsed.usingComponents === 'object' ? parsed.usingComponents : {})
            }
          };
          return JSON.stringify(merged);
        }
      } catch {
        return raw;
      }
      return raw;
    }
    // Optional page/component .json missing on disk: inherit global usingComponents only if sibling .wxml/.js exists
    if (raw === undefined) {
      const stem = filePath.slice(0, -5);
      if (hasFileEffective(`${stem}.wxml`) || hasFileEffective(`${stem}.js`)) {
        return JSON.stringify({ usingComponents: globalUsingComponents });
      }
    }
    return raw;
  }

  return {
    has(filePath) {
      return hasFileEffective(filePath);
    },
    readText(filePath) {
      const lower = typeof filePath === 'string' ? filePath.toLowerCase() : '';
      const isWxml = lower.endsWith('.wxml');
      const isWxs = lower.endsWith('.wxs');
      const isJs = lower.endsWith('.js');
      const isJsonFile = lower.endsWith('.json');
      const isJsonWithGlobals = Boolean(globalUsingComponents && isJsonFile);
      if (isWxml || isWxs || isJs || isJsonFile || cacheAllReads) {
        if (textCache.has(filePath)) return textCache.get(filePath);
        const raw = readRawTextEffective(filePath);
        let out = raw;
        if (isWxml && typeof raw === 'string') {
          const siblingJs =
            raw.includes('slot="{{') || raw.includes("slot='{{")
              ? readRawTextEffective(`${filePath.slice(0, -5)}.js`)
              : null;
          out = normalizeWxmlFidelity(raw, { siblingJs });
        } else if (isWxs && typeof raw === 'string') {
          out = transformWxsSemantics(raw);
        } else if (isJs && typeof raw === 'string') {
          out = rewriteWechatLocalJsSpecifiers(raw, filePath, normRoot, hasFileEffective);
        } else if (isJsonWithGlobals) {
          out = maybeMergeGlobalUsingComponents(filePath, maybeNormalizeJsonText(raw));
        } else if (isJsonFile && typeof raw === 'string') {
          out = maybeNormalizeJsonText(raw);
        }
        textCache.set(filePath, out);
        return out;
      }
      return readRawTextEffective(filePath);
    },
    readBinary(filePath) {
      if (cacheAllReads && binaryCache.has(filePath)) {
        const cached = binaryCache.get(filePath);
        return cached instanceof ArrayBuffer ? cached.slice(0) : cached;
      }
      let raw = baseSource.readBinary?.(filePath);
      if (raw === undefined) {
        const mapped = virtualNpm.resolve(filePath);
        if (mapped) {
          try {
            const buf = fs.readFileSync(mapped);
            raw = buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
          } catch {
            raw = undefined;
          }
        }
      }
      if (cacheAllReads) binaryCache.set(filePath, raw);
      return raw instanceof ArrayBuffer ? raw.slice(0) : raw;
    }
  };
}

/**
 * Loads an immutable project descriptor once per run with an in-memory read-only artifact cache,
 * safe to share across concurrent isolated HeadlessSession instances.
 */
export function createCachedFidelityProject(projectPath) {
  const baseProject = loadProject(projectPath);
  const globalUsingComponents = normalizeGlobalUsingComponents(
    baseProject.appConfig,
    baseProject.miniprogramRootPath,
    baseProject.artifactSource
  );
  return {
    ...baseProject,
    artifactSource: wrapArtifactSourceForWxmlFidelity(baseProject.artifactSource, {
      cacheAllReads: true,
      globalUsingComponents,
      miniprogramRootPath: baseProject.miniprogramRootPath
    })
  };
}
