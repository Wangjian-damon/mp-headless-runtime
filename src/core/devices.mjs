import { devices as playwrightDevices } from 'playwright-core';

/**
 * Clean-room WeChat Mini Program device presets built directly on top of
 * `playwright-core`'s built-in `devices` descriptors (no wheel reinvention),
 * enriched with WeChat `systemInfo` (windowWidth, safeArea, theme, fontSizeSetting)
 * and safe-area / dark-mode / care-mode CSS emulation metadata.
 */
export const WECHAT_DEVICE_PRESETS = {
  'iphone-15-pro': {
    id: 'iphone-15-pro',
    label: 'iPhone 15 Pro',
    playwrightBase: 'iPhone 15 Pro',
    viewport: { width: 393, height: 852 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    colorScheme: 'light',
    fontSizeSetting: 16,
    safeArea: { top: 59, bottom: 34, left: 0, right: 393 },
    statusBarHeight: 59,
    platform: 'ios',
    brand: 'iPhone',
    model: 'iPhone 15 Pro',
    system: 'iOS 17.5'
  },
  'iphone-se': {
    id: 'iphone-se',
    label: 'iPhone SE (375×667)',
    viewport: { width: 375, height: 667 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme: 'light',
    fontSizeSetting: 16,
    safeArea: { top: 20, bottom: 0, left: 0, right: 375 },
    statusBarHeight: 20,
    platform: 'ios',
    brand: 'iPhone',
    model: 'iPhone SE (3rd generation)',
    system: 'iOS 17.0'
  },
  'iphone-se-compact': {
    id: 'iphone-se-compact',
    label: 'iPhone SE Compact (320×568)',
    playwrightBase: 'iPhone SE',
    viewport: { width: 320, height: 568 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme: 'light',
    fontSizeSetting: 16,
    safeArea: { top: 20, bottom: 0, left: 0, right: 320 },
    statusBarHeight: 20,
    platform: 'ios',
    brand: 'iPhone',
    model: 'iPhone SE (1st generation)',
    system: 'iOS 15.0'
  },
  'android-360': {
    id: 'android-360',
    label: 'Android 360px (360×800)',
    viewport: { width: 360, height: 800 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    colorScheme: 'light',
    fontSizeSetting: 16,
    safeArea: { top: 28, bottom: 0, left: 0, right: 360 },
    statusBarHeight: 28,
    platform: 'android',
    brand: 'Xiaomi',
    model: 'Android 360',
    system: 'Android 14'
  },
  'pixel-7': {
    id: 'pixel-7',
    label: 'Pixel 7 (412×915)',
    playwrightBase: 'Pixel 7',
    viewport: { width: 412, height: 915 },
    deviceScaleFactor: 2.625,
    isMobile: true,
    hasTouch: true,
    colorScheme: 'light',
    fontSizeSetting: 16,
    safeArea: { top: 32, bottom: 16, left: 0, right: 412 },
    statusBarHeight: 32,
    platform: 'android',
    brand: 'Google',
    model: 'Pixel 7',
    system: 'Android 14'
  },
  'ipad-mini': {
    id: 'ipad-mini',
    label: 'iPad Mini (768×1024)',
    playwrightBase: 'iPad Mini',
    viewport: { width: 768, height: 1024 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    colorScheme: 'light',
    fontSizeSetting: 16,
    safeArea: { top: 24, bottom: 20, left: 0, right: 768 },
    statusBarHeight: 24,
    platform: 'ios',
    brand: 'iPad',
    model: 'iPad Mini',
    system: 'iPadOS 17.0'
  },
  'wechat-dark': {
    id: 'wechat-dark',
    label: 'WeChat Dark Mode (393×852)',
    playwrightBase: 'iPhone 15 Pro',
    viewport: { width: 393, height: 852 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    colorScheme: 'dark',
    fontSizeSetting: 16,
    safeArea: { top: 59, bottom: 34, left: 0, right: 393 },
    statusBarHeight: 59,
    platform: 'ios',
    brand: 'iPhone',
    model: 'iPhone 15 Pro',
    system: 'iOS 17.5'
  },
  'wechat-large-font': {
    id: 'wechat-large-font',
    label: 'WeChat Care Large Font (393×852 · 22px)',
    playwrightBase: 'iPhone 15 Pro',
    viewport: { width: 393, height: 852 },
    deviceScaleFactor: 3,
    isMobile: true,
    hasTouch: true,
    colorScheme: 'light',
    fontSizeSetting: 22,
    fontScale: 1.375,
    safeArea: { top: 59, bottom: 34, left: 0, right: 393 },
    statusBarHeight: 59,
    platform: 'ios',
    brand: 'iPhone',
    model: 'iPhone 15 Pro',
    system: 'iOS 17.5'
  }
};

export function listDevicePresets() {
  return Object.keys(WECHAT_DEVICE_PRESETS);
}

/**
 * Resolves a device preset name (either a WeChat preset like `iphone-15-pro` / `wechat-dark`
 * or ANY built-in `playwright-core` device like `Galaxy S24` / `iPhone 14`), or a custom object,
 * into normalized Playwright context options + WeChat `systemInfo`.
 */
export function resolveDeviceProfile(deviceOrOptions = null) {
  if (!deviceOrOptions) return null;

  let base = null;
  if (typeof deviceOrOptions === 'string') {
    const key = deviceOrOptions.trim();
    const lower = key.toLowerCase();
    if (WECHAT_DEVICE_PRESETS[lower]) {
      base = { ...WECHAT_DEVICE_PRESETS[lower] };
    } else if (playwrightDevices[key]) {
      const pw = playwrightDevices[key];
      const w = pw.viewport?.width || 375;
      const h = pw.viewport?.height || 812;
      const isAndroid = /android|pixel|galaxy|nexus/i.test(key);
      base = {
        id: lower.replace(/[^a-z0-9]+/g, '-'),
        label: key,
        playwrightBase: key,
        viewport: { width: w, height: h },
        deviceScaleFactor: pw.deviceScaleFactor ?? 2,
        isMobile: pw.isMobile ?? true,
        hasTouch: pw.hasTouch ?? true,
        userAgent: pw.userAgent,
        colorScheme: 'light',
        fontSizeSetting: 16,
        safeArea: { top: isAndroid ? 28 : 44, bottom: isAndroid ? 0 : 34, left: 0, right: w },
        statusBarHeight: isAndroid ? 28 : 44,
        platform: isAndroid ? 'android' : 'ios',
        brand: isAndroid ? 'Android' : 'iPhone',
        model: key,
        system: isAndroid ? 'Android 14' : 'iOS 17.5'
      };
    } else {
      throw new Error(
        `Unknown device preset "${deviceOrOptions}". Supported WeChat presets: ${listDevicePresets().join(', ')} (or any Playwright device name).`
      );
    }
  } else if (typeof deviceOrOptions === 'object') {
    const parent =
      deviceOrOptions.preset || deviceOrOptions.base
        ? resolveDeviceProfile(deviceOrOptions.preset || deviceOrOptions.base)
        : null;
    const normalizeResolvedSource = (src) => {
      if (!src || typeof src !== 'object') return {};
      const out = { ...src };
      if (!out.safeArea && src.safeAreaInsets && typeof src.safeAreaInsets === 'object') {
        out.safeArea = {
          top: Number(src.safeAreaInsets.top ?? 0),
          bottom: Number(src.safeAreaInsets.bottom ?? 0),
          left: Number(src.safeAreaInsets.left ?? 0),
          right: Number(src.viewport?.width ?? 375)
        };
      }
      if (src.systemInfo && typeof src.systemInfo === 'object') {
        if (out.statusBarHeight === undefined && src.systemInfo.statusBarHeight !== undefined) {
          out.statusBarHeight = src.systemInfo.statusBarHeight;
        }
        if (!out.brand && src.systemInfo.brand) out.brand = src.systemInfo.brand;
        if (!out.model && src.systemInfo.model) out.model = src.systemInfo.model;
        if (!out.system && src.systemInfo.system) out.system = src.systemInfo.system;
        if (!out.platform && src.systemInfo.platform) out.platform = src.systemInfo.platform;
      }
      return out;
    };
    const isResolvedProfile = Boolean(
      !parent &&
        deviceOrOptions.safeAreaInsets &&
        typeof deviceOrOptions.safeAreaInsets === 'object' &&
        deviceOrOptions.viewport &&
        typeof deviceOrOptions.viewport === 'object'
    );
    const parentNorm = parent ? normalizeResolvedSource(parent) : null;
    const inputNorm = normalizeResolvedSource(deviceOrOptions);
    const fallbackPreset = isResolvedProfile ? {} : (parentNorm || WECHAT_DEVICE_PRESETS['iphone-se']);
    base = {
      ...fallbackPreset,
      ...inputNorm,
      viewport: {
        ...(parentNorm?.viewport || (isResolvedProfile ? {} : { width: 375, height: 812 })),
        ...(deviceOrOptions.viewport || {})
      }
    };
  }

  if (!base) return null;
  const pwBase = base.playwrightBase ? playwrightDevices[base.playwrightBase] : null;
  const viewport = {
    width: Number(base.viewport?.width) || 375,
    height: Number(base.viewport?.height) || 812
  };
  const dpr = Number(base.deviceScaleFactor ?? pwBase?.deviceScaleFactor ?? 2);
  const colorScheme = base.colorScheme === 'dark' ? 'dark' : 'light';
  const fontSizeSetting = Number(base.fontSizeSetting) || 16;
  const fontScale = Number(base.fontScale) || Math.round((fontSizeSetting / 16) * 1000) / 1000;
  const safeTop = Number(base.safeArea?.top ?? base.statusBarHeight ?? 20);
  const safeBottom = Number(base.safeArea?.bottom ?? 0);

  const safeArea = {
    top: safeTop,
    left: 0,
    right: viewport.width,
    bottom: Math.max(0, viewport.height - safeBottom),
    width: viewport.width,
    height: Math.max(0, viewport.height - safeTop - safeBottom)
  };

  const systemInfo = {
    brand: base.brand || 'iPhone',
    model: base.model || base.label || 'iPhone',
    pixelRatio: dpr,
    screenWidth: viewport.width,
    screenHeight: viewport.height,
    windowWidth: viewport.width,
    windowHeight: viewport.height,
    statusBarHeight: safeTop,
    safeArea,
    platform: base.platform || 'ios',
    system: base.system || 'iOS 17.5',
    theme: colorScheme,
    fontSizeSetting
  };

  return {
    id: base.id || 'custom-device',
    label: base.label || base.id || `${viewport.width}x${viewport.height}`,
    platform: systemInfo.platform,
    viewport,
    deviceScaleFactor: dpr,
    isMobile: base.isMobile ?? true,
    hasTouch: base.hasTouch ?? true,
    userAgent: base.userAgent || pwBase?.userAgent || undefined,
    colorScheme,
    fontSizeSetting,
    fontScale,
    safeAreaInsets: { top: safeTop, bottom: safeBottom, left: 0, right: 0 },
    systemInfo
  };
}
