/**
 * WeChat Native Chrome Projection Helpers (`src/providers/visual/wechat-chrome.mjs`).
 *
 * Projects authentic WeChat Mini Program host chrome (status bar, navigation bar,
 * floating capsule, and native TabBar with iOS safe-area inset) cleanly above page
 * WebView content so browser-visual screenshots match real WeChat geometry.
 */

import { parseJsonLenient } from '../../core/json-lenient.mjs';

export const WECHAT_HOST_CHROME_Z_INDEX = 90000;
export const WECHAT_CAPSULE_Z_INDEX = 90001;

export function resolvePageNavConfig(virtualFiles, appWindow, route, liveNavTitle = null) {
  const normRoute = String(route || '').replace(/^\/+/, '');
  let pageCfg = null;
  if (normRoute && virtualFiles) {
    const raw = virtualFiles.get(`${normRoute}.json`);
    if (typeof raw === 'string') {
      try {
        pageCfg = parseJsonLenient(raw);
      } catch {
        pageCfg = null;
      }
    }
  }
  const win = appWindow && typeof appWindow === 'object' ? appWindow : {};
  const pg = pageCfg && typeof pageCfg === 'object' ? pageCfg : {};
  const navigationStyle =
    pg.navigationStyle === 'custom' || (pg.navigationStyle === undefined && win.navigationStyle === 'custom')
      ? 'custom'
      : 'default';
  const textStyle = (pg.navigationBarTextStyle ?? win.navigationBarTextStyle) === 'white' ? 'white' : 'black';
  const bgColor = pg.navigationBarBackgroundColor || win.navigationBarBackgroundColor || '#ffffff';
  const title = liveNavTitle || pg.navigationBarTitleText || win.navigationBarTitleText || '';
  return {
    navigationStyle,
    title: String(title || ''),
    bgColor: String(bgColor),
    textStyle
  };
}

export function buildWeChatChromeOverlay({
  navConfig,
  menuRect,
  safeTop = 20,
  navBarHeight = 44,
  viewportWidth = 375,
  includeWeChatChrome = false
}) {
  const topInset = Math.max(0, Number(safeTop) || 0);
  const barHeight = Math.max(32, Number(navBarHeight) || 44);
  const defaultCapTop = topInset + Math.round((barHeight - 32) / 2);
  const cap = menuRect || {
    top: defaultCapTop,
    right: Math.max(87, viewportWidth - 7),
    left: Math.max(0, viewportWidth - 94),
    width: 87,
    height: 32,
    bottom: defaultCapTop + 32
  };
  const isWhiteText = navConfig?.textStyle === 'white';
  const capBg = isWhiteText ? 'rgba(0,0,0,0.22)' : 'rgba(255,255,255,0.72)';
  const capBorder = isWhiteText ? 'rgba(255,255,255,0.28)' : 'rgba(15,23,42,0.12)';
  const capInk = isWhiteText ? '#ffffff' : '#0f172a';
  const capsuleInner = `<svg width="${cap.width}" height="${cap.height}" viewBox="0 0 87 32" style="display:block;width:100%;height:100%;"><circle cx="22" cy="16" r="2.2" fill="${capInk}"/><circle cx="15" cy="16" r="1.5" fill="${capInk}"/><circle cx="29" cy="16" r="1.5" fill="${capInk}"/><line x1="43.5" y1="7" x2="43.5" y2="25" stroke="${capBorder}" stroke-width="1"/><circle cx="65" cy="16" r="7" fill="none" stroke="${capInk}" stroke-width="1.6"/><circle cx="65" cy="16" r="2.5" fill="${capInk}"/></svg>`;

  if (navConfig?.navigationStyle === 'custom') {
    return {
      chromeHtml: `<div class="mp-simulated-capsule" data-nav-style="custom" style="position:fixed;top:${cap.top}px;left:${cap.left}px;width:${cap.width}px;height:${cap.height}px;border-radius:999px;background:${capBg};border:1px solid ${capBorder};box-sizing:border-box;pointer-events:none;z-index:${WECHAT_CAPSULE_Z_INDEX};">${capsuleInner}</div>`,
      paddingCss: '',
      navTotalHeight: 0
    };
  }
  if (!includeWeChatChrome) {
    return { chromeHtml: '', paddingCss: '', navTotalHeight: 0 };
  }
  const navTotalHeight = topInset + barHeight;
  const safeTitle = String(navConfig?.title || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
  const titleColor = isWhiteText ? '#ffffff' : '#0f172a';
  const bg = String(navConfig?.bgColor || '#ffffff').replace(/"/g, '&quot;');
  const borderCol = isWhiteText ? 'rgba(255,255,255,0.08)' : 'rgba(15,23,42,0.08)';
  const chromeHtml = `<div class="mp-simulated-navbar" style="position:fixed;top:0;left:0;right:0;height:${navTotalHeight}px;background:${bg};color:${titleColor};border-bottom:1px solid ${borderCol};box-sizing:border-box;pointer-events:none;z-index:${WECHAT_HOST_CHROME_Z_INDEX};display:flex;align-items:center;justify-content:center;padding-top:${topInset}px;font-size:16px;font-weight:500;line-height:${barHeight}px;"><span class="mp-navbar-title" style="max-width:52%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${safeTitle}</span><div class="mp-simulated-capsule" style="position:fixed;top:${cap.top}px;left:${cap.left}px;width:${cap.width}px;height:${cap.height}px;border-radius:999px;background:${capBg};border:1px solid ${capBorder};box-sizing:border-box;pointer-events:none;z-index:${WECHAT_CAPSULE_Z_INDEX};">${capsuleInner}</div></div>`;
  return {
    chromeHtml,
    paddingCss: `page:not([data-sim-component]) { padding-top: ${navTotalHeight}px; }\n`,
    navTotalHeight
  };
}

export function buildSimulatedTabBarHtml({ appTabBar, route, tabSnap, safeBottom = 0, colorScheme = 'light' }) {
  if (!appTabBar || appTabBar.custom || !Array.isArray(appTabBar.list) || appTabBar.list.length === 0) {
    return { tabBarHtml: '', tabBarTotalHeight: 0 };
  }
  const normRoute = String(route || '').replace(/^\//, '');
  const isTabPage = appTabBar.list.some((item) => String(item.pagePath || '').replace(/^\//, '') === normRoute);
  const visible = tabSnap ? tabSnap.visible !== false : true;
  if (!isTabPage || !visible) {
    return { tabBarHtml: '', tabBarTotalHeight: 0 };
  }
  const bottomInset = Math.max(0, Number(safeBottom) || 0);
  const barContentHeight = bottomInset > 0 ? 48 : 50;
  const tabBarTotalHeight = barContentHeight + bottomInset;
  const bg = appTabBar.backgroundColor || '#ffffff';
  const color = appTabBar.color || '#666666';
  const selectedColor = appTabBar.selectedColor || '#07c160';
  const itemsHtml = appTabBar.list
    .map((item, idx) => {
      const active = String(item.pagePath || '').replace(/^\//, '') === normRoute;
      const badge = tabSnap?.items?.[idx]?.badgeText;
      const redDot = tabSnap?.items?.[idx]?.redDot;
      return `<div class="mp-tabbar-item" data-tab-route="/${String(item.pagePath || '').replace(/^\//, '')}" style="flex:1;height:${barContentHeight}px;display:flex;flex-direction:column;align-items:center;justify-content:center;position:relative;color:${active ? selectedColor : color};font-weight:${active ? 600 : 400};font-size:11px;padding:6px 0;box-sizing:border-box;">
                <span>${String(item.text || `Tab ${idx + 1}`).replace(/</g, '&lt;')}</span>
                ${badge ? `<span style="position:absolute;top:2px;right:18%;background:#fa5151;color:#fff;font-size:10px;padding:0 5px;border-radius:999px;">${String(badge).replace(/</g, '&lt;')}</span>` : redDot ? `<span style="position:absolute;top:4px;right:24%;width:8px;height:8px;border-radius:50%;background:#fa5151;"></span>` : ''}
              </div>`;
    })
    .join('');
  const homeIndicatorColor = colorScheme === 'dark' ? 'rgba(255,255,255,0.85)' : 'rgba(0,0,0,0.85)';
  const homeIndicatorHtml =
    bottomInset >= 20
      ? `<div class="mp-home-indicator" style="position:absolute;left:50%;bottom:8px;transform:translateX(-50%);width:134px;height:5px;border-radius:999px;background:${homeIndicatorColor};pointer-events:none;"></div>`
      : '';
  const tabBarHtml = `<div class="mp-simulated-tabbar" data-custom-tabbar="${appTabBar.custom ? 'true' : 'false'}" style="position:fixed;left:0;right:0;bottom:0;height:${tabBarTotalHeight}px;padding-bottom:${bottomInset}px;box-sizing:border-box;background:${bg};border-top:1px solid rgba(15,23,42,0.08);display:flex;align-items:flex-start;z-index:${WECHAT_HOST_CHROME_Z_INDEX};">${itemsHtml}${homeIndicatorHtml}</div>`;
  return { tabBarHtml, tabBarTotalHeight };
}
