import path from 'node:path';
import { createBrowserVisualProvider } from './browser-visual.mjs';
import { createHeadlessLogicProvider } from './headless-logic.mjs';
import { createOfficialIdeProvider } from './official-ide.mjs';
import { analyzeArtifactRiskByRoute } from '../core/risk-router.mjs';

function normalizeRouteKey(route) {
  if (!route || typeof route !== 'string') return null;
  const clean = route.split('?')[0].split('#')[0].trim().replace(/^\/+/, '');
  return clean ? `/${clean}` : null;
}

/**
 * Hybrid dual-engine provider (`--provider hybrid`):
 *  - Reuses `browser-visual` (or `headless-logic`) for fast local execution of ~90% cases,
 *    including clean-room bridged `<canvas>`, `<map>`, and `<video>` pages.
 *  - Automatically routes strict native / Skyline / hardware / payment / plugin:// or
 *    explicitly marked `requireOfficialIde` cases to `official-ide` (`miniprogram-automator`).
 *  - Supports `onOfficialUnavailable: 'block' | 'fallback'` with transparent per-case routing
 *    metadata recorded into `results.json`, `manifest.json`, `gate.json`, and `report.html`.
 */
export function createHybridProvider(options = {}) {
  const policy = options.policy === 'strict' ? 'strict' : 'smart';
  const onOfficialUnavailable = options.onOfficialUnavailable === 'fallback' ? 'fallback' : 'block';

  const primaryProvider =
    options.primaryProvider && typeof options.primaryProvider === 'object'
      ? options.primaryProvider
      : options.primaryProvider === 'headless-logic'
      ? createHeadlessLogicProvider()
      : createBrowserVisualProvider({
          ...(options.viewport ? { viewport: options.viewport } : {}),
          ...(options.deviceScaleFactor ? { deviceScaleFactor: options.deviceScaleFactor } : {})
        });

  const officialProvider =
    options.officialProvider && typeof options.officialProvider === 'object'
      ? options.officialProvider
      : createOfficialIdeProvider(options.officialOptions || {});

  let routeRiskCacheRoot = null;
  let routeRiskProfile = null;
  const routingHistory = [];

  async function ensureRouteRisk(artifactRoot) {
    const abs = path.resolve(artifactRoot);
    if (routeRiskProfile && routeRiskCacheRoot === abs) {
      return routeRiskProfile;
    }
    routeRiskProfile = await analyzeArtifactRiskByRoute(abs);
    routeRiskCacheRoot = abs;
    return routeRiskProfile;
  }

  function decideRoute(testCase, riskByRoute) {
    if (testCase?.provider === 'official-ide' || testCase?.requireOfficialIde === true) {
      return { target: 'official', reason: 'case-explicit-official', triggers: ['case:explicit'] };
    }
    if (testCase?.provider === 'browser-visual' || testCase?.provider === 'headless-logic') {
      return { target: 'headless', reason: `case-explicit-${testCase.provider}`, triggers: [] };
    }
    const routeKey = normalizeRouteKey(testCase?.route);
    const routeRisk = routeKey && riskByRoute?.routes ? riskByRoute.routes[routeKey] : null;
    if (!routeRisk) {
      if (riskByRoute?.globalSkyline) {
        return { target: 'official', reason: 'global-skyline', triggers: ['renderer:skyline'] };
      }
      return { target: 'headless', reason: 'route-clean-headless', triggers: [] };
    }
    if (policy === 'strict' && routeRisk.requiresOfficialStrict) {
      const triggers = [...routeRisk.strictNativeReasons, ...routeRisk.bridgedReasons];
      return { target: 'official', reason: `route-strict:${triggers.join(',')}`, triggers };
    }
    if (routeRisk.requiresOfficialSmart) {
      const triggers = [...routeRisk.strictNativeReasons];
      return { target: 'official', reason: `route-risk:${triggers.join(',')}`, triggers };
    }
    if (routeRisk.bridgedComponents.length > 0) {
      return {
        target: 'headless',
        reason: `route-bridged-headless:${routeRisk.bridgedComponents.join(',')}`,
        triggers: routeRisk.bridgedReasons
      };
    }
    return { target: 'headless', reason: 'route-clean-headless', triggers: [] };
  }

  return {
    name: 'hybrid',
    evidenceLevel: 'HYBRID',
    capabilities() {
      const pCaps = primaryProvider.capabilities();
      const oCaps = officialProvider.capabilities();
      return {
        logic: Boolean(pCaps.logic && oCaps.logic),
        navigation: Boolean(pCaps.navigation && oCaps.navigation),
        requestLog: Boolean(pCaps.requestLog && oCaps.requestLog),
        storage: Boolean(pCaps.storage && oCaps.storage),
        runtimeIdentity: Boolean(pCaps.runtimeIdentity && oCaps.runtimeIdentity),
        hostFeedback: Boolean(pCaps.hostFeedback && oCaps.hostFeedback),
        screenshot: Boolean(pCaps.screenshot && oCaps.screenshot),
        layout: Boolean(pCaps.layout && oCaps.layout),
        actionabilityHitTest: Boolean(pCaps.actionabilityHitTest && oCaps.actionabilityHitTest),
        nativeFidelity: Boolean(oCaps.nativeFidelity),
        hybridRouting: true,
        parallelSafe: false
      };
    },
    async beginRun(artifactRoot) {
      routingHistory.length = 0;
      await ensureRouteRisk(artifactRoot);
      if (typeof primaryProvider.beginRun === 'function') {
        await primaryProvider.beginRun(artifactRoot);
      }
    },
    async dispose() {
      const errs = [];
      if (typeof primaryProvider.dispose === 'function') {
        try {
          await primaryProvider.dispose();
        } catch (e) {
          errs.push(e);
        }
      }
      if (typeof officialProvider.dispose === 'function') {
        try {
          await officialProvider.dispose();
        } catch (e) {
          errs.push(e);
        }
      }
      if (errs.length > 0) throw errs[0];
    },
    async open(artifactRoot, testCase, runtimeOptions = {}) {
      const riskByRoute = await ensureRouteRisk(artifactRoot);
      const decision = decideRoute(testCase, riskByRoute);
      const caseId = testCase?.id || 'unknown';
      const route = normalizeRouteKey(testCase?.route);

      if (decision.target === 'official') {
        try {
          const session = await officialProvider.open(artifactRoot, testCase, runtimeOptions);
          const meta = {
            providerUsed: officialProvider.name,
            evidenceLevel: officialProvider.evidenceLevel,
            target: 'official',
            reason: decision.reason,
            triggers: decision.triggers,
            fallback: false
          };
          session.__routingMeta = meta;
          routingHistory.push({ caseId, route, ...meta });
          return session;
        } catch (err) {
          const isBlocked = err?.code === 'BLOCKED' || /OFFICIAL_IDE_BLOCKED/i.test(String(err?.message || err));
          if (isBlocked && onOfficialUnavailable === 'fallback') {
            const session = await primaryProvider.open(artifactRoot, testCase, runtimeOptions);
            const meta = {
              providerUsed: primaryProvider.name,
              evidenceLevel: primaryProvider.evidenceLevel,
              target: 'headless-fallback',
              reason: decision.reason,
              triggers: decision.triggers,
              fallback: true,
              fallbackReason: String(err?.message || err).slice(0, 260)
            };
            session.__routingMeta = meta;
            routingHistory.push({ caseId, route, ...meta });
            return session;
          }
          routingHistory.push({
            caseId,
            route,
            providerUsed: officialProvider.name,
            evidenceLevel: officialProvider.evidenceLevel,
            target: 'official-blocked',
            reason: decision.reason,
            triggers: decision.triggers,
            fallback: false,
            error: String(err?.message || err).slice(0, 260)
          });
          throw err;
        }
      }

      const session = await primaryProvider.open(artifactRoot, testCase, runtimeOptions);
      const meta = {
        providerUsed: primaryProvider.name,
        evidenceLevel: primaryProvider.evidenceLevel,
        target: 'headless',
        reason: decision.reason,
        triggers: decision.triggers,
        fallback: false
      };
      session.__routingMeta = meta;
      routingHistory.push({ caseId, route, ...meta });
      return session;
    },
    getRoutingSummary() {
      const headlessCount = routingHistory.filter((r) => r.target === 'headless').length;
      const officialCount = routingHistory.filter((r) => r.target === 'official').length;
      const fallbackCount = routingHistory.filter((r) => r.target === 'headless-fallback').length;
      const blockedCount = routingHistory.filter((r) => r.target === 'official-blocked').length;
      return {
        policy,
        onOfficialUnavailable,
        primaryProvider: primaryProvider.name,
        officialProvider: officialProvider.name,
        total: routingHistory.length,
        headlessCount,
        officialCount,
        fallbackCount,
        blockedCount,
        routeRiskSummary: routeRiskProfile?.summary || null,
        cases: routingHistory.map((r) => ({ ...r }))
      };
    }
  };
}
