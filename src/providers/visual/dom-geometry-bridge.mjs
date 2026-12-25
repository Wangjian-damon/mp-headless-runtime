/**
 * Bidirectional Chromium DOM <-> Headless Logic Geometry & Incremental Patch Bridge (v1.2.0).
 *
 * Bridges real Chromium CSS layout measurements back into `@mpcore/simulator`'s
 * `wx.createSelectorQuery()` without modifying `node_modules`:
 *  - Incremental in-place DOM patching via `DOMParser` + `replaceChildren` (preserves scroll, fonts, zero innerHTML)
 *  - Real `getBoundingClientRect()`, `scrollOffset`, and `computedStyle` feedback into `session.executeSelectorQuery`
 *  - Real `<image bindload>` / `<image binderror>` natural dimension dispatch back to logic handlers
 *  - Lightweight `renderHealth` snapshot used by `--provider hybrid` for blank-screen auto-escalation
 */

const BRIDGE_INSTALLED = Symbol.for('mp-headless-runtime.selectorQueryBridge.v12');
const SQ_WRAPPER_INSTALLED = Symbol.for('mp-headless-runtime.selectorQueryCreateWrapper.v13');

function normalizeTagForDom(tag) {
  const lower = String(tag || '').toLowerCase();
  if (lower === 'image' || lower === 'cover-image') return 'img';
  if (lower === 'video') return 'mp-video';
  return lower;
}

function parseSimpleSelector(rawPart) {
  const part = String(rawPart || '').trim();
  if (!part) return null;
  let tag = null;
  let id = null;
  const classes = [];
  const attrs = [];

  // Extract attribute selectors [key="val"] or [key]
  const withoutAttrs = part.replace(/\[\s*([^\s=\]]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\]]*)))?\s*\]/g, (_, k, v1, v2, v3) => {
    attrs.push({ key: k.trim(), val: v1 ?? v2 ?? v3 ?? null });
    return '';
  });

  // Extract #id and .class tokens
  const tagMatch = /^([A-Za-z][A-Za-z0-9_-]*|\*)/.exec(withoutAttrs);
  if (tagMatch) {
    tag = tagMatch[1] === '*' ? '*' : normalizeTagForDom(tagMatch[1]);
  }
  for (const m of withoutAttrs.matchAll(/#([A-Za-z0-9_-]+)/g)) {
    id = m[1];
  }
  for (const m of withoutAttrs.matchAll(/\.([A-Za-z0-9_-]+)/g)) {
    classes.push(m[1]);
  }
  if (!tag && !id && classes.length === 0 && attrs.length === 0) return null;
  return { tag, id, classes, attrs };
}

function nodeMatchesSimple(node, parsed) {
  if (!parsed) return false;
  if (parsed.tag && parsed.tag !== '*' && node.tag !== parsed.tag) return false;
  if (parsed.id && node.id !== parsed.id) return false;
  if (parsed.classes.length > 0) {
    const clsSet = node._classSet;
    for (const c of parsed.classes) {
      if (!clsSet.has(c)) return false;
    }
  }
  if (parsed.attrs.length > 0) {
    const attrMap = node.attrs || {};
    for (const a of parsed.attrs) {
      if (!(a.key in attrMap)) return false;
      if (a.val !== null && String(attrMap[a.key]) !== String(a.val)) return false;
    }
  }
  return true;
}

export function matchGeometryNodes(geom, selector, scopeId = null) {
  if (!geom || !Array.isArray(geom.nodes) || !selector) return [];
  const groups = String(selector)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (groups.length === 0) return [];

  const scopePrefix = scopeId ? `${scopeId}/` : null;
  const scopedNodes = scopeId
    ? geom.nodes.filter((n) => n.scopeId === scopeId || (scopePrefix && String(n.scopeId || '').startsWith(scopePrefix)))
    : geom.nodes;
  const pool = scopedNodes.length > 0 ? scopedNodes : geom.nodes;
  const byIdx = geom._byDomIdx;

  const matched = [];
  const seen = new Set();

  for (const group of groups) {
    // Handle descendant chains (`#wrap .item`) and child combinators (`#wrap > .item`)
    const parts = group
      .replace(/\s*>\s*/g, ' ')
      .split(/\s+/)
      .map(parseSimpleSelector)
      .filter(Boolean);
    if (parts.length === 0) continue;
    const leafSel = parts[parts.length - 1];

    for (const node of pool) {
      if (seen.has(node.domIdx)) continue;
      if (!nodeMatchesSimple(node, leafSel)) continue;

      if (parts.length > 1) {
        let pIdx = parts.length - 2;
        let curParent = node.parentDomIdx;
        while (pIdx >= 0 && curParent >= 0) {
          const anc = byIdx.get(curParent);
          if (!anc) break;
          if (nodeMatchesSimple(anc, parts[pIdx])) {
            pIdx -= 1;
          }
          curParent = anc.parentDomIdx;
        }
        if (pIdx >= 0) continue;
      }

      seen.add(node.domIdx);
      matched.push(node);
    }
  }
  return matched;
}

/**
 * Patches the live Chromium DOM in-place when staying on the same route, preserving window/scroll-view
 * scroll positions and cached webfonts/stylesheets. Uses `DOMParser` + `replaceChildren` (zero innerHTML).
 */
export async function patchBrowserDomInPlace(browserPage, { bodyHtml, styleText, routeKey, colorScheme, deviceId }) {
  try {
    return await browserPage.evaluate(
      async ({ nextBodyHtml, nextStyleText, nextRoute, nextScheme, nextDevice }) => {
        const styleEl = document.getElementById('mp-runtime-style');
        if (!styleEl || !document.body) return false;
        if (document.body.getAttribute('data-mp-route') !== nextRoute) return false;

        // Snapshot scroll state before replacing body children
        const prevWinX = window.scrollX || 0;
        const prevWinY = window.scrollY || 0;
        const scrollState = new Map();
        for (const el of document.querySelectorAll('[data-sim-node]')) {
          if (el.scrollTop > 0 || el.scrollLeft > 0) {
            scrollState.set(el.getAttribute('data-sim-node'), { top: el.scrollTop, left: el.scrollLeft });
          }
        }

        document.documentElement.setAttribute('data-color-scheme', nextScheme || 'light');
        document.documentElement.setAttribute('data-device', nextDevice || 'default');
        if (styleEl.textContent !== nextStyleText) {
          styleEl.textContent = nextStyleText;
        }

        const parser = new DOMParser();
        const parsed = parser.parseFromString(`<!DOCTYPE html><html><body>${nextBodyHtml}</body></html>`, 'text/html');
        const nextNodes = Array.from(parsed.body.childNodes).map((n) => document.adoptNode(n));
        document.body.replaceChildren(...nextNodes);

        // Restore per-node and window scroll positions
        if (scrollState.size > 0) {
          for (const [nid, pos] of scrollState.entries()) {
            const target = document.querySelector(`[data-sim-node="${CSS.escape(nid)}"]`);
            if (target) {
              target.scrollTop = pos.top;
              target.scrollLeft = pos.left;
            }
          }
        }
        if (prevWinX > 0 || prevWinY > 0) {
          window.scrollTo(prevWinX, prevWinY);
        }

        // Wait briefly for inlined data-URI images to decode so naturalWidth and screenshots are exact
        const pendingImgs = Array.from(document.querySelectorAll('img')).filter((img) => img.src && !img.complete);
        if (pendingImgs.length > 0) {
          await Promise.race([
            Promise.all(
              pendingImgs.map(
                (img) =>
                  new Promise((resolve) => {
                    img.addEventListener('load', resolve, { once: true });
                    img.addEventListener('error', resolve, { once: true });
                  })
              )
            ),
            new Promise((resolve) => setTimeout(resolve, 250))
          ]);
        }
        return true;
      },
      {
        nextBodyHtml: bodyHtml,
        nextStyleText: styleText,
        nextRoute: routeKey,
        nextScheme: colorScheme,
        nextDevice: deviceId
      }
    );
  } catch {
    return false;
  }
}

/**
 * Captures real Chromium CSS layout geometry, image decode dimensions, and render-health signals
 * in one single Playwright evaluate round-trip.
 */
export async function captureBrowserDomGeometry(browserPage, route = null, session = null) {
  const raw = await browserPage.evaluate(() => {
    const MAX_NODES = 4000;
    const vw = window.innerWidth || 375;
    const vh = window.innerHeight || 812;
    const domRoute = document.body?.getAttribute('data-mp-route') || null;
    const all = Array.from(document.querySelectorAll('body *')).filter(
      (el) =>
        !el.closest('.mp-simulated-tabbar') &&
        !el.closest('.mp-simulated-keyboard') &&
        !el.closest('.mp-simulated-capsule') &&
        !el.closest('.mp-simulated-navbar') &&
        !el.closest('.mp-map-stage') &&
        !el.closest('.mp-video-stage')
    );

    const elToIdx = new WeakMap();
    const nodes = [];
    const images = [];
    let visibleTextLen = 0;
    let visibleImageCount = 0;
    let visibleCanvasCount = 0;
    let visibleElementCount = 0;
    let componentHostCount = 0;

    function resolveRect(el, cs) {
      let r = el.getBoundingClientRect();
      if ((cs.display === 'contents' || el.hasAttribute('data-sim-component')) && (r.width <= 0 || r.height <= 0)) {
        let minX = Infinity;
        let minY = Infinity;
        let maxX = -Infinity;
        let maxY = -Infinity;
        for (const ch of el.querySelectorAll('*')) {
          const ccs = window.getComputedStyle(ch);
          if (ccs.display === 'none' || ccs.display === 'contents' || ccs.visibility === 'hidden') continue;
          const cr = ch.getBoundingClientRect();
          if (cr.width <= 0 || cr.height <= 0) continue;
          minX = Math.min(minX, cr.left);
          minY = Math.min(minY, cr.top);
          maxX = Math.max(maxX, cr.right);
          maxY = Math.max(maxY, cr.bottom);
        }
        if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
          r = { left: minX, top: minY, right: maxX, bottom: maxY, width: maxX - minX, height: maxY - minY };
        }
      }
      return {
        left: Math.round(r.left * 10) / 10,
        top: Math.round(r.top * 10) / 10,
        right: Math.round(r.right * 10) / 10,
        bottom: Math.round(r.bottom * 10) / 10,
        width: Math.round(r.width * 10) / 10,
        height: Math.round(r.height * 10) / 10
      };
    }

    const limit = Math.min(all.length, MAX_NODES);
    for (let i = 0; i < limit; i++) {
      const el = all[i];
      elToIdx.set(el, i);
      const tag = el.tagName.toLowerCase();
      const cs = window.getComputedStyle(el);
      const rect = resolveRect(el, cs);
      const hidden =
        cs.display === 'none' ||
        cs.visibility === 'hidden' ||
        Number(cs.opacity) === 0 ||
        Boolean(el.closest('[hidden]:not([hidden="false"]):not([hidden="0"])'));

      if (el.hasAttribute('data-sim-component')) {
        componentHostCount += 1;
      }

      if (!hidden && rect.width > 0 && rect.height > 0) {
        visibleElementCount += 1;
        if (tag === 'img' && el.naturalWidth > 0) visibleImageCount += 1;
        if (tag === 'canvas' || tag === 'svg' || tag === 'map' || tag === 'mp-video') visibleCanvasCount += 1;
        for (const child of el.childNodes) {
          if (child.nodeType === 3) {
            const trimmed = (child.nodeValue || '').trim();
            if (trimmed) visibleTextLen += trimmed.length;
          }
        }
      }

      const attrs = {};
      for (const a of el.attributes || []) {
        if (a.name === 'id' || a.name === 'class' || a.name === 'style' || a.name.startsWith('data-sim-')) continue;
        attrs[a.name] = a.value;
      }

      const nodeId = el.getAttribute('data-sim-node') || null;
      if (tag === 'img') {
        const hasLoadHandler =
          el.hasAttribute('bindload') || el.hasAttribute('bind:load') || el.hasAttribute('catchload');
        const hasErrorHandler =
          el.hasAttribute('binderror') || el.hasAttribute('bind:error') || el.hasAttribute('catcherror');
        if (nodeId && (hasLoadHandler || hasErrorHandler)) {
          images.push({
            nodeId,
            src: el.getAttribute('src') || '',
            complete: Boolean(el.complete),
            naturalWidth: Number(el.naturalWidth) || 0,
            naturalHeight: Number(el.naturalHeight) || 0,
            hasLoadHandler,
            hasErrorHandler
          });
        }
      }

      const parentDomIdx = el.parentElement && elToIdx.has(el.parentElement) ? elToIdx.get(el.parentElement) : -1;
      const inheritedScopeId =
        el.getAttribute('data-sim-scope') || (parentDomIdx >= 0 ? nodes[parentDomIdx]?.scopeId ?? null : null);
      const classes =
        typeof el.className === 'string' && el.className.trim()
          ? el.className.trim().split(/\s+/).filter(Boolean)
          : [];

      nodes.push({
        domIdx: i,
        parentDomIdx,
        nodeId,
        scopeId: inheritedScopeId,
        id: el.id || '',
        tag,
        classes,
        attrs,
        rect,
        scroll: {
          scrollLeft: Math.round((el.scrollLeft || 0) * 10) / 10,
          scrollTop: Math.round((el.scrollTop || 0) * 10) / 10,
          scrollWidth: Math.round((el.scrollWidth || 0) * 10) / 10,
          scrollHeight: Math.round((el.scrollHeight || 0) * 10) / 10
        },
        styles: {
          display: cs.display,
          position: cs.position,
          color: cs.color,
          backgroundColor: cs.backgroundColor,
          'background-color': cs.backgroundColor,
          fontSize: cs.fontSize,
          'font-size': cs.fontSize,
          opacity: cs.opacity,
          visibility: cs.visibility,
          zIndex: cs.zIndex,
          'z-index': cs.zIndex,
          width: cs.width,
          height: cs.height
        }
      });
    }

    return {
      route: domRoute,
      viewport: {
        width: vw,
        height: vh,
        scrollLeft: Math.round((window.scrollX || 0) * 10) / 10,
        scrollTop: Math.round((window.scrollY || 0) * 10) / 10
      },
      nodes,
      images,
      renderHealth: {
        visibleTextLen,
        visibleImageCount,
        visibleCanvasCount,
        visibleElementCount,
        componentHostCount,
        totalElements: all.length
      }
    };
  });

  // Pre-index class sets and domIdx map on the Node side for O(1) selector resolution,
  // expanding compact browser data-sim-node / data-sim-scope IDs back to canonical paths.
  const normRoute = route ? String(route).replace(/^\/+/, '') : raw.route ? String(raw.route).replace(/^\/+/, '') : null;
  raw.route = normRoute;
  const toFullNode = typeof session?.__toFullSimNodeId === 'function' ? session.__toFullSimNodeId : null;
  const toFullScope = typeof session?.__toFullSimScopeId === 'function' ? session.__toFullSimScopeId : null;
  const byDomIdx = new Map();
  for (const n of raw.nodes) {
    if (toFullNode && n.nodeId) n.nodeId = toFullNode(n.nodeId);
    if (toFullScope && n.scopeId) n.scopeId = toFullScope(n.scopeId);
    n._classSet = new Set(n.classes);
    byDomIdx.set(n.domIdx, n);
  }
  if (toFullNode && Array.isArray(raw.images)) {
    for (const img of raw.images) {
      if (img.nodeId) img.nodeId = toFullNode(img.nodeId);
    }
  }
  raw._byDomIdx = byDomIdx;
  return raw;
}

function overlayFieldsFromDomNode(baseItem, domNode, fields = {}) {
  if (!baseItem || typeof baseItem !== 'object' || !domNode) return baseItem;
  const next = { ...baseItem };
  if (fields.rect) {
    next.left = domNode.rect.left;
    next.top = domNode.rect.top;
    next.right = domNode.rect.right;
    next.bottom = domNode.rect.bottom;
    next.width = domNode.rect.width;
    next.height = domNode.rect.height;
  }
  if (fields.size) {
    next.width = domNode.rect.width;
    next.height = domNode.rect.height;
  }
  if (fields.scrollOffset) {
    next.scrollLeft = domNode.scroll.scrollLeft;
    next.scrollTop = domNode.scroll.scrollTop;
    next.scrollWidth = domNode.scroll.scrollWidth;
    next.scrollHeight = domNode.scroll.scrollHeight;
  }
  if (Array.isArray(fields.computedStyle) && domNode.styles) {
    for (const prop of fields.computedStyle) {
      if (prop in domNode.styles) {
        next[prop] = domNode.styles[prop];
      }
    }
  }
  return next;
}

function needsGeometryFields(requests = []) {
  return requests.some((req) => {
    const f = req?.fields || {};
    return Boolean(f.rect || f.size || f.scrollOffset || (Array.isArray(f.computedStyle) && f.computedStyle.length > 0));
  });
}

function activeSessionRoute(session) {
  try {
    const pages = session.getCurrentPages?.() || [];
    const top = pages[pages.length - 1];
    return top?.route ? String(top.route).replace(/^\/+/, '') : null;
  } catch {
    return null;
  }
}

/**
 * Wraps `session.executeSelectorQuery` and `wx.createSelectorQuery` on a live simulator
 * session instance (never modifying `node_modules`) so mini-program
 * `wx.createSelectorQuery().select(...).boundingClientRect()` receives real Chromium layout
 * even during initial `Page.onReady()` and post-navigation `onReady()` lifecycles.
 */
export function installSelectorQueryGeometryBridge(session, getLatestGeometry) {
  if (!session || typeof session.executeSelectorQuery !== 'function') {
    return { hasPending: () => false, flushPending: () => 0 };
  }
  if (!session[BRIDGE_INSTALLED]) {
    const origExecute = session.executeSelectorQuery.bind(session);
    session.executeSelectorQuery = function bridgedExecuteSelectorQuery(requests, scope) {
      const baseResults = origExecute(requests, scope);
      const geom = typeof getLatestGeometry === 'function' ? getLatestGeometry() : null;
      if (!geom || !Array.isArray(requests) || !Array.isArray(baseResults)) {
        return baseResults;
      }

      let scopeId = null;
      if (scope && scope !== session.currentPageInstance) {
        try {
          scopeId = typeof session.getComponentScopeId === 'function' ? session.getComponentScopeId(scope) : null;
        } catch {
          scopeId = null;
        }
      }

      return requests.map((req, idx) => {
        const base = baseResults[idx];
        if (!req || base == null) return base;
        const fields = req.fields || {};

        if (req.target === 'viewport') {
          if (fields.scrollOffset && geom.viewport && typeof base === 'object') {
            return {
              ...base,
              scrollLeft: geom.viewport.scrollLeft,
              scrollTop: geom.viewport.scrollTop
            };
          }
          return base;
        }

        if (!fields.rect && !fields.size && !fields.scrollOffset && !Array.isArray(fields.computedStyle)) {
          return base;
        }

        const domMatches = matchGeometryNodes(geom, req.selector, scopeId);
        if (domMatches.length === 0) return base;

        if (req.single) {
          return overlayFieldsFromDomNode(base, domMatches[0], fields);
        }
        if (Array.isArray(base)) {
          return base.map((item, i) => overlayFieldsFromDomNode(item, domMatches[i] || domMatches[0], fields));
        }
        return base;
      });
    };
    Object.defineProperty(session, BRIDGE_INSTALLED, { value: true });
  }

  const pendingQueries = [];
  const wx = typeof session.getWx === 'function' ? session.getWx() : session.moduleLoader?.wx;
  if (wx && typeof wx.createSelectorQuery === 'function' && !wx[SQ_WRAPPER_INSTALLED]) {
    const invokeNextTick = (fn) => {
      if (typeof wx.nextTick === 'function') {
        wx.nextTick(fn);
      } else {
        setTimeout(fn, 0);
      }
    };

    wx.createSelectorQuery = () => {
      const requests = [];
      let scope;
      const callbacks = [];
      let query;

      const createNode = (target, selector, single = true) => ({
        boundingClientRect: (callback) => {
          requests.push({ fields: { rect: true, size: true }, selector, single, target });
          callbacks.push(callback);
          return query;
        },
        fields: (fields, callback) => {
          requests.push({ fields: { ...(fields || {}) }, selector, single, target });
          callbacks.push(callback);
          return query;
        },
        node: (callback) => {
          requests.push({ fields: { node: true }, selector, single, target });
          callbacks.push(callback);
          return query;
        },
        scrollOffset: (callback) => {
          requests.push({ fields: { scrollOffset: true }, selector, single, target });
          callbacks.push(callback);
          return query;
        }
      });

      query = {
        exec: (callback) => {
          const queuedRequests = [...requests];
          const queuedCallbacks = [...callbacks];
          const geom = typeof getLatestGeometry === 'function' ? getLatestGeometry() : null;
          const curRoute = activeSessionRoute(session);
          const curEpoch = session.__renderEpoch ?? 0;
          const geomMatchesEpoch = geom?.renderEpoch === undefined || geom.renderEpoch === curEpoch;
          const geomMatchesRoute = Boolean(
            geom && (!geom.route || !curRoute || geom.route === curRoute) && geomMatchesEpoch
          );
          const requiresDomGeom = needsGeometryFields(queuedRequests);

          const immediate = session.executeSelectorQuery(queuedRequests, scope);
          if (!requiresDomGeom || geomMatchesRoute) {
            invokeNextTick(() => {
              if (session.isClosed) return;
              for (const [index, item] of immediate.entries()) {
                queuedCallbacks[index]?.(item);
              }
              callback?.(immediate);
            });
            return immediate;
          }

          pendingQueries.push({
            requests: queuedRequests,
            callbacks: queuedCallbacks,
            execCallback: callback,
            scope,
            route: curRoute
          });
          return immediate;
        },
        in: (component) => {
          scope = component;
          return query;
        },
        select: (selector) => createNode('selector', selector, true),
        selectAll: (selector) => createNode('selector', selector, false),
        selectViewport: () => createNode('viewport', undefined, true)
      };

      return query;
    };
    Object.defineProperty(wx, SQ_WRAPPER_INSTALLED, { value: true });
  }

  return {
    hasPending() {
      return pendingQueries.length > 0;
    },
    flushPending() {
      if (pendingQueries.length === 0 || session.isClosed) return 0;
      const geom = typeof getLatestGeometry === 'function' ? getLatestGeometry() : null;
      if (!geom) return 0;

      const batch = pendingQueries.splice(0, pendingQueries.length);
      let flushed = 0;
      for (const item of batch) {
        if (item.route && geom.route && item.route !== geom.route) {
          pendingQueries.push(item);
          continue;
        }
        const result = session.executeSelectorQuery(item.requests, item.scope);
        for (const [index, val] of result.entries()) {
          item.callbacks[index]?.(val);
        }
        item.execCallback?.(result);
        flushed += 1;
      }
      return flushed;
    }
  };
}

/**
 * Dispatches real Chromium `<img onload>` / `<img onerror>` dimensions back into WXML `bindload` / `binderror`
 * handlers (once per node+src) so dynamic parsers/images that size themselves on `bindload` complete rendering.
 */
export async function dispatchBrowserImageEvents(logicSession, images, dispatchedKeys) {
  if (!logicSession || !Array.isArray(images) || images.length === 0) return 0;
  let dispatched = 0;
  for (const img of images) {
    if (dispatched >= 16) break;
    if (!img.nodeId || !img.complete) continue;
    if (img.naturalWidth > 0 && img.hasLoadHandler) {
      const key = `${img.nodeId}|${img.src}|load`;
      if (dispatchedKeys.has(key)) continue;
      dispatchedKeys.add(key);
      try {
        await logicSession.trigger({
          selector: `[data-sim-node="${img.nodeId}"]`,
          event: 'load',
          detail: { width: img.naturalWidth, height: img.naturalHeight },
          settleMs: 0
        });
        dispatched += 1;
      } catch {
        // ignore stale node
      }
    } else if (img.naturalWidth === 0 && img.src && img.hasErrorHandler) {
      const key = `${img.nodeId}|${img.src}|error`;
      if (dispatchedKeys.has(key)) continue;
      dispatchedKeys.add(key);
      try {
        await logicSession.trigger({
          selector: `[data-sim-node="${img.nodeId}"]`,
          event: 'error',
          detail: { errMsg: `image load failed: ${img.src.slice(0, 120)}` },
          settleMs: 0
        });
        dispatched += 1;
      } catch {
        // ignore stale node
      }
    }
  }
  return dispatched;
}

/**
 * Mirrors WeChat native non-custom TabBar viewport geometry inside Chromium:
 * native TabBar lives outside the page WebView, so page-authored bottom-pinned
 * `position: fixed` bars and `height: 100vh` flex containers terminate cleanly
 * above the 50px simulated TabBar instead of sliding underneath it.
 */
export async function applyNativeTabBarViewportOffset(browserPage, hasNativeTabBar, tabBarHeight = 50, navBarTopHeight = 0) {
  if (!browserPage) return;
  const topInset = Math.max(0, Number(navBarTopHeight) || 0);
  if (!hasNativeTabBar && topInset <= 0) {
    await browserPage.evaluate(() => {
      document.body?.setAttribute('data-mp-tabbar', 'false');
    }).catch(() => {});
    return;
  }
  await browserPage
    .evaluate(
      ({ hasTabBar, tabBarH, navTopH }) => {
        document.body?.setAttribute('data-mp-tabbar', hasTabBar ? 'true' : 'false');
        const vh = window.innerHeight || 0;
        if (vh <= (hasTabBar ? tabBarH : 0) + navTopH) return;
        const els = document.querySelectorAll('body *');
        for (const el of els) {
          if (
            el.closest('.mp-simulated-tabbar') ||
            el.closest('.mp-simulated-keyboard') ||
            el.closest('.mp-simulated-navbar') ||
            el.closest('.mp-simulated-capsule')
          ) {
            continue;
          }
          const cs = window.getComputedStyle(el);
          if (cs.display === 'none' || cs.visibility === 'hidden') continue;
          const r = el.getBoundingClientRect();
          if (r.width <= 0 || r.height <= 0) continue;

          if (cs.position === 'fixed') {
            // Clamp fullscreen modal/drawer overlays to the real WeChat WebView viewport
            // (between native navigationBar and native TabBar) so sheets dock above TabBar
            // and masks never paint over host chrome.
            if (r.top <= 4 && r.height >= vh - 8) {
              if (navTopH > 0) {
                const rawTop = el.dataset.mpOrigTop ?? cs.top;
                const topPx = Number.parseFloat(rawTop);
                if (Number.isFinite(topPx)) {
                  if (el.dataset.mpOrigTop === undefined) el.dataset.mpOrigTop = String(topPx);
                  el.style.setProperty('top', `${topPx + navTopH}px`, 'important');
                }
              }
              if (hasTabBar) {
                const rawBottom = el.dataset.mpOrigBottom ?? cs.bottom;
                const bottomPx = Number.parseFloat(rawBottom);
                if (Number.isFinite(bottomPx)) {
                  if (el.dataset.mpOrigBottom === undefined) el.dataset.mpOrigBottom = String(bottomPx);
                  el.style.setProperty('bottom', `${bottomPx + tabBarH}px`, 'important');
                }
              }
              continue;
            }
            if (!hasTabBar) continue;
            if (r.top < vh * 0.45 && r.height < vh * 0.5) continue;
            const rawBottom = el.dataset.mpOrigBottom ?? cs.bottom;
            const bottomPx = Number.parseFloat(rawBottom);
            if (Number.isFinite(bottomPx) && r.bottom > vh - tabBarH - 2) {
              if (el.dataset.mpOrigBottom === undefined) {
                el.dataset.mpOrigBottom = String(bottomPx);
              }
              el.style.setProperty('bottom', `${bottomPx + tabBarH}px`, 'important');
            }
          } else if (
            hasTabBar &&
            cs.overflowY === 'hidden' &&
            r.top >= 0 &&
            r.top <= 120 + navTopH &&
            r.bottom > vh - tabBarH + 2 &&
            r.height >= vh - 120 - navTopH
          ) {
            const clampedH = Math.max(100, vh - tabBarH - Math.round(r.top));
            el.style.setProperty('height', `${clampedH}px`, 'important');
          }
        }
      },
      { hasTabBar: Boolean(hasNativeTabBar), tabBarH: tabBarHeight, navTopH: topInset }
    )
    .catch(() => {});
}

export async function dockTabBarForFullPageShot(browserPage) {
  if (!browserPage) return false;
  return browserPage
    .evaluate(() => {
      const vh = window.innerHeight || 0;
      const docH = Math.max(
        document.documentElement?.scrollHeight || 0,
        document.body?.scrollHeight || 0
      );
      if (docH <= vh + 4) return false;

      const isSimulatedChrome = (el) =>
        Boolean(
          el.closest('.mp-simulated-tabbar') ||
            el.closest('.mp-simulated-keyboard') ||
            el.closest('.mp-simulated-navbar') ||
            el.closest('.mp-simulated-capsule')
        );

      const findContainingBlock = (el) => {
        let p = el.parentElement;
        while (p && p !== document.body && p !== document.documentElement) {
          const pcs = window.getComputedStyle(p);
          if (
            pcs.position !== 'static' ||
            (pcs.transform && pcs.transform !== 'none') ||
            (pcs.filter && pcs.filter !== 'none') ||
            (pcs.perspective && pcs.perspective !== 'none') ||
            (pcs.backdropFilter && pcs.backdropFilter !== 'none') ||
            (pcs.contain && /layout|paint|strict|content/.test(pcs.contain))
          ) {
            return { el: p, cs: pcs };
          }
          p = p.parentElement;
        }
        return null;
      };

      const allEls = Array.from(document.querySelectorAll('body *'));
      let hasActiveFullscreenOverlay = false;
      const candidateBars = [];

      for (const el of allEls) {
        if (isSimulatedChrome(el)) continue;
        const cs = window.getComputedStyle(el);
        if (cs.position !== 'fixed' || cs.display === 'none' || cs.visibility === 'hidden') continue;
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        if (r.top <= 4 && r.height >= vh - 8) {
          hasActiveFullscreenOverlay = true;
          continue;
        }
        if (r.top < vh * 0.45 || r.height >= vh * 0.5) continue;
        const rawBottom = el.dataset.mpOrigBottom ?? cs.bottom;
        const origBottomOffset = Math.max(0, Number.parseFloat(rawBottom) || 0);
        candidateBars.push({ el, rect: r, origBottomOffset });
      }

      // Skip nested fixed descendants & skip docking page bars when an open fullscreen modal/drawer mask exists
      const candidateSet = new Set(candidateBars.map((b) => b.el));
      const fixedBottomBars = hasActiveFullscreenOverlay
        ? []
        : candidateBars.filter((bar) => {
            let p = bar.el.parentElement;
            while (p && p !== document.body) {
              if (candidateSet.has(p)) return false;
              p = p.parentElement;
            }
            return true;
          });

      // Snapshot containing-block coordinates BEFORE mutating any element's position
      const snapshots = fixedBottomBars.map((bar) => {
        const cb = findContainingBlock(bar.el);
        let cbPadTop = 0;
        let cbPadLeft = 0;
        if (cb) {
          const cbr = cb.el.getBoundingClientRect();
          cbPadTop = cbr.top + window.scrollY + (Number.parseFloat(cb.cs.borderTopWidth) || 0);
          cbPadLeft = cbr.left + window.scrollX + (Number.parseFloat(cb.cs.borderLeftWidth) || 0);
        }
        return {
          el: bar.el,
          height: bar.rect.height,
          width: bar.rect.width,
          left: bar.rect.left + window.scrollX,
          origBottomOffset: bar.origBottomOffset,
          cbPadTop,
          cbPadLeft
        };
      });

      let dockedAny = false;
      const tb = document.querySelector('.mp-simulated-tabbar');
      if (tb) {
        if (tb.dataset.mpPrevCssText === undefined) {
          tb.dataset.mpPrevCssText = tb.getAttribute('style') || '';
        }
        tb.dataset.mpShotDocked = '1';
        tb.style.position = 'relative';
        tb.style.bottom = 'auto';
        tb.style.left = 'auto';
        tb.style.right = 'auto';
        tb.style.width = '100%';
        dockedAny = true;
      }

      const contentBottom = tb
        ? tb.getBoundingClientRect().top + window.scrollY
        : Math.max(document.documentElement?.scrollHeight || 0, document.body?.scrollHeight || 0);

      for (const snap of snapshots) {
        const { el, height, width, left, origBottomOffset, cbPadTop, cbPadLeft } = snap;
        const targetDocTop = Math.max(0, contentBottom - height - origBottomOffset);
        if (el.dataset.mpPrevCssText === undefined) {
          el.dataset.mpPrevCssText = el.getAttribute('style') || '';
        }
        el.dataset.mpShotDocked = '1';
        el.style.setProperty('position', 'absolute', 'important');
        el.style.setProperty('top', `${Math.round(targetDocTop - cbPadTop)}px`, 'important');
        el.style.setProperty('left', `${Math.round(left - cbPadLeft)}px`, 'important');
        el.style.setProperty('width', `${Math.round(width)}px`, 'important');
        el.style.setProperty('right', 'auto', 'important');
        el.style.setProperty('bottom', 'auto', 'important');
        dockedAny = true;
      }

      return dockedAny;
    })
    .catch(() => false);
}

export async function restoreTabBarAfterFullPageShot(browserPage) {
  if (!browserPage) return;
  await browserPage
    .evaluate(() => {
      const restore = (el) => {
        if (!el || el.dataset.mpPrevCssText === undefined) return;
        if (el.dataset.mpPrevCssText) {
          el.setAttribute('style', el.dataset.mpPrevCssText);
        } else {
          el.removeAttribute('style');
        }
        delete el.dataset.mpPrevCssText;
        delete el.dataset.mpShotDocked;
      };
      for (const el of document.querySelectorAll('[data-mp-shot-docked="1"]')) {
        restore(el);
      }
      restore(document.querySelector('.mp-simulated-tabbar'));
    })
    .catch(() => {});
}

/**
 * Simulates a mobile soft keyboard overlay at the bottom of the Chromium viewport so
 * hit-testing (`elementFromPoint`) detects bottom CTAs/inputs obscured when the keyboard opens.
 */
export async function applySimulatedKeyboardOverlay(browserPage, heightPx = 0) {
  if (!browserPage) return;
  const h = Math.max(0, Math.round(Number(heightPx) || 0));
  await browserPage
    .evaluate((kbH) => {
      const existing = document.querySelector('.mp-simulated-keyboard');
      if (kbH <= 0) {
        if (existing) existing.remove();
        document.body?.setAttribute('data-mp-keyboard-height', '0');
        return;
      }
      const el = existing || document.createElement('div');
      el.className = 'mp-simulated-keyboard';
      el.setAttribute('data-mp-keyboard-height', String(kbH));
      el.textContent = `软键盘模拟区（${kbH}px）`;
      el.style.cssText = [
        'position: fixed',
        'left: 0',
        'right: 0',
        'bottom: 0',
        `height: ${kbH}px`,
        'z-index: 99998',
        'pointer-events: auto',
        'display: flex',
        'align-items: center',
        'justify-content: center',
        'background: linear-gradient(180deg, #d8dce3 0%, #c9ced8 100%)',
        'border-top: 1px solid #aeb5c2',
        'color: #475569',
        'font-size: 13px',
        'font-weight: 600',
        'box-sizing: border-box',
        'user-select: none'
      ].join('; ');
      if (!existing && document.body) {
        document.body.appendChild(el);
      }
      document.body?.setAttribute('data-mp-keyboard-height', String(kbH));
    }, h)
    .catch(() => {});
}
