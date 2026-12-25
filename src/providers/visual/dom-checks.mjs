/**
 * Browser-side visibility, visual diff mask resolution, and layout assertion
 * checks (overflow, overlap, text truncation, element bounds).
 */

import { comparePngInBrowser } from '../../core/png-diff.mjs';

export async function checkBrowserVisibility({ browserPage, syncToBrowser, markDirty }, step) {
          markDirty();
          await syncToBrowser();
          return browserPage.evaluate((st) => {
            function findAll(root, spec) {
              if (!root || !spec) return [];
              if (spec.selector) return [...root.querySelectorAll(spec.selector)];
              if (spec.id) {
                const list = [...root.querySelectorAll(`#${CSS.escape(spec.id)}`)];
                if (list.length) return list;
                const byId = document.getElementById(spec.id);
                return byId && (root === document || root.contains(byId)) ? [byId] : [];
              }
              if (spec.className) return [...root.querySelectorAll(`.${CSS.escape(spec.className)}`)];
              if (spec.dataKey) return [...root.querySelectorAll(`[data-key="${CSS.escape(spec.dataKey)}"]`)];
              if (spec.text) {
                return [...root.querySelectorAll('*')].filter(
                  (node) => node.children.length === 0 && (node.textContent || '').includes(spec.text)
                );
              }
              return [];
            }
            function pick(list, spec) {
              if (!list.length) return null;
              const raw = spec.nth ?? spec.index ?? 0;
              const idx = raw < 0 ? list.length + raw : raw;
              return list[idx] || null;
            }
            let scopeRoot = document;
            if (st.within && typeof st.within === 'object') {
              scopeRoot = pick(findAll(document, st.within), st.within);
              if (!scopeRoot) return { visible: false, found: false };
            }
            const el = pick(findAll(scopeRoot, st), st);
            if (!el) return { visible: false, found: false };
            const cs = window.getComputedStyle(el);
            let r = el.getBoundingClientRect();
            if ((cs.display === 'contents' || el.hasAttribute('data-sim-component')) && (r.width <= 0 || r.height <= 0)) {
              let minX = Infinity;
              let minY = Infinity;
              let maxX = -Infinity;
              let maxY = -Infinity;
              for (const ch of el.querySelectorAll('*')) {
                const ccs = window.getComputedStyle(ch);
                if (ccs.display === 'none' || ccs.display === 'contents' || ccs.visibility === 'hidden' || Number(ccs.opacity) === 0) continue;
                const cr = ch.getBoundingClientRect();
                if (cr.width <= 0 || cr.height <= 0) continue;
                minX = Math.min(minX, cr.left);
                minY = Math.min(minY, cr.top);
                maxX = Math.max(maxX, cr.right);
                maxY = Math.max(maxY, cr.bottom);
              }
              if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
                r = { left: minX, top: minY, right: maxX, bottom: maxY, width: maxX - minX, height: maxY - minY };
              } else if (cs.display === 'contents') {
                const rng = document.createRange();
                rng.selectNodeContents(el);
                const rr = rng.getBoundingClientRect();
                if (rr.width > 0 && rr.height > 0) {
                  r = rr;
                }
              }
            }
            const visible =
              cs.display !== 'none' &&
              cs.visibility !== 'hidden' &&
              Number(cs.opacity) > 0 &&
              r.width > 0 &&
              r.height > 0;
            return {
              found: true,
              visible,
              width: Math.round(r.width * 10) / 10,
              height: Math.round(r.height * 10) / 10,
              display: cs.display,
              opacity: cs.opacity
            };
          }, step);
}

export async function compareBrowserScreenshots(
  { browserPage, deviceScaleFactor, syncToBrowser, markDirty },
  baselinePath,
  currentPath,
  diffOutPath,
  opts = {}
) {
          let maskRects = Array.isArray(opts.maskRects) ? [...opts.maskRects] : [];
          if (Array.isArray(opts.mask) && opts.mask.length > 0) {
            markDirty();
            await syncToBrowser();
            const resolved = await browserPage.evaluate(
              ({ masks, dpr }) => {
                const rects = [];
                for (const item of masks) {
                  if (typeof item === 'string' && item.trim()) {
                    for (const el of document.querySelectorAll(item)) {
                      const r = el.getBoundingClientRect();
                      if (r.width > 0 && r.height > 0) {
                        rects.push({
                          x: (r.left + window.scrollX) * dpr,
                          y: (r.top + window.scrollY) * dpr,
                          width: r.width * dpr,
                          height: r.height * dpr
                        });
                      }
                    }
                  } else if (item && typeof item === 'object' && typeof item.width === 'number' && typeof item.height === 'number') {
                    rects.push({
                      x: (Number(item.x) || 0) * dpr,
                      y: (Number(item.y) || 0) * dpr,
                      width: item.width * dpr,
                      height: item.height * dpr
                    });
                  }
                }
                return rects;
              },
              { masks: opts.mask, dpr: deviceScaleFactor }
            );
            maskRects = [...maskRects, ...resolved];
          }
          return comparePngInBrowser(browserPage, baselinePath, currentPath, diffOutPath, {
            ...opts,
            maskRects
          });
}

export async function checkBrowserLayout({ browserPage, viewport, syncToBrowser, markDirty }, step) {
          markDirty();
          await syncToBrowser();
          if (step.check === 'noOverlap') {
            const tol = step.tolerancePx ?? 1;
            const metrics = await browserPage.evaluate(({ selector, tolPx }) => {
              const els = [...document.querySelectorAll(selector)].filter((el) => {
                const cs = window.getComputedStyle(el);
                const r = el.getBoundingClientRect();
                return cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0;
              });
              const overlaps = [];
              for (let i = 0; i < els.length; i++) {
                for (let j = i + 1; j < els.length; j++) {
                  const a = els[i];
                  const b = els[j];
                  if (a.contains(b) || b.contains(a)) continue;
                  const ra = a.getBoundingClientRect();
                  const rb = b.getBoundingClientRect();
                  const ox = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left);
                  const oy = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top);
                  if (ox > tolPx && oy > tolPx) {
                    const ix = Math.max(ra.left, rb.left);
                    const iy = Math.max(ra.top, rb.top);
                    overlaps.push({
                      first: { tag: a.tagName.toLowerCase(), className: a.className || '', text: (a.textContent || '').trim().slice(0, 24) },
                      second: { tag: b.tagName.toLowerCase(), className: b.className || '', text: (b.textContent || '').trim().slice(0, 24) },
                      overlapWidth: Math.round(ox * 10) / 10,
                      overlapHeight: Math.round(oy * 10) / 10,
                      rect: {
                        x: Math.round(ix * 10) / 10,
                        y: Math.round(iy * 10) / 10,
                        width: Math.round(ox * 10) / 10,
                        height: Math.round(oy * 10) / 10
                      }
                    });
                  }
                }
              }
              return { selector, checkedCount: els.length, overlapCount: overlaps.length, overlaps: overlaps.slice(0, 5) };
            }, { selector: step.selector || '*', tolPx: tol });
            return { pass: metrics.overlapCount === 0, metrics };
          }
          if (step.check === 'noTextTruncation') {
            const tol = step.tolerancePx ?? 2;
            const metrics = await browserPage.evaluate(({ selector, tolPx }) => {
              const els = [...document.querySelectorAll(selector)];
              const truncated = [];
              for (const el of els) {
                const cs = window.getComputedStyle(el);
                const r = el.getBoundingClientRect();
                if (r.width <= 0 || r.height <= 0) continue;
                const clipsX = cs.overflowX === 'hidden' || cs.overflow === 'hidden' || cs.textOverflow === 'ellipsis';
                const clipsY = cs.overflowY === 'hidden' || cs.overflow === 'hidden';
                const clippedW = clipsX && el.scrollWidth > el.clientWidth + tolPx;
                const clippedH = clipsY && el.scrollHeight > el.clientHeight + tolPx;
                if (clippedW || clippedH) {
                  truncated.push({
                    tag: el.tagName.toLowerCase(),
                    className: el.className || '',
                    text: (el.textContent || '').trim().slice(0, 30),
                    clientWidth: el.clientWidth,
                    scrollWidth: el.scrollWidth,
                    clientHeight: el.clientHeight,
                    scrollHeight: el.scrollHeight,
                    rect: {
                      x: Math.round(r.left * 10) / 10,
                      y: Math.round(r.top * 10) / 10,
                      width: Math.round(r.width * 10) / 10,
                      height: Math.round(r.height * 10) / 10
                    }
                  });
                }
              }
              return { selector, checkedCount: els.length, truncatedCount: truncated.length, truncated: truncated.slice(0, 5) };
            }, { selector: step.selector || 'text, view, button', tolPx: tol });
            return { pass: metrics.truncatedCount === 0, metrics };
          }
          if (step.check === 'noHorizontalOverflow') {
            const metrics = await browserPage.evaluate((configuredW) => {
              const docEl = document.documentElement;
              const body = document.body;
              const viewportW = Math.min(window.innerWidth || configuredW, configuredW);
              const maxScrollW = Math.max(docEl.scrollWidth, body.scrollWidth);
              function isClippedByInViewportAncestor(el) {
                let cur = el.parentElement;
                while (cur && cur !== document.documentElement) {
                  const pCs = window.getComputedStyle(cur);
                  const ox = pCs.overflowX;
                  const ov = pCs.overflow;
                  if (
                    ox === 'hidden' || ox === 'clip' || ox === 'auto' || ox === 'scroll' ||
                    ov === 'hidden' || ov === 'clip' || ov === 'auto' || ov === 'scroll'
                  ) {
                    const pr = cur.getBoundingClientRect();
                    if (pr.right <= viewportW + 2) return true;
                  }
                  cur = cur.parentElement;
                }
                return false;
              }
              const overflowing = [];
              for (const el of document.querySelectorAll('body *')) {
                if (
                  el.closest('.mp-simulated-tabbar') ||
                  el.closest('.mp-simulated-capsule') ||
                  el.closest('.mp-simulated-navbar') ||
                  el.closest('.mp-simulated-keyboard') ||
                  el.closest('[hidden]:not([hidden="false"]):not([hidden="0"])')
                ) {
                  continue;
                }
                const cs = window.getComputedStyle(el);
                if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) continue;
                const r = el.getBoundingClientRect();
                if (r.width > 0 && r.right > viewportW + 1) {
                  const scrollXAncestor = el.closest('scroll-view[scroll-x]');
                  if (scrollXAncestor && scrollXAncestor !== el) {
                    const sr = scrollXAncestor.getBoundingClientRect();
                    if (sr.right <= viewportW + 2) continue;
                  }
                  if (isClippedByInViewportAncestor(el)) continue;
                  overflowing.push({
                    tag: el.tagName.toLowerCase(),
                    className: el.className || '',
                    right: Math.round(r.right * 10) / 10,
                    viewportW,
                    rect: {
                      x: Math.round(r.left * 10) / 10,
                      y: Math.round(r.top * 10) / 10,
                      width: Math.round(r.width * 10) / 10,
                      height: Math.round(r.height * 10) / 10
                    }
                  });
                }
              }
              return { viewportW, maxScrollW, overflowPx: Math.max(0, maxScrollW - viewportW), overflowing: overflowing.slice(0, 5) };
            }, viewport.width);
            return {
              pass: metrics.overflowPx <= (step.tolerancePx ?? 1) && metrics.overflowing.length === 0,
              metrics
            };
          }
          if (step.check === 'elementBounds') {
            const metrics = await browserPage.evaluate((selector) => {
              const el = document.querySelector(selector);
              if (!el) return null;
              const r = el.getBoundingClientRect();
              const cs = window.getComputedStyle(el);
              return {
                width: Math.round(r.width * 10) / 10,
                height: Math.round(r.height * 10) / 10,
                left: Math.round(r.left * 10) / 10,
                right: Math.round(r.right * 10) / 10,
                top: Math.round(r.top * 10) / 10,
                bottom: Math.round(r.bottom * 10) / 10,
                fontSize: cs.fontSize,
                display: cs.display
              };
            }, step.selector);
            if (!metrics) {
              return { pass: false, metrics: { error: `selector not found: ${step.selector}` } };
            }
            let pass = metrics.width > 0 && metrics.height > 0;
            if (typeof step.minWidth === 'number' && metrics.width < step.minWidth) pass = false;
            if (typeof step.maxWidth === 'number' && metrics.width > step.maxWidth) pass = false;
            if (typeof step.minHeight === 'number' && metrics.height < step.minHeight) pass = false;
            if (step.withinViewport && (metrics.left < -1 || metrics.right > viewport.width + 1)) pass = false;
            return { pass, metrics };
          }
          throw new Error(`unsupported layoutCheck: ${step.check}`);
}
