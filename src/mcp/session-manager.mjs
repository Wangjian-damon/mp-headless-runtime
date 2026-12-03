/**
 * Bounded MCP session & warm provider pool manager.
 *
 * Prevents unbounded memory/Chromium growth in long-lived AI coding agent
 * sessions (Cursor / Claude Code / Codex) by enforcing:
 *   - MAX_SESSIONS with automatic LRU eviction of oldest idle sessions
 *   - SESSION_IDLE_TTL_MS periodic & on-demand idle session reaping
 *   - WARM_POOL_MAX_SIZE & WARM_POOL_TTL_MS eviction for unused pooled providers
 */

function parsePositiveInt(val, fallback) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

export function createMcpSessionManager({
  getProviderInstance,
  analyzeArtifactRisk,
  activeSessionStorage,
  maxSessions = parsePositiveInt(process.env.MP_MCP_MAX_SESSIONS, 8),
  sessionIdleTtlMs = parsePositiveInt(process.env.MP_MCP_SESSION_TTL_MS, 15 * 60 * 1000),
  warmPoolMaxSize = parsePositiveInt(process.env.MP_MCP_WARM_POOL_MAX, 4),
  warmPoolTtlMs = parsePositiveInt(process.env.MP_MCP_WARM_POOL_TTL_MS, 20 * 60 * 1000),
  reaperIntervalMs = 60 * 1000
} = {}) {
  const sessions = new Map();
  const warmProviders = new Map();
  let totalEvictedLru = 0;
  let totalEvictedTtl = 0;
  let disposed = false;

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

  async function acquireWarmProvider(providerName, artifactRoot, { skipRiskScan = false } = {}) {
    const now = Date.now();
    const key = `${providerName}:${artifactRoot}`;
    const existing = warmProviders.get(key);
    if (existing) {
      existing.lastUsedAt = now;
      if (!skipRiskScan && !existing.riskProfile) {
        existing.riskProfile = await analyzeArtifactRisk(artifactRoot);
      }
      return {
        provider: existing.provider,
        riskProfile: skipRiskScan ? null : existing.riskProfile,
        warmPoolHit: true
      };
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

    const provider = getProviderInstance(providerName);
    const [, riskProfile] = await Promise.all([
      typeof provider.beginRun === 'function' ? provider.beginRun(artifactRoot) : Promise.resolve(),
      skipRiskScan ? Promise.resolve(null) : analyzeArtifactRisk(artifactRoot)
    ]);
    warmProviders.set(key, {
      provider,
      riskProfile,
      artifactRoot,
      providerName,
      createdAt: now,
      lastUsedAt: now
    });
    return { provider, riskProfile, warmPoolHit: false };
  }

  async function releaseAllWarmProviders() {
    for (const [key, entry] of [...warmProviders.entries()]) {
      await disposeWarmEntry(key, entry);
    }
  }

  function registerSession(sessionId, entry) {
    const now = Date.now();
    entry.createdAt = now;
    entry.lastActiveAt = now;
    sessions.set(sessionId, entry);
  }

  function requireSession(sessionId) {
    const entry = sessions.get(sessionId);
    if (!entry) {
      throw new Error(`unknown or closed sessionId: ${sessionId}`);
    }
    const now = Date.now();
    if (now - (entry.lastActiveAt || entry.createdAt || now) >= sessionIdleTtlMs) {
      sessions.delete(sessionId);
      void closeEntrySafely(entry);
      totalEvictedTtl += 1;
      throw new Error(`session expired due to idle timeout (${sessionIdleTtlMs}ms): ${sessionId}`);
    }
    entry.lastActiveAt = now;
    const warmKey = `${entry.providerName}:${entry.artifactRoot}`;
    const wp = warmProviders.get(warmKey);
    if (wp) wp.lastUsedAt = now;
    return entry;
  }

  async function closeSession(sessionId) {
    const entry = requireSession(sessionId);
    sessions.delete(sessionId);
    await closeEntrySafely(entry);
    return sessionId;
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
      totalEvictedTtl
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
    closeSession,
    closeAllSessions,
    reapExpired,
    disposeAll,
    getStats
  };
}
