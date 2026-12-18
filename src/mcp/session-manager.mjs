/**
 * Bounded MCP session & warm provider pool manager.
 *
 * Prevents unbounded memory/Chromium growth in long-lived AI coding agent
 * sessions (Cursor / Claude Code / Codex) by enforcing:
 *   - MAX_SESSIONS with automatic LRU eviction of oldest idle sessions
 *   - SESSION_IDLE_TTL_MS periodic & on-demand idle session reaping
 *   - WARM_POOL_MAX_SIZE & WARM_POOL_TTL_MS eviction for unused pooled providers
 *   - Metadata-based artifact fingerprinting to auto-invalidate stale caches on edits
 */

import fs from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { computeArtifactFingerprint } from '../core/artifact-fingerprint.mjs';

function roundMs(ms) {
  return Math.round(Math.max(0, Number(ms) || 0) * 10) / 10;
}

function parsePositiveInt(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function normalizeProviderOptionsForKey(opts) {
  if (!opts || typeof opts !== 'object') return 'default';
  const picked = {};
  if (opts.device) picked.device = String(opts.device);
  if (opts.colorScheme) picked.colorScheme = String(opts.colorScheme);
  if (opts.viewport && typeof opts.viewport === 'object') {
    picked.viewport = `${Number(opts.viewport.width) || 375}x${Number(opts.viewport.height) || 812}`;
  }
  if (opts.policy) picked.policy = String(opts.policy);
  if (Array.isArray(opts.officialRoutes) && opts.officialRoutes.length > 0) {
    picked.officialRoutes = [...opts.officialRoutes].map(String).sort();
  }
  if (opts.onOfficialUnavailable) picked.onOfficialUnavailable = String(opts.onOfficialUnavailable);
  if (opts.autoEscalate !== undefined) picked.autoEscalate = Boolean(opts.autoEscalate);
  if (opts.wechatChrome !== undefined) picked.wechatChrome = Boolean(opts.wechatChrome);
  if (opts.hybridFallback !== undefined) picked.hybridFallback = Boolean(opts.hybridFallback);
  const keys = Object.keys(picked).sort();
  if (keys.length === 0) return 'default';
  const sortedObj = {};
  for (const k of keys) sortedObj[k] = picked[k];
  return JSON.stringify(sortedObj);
}

export function buildWarmPoolKey(providerName, artifactRoot, providerOptions = null) {
  return `${providerName}:${normalizeProviderOptionsForKey(providerOptions)}:${artifactRoot}`;
}

export function createMcpSessionManager({
  getProviderInstance,
  analyzeArtifactRisk,
  analyzeArtifactRiskByRoute = null,
  activeSessionStorage,
  maxSessions = parsePositiveInt(process.env.MP_MCP_MAX_SESSIONS, 8),
  sessionIdleTtlMs = parsePositiveInt(process.env.MP_MCP_SESSION_TTL_MS, 15 * 60 * 1000),
  warmPoolMaxSize = parsePositiveInt(process.env.MP_MCP_WARM_POOL_MAX, 4),
  warmPoolTtlMs = parsePositiveInt(process.env.MP_MCP_WARM_POOL_TTL_MS, 20 * 60 * 1000),
  reaperIntervalMs = 60 * 1000
} = {}) {
  const sessions = new Map();
  const warmProviders = new Map();
  const inFlightAcquires = new Map();
  const retiredProviders = new Set();
  let totalEvictedLru = 0;
  let totalEvictedTtl = 0;
  let totalArtifactInvalidations = 0;
  let disposed = false;

  async function flushRetiredProviders() {
    for (const provider of [...retiredProviders]) {
      if (isProviderInUse(provider)) continue;
      retiredProviders.delete(provider);
      if (typeof provider?.dispose === 'function') {
        try {
          await provider.dispose();
        } catch {
          // ignore dispose errors
        }
      }
    }
  }

  async function closeEntrySafely(entry) {
    if (!entry || entry._closed) return;
    entry._closed = true;
    entry.inTeardown = true;
    await activeSessionStorage.run(entry, async () => {
      try {
        await entry.session?.close();
      } catch {
        // ignore close errors during teardown
      }
      await new Promise((r) => setTimeout(r, 0));
    });
    if (entry.tempFiles instanceof Set && entry.tempFiles.size > 0) {
      const files = [...entry.tempFiles];
      entry.tempFiles.clear();
      await Promise.allSettled(files.map((p) => fs.rm(p, { force: true }).catch(() => {})));
    }
    await flushRetiredProviders();
  }

  function isProviderInUse(provider) {
    for (const s of sessions.values()) {
      if (s.provider === provider) return true;
    }
    return false;
  }

  async function disposeWarmEntry(key, entry) {
    warmProviders.delete(key);
    if (typeof entry?.provider?.dispose === 'function') {
      try {
        await entry.provider.dispose();
      } catch {
        // ignore dispose errors
      }
    }
  }

  /**
   * Reap idle sessions and stale warm providers past their TTL.
   */
  async function reapExpired(now = Date.now()) {
    const evictedSessions = [];
    for (const [id, entry] of [...sessions.entries()]) {
      if ((entry.inFlightOps || 0) > 0) continue;
      const idleMs = now - (entry.lastActiveAt || entry.createdAt || now);
      if (idleMs >= sessionIdleTtlMs) {
        sessions.delete(id);
        await closeEntrySafely(entry);
        evictedSessions.push(id);
        totalEvictedTtl += 1;
      }
    }

    const evictedWarmKeys = [];
    for (const [key, wp] of [...warmProviders.entries()]) {
      if (isProviderInUse(wp.provider)) continue;
      const idleMs = now - (wp.lastUsedAt || wp.createdAt || now);
      if (idleMs >= warmPoolTtlMs) {
        await disposeWarmEntry(key, wp);
        evictedWarmKeys.push(key);
      }
    }

    return { evictedSessions, evictedWarmKeys };
  }

  /**
   * Ensure room for one new session by reaping expired entries first and, if
   * still at capacity, evicting least-recently-used sessions cleanly.
   */
  async function ensureSessionCapacity(now = Date.now()) {
    const { evictedSessions } = await reapExpired(now);
    while (sessions.size >= maxSessions) {
      let oldestId = null;
      let oldestAt = Infinity;
      for (const [id, entry] of sessions.entries()) {
        if ((entry.inFlightOps || 0) > 0) continue;
        const ts = entry.lastActiveAt ?? entry.createdAt ?? 0;
        if (ts < oldestAt) {
          oldestAt = ts;
          oldestId = id;
        }
      }
      if (!oldestId) break;
      const victim = sessions.get(oldestId);
      sessions.delete(oldestId);
      await closeEntrySafely(victim);
      evictedSessions.push(oldestId);
      totalEvictedLru += 1;
    }
    return evictedSessions;
  }

  async function acquireWarmProviderLocked(
    key,
    providerName,
    artifactRoot,
    { skipRiskScan = false, providerOptions = null, forceRefresh = false } = {}
  ) {
    const now = Date.now();
    const tFp0 = performance.now();
    const fp = await computeArtifactFingerprint(artifactRoot);
    const fingerprintMs = roundMs(performance.now() - tFp0);
    const existing = warmProviders.get(key);
    const runRiskScan = async () => {
      const tRisk0 = performance.now();
      const [rp, rrp] = await Promise.all([
        analyzeArtifactRisk(artifactRoot),
        typeof analyzeArtifactRiskByRoute === 'function'
          ? analyzeArtifactRiskByRoute(artifactRoot, { fingerprint: fp.fingerprint })
          : Promise.resolve(null)
      ]);
      return { riskProfile: rp, routeRiskProfile: rrp, riskScanMs: roundMs(performance.now() - tRisk0) };
    };
    if (existing) {
      existing.lastUsedAt = now;
      const changed = forceRefresh || existing.fingerprint !== fp.fingerprint;
      if (changed) {
        totalArtifactInvalidations += 1;
        if (typeof existing.provider.refreshArtifact === 'function') {
          const tBegin0 = performance.now();
          await existing.provider.refreshArtifact(artifactRoot, { forceRefresh });
          const providerBeginMs = roundMs(performance.now() - tBegin0);
          existing.fingerprint = fp.fingerprint;
          let riskScanMs = 0;
          if (!skipRiskScan) {
            const scanned = await runRiskScan();
            existing.riskProfile = scanned.riskProfile;
            existing.routeRiskProfile = scanned.routeRiskProfile;
            riskScanMs = scanned.riskScanMs;
          } else {
            existing.riskProfile = null;
            existing.routeRiskProfile = null;
          }
          return {
            provider: existing.provider,
            riskProfile: existing.riskProfile,
            routeRiskProfile: existing.routeRiskProfile,
            warmPoolHit: true,
            artifactChanged: true,
            artifactFingerprint: fp.fingerprint,
            warmKey: key,
            timings: { fingerprintMs, riskScanMs, providerBeginMs }
          };
        }
        if (isProviderInUse(existing.provider)) {
          warmProviders.delete(key);
          retiredProviders.add(existing.provider);
        } else {
          await disposeWarmEntry(key, existing);
        }
      } else {
        let riskScanMs = 0;
        if (!skipRiskScan) {
          const tRisk0 = performance.now();
          let didScan = false;
          if (!existing.riskProfile) {
            existing.riskProfile = await analyzeArtifactRisk(artifactRoot);
            didScan = true;
          }
          if (!existing.routeRiskProfile && typeof analyzeArtifactRiskByRoute === 'function') {
            existing.routeRiskProfile = await analyzeArtifactRiskByRoute(artifactRoot, { fingerprint: fp.fingerprint });
            didScan = true;
          }
          if (didScan) {
            riskScanMs = roundMs(performance.now() - tRisk0);
          }
        }
        return {
          provider: existing.provider,
          riskProfile: skipRiskScan ? null : existing.riskProfile,
          routeRiskProfile: skipRiskScan ? null : existing.routeRiskProfile,
          warmPoolHit: true,
          artifactChanged: false,
          artifactFingerprint: fp.fingerprint,
          warmKey: key,
          timings: { fingerprintMs, riskScanMs, providerBeginMs: 0 }
        };
      }
    }

    // Evict unused warm providers if pool is at capacity
    while (warmProviders.size >= warmPoolMaxSize) {
      let oldestKey = null;
      let oldestAt = Infinity;
      for (const [k, wp] of warmProviders.entries()) {
        if (isProviderInUse(wp.provider)) continue;
        const ts = wp.lastUsedAt ?? wp.createdAt ?? 0;
        if (ts < oldestAt) {
          oldestAt = ts;
          oldestKey = k;
        }
      }
      if (!oldestKey) break;
      await disposeWarmEntry(oldestKey, warmProviders.get(oldestKey));
    }

    const provider = getProviderInstance(providerName, providerOptions);
    let riskProfile = null;
    let routeRiskProfile = null;
    let riskScanMs = 0;
    let providerBeginMs = 0;
    try {
      const beginPromise = (async () => {
        if (typeof provider.beginRun !== 'function') return;
        const tB0 = performance.now();
        await provider.beginRun(artifactRoot);
        providerBeginMs = roundMs(performance.now() - tB0);
      })();
      const riskPromise = skipRiskScan ? Promise.resolve(null) : runRiskScan();
      const [, scanned] = await Promise.all([beginPromise, riskPromise]);
      if (scanned) {
        riskProfile = scanned.riskProfile;
        routeRiskProfile = scanned.routeRiskProfile;
        riskScanMs = scanned.riskScanMs;
      }
    } catch (err) {
      if (typeof provider?.dispose === 'function') {
        await provider.dispose().catch(() => {});
      }
      throw err;
    }

    const replaced = warmProviders.get(key);
    if (replaced && replaced.provider !== provider) {
      if (isProviderInUse(replaced.provider)) {
        retiredProviders.add(replaced.provider);
      } else {
        await disposeWarmEntry(key, replaced);
      }
    }
    warmProviders.set(key, {
      provider,
      riskProfile,
      routeRiskProfile,
      artifactRoot,
      providerName,
      providerOptions,
      fingerprint: fp.fingerprint,
      createdAt: now,
      lastUsedAt: now
    });
    return {
      provider,
      riskProfile,
      routeRiskProfile,
      warmPoolHit: false,
      artifactChanged: existing ? true : false,
      artifactFingerprint: fp.fingerprint,
      warmKey: key,
      timings: { fingerprintMs, riskScanMs, providerBeginMs }
    };
  }

  async function acquireWarmProvider(
    providerName,
    artifactRoot,
    options = {}
  ) {
    const key = buildWarmPoolKey(providerName, artifactRoot, options?.providerOptions || null);
    while (inFlightAcquires.has(key)) {
      await inFlightAcquires.get(key).catch(() => {});
    }
    const task = acquireWarmProviderLocked(key, providerName, artifactRoot, options);
    inFlightAcquires.set(key, task);
    try {
      return await task;
    } finally {
      if (inFlightAcquires.get(key) === task) {
        inFlightAcquires.delete(key);
      }
    }
  }

  async function releaseAllWarmProviders() {
    for (const [key, entry] of [...warmProviders.entries()]) {
      await disposeWarmEntry(key, entry);
    }
    for (const provider of [...retiredProviders]) {
      retiredProviders.delete(provider);
      if (typeof provider?.dispose === 'function') {
        try {
          await provider.dispose();
        } catch {
          // ignore dispose errors
        }
      }
    }
  }

  function registerSession(sessionId, entry) {
    const now = Date.now();
    entry.createdAt = now;
    entry.lastActiveAt = now;
    entry.inFlightOps = 0;
    entry._opChain = Promise.resolve();
    entry.tempFiles = entry.tempFiles instanceof Set ? entry.tempFiles : new Set();
    sessions.set(sessionId, entry);
  }

  function requireSession(sessionId) {
    const entry = sessions.get(sessionId);
    if (!entry) {
      throw new Error(`unknown or closed sessionId: ${sessionId}`);
    }
    const now = Date.now();
    if ((entry.inFlightOps || 0) === 0 && now - (entry.lastActiveAt || entry.createdAt || now) >= sessionIdleTtlMs) {
      sessions.delete(sessionId);
      void closeEntrySafely(entry);
      totalEvictedTtl += 1;
      throw new Error(`session expired due to idle timeout (${sessionIdleTtlMs}ms): ${sessionId}`);
    }
    entry.lastActiveAt = now;
    const warmKey = entry.warmKey || buildWarmPoolKey(entry.providerName, entry.artifactRoot, entry.providerOptions);
    const wp = warmProviders.get(warmKey);
    if (wp) wp.lastUsedAt = now;
    return entry;
  }

  function withSessionLock(sessionId, fn) {
    const entry = requireSession(sessionId);
    entry.inFlightOps = (entry.inFlightOps || 0) + 1;
    const prev = entry._opChain || Promise.resolve();
    const runTask = async () => {
      try {
        if (entry._closed || sessions.get(sessionId) !== entry) {
          throw new Error(`unknown or closed sessionId: ${sessionId}`);
        }
        const runNow = Date.now();
        entry.lastActiveAt = runNow;
        const warmKey = entry.warmKey || buildWarmPoolKey(entry.providerName, entry.artifactRoot, entry.providerOptions);
        const wp = warmProviders.get(warmKey);
        if (wp) wp.lastUsedAt = runNow;
        return await fn(entry);
      } finally {
        entry.inFlightOps = Math.max(0, (entry.inFlightOps || 1) - 1);
        entry.lastActiveAt = Date.now();
      }
    };
    const next = prev.catch(() => {}).then(runTask);
    entry._opChain = next.catch(() => {});
    return next;
  }

  async function closeSession(sessionId) {
    return withSessionLock(sessionId, async (entry) => {
      sessions.delete(sessionId);
      await closeEntrySafely(entry);
      return sessionId;
    });
  }

  async function closeAllSessions({ releasePool = false } = {}) {
    const closed = [];
    for (const [id, entry] of [...sessions.entries()]) {
      sessions.delete(id);
      await closeEntrySafely(entry);
      closed.push(id);
    }
    if (releasePool) {
      await releaseAllWarmProviders();
    }
    return closed;
  }

  // Unref'd periodic reaper so it never prevents clean Node process exit
  const intervalMs = Math.max(50, Math.min(reaperIntervalMs, Math.max(50, Math.floor(sessionIdleTtlMs / 2))));
  const reaperTimer = setInterval(() => {
    if (disposed) return;
    void reapExpired().catch(() => {});
  }, intervalMs);
  if (typeof reaperTimer.unref === 'function') reaperTimer.unref();

  async function disposeAll() {
    disposed = true;
    clearInterval(reaperTimer);
    return closeAllSessions({ releasePool: true });
  }

  function getStats() {
    return {
      activeSessions: sessions.size,
      warmProviders: warmProviders.size,
      maxSessions,
      sessionIdleTtlMs,
      warmPoolMaxSize,
      warmPoolTtlMs,
      totalEvictedLru,
      totalEvictedTtl,
      artifactInvalidations: totalArtifactInvalidations
    };
  }

  return {
    sessions,
    warmProviders,
    acquireWarmProvider,
    releaseAllWarmProviders,
    ensureSessionCapacity,
    registerSession,
    requireSession,
    withSessionLock,
    closeSession,
    closeAllSessions,
    reapExpired,
    disposeAll,
    getStats
  };
}
