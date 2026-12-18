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
 * Matches a mini-program route against user-configured `officialRoutes` patterns
 * (exact `/pages/parser/index`, glob `/pages/parser/*` or `/subpkg/**`, or RegExp).
 */
export function matchOfficialRoutePattern(route, patterns = []) {
  const norm = normalizeRouteKey(route);
  if (!norm || !Array.isArray(patterns) || patterns.length === 0) return null;
  for (const raw of patterns) {
    if (!raw) continue;
    if (raw instanceof RegExp) {
      if (raw.test(norm)) return String(raw);
      continue;
    }
    const pat = String(raw).trim();
    if (!pat) continue;
    const normPat = pat.startsWith('/') ? pat : `/${pat}`;
    if (normPat === norm) return normPat;
    if (normPat.includes('*')) {
      const escaped = normPat
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\/\*\*$/g, '__MP_TRAILING_GLOBSTAR__')
        .replace(/\*\*/g, '__MP_GLOBSTAR__')
        .replace(/\*/g, '[^/]*')
        .replace(/__MP_TRAILING_GLOBSTAR__/g, '(?:/.*)?')
        .replace(/__MP_GLOBSTAR__/g, '.*');
      if (new RegExp(`^${escaped}$`).test(norm)) return normPat;
    }
  }
  return null;
}

const FATAL_RENDER_DIAG_RE =
  /Maximum call stack size exceeded|Missing module|Cannot read properties of (?:undefined|null)|Failed to render|ReferenceError|SyntaxError/i;

/**
 * Inspects a live headless visual session right after initial render to detect
 * out-of-scope complex-component blank screens or fatal render errors that should
 * be automatically escalated to the built-in official WeChat IDE.
 */
export async function assessHeadlessRenderHealth(session) {
  if (!session) return { healthy: true, reason: null };
  let diagnostics = [];
  if (typeof session.diagnostics === 'function') {
    try {
      diagnostics = (await session.diagnostics()) || [];
    } catch {
      diagnostics = [];
    }
  }
  let health = typeof session.getRenderHealth === 'function' ? session.getRenderHealth() : null;
  if (!health && typeof session.syncToBrowser === 'function') {
    // When runner passes lazySync=true, inspect fast WXML text first and only trigger eager sync
    // when rendered WXML looks empty or diagnostics reported errors (zero overhead on healthy pages).
    let needsSync = diagnostics.length > 0;
    if (!needsSync && typeof session.lastWxml === 'function') {
      try {
        const wxml = String((await session.lastWxml()) || '');
        const plainText = wxml.replace(/<[^>]+>/g, '').trim();
        if (plainText.length === 0) needsSync = true;
      } catch {
        needsSync = true;
      }
    }
    if (needsSync) {
      try {
        await session.syncToBrowser();
        health = typeof session.getRenderHealth === 'function' ? session.getRenderHealth() : null;
      } catch {
        health = null;
      }
    }
  }

  const hasVisibleContent =
    !health ||
    health.visibleTextLen > 0 ||
    health.visibleImageCount > 0 ||
    health.visibleCanvasCount > 0;

  if (health && !hasVisibleContent && health.componentHostCount > 0) {
    return {
      healthy: false,
      reason: 'headless-blank-complex-page',
      health,
      diagnosticsCount: diagnostics.length
    };
  }

  const fatalDiag = diagnostics.find((d) => {
    const msg = typeof d === 'string' ? d : d?.message || JSON.stringify(d || '');
    return FATAL_RENDER_DIAG_RE.test(msg);
  });
  if (fatalDiag && !hasVisibleContent) {
    return {
      healthy: false,
      reason: 'headless-fatal-render-error',
      health,
      fatalMessage: typeof fatalDiag === 'string' ? fatalDiag.slice(0, 180) : String(fatalDiag?.message || '').slice(0, 180)
    };
  }

  return { healthy: true, reason: null, health };
}

/**
 * Hybrid dual-engine provider (`--provider hybrid`):
 *  - Reuses `browser-visual` (or `headless-logic`) for fast local execution of ~90% cases,
 *    including clean-room bridged `<canvas>`, `<map>`, and `<video>` pages.
 *  - Routes strict native / Skyline / hardware / payment / `plugin://`, explicit `officialRoutes`
 *    globs, or `requireOfficialIde` cases directly to `official-ide` (`miniprogram-automator`).
 *  - With `autoEscalate: true` (default), automatically detects headless blank screens on complex
 *    custom components (e.g. heavy rich-text/low-code parsers) or fatal render errors and escalates
 *    seamlessly to local/WS WeChat DevTools (`official-ide`) when available.
 */
export function createHybridProvider(options = {}) {
  const policy = options.policy === 'strict' ? 'strict' : 'smart';
  const onOfficialUnavailable = options.onOfficialUnavailable === 'fallback' ? 'fallback' : 'block';
  const officialRoutes = Array.isArray(options.officialRoutes) ? options.officialRoutes : [];
  const autoEscalate = options.autoEscalate !== false;
  const routeComplexParsersToOfficial = Boolean(options.routeComplexParsersToOfficial);

  const primaryProvider =
    options.primaryProvider && typeof options.primaryProvider === 'object'
      ? options.primaryProvider
      : options.primaryProvider === 'headless-logic'
      ? createHeadlessLogicProvider()
      : createBrowserVisualProvider({
          ...(options.device ? { device: options.device } : {}),
          ...(options.viewport ? { viewport: options.viewport } : {}),
          ...(options.deviceScaleFactor ? { deviceScaleFactor: options.deviceScaleFactor } : {}),
          ...(options.colorScheme ? { colorScheme: options.colorScheme } : {}),
          ...(options.fontScale ? { fontScale: options.fontScale } : {}),
          ...(options.playwrightTrace ? { playwrightTrace: options.playwrightTrace } : {})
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
    const matchedOfficialPattern = matchOfficialRoutePattern(testCase?.route, officialRoutes);
    if (matchedOfficialPattern) {
      return {
        target: 'official',
        reason: `route-official-list:${matchedOfficialPattern}`,
        triggers: [`officialRoutes:${matchedOfficialPattern}`]
      };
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
      const triggers = [
        ...routeRisk.strictNativeReasons,
        ...routeRisk.bridgedReasons,
        ...(routeRisk.complexParserReasons || [])
      ];
      return { target: 'official', reason: `route-strict:${triggers.join(',')}`, triggers };
    }
    if (routeComplexParsersToOfficial && Array.isArray(routeRisk.complexParserReasons) && routeRisk.complexParserReasons.length > 0) {
      return {
        target: 'official',
        reason: `route-complex-parser:${routeRisk.complexParserReasons.join(',')}`,
        triggers: [...routeRisk.complexParserReasons]
      };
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
    async refreshArtifact(artifactRoot, opts = {}) {
      routeRiskCacheRoot = null;
      routeRiskProfile = null;
      await ensureRouteRisk(artifactRoot);
      if (typeof primaryProvider.refreshArtifact === 'function') {
        await primaryProvider.refreshArtifact(artifactRoot, opts);
      }
    },
    getLastRefreshStats() {
      return typeof primaryProvider.getLastRefreshStats === 'function' ? primaryProvider.getLastRefreshStats() : null;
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
            fallback: false,
            escalated: false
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
              escalated: false,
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
            escalated: false,
            error: String(err?.message || err).slice(0, 260)
          });
          throw err;
        }
      }

      // Primary headless open with optional automatic escalation to official-ide on blank-screen / fatal render error
      let session = null;
      let openErr = null;
      try {
        session = await primaryProvider.open(artifactRoot, testCase, runtimeOptions);
      } catch (err) {
        openErr = err;
      }

      const healthCheck = !openErr && autoEscalate ? await assessHeadlessRenderHealth(session) : { healthy: !openErr, reason: openErr ? 'headless-open-error' : null };
      if (autoEscalate && (openErr || !healthCheck.healthy)) {
        const escalationReason = openErr ? `headless-open-error:${String(openErr?.message || openErr).slice(0, 120)}` : healthCheck.reason;
        try {
          const officialSession = await officialProvider.open(artifactRoot, testCase, runtimeOptions);
          if (session && typeof session.close === 'function') {
            await session.close().catch(() => {});
          }
          const meta = {
            providerUsed: officialProvider.name,
            evidenceLevel: officialProvider.evidenceLevel,
            target: 'official',
            reason: decision.reason,
            triggers: [...decision.triggers, `auto-escalate:${escalationReason}`],
            fallback: false,
            escalated: true,
            escalationReason
          };
          officialSession.__routingMeta = meta;
          routingHistory.push({ caseId, route, ...meta });
          return officialSession;
        } catch (ideErr) {
          if (openErr) {
            throw openErr;
          }
          const meta = {
            providerUsed: primaryProvider.name,
            evidenceLevel: primaryProvider.evidenceLevel,
            target: 'headless',
            reason: decision.reason,
            triggers: decision.triggers,
            fallback: false,
            escalated: false,
            escalationAttempted: true,
            escalationReason,
            escalationSkipped: String(ideErr?.message || ideErr).slice(0, 200)
          };
          session.__routingMeta = meta;
          routingHistory.push({ caseId, route, ...meta });
          return session;
        }
      }

      if (openErr) throw openErr;

      const meta = {
        providerUsed: primaryProvider.name,
        evidenceLevel: primaryProvider.evidenceLevel,
        target: 'headless',
        reason: decision.reason,
        triggers: decision.triggers,
        fallback: false,
        escalated: false
      };
      session.__routingMeta = meta;
      routingHistory.push({ caseId, route, ...meta });
      return session;
    },
    getRoutingSummary() {
      const headlessCount = routingHistory.filter((r) => r.target === 'headless').length;
      const officialCount = routingHistory.filter((r) => r.target === 'official').length;
      const escalatedCount = routingHistory.filter((r) => r.escalated === true).length;
      const fallbackCount = routingHistory.filter((r) => r.target === 'headless-fallback').length;
      const blockedCount = routingHistory.filter((r) => r.target === 'official-blocked').length;
      return {
        policy,
        onOfficialUnavailable,
        autoEscalate,
        officialRoutes: [...officialRoutes],
        primaryProvider: primaryProvider.name,
        officialProvider: officialProvider.name,
        total: routingHistory.length,
        headlessCount,
        officialCount,
        escalatedCount,
        fallbackCount,
        blockedCount,
        routeRiskSummary: routeRiskProfile?.summary || null,
        cases: routingHistory.map((r) => ({ ...r }))
      };
    }
  };
}
