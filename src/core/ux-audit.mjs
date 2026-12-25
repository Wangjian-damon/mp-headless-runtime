/**
 * Clean-room Mini-Program UX Automated Audit Engine & setData / State Diff Profiler.
 *
 * Audits real rendered Chromium DOM + computed styles + Mini-Program runtime telemetry:
 *  - Touch target size (Apple HIG / WeChat mobile UX)
 *  - WCAG 2.1 text contrast ratio & tiny font readability (catches dark-mode regressions!)
 *  - Safe-area / fixed-bar occlusion of bottom interactive controls
 *  - Broken images & severe aspect-ratio distortion
 *  - Horizontal overflow with exact bounding rects
 *  - Interactive accessible names (a11y)
 *  - Mini-Program `setData` payload size & burst frequency profiling
 *  - Interaction responsiveness latency (INP-like) & dead-tap advisory
 */

import { detectRedundantSetData, detectNetworkAnomalies } from './observability.mjs';

export function computeStateDiff(prevObj, nextObj, maxEntries = 24) {
  const prev = prevObj && typeof prevObj === 'object' ? prevObj : {};
  const next = nextObj && typeof nextObj === 'object' ? nextObj : {};
  const keys = new Set([...Object.keys(prev), ...Object.keys(next)]);
  const changes = [];
  for (const k of keys) {
    if (k === '__webviewId__') continue;
    const a = prev[k];
    const b = next[k];
    let sa;
    let sb;
    try {
      sa = JSON.stringify(a);
    } catch {
      sa = String(a);
    }
    try {
      sb = JSON.stringify(b);
    } catch {
      sb = String(b);
    }
    if (sa === sb) continue;
    if (!(k in prev)) {
      changes.push({ key: k, kind: 'added', after: b });
    } else if (!(k in next)) {
      changes.push({ key: k, kind: 'removed', before: a });
    } else {
      changes.push({ key: k, kind: 'changed', before: a, after: b });
    }
    if (changes.length >= maxEntries) break;
  }
  return changes;
}

/**
 * Evaluates DOM & CSS UX rules directly inside Playwright Chromium's rendered page.
 * Returns structured issues with exact viewport `rect: { x, y, width, height }`
 * for Report 2.0 Visual Issue Overlays.
 */
export async function auditBrowserDomUx(browserPage, options = {}) {
  const minTapTargetPx = options.minTapTargetPx ?? 36;
  const severeTapTargetPx = options.severeTapTargetPx ?? 24;
  const minContrastNormal = options.minContrast ?? 4.5;
  const minContrastLarge = options.minContrastLarge ?? 3.0;
  const minFontSizePx = options.minFontSizePx ?? 11;
  const safeAreaBottom = options.safeAreaBottom ?? 0;
  const configuredViewportWidth =
    typeof options.viewportWidth === 'number' && options.viewportWidth > 0 ? options.viewportWidth : 0;
  const ignoreRulesList = [...normalizeIgnoreRules(options.ignoreRules)];

  return browserPage.evaluate(
    ({ minTap, severeTap, minCR, minCRLarge, minFont, safeBottom, configuredVw, ignoreRules }) => {
      const ignoreRuleSet = new Set(Array.isArray(ignoreRules) ? ignoreRules : []);
      function parseRgba(str) {
        if (!str || str === 'transparent') return { r: 0, g: 0, b: 0, a: 0 };
        const m = /rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)(?:\s*,\s*([\d.]+))?\s*\)/i.exec(str);
        if (!m) return null;
        return {
          r: Number(m[1]),
          g: Number(m[2]),
          b: Number(m[3]),
          a: m[4] !== undefined ? Number(m[4]) : 1
        };
      }
      function blendOver(fg, bg) {
        const a = fg.a;
        return {
          r: fg.r * a + bg.r * (1 - a),
          g: fg.g * a + bg.g * (1 - a),
          b: fg.b * a + bg.b * (1 - a),
          a: 1
        };
      }
      function effectiveBg(el) {
        const layers = [];
        let cur = el;
        while (cur && cur.nodeType === 1) {
          const c = parseRgba(window.getComputedStyle(cur).backgroundColor);
          if (c && c.a > 0) {
            layers.push(c);
            if (c.a >= 0.99) break;
          }
          cur = cur.parentElement;
        }
        const isDark = document.documentElement.getAttribute('data-color-scheme') === 'dark';
        let base = isDark ? { r: 17, g: 17, b: 17, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
        for (let i = layers.length - 1; i >= 0; i--) {
          base = blendOver(layers[i], base);
        }
        return base;
      }
      function relLuminance(c) {
        const lin = [c.r, c.g, c.b].map((v) => {
          const s = v / 255;
          return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
        });
        return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
      }
      function contrastRatio(c1, c2) {
        const l1 = relLuminance(c1);
        const l2 = relLuminance(c2);
        const lighter = Math.max(l1, l2);
        const darker = Math.min(l1, l2);
        return (lighter + 0.05) / (darker + 0.05);
      }
      function describeEl(el) {
        const tag = el.tagName.toLowerCase();
        const id = el.id ? `#${el.id}` : '';
        const cls =
          typeof el.className === 'string' && el.className.trim()
            ? `.${el.className.trim().split(/\s+/).slice(0, 2).join('.')}`
            : '';
        return `${tag}${id}${cls}`;
      }
      function toRect(r) {
        return {
          x: Math.round(r.left * 10) / 10,
          y: Math.round(r.top * 10) / 10,
          width: Math.round(r.width * 10) / 10,
          height: Math.round(r.height * 10) / 10
        };
      }
      const hiddenAncestorCache = new WeakMap();
      function hasHiddenAncestor(el) {
        let cur = el.parentElement;
        const chain = [];
        let hidden = false;
        while (cur && cur !== document.documentElement) {
          if (hiddenAncestorCache.has(cur)) {
            hidden = hiddenAncestorCache.get(cur);
            break;
          }
          chain.push(cur);
          const pCs = window.getComputedStyle(cur);
          if (pCs.display === 'none' || Number(pCs.opacity) === 0) {
            hidden = true;
            break;
          }
          cur = cur.parentElement;
        }
        for (const node of chain) {
          hiddenAncestorCache.set(node, hidden);
        }
        return hidden;
      }
      function isHiddenByStyleOrAttr(el, cs) {
        if (el.closest('[hidden]:not([hidden="false"]):not([hidden="0"])')) return true;
        if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return true;
        if (hasHiddenAncestor(el)) return true;
        return false;
      }
      function isVisible(el, cs, r) {
        if (isHiddenByStyleOrAttr(el, cs) || cs.display === 'contents') return false;
        if (r.width <= 0 || r.height <= 0) return false;
        return true;
      }
      function isInsideFixedContainer(el) {
        let cur = el;
        while (cur && cur.nodeType === 1 && cur !== document.body && cur !== document.documentElement) {
          if (window.getComputedStyle(cur).position === 'fixed') return true;
          cur = cur.parentElement;
        }
        return false;
      }
      function isClippedByInViewportAncestor(el, viewportW) {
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
      function hasNonFlatBackground(el, rect) {
        let cur = el;
        let opaqueSurface = null;
        while (cur && cur.nodeType === 1) {
          const curCs = window.getComputedStyle(cur);
          if (curCs.backgroundImage && curCs.backgroundImage !== 'none') return true;
          const bdFilter = curCs.backdropFilter || curCs.webkitBackdropFilter;
          if (bdFilter && bdFilter !== 'none') return true;
          const bgCol = parseRgba(curCs.backgroundColor);
          if (bgCol && bgCol.a >= 0.99) {
            opaqueSurface = cur;
            break;
          }
          if (cur === document.body) break;
          cur = cur.parentElement;
        }
        const surfaceRoot = opaqueSurface || document.body;
        const rArea = Math.max(1, rect.width * rect.height);
        const mediaEls = surfaceRoot.querySelectorAll('img, canvas, svg, mp-video');
        for (const m of mediaEls) {
          if (m === el || m.contains(el) || el.contains(m)) continue;
          const mcs = window.getComputedStyle(m);
          if (mcs.display === 'none' || mcs.visibility === 'hidden' || Number(mcs.opacity) === 0) continue;
          const mr = m.getBoundingClientRect();
          if (mr.width <= 0 || mr.height <= 0) continue;
          const ix = Math.max(0, Math.min(rect.right, mr.right) - Math.max(rect.left, mr.left));
          const iy = Math.max(0, Math.min(rect.bottom, mr.bottom) - Math.max(rect.top, mr.top));
          if ((ix * iy) / rArea >= 0.5) return true;
        }
        return false;
      }

      const issues = [];
      const docClientW = document.documentElement?.clientWidth || 0;
      const vw =
        configuredVw > 0
          ? Math.min(window.innerWidth || configuredVw, configuredVw)
          : docClientW > 0
          ? Math.min(window.innerWidth || docClientW, docClientW)
          : window.innerWidth;
      const vh = window.innerHeight;
      const allEls = Array.from(document.querySelectorAll('body *')).filter(
        (el) =>
          !el.closest('.mp-simulated-tabbar') &&
          !el.closest('.mp-simulated-capsule') &&
          !el.closest('.mp-simulated-navbar') &&
          !el.closest('.mp-simulated-keyboard') &&
          !el.closest('.mp-map-stage') &&
          !el.closest('.mp-video-stage')
      );

      let checkedInteractive = 0;
      let checkedTextNodes = 0;
      let checkedImages = 0;

      const tabBarEl = document.querySelector('.mp-simulated-tabbar');
      const tabBarTop = tabBarEl ? tabBarEl.getBoundingClientRect().top : vh;
      const capsuleEl = document.querySelector('.mp-simulated-capsule');
      const capsuleRect = capsuleEl ? capsuleEl.getBoundingClientRect() : null;

      for (const el of allEls) {
        const cs = window.getComputedStyle(el);
        const r = el.getBoundingClientRect();
        const tag = el.tagName.toLowerCase();
        const sel = describeEl(el);
        // Catch 0x0 broken images (no explicit width/height) before the zero-rect visibility skip
        if (tag === 'img' && (r.width <= 0 || r.height <= 0) && !isHiddenByStyleOrAttr(el, cs)) {
          const src = el.getAttribute('src') || '';
          if (src && el.complete && el.naturalWidth === 0) {
            checkedImages += 1;
            issues.push({
              rule: 'broken-image',
              category: 'media',
              severity: 'error',
              selector: sel,
              text: src.slice(0, 48),
              rect: toRect(r),
              message: `图片「${sel}」加载失败（naturalWidth=0, src=${src.slice(0, 40)}）`,
              suggestion: '检查图片路径是否正确打包进产物或资源是否有效。',
              metrics: { src: src.slice(0, 80) }
            });
          }
          continue;
        }
        if (!isVisible(el, cs, r)) continue;
        const txt = (el.textContent || '').trim().slice(0, 32);

        // 1. Horizontal overflow
        if (r.right > vw + 2 && !el.closest('scroll-view[scroll-x]') && !isClippedByInViewportAncestor(el, vw)) {
          issues.push({
            rule: 'horizontal-overflow',
            category: 'layout',
            severity: 'error',
            selector: sel,
            text: txt,
            rect: toRect(r),
            message: `元素「${sel}」右边界 ${Math.round(r.right)}px 超出视口宽度 ${vw}px`,
            suggestion: '检查固定宽度/负外边距，或使用 width: 100% / box-sizing: border-box。',
            metrics: { right: Math.round(r.right), viewportWidth: vw, overflowPx: Math.round(r.right - vw) }
          });
        }

        // 2. Interactive tap targets + safe area + accessible name
        const isInteractive =
          tag === 'button' ||
          tag === 'navigator' ||
          tag === 'a' ||
          tag === 'input' ||
          tag === 'switch' ||
          el.hasAttribute('data-sim-tap') ||
          el.hasAttribute('bindtap') ||
          el.hasAttribute('bind:tap') ||
          el.hasAttribute('catchtap') ||
          el.hasAttribute('catch:tap') ||
          el.hasAttribute('data-mp-tap-handler');

        const clsStr = typeof el.className === 'string' ? el.className : '';
        const isDisabledEl =
          Boolean(el.disabled) ||
          el.getAttribute('aria-disabled') === 'true' ||
          /\b(?:is-disabled|disabled|van-button--disabled|t-is-disabled)\b/i.test(clsStr) ||
          Boolean(el.closest('[disabled],[aria-disabled="true"],.is-disabled,.van-button--disabled,.t-is-disabled'));
        const isPlaceholderEl =
          ((tag === 'input' || tag === 'textarea') && !String(el.value || '').trim()) ||
          el.hasAttribute('data-placeholder') ||
          /(?:^|[\s_-])placeholder(?:$|[\s_-])/i.test(clsStr);

        if (isInteractive && !isDisabledEl) {
          checkedInteractive += 1;
          if (r.width < minTap || r.height < minTap) {
            const isSevere = r.width < severeTap || r.height < severeTap;
            issues.push({
              rule: 'tap-target-size',
              category: 'touch',
              severity: isSevere ? 'error' : 'warning',
              selector: sel,
              text: txt,
              rect: toRect(r),
              message: `可点击元素「${txt || sel}」尺寸 ${Math.round(r.width)}×${Math.round(r.height)}px 小于推荐热区 ${minTap}×${minTap}px`,
              suggestion: `增大 padding 或 min-height/min-width 至至少 ${minTap}px，减少移动端误触。`,
              metrics: { width: Math.round(r.width), height: Math.round(r.height), minTapTargetPx: minTap }
            });
          }

          // Safe area / bottom tabBar occlusion check (for fixed or bottom-pinned controls, including children inside fixed bottom bars)
          const effectiveBottomLimit = Math.min(tabBarTop, vh - safeBottom);
          if (
            (cs.position === 'fixed' || isInsideFixedContainer(el)) &&
            r.bottom > effectiveBottomLimit + 2 &&
            r.top < vh
          ) {
            issues.push({
              rule: 'safe-area-overlap',
              category: 'layout',
              severity: 'warning',
              selector: sel,
              text: txt,
              rect: toRect(r),
              message: `底部悬浮控件「${txt || sel}」落入安全区/TabBar 区域（bottom=${Math.round(r.bottom)}px > 安全边界 ${Math.round(effectiveBottomLimit)}px）`,
              suggestion: '增加 padding-bottom: env(safe-area-inset-bottom) 避免被底部横条或 TabBar 遮挡。',
              metrics: { bottom: Math.round(r.bottom), safeLimit: Math.round(effectiveBottomLimit) }
            });
          }

          // Missing accessible name on <button>
          if (tag === 'button' && !txt && !el.getAttribute('aria-label') && !el.querySelector('img[alt]')) {
            issues.push({
              rule: 'missing-accessible-name',
              category: 'a11y',
              severity: 'warning',
              selector: sel,
              text: '',
              rect: toRect(r),
              message: `按钮「${sel}」缺少可见文案或 aria-label，不利于无障碍与定位`,
              suggestion: '为图标按钮补充 aria-label 属性。'
            });
          }
        }

        // 3. Text contrast & font size (only inspect leaf/direct-text elements to avoid duplicates)
        const directText = Array.from(el.childNodes)
          .filter((n) => n.nodeType === 3)
          .map((n) => n.textContent || '')
          .join('')
          .trim();

        if (directText.length > 0 && tag !== 'style' && tag !== 'script') {
          checkedTextNodes += 1;
          const fontSize = parseFloat(cs.fontSize) || 14;
          const fontWeight = parseInt(cs.fontWeight, 10) || 400;
          const isLargeText = fontSize >= 24 || (fontSize >= 18.66 && fontWeight >= 700);

          if (fontSize < minFont) {
            issues.push({
              rule: 'small-font',
              category: 'readability',
              severity: 'warning',
              selector: sel,
              text: directText.slice(0, 30),
              rect: toRect(r),
              message: `文字「${directText.slice(0, 20)}」字号 ${fontSize}px 小于最低可读字号 ${minFont}px`,
              suggestion: `将正文字号提升至至少 ${minFont}px 以上。`,
              metrics: { fontSize, minFontSizePx: minFont }
            });
          }

          const fgRaw = parseRgba(cs.color);
          // WCAG 2.1 SC 1.4.3 exempts incidental text (disabled controls & placeholder hints)
          // and avoids false positives when text sits directly on non-flat images / CSS gradients.
          if (fgRaw && fgRaw.a > 0 && !isDisabledEl && !isPlaceholderEl && !hasNonFlatBackground(el, r)) {
            const bg = effectiveBg(el);
            const fg = fgRaw.a < 1 ? blendOver(fgRaw, bg) : fgRaw;
            const cr = Math.round(contrastRatio(fg, bg) * 100) / 100;
            const required = isLargeText ? minCRLarge : minCR;
            if (cr < required) {
              issues.push({
                rule: 'color-contrast',
                category: 'readability',
                severity: cr < 2.2 ? 'error' : 'warning',
                selector: sel,
                text: directText.slice(0, 30),
                rect: toRect(r),
                message: `文字「${directText.slice(0, 20)}」对比度 ${cr}:1 低于 WCAG AA 标准 ${required}:1`,
                suggestion: '调高前景色与背景色明度差（尤其注意暗黑模式下的文字适配）。',
                metrics: { contrastRatio: cr, required, color: cs.color, background: `rgb(${Math.round(bg.r)},${Math.round(bg.g)},${Math.round(bg.b)})` }
              });
            }
          }
        }

        const cr =
          capsuleRect &&
          capsuleRect.width > 0 &&
          capsuleRect.height > 0 &&
          (isInteractive || (directText.length > 0 && r.top < capsuleRect.bottom + 4))
            ? capsuleRect
            : null;
        if (cr) {
          const ix = Math.max(0, Math.min(r.right, cr.right) - Math.max(r.left, cr.left));
          const iy = Math.max(0, Math.min(r.bottom, cr.bottom) - Math.max(r.top, cr.top));
          const overlapRatio =
            (ix * iy) / Math.max(1, Math.min(r.width * r.height, cr.width * cr.height));
          if (ix >= 6 && iy >= 6 && overlapRatio >= 0.25) {
            issues.push({
              rule: 'capsule-overlap',
              category: 'layout',
              severity: 'warning',
              selector: sel,
              text: directText.slice(0, 30) || txt,
              rect: toRect(r),
              message: `自定义导航栏场景下元素「${directText.slice(0, 20) || txt || sel}」与右上角微信胶囊重叠（${Math.round(ix)}×${Math.round(iy)}px）`,
              suggestion: '使用 wx.getMenuButtonBoundingClientRect() 对齐右上角胶囊区域并避让。',
              metrics: {
                overlapWidth: Math.round(ix),
                overlapHeight: Math.round(iy),
                capsuleRect: toRect(cr)
              }
            });
          }
        }

        // 4. Image health (broken or severely distorted)
        if (tag === 'img') {
          checkedImages += 1;
          const src = el.getAttribute('src') || '';
          if (src && el.complete && el.naturalWidth === 0) {
            issues.push({
              rule: 'broken-image',
              category: 'media',
              severity: 'error',
              selector: sel,
              text: src.slice(0, 48),
              rect: toRect(r),
              message: `图片「${sel}」加载失败（naturalWidth=0, src=${src.slice(0, 40)}）`,
              suggestion: '检查图片路径是否正确打包进产物或资源是否有效。',
              metrics: { src: src.slice(0, 80) }
            });
          } else if (el.naturalWidth > 0 && el.naturalHeight > 0 && r.width > 16 && r.height > 16 && cs.objectFit === 'fill') {
            const natRatio = el.naturalWidth / el.naturalHeight;
            const renRatio = r.width / r.height;
            const distortion = Math.max(natRatio / renRatio, renRatio / natRatio);
            if (distortion > 1.8) {
              issues.push({
                rule: 'image-distortion',
                category: 'media',
                severity: 'warning',
                selector: sel,
                text: src.slice(0, 40),
                rect: toRect(r),
                message: `图片「${sel}」宽高比拉伸变形 ${distortion.toFixed(2)}x（原图 ${el.naturalWidth}×${el.naturalHeight}，渲染 ${Math.round(r.width)}×${Math.round(r.height)}）`,
                suggestion: '为 <image> 设置 mode="aspectFill" 或 mode="aspectFit" 保持比例。',
                metrics: { distortion: Math.round(distortion * 100) / 100 }
              });
            }
          }
        }
      }

      // Filter ignoreRules BEFORE capping to 60, and prioritize errors ahead of warnings so severe bugs are never truncated
      const filteredIssues = issues.filter((iss) => !ignoreRuleSet.has(iss.rule));
      const prioritizedIssues = [
        ...filteredIssues.filter((i) => i.severity === 'error'),
        ...filteredIssues.filter((i) => i.severity !== 'error')
      ];

      return {
        viewport: { width: vw, height: vh },
        checked: {
          interactive: checkedInteractive,
          textNodes: checkedTextNodes,
          images: checkedImages
        },
        issues: prioritizedIssues.slice(0, 60)
      };
    },
    {
      minTap: minTapTargetPx,
      severeTap: severeTapTargetPx,
      minCR: minContrastNormal,
      minCRLarge: minContrastLarge,
      minFont: minFontSizePx,
      safeBottom: safeAreaBottom,
      configuredVw: configuredViewportWidth,
      ignoreRules: ignoreRulesList
    }
  );
}

const LEGACY_RULE_ALIASES = {
  'tap-target-too-small': 'tap-target-size',
  'tiny-font': 'small-font'
};

export function normalizeIgnoreRules(ignoreRules) {
  const out = new Set();
  for (const raw of Array.isArray(ignoreRules) ? ignoreRules : []) {
    if (!raw) continue;
    const key = String(raw).trim();
    out.add(key);
    if (LEGACY_RULE_ALIASES[key]) {
      out.add(LEGACY_RULE_ALIASES[key]);
    }
  }
  return out;
}

/**
 * Evaluates Mini-Program runtime performance & UX telemetry (`setData` payload size,
 * burst frequency, slow tap latencies, dead taps) and merges them with Chromium DOM UX issues
 * into a unified 0-100 UX Scorecard.
 */
export function buildUxScorecard({
  domAudit = null,
  setDataLog = [],
  interactionMetrics = [],
  requestLogs = [],
  routeWxmlBindings = null,
  options = {}
} = {}) {
  const ignoreSet = normalizeIgnoreRules(options.ignoreRules);
  const maxSetDataBytes = options.maxSetDataBytes ?? 256 * 1024; // WeChat 256KB single setData warning threshold
  const maxBurstCalls = options.maxSetDataBurst ?? 12;
  const slowInteractionMs = options.slowInteractionMs ?? 500;

  const issues = [];
  if (domAudit && Array.isArray(domAudit.issues)) {
    for (const iss of domAudit.issues) {
      if (!ignoreSet.has(iss.rule)) issues.push(iss);
    }
  }

  // Analyze setData telemetry
  let totalSetDataCalls = setDataLog.length;
  let maxPayloadBytes = 0;
  let totalPayloadBytes = 0;
  let oversizedCalls = 0;
  for (const entry of setDataLog) {
    const bytes = Number(entry.bytes) || 0;
    totalPayloadBytes += bytes;
    if (bytes > maxPayloadBytes) maxPayloadBytes = bytes;
    if (bytes > maxSetDataBytes) {
      oversizedCalls += 1;
      if (!ignoreSet.has('setdata-payload-large')) {
        issues.push({
          rule: 'setdata-payload-large',
          category: 'performance',
          severity: bytes > maxSetDataBytes * 2 ? 'error' : 'warning',
          selector: entry.route || 'page',
          text: (entry.keys || []).slice(0, 4).join(', '),
          rect: null,
          message: `单次 setData 传输 ${Math.round(bytes / 1024)}KB 超过阈值 ${Math.round(maxSetDataBytes / 1024)}KB（keys: ${(entry.keys || []).slice(0, 5).join(', ')}）`,
          suggestion: '仅传递变更字段（路径更新或分页拆分），避免整页大列表重复 setData 造成逻辑层通信卡顿。',
          metrics: { bytes, thresholdBytes: maxSetDataBytes, keys: (entry.keys || []).slice(0, 8) }
        });
      }
    }
  }

  // Detect high-frequency setData bursts within 100ms sliding window
  let maxBurst = 0;
  for (let i = 0; i < setDataLog.length; i++) {
    let count = 1;
    for (let j = i + 1; j < setDataLog.length && setDataLog[j].at - setDataLog[i].at <= 100; j++) {
      count += 1;
    }
    if (count > maxBurst) maxBurst = count;
  }
  if (maxBurst >= maxBurstCalls && !ignoreSet.has('setdata-high-frequency')) {
    issues.push({
      rule: 'setdata-high-frequency',
      category: 'performance',
      severity: 'warning',
      selector: 'page',
      text: `${maxBurst} calls / 100ms`,
      rect: null,
      message: `100ms 内连续触发 ${maxBurst} 次 setData（阈值 ${maxBurstCalls} 次），存在频繁重绘卡顿风险`,
      suggestion: '合并同帧多次 setData 调用或使用防抖/节流批量更新。',
      metrics: { maxBurst, threshold: maxBurstCalls }
    });
  }

  // Analyze interaction responsiveness (INP-like) & dead-tap advisory
  let maxTapLatencyMs = 0;
  let deadTapCount = 0;
  for (const m of interactionMetrics) {
    const dur = Number(m.durationMs) || 0;
    if (dur > maxTapLatencyMs) maxTapLatencyMs = dur;
    if (dur > slowInteractionMs && !ignoreSet.has('slow-interaction')) {
      issues.push({
        rule: 'slow-interaction',
        category: 'performance',
        severity: 'warning',
        selector: m.target || 'tap',
        text: `${dur}ms`,
        rect: m.rect || null,
        message: `交互「${m.target || m.op}」响应耗时 ${dur}ms 超过流畅阈值 ${slowInteractionMs}ms`,
        suggestion: '优化点击事件处理函数或减少同步大对象 setData，提升跟手度。',
        metrics: { durationMs: dur, thresholdMs: slowInteractionMs }
      });
    }
    if (m.deadTap && !ignoreSet.has('dead-tap')) {
      deadTapCount += 1;
      issues.push({
        rule: 'dead-tap',
        category: 'touch',
        severity: 'warning',
        selector: m.target || 'tap',
        text: m.target || '',
        rect: m.rect || null,
        message: `点击「${m.target}」后未观测到路由跳转、数据变更、弹窗/Toast 或接口请求，疑似无效点击`,
        suggestion: '确认按钮事件绑定是否生效或是否应提供明确的点击反馈（Toast/禁用态）。'
      });
    }
  }

  // WeChat MiniTest signature performance audits (v0.19.0)
  let redundantSetDataCount = 0;
  if (!ignoreSet.has('redundant-setdata') && routeWxmlBindings) {
    const redundantIssues = detectRedundantSetData({ setDataLog, routeWxmlBindings, options });
    redundantSetDataCount = redundantIssues.length;
    issues.push(...redundantIssues);
  }
  let duplicateRequestCount = 0;
  let serialWaterfallCount = 0;
  if (Array.isArray(requestLogs) && requestLogs.length > 0) {
    const netIssues = detectNetworkAnomalies(requestLogs, options);
    for (const ni of netIssues) {
      if (ignoreSet.has(ni.rule)) continue;
      if (ni.rule === 'duplicate-network-request') duplicateRequestCount += 1;
      if (ni.rule === 'serial-request-waterfall') serialWaterfallCount += 1;
      issues.push(ni);
    }
  }

  const errorCount = issues.filter((i) => i.severity === 'error').length;
  const warningCount = issues.filter((i) => i.severity === 'warning').length;
  // Per-rule capped deduction (Lighthouse-style): prevents one repeated CSS pattern on a huge
  // 200-field enterprise form from collapsing the entire 0-100 score to 0 while still penalizing
  // multi-category UX failures sharply.
  const ruleCounts = new Map();
  for (const iss of issues) {
    const key = iss.rule || 'unknown';
    const cur = ruleCounts.get(key) || { errors: 0, warnings: 0 };
    if (iss.severity === 'error') cur.errors += 1;
    else cur.warnings += 1;
    ruleCounts.set(key, cur);
  }
  let penalty = 0;
  for (const counts of ruleCounts.values()) {
    const errPen = counts.errors > 0 ? Math.min(24, 12 + (counts.errors - 1) * 3) : 0;
    const warnPen = counts.warnings > 0 ? Math.min(10, 4 + (counts.warnings - 1) * 1.5) : 0;
    penalty += Math.min(26, errPen + warnPen);
  }
  const score = Math.max(0, Math.min(100, Math.round(100 - penalty)));

  const byCategory = {};
  for (const cat of ['touch', 'readability', 'layout', 'media', 'performance', 'a11y']) {
    const catIssues = issues.filter((i) => i.category === cat);
    byCategory[cat] = {
      errors: catIssues.filter((i) => i.severity === 'error').length,
      warnings: catIssues.filter((i) => i.severity === 'warning').length
    };
  }

  const minScore = options.minScore ?? 70;
  const maxErrors = options.maxErrors ?? 0;
  const maxWarnings = options.maxWarnings ?? Infinity;
  const pass = score >= minScore && errorCount <= maxErrors && warningCount <= maxWarnings;

  return {
    pass,
    score,
    grade: score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : 'D',
    errorCount,
    warningCount,
    byCategory,
    thresholds: { minScore, maxErrors, maxWarnings: Number.isFinite(maxWarnings) ? maxWarnings : null },
    checked: domAudit?.checked || { interactive: 0, textNodes: 0, images: 0 },
    viewport: domAudit?.viewport || null,
    telemetry: {
      setDataCalls: totalSetDataCalls,
      setDataMaxBytes: maxPayloadBytes,
      setDataTotalBytes: totalPayloadBytes,
      setDataOversizedCalls: oversizedCalls,
      setDataMaxBurst100ms: maxBurst,
      maxTapLatencyMs: Math.round(maxTapLatencyMs * 10) / 10,
      deadTapCount,
      redundantSetDataCount,
      duplicateRequestCount,
      serialWaterfallCount
    },
    issues
  };
}
