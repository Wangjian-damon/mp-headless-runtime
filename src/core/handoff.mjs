import path from 'node:path';
import { HEADLESS_BRIDGED_COMPONENTS, STRICT_NATIVE_COMPONENTS } from './risk-router.mjs';

function normalizeRoute(route) {
  if (!route || typeof route !== 'string') return null;
  const clean = route.split('?')[0].split('#')[0].trim().replace(/^\/+/, '');
  return clean ? `/${clean}` : null;
}

function makeHandoffId(category, route) {
  const catSlug = String(category || 'handoff')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '-');
  const routeSlug = route
    ? String(route)
        .replace(/^\/+/, '')
        .replace(/[^A-Za-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .toUpperCase()
        .slice(0, 48)
    : 'GLOBAL';
  return `HANDOFF-${catSlug}-${routeSlug || 'GLOBAL'}`;
}

function formatArtifactHint(artifactRoot) {
  if (!artifactRoot || typeof artifactRoot !== 'string') return 'dist/weapp';
  const normalized = artifactRoot.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normalized.endsWith('/dist/weapp') || normalized === 'dist/weapp') return 'dist/weapp';
  if (normalized.endsWith('/dist/build/mp-weixin') || normalized === 'dist/build/mp-weixin') {
    return 'dist/build/mp-weixin';
  }
  const base = path.basename(path.resolve(artifactRoot));
  return base || '.';
}

function buildSuggestedCommand(artifactHint, route, target) {
  if (target === 'official-ide' && route) {
    return `npx mp-headless-runtime test --artifact ${artifactHint} --provider hybrid --official-routes "${route}"`;
  }
  if (target === 'official-ide') {
    return `npx mp-headless-runtime test --artifact ${artifactHint} --provider official-ide`;
  }
  if (route) {
    return `npx mp-headless-runtime test --artifact ${artifactHint} --provider hybrid --official-routes "${route}"`;
  }
  return `npx mp-headless-runtime diff --artifact ${artifactHint} --left browser-visual --right official-ide`;
}

function buildManualChecklist(category, reasons = [], route = null) {
  const where = route ? `页面 ${route}` : '涉及路由';
  if (category === 'skyline') {
    return [
      `在微信开发者工具或真机开启 Skyline 模式打开 ${where}，确认实际渲染无白屏/错位`,
      '验证 worklet 动画帧率、手势协商（pan/scroll）与 sharedElement 转场效果'
    ];
  }
  if (category === 'strict-native-component') {
    return [
      `在真机上验证 ${where} 中原生同层/非同层组件（${reasons.join('、')}）的渲染层级与遮挡关系`,
      '确认硬件权限弹窗（相机/媒体/广告/网页容器跳转）与系统回调行为'
    ];
  }
  if (category === 'native-api') {
    return [
      `在真机（非仅 mock）联调 ${where} 触发的原生接口：${reasons.join('、')}`,
      '核验签名/权限授权弹窗、用户取消分支及异步回调时序'
    ];
  }
  if (category === 'plugin') {
    return [
      `在微信开发者工具或真机登录态下验证 ${where} 引入的第三方插件（${reasons.join('、')}）`,
      '确认插件 AppID 授权、跨插件通信与页面样式隔离'
    ];
  }
  if (category === 'headless-fallback') {
    return [
      `本机无头运行期间未能连接微信开发者工具，${where} 已回退或保留无头结果（${reasons.join('；')}）`,
      '请在已登录微信开发者工具（开启服务端口）的桌面端或真机上补跑复验'
    ];
  }
  if (category === 'bridged-visual-parity') {
    return [
      `无头洁净室桥接已验证 ${where} 的逻辑调用与画布/地图/播放器状态（${reasons.join('、')}）`,
      '发版前在官方工具或真机抽检真实底图瓦片、视频硬件解码与复杂 Canvas 字体渲染'
    ];
  }
  if (category === 'complex-parser') {
    return [
      `无头运行时已执行 ${where} 中的复杂解析/动态渲染组件（${reasons.join('、')}）`,
      '建议在微信开发者工具或真机抽检深层递归节点、富文本样式及自定义表单联动一致性'
    ];
  }
  return [
    `无头运行期间命中替代桩（${reasons.join('、')}），已返回合成默认成功态`,
    '上线前需在测试环境真机验证真实用户授权/系统配置与异常拒絶分支'
  ];
}

/**
 * Builds a structured, deterministic Handoff Manifest explicitly separating:
 *   - What was verified in fast headless simulation (`verifiedInHeadless`)
 *   - What was verified directly in official WeChat DevTools (`verifiedInOfficialIde`)
 *   - What falls outside headless fidelity and must be handed off (`handoffRequired`)
 */
export function buildHandoffManifest({
  artifactRoot = null,
  provider = null,
  evidenceLevel = null,
  riskProfile = null,
  routeRiskProfile = null,
  results = [],
  visitedRoutes = [],
  wxApiStubsUsed = [],
  builtInStubHits = [],
  hybridSummary = null
} = {}) {
  const artifactHint = formatArtifactHint(artifactRoot);
  const headlessMap = new Map();
  const officialMap = new Map();
  const cleanOfficialRoutes = new Set();

  const touchRouteBucket = (map, route, caseResult, extra) => {
    if (!route) return;
    let bucket = map.get(route);
    if (!bucket) {
      bucket = {
        route,
        cases: [],
        statuses: [],
        screenshotsCount: 0,
        ...extra
      };
      map.set(route, bucket);
    }
    if (caseResult?.caseId && !bucket.cases.includes(caseResult.caseId)) {
      bucket.cases.push(caseResult.caseId);
    }
    if (caseResult?.status) {
      bucket.statuses.push(caseResult.status);
    }
    if (Array.isArray(caseResult?.screenshots)) {
      bucket.screenshotsCount += caseResult.screenshots.length;
    }
  };

  for (const r of Array.isArray(results) ? results : []) {
    const route = normalizeRoute(r?.route);
    const isOfficial =
      r?.routing?.target === 'official' ||
      r?.providerUsed === 'official-ide' ||
      r?.evidenceLevel === 'OFFICIAL_SIMULATOR' ||
      (!r?.routing && evidenceLevel === 'OFFICIAL_SIMULATOR');
    if (isOfficial) {
      touchRouteBucket(officialMap, route, r, {
        reason: r?.routing?.reason || 'official-ide',
        escalated: Boolean(r?.routing?.escalated),
        fallback: false
      });
      if (route && (r?.status === 'PASS' || r?.status === 'FLAKY')) {
        cleanOfficialRoutes.add(route);
      }
    } else {
      touchRouteBucket(headlessMap, route, r, {
        evidenceLevel: r?.routing?.evidenceLevel || r?.evidenceLevel || evidenceLevel || 'HEADLESS_LOGIC'
      });
    }
  }

  if ((Array.isArray(results) ? results.length : 0) === 0 && Array.isArray(visitedRoutes)) {
    const isOfficial = provider === 'official-ide' || evidenceLevel === 'OFFICIAL_SIMULATOR';
    for (const rawRt of visitedRoutes) {
      const route = normalizeRoute(rawRt);
      if (!route) continue;
      if (isOfficial) {
        touchRouteBucket(officialMap, route, null, { reason: 'official-ide', escalated: false, fallback: false });
        cleanOfficialRoutes.add(route);
      } else {
        touchRouteBucket(headlessMap, route, null, { evidenceLevel: evidenceLevel || 'HEADLESS_LOGIC' });
      }
    }
  }

  const finalizeBuckets = (map) =>
    [...map.values()].map((b) => {
      const hasFail = b.statuses.some((s) => s === 'FAIL' || s === 'ERROR' || s === 'BLOCKED');
      const hasPass = b.statuses.some((s) => s === 'PASS' || s === 'FLAKY');
      const status = hasFail ? 'FAIL' : hasPass ? 'PASS' : b.statuses[0] || 'VISITED';
      const { statuses: _s, ...rest } = b;
      return { ...rest, status };
    });

  const verifiedInHeadless = finalizeBuckets(headlessMap);
  const verifiedInOfficialIde = finalizeBuckets(officialMap);

  const handoffRequired = [];
  const seenKeys = new Set();
  const pushHandoff = ({ category, severity, target, route = null, reasons = [], suggestedCommand = null }) => {
    const normRt = normalizeRoute(route);
    const dedupKey = `${category}|${normRt || 'GLOBAL'}`;
    if (seenKeys.has(dedupKey)) return;
    const cleanReasons = [...new Set((reasons || []).filter(Boolean))];
    if (cleanReasons.length === 0) return;
    seenKeys.add(dedupKey);
    handoffRequired.push({
      id: makeHandoffId(category, normRt),
      route: normRt,
      category,
      severity,
      target,
      reasons: cleanReasons,
      suggestedCommand: suggestedCommand || buildSuggestedCommand(artifactHint, normRt, target),
      manualChecklist: buildManualChecklist(category, cleanReasons, normRt)
    });
  };

  if (routeRiskProfile?.routes && typeof routeRiskProfile.routes === 'object') {
    const sortedRoutes = Object.entries(routeRiskProfile.routes).sort(([a], [b]) => a.localeCompare(b));
    for (const [rawRoute, rInfo] of sortedRoutes) {
      const route = normalizeRoute(rawRoute);
      if (!route || cleanOfficialRoutes.has(route)) continue;

      const strictReasons = Array.isArray(rInfo?.strictNativeReasons) ? rInfo.strictNativeReasons : [];
      if (rInfo?.skyline || strictReasons.includes('renderer:skyline')) {
        pushHandoff({
          category: 'skyline',
          severity: 'required',
          target: 'official-ide',
          route,
          reasons: ['renderer:skyline']
        });
      }

      const compReasons = strictReasons.filter((s) => s.startsWith('component:<'));
      if (compReasons.length > 0) {
        pushHandoff({
          category: 'strict-native-component',
          severity: 'required',
          target: 'real-device',
          route,
          reasons: compReasons
        });
      }

      const apiSources = Array.isArray(rInfo?.nativeApiSources) ? rInfo.nativeApiSources : [];
      const apiReasons =
        apiSources.length > 0
          ? apiSources.map((s) => `wx.${s.api} (${s.file})`)
          : strictReasons.filter((s) => s.startsWith('api:wx.'));
      if (apiReasons.length > 0) {
        pushHandoff({
          category: 'native-api',
          severity: 'required',
          target: 'real-device',
          route,
          reasons: apiReasons
        });
      }

      const pluginReasons = strictReasons.filter((s) => s.startsWith('plugin:'));
      if (pluginReasons.length > 0) {
        pushHandoff({
          category: 'plugin',
          severity: 'required',
          target: 'official-ide',
          route,
          reasons: pluginReasons
        });
      }

      const bridgedReasons = Array.isArray(rInfo?.bridgedReasons) ? rInfo.bridgedReasons : [];
      if (bridgedReasons.length > 0) {
        pushHandoff({
          category: 'bridged-visual-parity',
          severity: 'advisory',
          target: 'official-ide',
          route,
          reasons: bridgedReasons
        });
      }

      const complexParserReasons = Array.isArray(rInfo?.complexParserReasons) ? rInfo.complexParserReasons : [];
      if (complexParserReasons.length > 0) {
        pushHandoff({
          category: 'complex-parser',
          severity: 'advisory',
          target: 'official-ide',
          route,
          reasons: complexParserReasons
        });
      }
    }
  } else if (riskProfile) {
    if (riskProfile.skylineDetected) {
      pushHandoff({
        category: 'skyline',
        severity: 'required',
        target: 'official-ide',
        route: null,
        reasons: ['renderer:skyline']
      });
    }
    const strictComps = (riskProfile.nativeComponentsFound || [])
      .filter((c) => STRICT_NATIVE_COMPONENTS.has(c.tag))
      .map((c) => `component:<${c.tag}>`);
    if (strictComps.length > 0) {
      pushHandoff({
        category: 'strict-native-component',
        severity: 'required',
        target: 'real-device',
        route: null,
        reasons: strictComps
      });
    }
    const apiReasons = (riskProfile.nativeApisFound || []).map((a) => `api:wx.${a.api}`);
    if (apiReasons.length > 0) {
      pushHandoff({
        category: 'native-api',
        severity: 'required',
        target: 'real-device',
        route: null,
        reasons: apiReasons
      });
    }
    const pluginReasons = (riskProfile.pluginsFound || []).map((p) => p.plugin);
    if (pluginReasons.length > 0) {
      pushHandoff({
        category: 'plugin',
        severity: 'required',
        target: 'official-ide',
        route: null,
        reasons: pluginReasons
      });
    }
    const bridgedComps = (riskProfile.nativeComponentsFound || [])
      .filter((c) => HEADLESS_BRIDGED_COMPONENTS.has(c.tag))
      .map((c) => `bridged:<${c.tag}>`);
    if (bridgedComps.length > 0) {
      pushHandoff({
        category: 'bridged-visual-parity',
        severity: 'advisory',
        target: 'official-ide',
        route: null,
        reasons: bridgedComps
      });
    }
  }

  if (routeRiskProfile?.globalSkyline && !handoffRequired.some((h) => h.category === 'skyline')) {
    pushHandoff({
      category: 'skyline',
      severity: 'required',
      target: 'official-ide',
      route: null,
      reasons: ['renderer:skyline']
    });
  }

  // Hybrid fallback or skipped escalations when official WeChat DevTools was unavailable
  for (const r of Array.isArray(results) ? results : []) {
    const rt = r?.routing;
    if (!rt) continue;
    if (rt.target === 'headless-fallback' || rt.target === 'official-blocked' || rt.escalationSkipped) {
      pushHandoff({
        category: 'headless-fallback',
        severity: 'required',
        target: 'official-ide',
        route: normalizeRoute(r.route),
        reasons: [rt.fallbackReason || rt.escalationSkipped || rt.reason || 'official-ide-unavailable']
      });
    }
  }
  if (hybridSummary && (hybridSummary.fallbackCount > 0 || hybridSummary.blockedCount > 0) && Array.isArray(hybridSummary.routes)) {
    for (const hr of hybridSummary.routes) {
      if (hr.target === 'headless-fallback' || hr.target === 'official-blocked' || hr.escalationSkipped) {
        pushHandoff({
          category: 'headless-fallback',
          severity: 'required',
          target: 'official-ide',
          route: normalizeRoute(hr.route),
          reasons: [hr.fallbackReason || hr.escalationSkipped || hr.reason || 'official-ide-unavailable']
        });
      }
    }
  }

  const allUserStubs = [
    ...new Set([
      ...(Array.isArray(wxApiStubsUsed) ? wxApiStubsUsed : []),
      ...(Array.isArray(results) ? results.flatMap((r) => r.wxApiStubsUsed || []) : [])
    ])
  ].filter(Boolean);
  const allBuiltInStubs = [
    ...new Set([
      ...(Array.isArray(builtInStubHits) ? builtInStubHits : []),
      ...(Array.isArray(results) ? results.flatMap((r) => r.builtInStubsUsed || []) : [])
    ])
  ].filter(Boolean);

  if ((allUserStubs.length > 0 || allBuiltInStubs.length > 0) && evidenceLevel !== 'OFFICIAL_SIMULATOR') {
    const stubReasons = [
      ...allUserStubs.map((s) => `wxApiMocks:wx.${s}`),
      ...allBuiltInStubs.map((s) => `builtInStub:wx.${s}`)
    ];
    pushHandoff({
      category: 'runtime-stub',
      severity: 'advisory',
      target: 'real-device',
      route: null,
      reasons: stubReasons
    });
  }

  const requiredCount = handoffRequired.filter((h) => h.severity === 'required').length;
  const advisoryCount = handoffRequired.filter((h) => h.severity === 'advisory').length;

  return {
    schemaVersion: 1,
    provider: provider || null,
    evidenceLevel: evidenceLevel || null,
    verifiedInHeadless,
    verifiedInOfficialIde,
    handoffRequired,
    summary: {
      headlessCoveredRoutes: verifiedInHeadless.length,
      officialVerifiedRoutes: verifiedInOfficialIde.length,
      handoffRequiredCount: handoffRequired.length,
      requiredCount,
      advisoryCount,
      requiresManualOrOfficialHandoff: requiredCount > 0
    },
    globalNotes: [
      'headless / browser-visual renders WXML/WXSS via Chromium DOM projection (fast AI inner-loop & layout regression), not native iOS WKWebView, Android XWeb, or Skyline.',
      'Mocked wx.request responses validate frontend logic & contracts only; confirm live backend protocol compatibility in UAT/staging.',
      'Hardware capabilities, real wx.login / wx.requestPayment, authorization sheets, and real-device gestures require verification on official-ide or physical devices.'
    ]
  };
}

/**
 * Compact route-focused handoff summary for live MCP tool responses (`mp_launch`,
 * `mp_reload`, `mp_diagnose`) to keep AI token budgets tight while disclosing handoff needs.
 */
export function buildRouteHandoffForMcp({
  artifactRoot = null,
  route = null,
  providerName = null,
  evidenceLevel = null,
  riskProfile = null,
  routeRiskProfile = null,
  wxApiStubsUsed = [],
  builtInStubHits = [],
  routingMeta = null
} = {}) {
  const activeRoute = normalizeRoute(route);
  const syntheticResults = activeRoute
    ? [
        {
          caseId: 'mcp-live',
          route: activeRoute,
          status: 'PASS',
          evidenceLevel: routingMeta?.evidenceLevel || evidenceLevel || 'HEADLESS_LOGIC',
          providerUsed: routingMeta?.providerUsed || providerName,
          routing: routingMeta || undefined,
          wxApiStubsUsed,
          builtInStubsUsed: builtInStubHits
        }
      ]
    : [];

  const full = buildHandoffManifest({
    artifactRoot,
    provider: providerName,
    evidenceLevel,
    riskProfile,
    routeRiskProfile,
    results: syntheticResults,
    visitedRoutes: activeRoute ? [activeRoute] : [],
    wxApiStubsUsed,
    builtInStubHits
  });

  const activeRouteItems = full.handoffRequired.filter((h) => h.route === activeRoute || h.route === null);
  const activeRouteRequiresHandoff = activeRouteItems.some((h) => h.severity === 'required');
  const activeRouteCoveredByHeadless =
    !activeRouteRequiresHandoff &&
    Boolean(activeRoute && full.verifiedInHeadless.some((v) => v.route === activeRoute));
  const rawRouteRisk =
    activeRoute && routeRiskProfile?.routes && typeof routeRiskProfile.routes === 'object'
      ? routeRiskProfile.routes[activeRoute] || null
      : null;
  const activeRouteRisk = rawRouteRisk
    ? {
        route: activeRoute,
        riskLevel: rawRouteRisk.riskLevel || 'LOW',
        requiresOfficialSmart: Boolean(rawRouteRisk.requiresOfficialSmart),
        requiresOfficialStrict: Boolean(rawRouteRisk.requiresOfficialStrict),
        skyline: Boolean(rawRouteRisk.skyline),
        complexParsers: Array.isArray(rawRouteRisk.complexParsers) ? rawRouteRisk.complexParsers : [],
        strictNativeReasons: Array.isArray(rawRouteRisk.strictNativeReasons) ? rawRouteRisk.strictNativeReasons : [],
        bridgedComponents: Array.isArray(rawRouteRisk.bridgedComponents) ? rawRouteRisk.bridgedComponents : []
      }
    : null;

  return {
    activeRoute,
    activeRouteCoveredByHeadless,
    activeRouteRequiresHandoff,
    activeRouteRisk,
    activeRouteItems,
    globalRequiredCount: full.summary.requiredCount,
    handoffRequired: full.handoffRequired.slice(0, 12),
    summary: full.summary
  };
}
