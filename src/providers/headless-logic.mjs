import path from 'node:path';
import { HeadlessTestingNodeHandle, MiniProgramScreen, MiniProgramUser, createLogicalNode } from '../core/simulator-adapter.mjs';
import { installSessionInterceptors } from '../core/network-mocks.mjs';
import { prepareArtifactForSimulator } from '../core/artifact-resolver.mjs';
import { serializeDiagnostics, serializeDiagnosticValue } from '../core/evidence.mjs';
import { collectSensitiveValues, redactForEvidence, sanitizeStateForTrace } from '../core/redaction.mjs';
import { launchWithFidelity, createCachedFidelityProject, resolveChangeTargetHandle } from '../core/fidelity-shims.mjs';

function encodeChunks(chunks) {
  if (!Array.isArray(chunks) || chunks.length === 0) return undefined;
  const encoder = new TextEncoder();
  return chunks.map((ch) => {
    const raw = typeof ch === 'string' ? ch : ch.data;
    const delay = typeof ch === 'object' && ch !== null ? (ch.delay ?? 0) : 0;
    const buf = typeof raw === 'string'
      ? encoder.encode(raw).buffer
      : raw instanceof ArrayBuffer
      ? raw
      : encoder.encode(JSON.stringify(raw)).buffer;
    return { data: buf, delay };
  });
}

function buildRequestMockRules(mocks = []) {
  const counters = new Map();
  return mocks.map((rule, idx) => {
    const pattern = rule.urlRegex
      ? new RegExp(rule.urlRegex)
      : typeof rule.url === 'string' && rule.url
      ? new RegExp(escapeRegex(rule.url))
      : rule.url;
    const encodedChunks = encodeChunks(rule.chunks);
    return {
      url: pattern,
      method: rule.method,
      delay: rule.delay ?? 0,
      statusCode: rule.statusCode ?? 200,
      headersStatusCode: rule.headersStatusCode,
      chunks: encodedChunks,
      error: rule.error,
      response: () => {
        const wrapBody = (payload) => ({
          data: payload,
          statusCode: rule.statusCode ?? 200,
          header: rule.header ?? { 'content-type': encodedChunks ? 'text/event-stream' : 'application/json' }
        });
        if (Array.isArray(rule.sequence) && rule.sequence.length > 0) {
          const count = counters.get(idx) ?? 0;
          counters.set(idx, count + 1);
          const selected = rule.sequence[Math.min(count, rule.sequence.length - 1)];
          if (selected && selected.__networkError) {
            throw new Error(selected.__networkError);
          }
          return wrapBody(selected);
        }
        return wrapBody(rule.response ?? (encodedChunks ? '' : {}));
      }
    };
  });
}

async function settleMs(ms = 60) {
  await new Promise((r) => setTimeout(r, ms));
}

function escapeRegex(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function pickAtIndex(list, step) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const rawIdx = step.nth ?? step.index ?? 0;
  const idx = rawIdx < 0 ? list.length + rawIdx : rawIdx;
  return list[idx] || null;
}

function collectSubtreeNodeIds(root, targetNodeId) {
  if (!root || !targetNodeId) return null;
  let found = null;
  const find = (node) => {
    if (!node || typeof node !== 'object' || found) return;
    if (node.nodeId === targetNodeId) {
      found = node;
      return;
    }
    if (Array.isArray(node.children)) {
      for (const ch of node.children) find(ch);
    }
  };
  find(root);
  if (!found) return null;
  const ids = new Set();
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (node.nodeId) ids.add(node.nodeId);
    if (Array.isArray(node.children)) {
      for (const ch of node.children) walk(ch);
    }
  };
  walk(found);
  return ids;
}

function hasNonEmptyAttr(attrs, name) {
  const val = attrs?.[name];
  return typeof val === 'string' && val.trim().length > 0;
}

function hasDirectTapHandler(attrs = {}) {
  return Boolean(
    hasNonEmptyAttr(attrs, 'data-sim-tap') ||
      hasNonEmptyAttr(attrs, 'bindtap') ||
      hasNonEmptyAttr(attrs, 'bind:tap') ||
      hasNonEmptyAttr(attrs, 'catchtap') ||
      hasNonEmptyAttr(attrs, 'catch:tap') ||
      hasNonEmptyAttr(attrs, 'mut-bind:tap') ||
      hasNonEmptyAttr(attrs, 'mut-bindtap') ||
      hasNonEmptyAttr(attrs, 'data-mp-tap-handler')
  );
}

function hasCatchTapHandler(attrs = {}) {
  return Boolean(hasNonEmptyAttr(attrs, 'catchtap') || hasNonEmptyAttr(attrs, 'catch:tap'));
}

function isHiddenSubtreeNode(attrs = {}) {
  if (!attrs || typeof attrs !== 'object') return false;
  if (Object.prototype.hasOwnProperty.call(attrs, 'hidden')) {
    const raw = attrs.hidden;
    if (raw === true || raw === 'true' || raw === '1') return true;
  }
  const style = typeof attrs.style === 'string' ? attrs.style : '';
  if (style && /(?:^|;)\s*display\s*:\s*none\b/i.test(style)) {
    return true;
  }
  return false;
}

function findRenderedDomNodeById(renderedOrRoot, targetNodeId, session = null) {
  if (!renderedOrRoot || !targetNodeId) return null;
  const resolvedId = typeof session?.__toFullSimNodeId === 'function' ? session.__toFullSimNodeId(targetNodeId) : targetNodeId;
  if (renderedOrRoot.__nodeById instanceof Map) {
    const hit = renderedOrRoot.__nodeById.get(resolvedId) ?? renderedOrRoot.__nodeById.get(targetNodeId);
    if (hit) return hit;
  }
  const root = renderedOrRoot.root ?? renderedOrRoot;
  if (!root || typeof root !== 'object') return null;
  const stack = [root];
  while (stack.length > 0) {
    const cur = stack.pop();
    if (!cur || typeof cur !== 'object') continue;
    const nid = cur.attribs?.['data-sim-node'] || cur.nodeId;
    if (nid === resolvedId || nid === targetNodeId) return cur;
    if (Array.isArray(cur.children)) {
      for (let i = cur.children.length - 1; i >= 0; i -= 1) {
        stack.push(cur.children[i]);
      }
    }
  }
  return null;
}

const DIRECT_SIM_NODE_SELECTOR_RE = /^\[\s*data-sim-node\s*=\s*(?:"([^"]+)"|'([^']+)')\s*\]$/;

function extractDirectSimNodeId(step) {
  if (typeof step?.nodeId === 'string' && step.nodeId.trim()) {
    return step.nodeId.trim();
  }
  if (typeof step?.selector === 'string') {
    const m = DIRECT_SIM_NODE_SELECTOR_RE.exec(step.selector.trim());
    if (m) return m[1] ?? m[2] ?? null;
  }
  return null;
}

function collectDomNodeText(node) {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') return String(node.data ?? '');
  if (!Array.isArray(node.children)) return '';
  let out = '';
  for (const ch of node.children) out += collectDomNodeText(ch);
  return out;
}

function collectVisibleDomNodeText(node) {
  if (!node || typeof node !== 'object') return '';
  if (node.type === 'text') return String(node.data ?? '');
  const attrs = node.attribs || node.attrs || node.attributes || {};
  if (isHiddenSubtreeNode(attrs)) return '';
  if (!Array.isArray(node.children)) return '';
  let out = '';
  for (const ch of node.children) out += collectVisibleDomNodeText(ch);
  return out;
}

/**
 * When tapping a custom component host (`data-sim-component="..."`, e.g. Vant `<van-button bind:click>`,
 * `<van-switch bind:change>`, `<van-cell>`, TDesign `<t-button>` / `<t-switch>`), real user touches
 * hit the interactive descendant inside the component template rather than the inert host wrapper.
 * Delegates cleanly without double-firing when the host lacks a tap handler or when an inner child
 * intercepts via `catch:tap` (preserving component `disabled`/`loading` guards), while skipping
 * hidden subtrees (such as `hidden="true"` modal/action-sheet masks).
 */
function resolveCustomComponentTapTarget(renderedOrRoot, targetNode, session = null) {
  if (!renderedOrRoot || !targetNode?.nodeId) return targetNode;

  const hostNode = findRenderedDomNodeById(renderedOrRoot, targetNode.nodeId, session);
  if (!hostNode) return targetNode;

  const hostAttrs = hostNode.attribs || hostNode.attrs || hostNode.attributes || {};
  if (!hostAttrs['data-sim-component'] || !Array.isArray(hostNode.children) || hostNode.children.length === 0) {
    return targetNode;
  }

  const hostHasTap = hasDirectTapHandler(hostAttrs);
  if (hostHasTap) {
    // Only delegate a host-bound tap to an inner `catchtap` element when it is the sole
    // visible root wrapper of the component (e.g. TDesign `<t-btn>` wrapping `<button catch:tap>`),
    // never to a nested sub-action sibling (such as a delete icon inside a clickable card).
    let curChildren = hostNode.children;
    let soleRootCatch = null;
    while (Array.isArray(curChildren)) {
      const visibleChildren = curChildren.filter((c) => {
        if (!c || typeof c !== 'object') return false;
        if (c.type === 'text') return Boolean(String(c.data || '').trim());
        const a = c.attribs || c.attrs || c.attributes || {};
        return !isHiddenSubtreeNode(a);
      });
      if (visibleChildren.length !== 1 || visibleChildren[0].type === 'text') break;
      const only = visibleChildren[0];
      const attrs = only.attribs || only.attrs || only.attributes || {};
      const nid = attrs['data-sim-node'] || only.nodeId;
      if (nid && nid !== targetNode.nodeId && hasCatchTapHandler(attrs)) {
        soleRootCatch = { nodeId: nid, tag: only.name || only.tag || only.tagName || '', attrs };
        break;
      }
      curChildren = only.children;
    }
    if (!soleRootCatch) return targetNode;
    return {
      nodeId: soleRootCatch.nodeId,
      tagName: soleRootCatch.tag || targetNode.tagName,
      attributes: soleRootCatch.attrs
    };
  }

  let firstTapChild = null;
  let firstButtonChild = null;

  const scan = (cur) => {
    if (!cur || typeof cur !== 'object') return;
    const attrs = cur.attribs || cur.attrs || cur.attributes || {};
    if (isHiddenSubtreeNode(attrs)) return;
    const tag = cur.name || cur.tag || cur.tagName || '';
    const nid = attrs['data-sim-node'] || cur.nodeId;
    if (nid && nid !== targetNode.nodeId) {
      if (!firstTapChild && hasDirectTapHandler(attrs)) firstTapChild = { nodeId: nid, tag, attrs };
      if (!firstButtonChild && tag === 'button') firstButtonChild = { nodeId: nid, tag, attrs };
    }
    if (Array.isArray(cur.children)) {
      for (const ch of cur.children) scan(ch);
    }
  };
  for (const ch of hostNode.children) scan(ch);

  const chosen = firstTapChild || firstButtonChild || null;
  if (!chosen) return targetNode;
  return {
    nodeId: chosen.nodeId,
    tagName: chosen.tag || targetNode.tagName,
    attributes: chosen.attrs
  };
}

function hasDirectInputHandler(attrs = {}) {
  return Boolean(
    hasNonEmptyAttr(attrs, 'bindinput') ||
      hasNonEmptyAttr(attrs, 'bind:input') ||
      hasNonEmptyAttr(attrs, 'catchinput') ||
      hasNonEmptyAttr(attrs, 'catch:input')
  );
}

/**
 * When `.input()` / `.blur()` / `.confirm()` targets a custom component wrapper (e.g. TDesign `<t-input>`,
 * Vant `<van-field>`, or custom `<input-control>`) that exposes the same `placeholder` attribute as its
 * inner native `<input>` / `<textarea>`, auto-drills into the visible native input descendant so
 * `page.getByPlaceholder(...).input(...)` works cleanly without throwing `No input binding was found`.
 */
function resolveCustomComponentInputTarget(renderedOrRoot, targetNode, step = null, session = null) {
  if (!renderedOrRoot || !targetNode?.nodeId) return targetNode;
  const hostNode = findRenderedDomNodeById(renderedOrRoot, targetNode.nodeId, session);
  if (!hostNode) return targetNode;

  const hostTag = String(hostNode.name || hostNode.tag || hostNode.tagName || '').toLowerCase();
  const hostAttrs = hostNode.attribs || hostNode.attrs || hostNode.attributes || {};
  if (hostTag === 'input' || hostTag === 'textarea' || (!hostAttrs['data-sim-component'] && hasDirectInputHandler(hostAttrs))) {
    return targetNode;
  }
  if (!Array.isArray(hostNode.children) || hostNode.children.length === 0) {
    return targetNode;
  }

  const wantedPlaceholder = typeof step?.placeholder === 'string' ? step.placeholder : null;
  let exactPlaceholderInput = null;
  let firstBoundInput = null;
  let firstNativeInput = null;

  const scan = (cur) => {
    if (!cur || typeof cur !== 'object') return;
    const attrs = cur.attribs || cur.attrs || cur.attributes || {};
    if (isHiddenSubtreeNode(attrs)) return;
    const tag = String(cur.name || cur.tag || cur.tagName || '').toLowerCase();
    const nid = attrs['data-sim-node'] || cur.nodeId;
    if (nid && nid !== targetNode.nodeId && (tag === 'input' || tag === 'textarea')) {
      const rec = { nodeId: nid, tag, attrs };
      if (!firstNativeInput) firstNativeInput = rec;
      if (!firstBoundInput && hasDirectInputHandler(attrs)) firstBoundInput = rec;
      if (
        wantedPlaceholder !== null &&
        !exactPlaceholderInput &&
        String(attrs.placeholder ?? '') === wantedPlaceholder
      ) {
        exactPlaceholderInput = rec;
      }
    }
    if (Array.isArray(cur.children)) {
      for (const ch of cur.children) scan(ch);
    }
  };
  for (const ch of hostNode.children) scan(ch);

  const chosen = exactPlaceholderInput || firstBoundInput || firstNativeInput || null;
  if (!chosen) return targetNode;
  return {
    nodeId: chosen.nodeId,
    tagName: chosen.tag || targetNode.tagName,
    attributes: chosen.attrs
  };
}

export function createHeadlessLogicProvider() {
  let activeRun = null;

  return {
    name: 'headless-logic',
    evidenceLevel: 'HEADLESS_LOGIC',
    _workerSpec: { name: 'headless-logic', options: {} },
    capabilities() {
      return {
        logic: true,
        navigation: true,
        requestLog: true,
        storage: true,
        runtimeIdentity: true,
        hostFeedback: true,
        screenshot: false,
        layout: false,
        actionabilityHitTest: false,
        nativeFidelity: false,
        parallelSafe: true
      };
    },
    async beginRun(artifactRoot) {
      const root = path.resolve(artifactRoot);
      if (activeRun && activeRun.root === root) return;
      if (activeRun) await this.dispose();
      const prepared = await prepareArtifactForSimulator(root);
      try {
        const cachedProject = createCachedFidelityProject(prepared.launchProjectPath);
        activeRun = { root, prepared, cachedProject };
      } catch (err) {
        await prepared.cleanup();
        throw err;
      }
    },
    async refreshArtifact(artifactRoot) {
      const root = path.resolve(artifactRoot);
      if (!activeRun || activeRun.root !== root) {
        await this.beginRun(root);
        return;
      }
      const prevPrepared = activeRun.prepared;
      const prepared = await prepareArtifactForSimulator(root);
      try {
        const cachedProject = createCachedFidelityProject(prepared.launchProjectPath);
        activeRun = { root, prepared, cachedProject };
      } catch (err) {
        await prepared.cleanup().catch(() => {});
        throw err;
      }
      await prevPrepared?.cleanup?.().catch(() => {});
    },
    async dispose() {
      if (!activeRun) return;
      const run = activeRun;
      activeRun = null;
      await run.prepared.cleanup();
    },
    async open(artifactRoot, testCase, runtimeOptions = {}) {
      const root = path.resolve(artifactRoot);
      const useRunCache = Boolean(activeRun && activeRun.root === root);
      const prepared = useRunCache ? activeRun.prepared : await prepareArtifactForSimulator(root);
      const cleanupPrepared = async () => {
        if (!useRunCache) await prepared.cleanup();
      };
      const caseReqMocks = testCase.mocks?.request ?? [];
      const replayReqMocks = runtimeOptions.replayMocks ?? [];
      const explicitRawMocks = [...caseReqMocks, ...replayReqMocks];
      const sharedPrefix =
        typeof runtimeOptions.sharedMockPrefixCount === 'number'
          ? Math.max(0, Math.min(runtimeOptions.sharedMockPrefixCount, caseReqMocks.length))
          : 0;
      const ownCountRaw =
        typeof runtimeOptions.ownRequestMockCountsByCaseId?.[testCase.id] === 'number'
          ? runtimeOptions.ownRequestMockCountsByCaseId[testCase.id]
          : typeof testCase.__ownRequestMockCount === 'number'
          ? testCase.__ownRequestMockCount
          : caseReqMocks.length - sharedPrefix;
      const ownCount = Math.max(0, Math.min(ownCountRaw, caseReqMocks.length));
      const mockRuleScopes = [
        ...caseReqMocks.map((_, idx) => {
          if (sharedPrefix > 0) return idx < sharedPrefix ? 'shared' : 'case';
          return idx < ownCount ? 'case' : 'shared';
        }),
        ...replayReqMocks.map(() => 'replay')
      ];
      const mockRules = buildRequestMockRules(explicitRawMocks);
      const passthroughLogs = [];
      const mockRequestTimings = [];
      const usedWxStubs = [];
      const mergedWxApiMocks = {
        ...(runtimeOptions.wxApiMocks || {}),
        ...(testCase.mocks?.wxApi || {})
      };

      const mergedSystemInfo = {
        ...(runtimeOptions.systemInfo || {}),
        ...(testCase.systemInfo || {})
      };
      const bootMode =
        testCase.bootMode || runtimeOptions.bootMode || 'entry-navigate';
      if (bootMode !== 'entry-navigate' && bootMode !== 'direct') {
        throw new Error(`invalid bootMode "${bootMode}" (expected "entry-navigate" | "direct")`);
      }

      let handle;
      try {
        handle = await launchWithFidelity({
          projectPath: prepared.launchProjectPath,
          project: useRunCache ? activeRun.cachedProject : null,
          systemInfo: Object.keys(mergedSystemInfo).length ? mergedSystemInfo : null,
          // Default 'entry-navigate' boots app.json's entry page first (preserving login guards / global context
          // initialized on the entry page, matching v0.13 semantics), then reLaunches to testCase.route.
          // Opt-in 'direct' skips the entry page for faster cold boot when entry-page lifecycles are unnecessary.
          initialRoute: bootMode === 'direct' ? (testCase.route || null) : null,
          configureSession(session) {
            if (testCase.storage && typeof testCase.storage === 'object') {
              for (const [k, v] of Object.entries(testCase.storage)) {
                session.callWxMethod('setStorageSync', k, v);
              }
            }
            for (const rule of mockRules) {
              session.mockRequest(rule);
            }
            if (testCase.mocks?.modal) {
              const modals = Array.isArray(testCase.mocks.modal) ? testCase.mocks.modal : [testCase.mocks.modal];
              for (const m of modals) session.mockModal(m);
            }
            if (testCase.mocks?.actionSheet) {
              const sheets = Array.isArray(testCase.mocks.actionSheet) ? testCase.mocks.actionSheet : [testCase.mocks.actionSheet];
              for (const s of sheets) session.mockActionSheet(s);
            }
            installSessionInterceptors(session, {
              networkMode: runtimeOptions.networkMode || 'mock',
              allowHosts: runtimeOptions.allowHosts || [],
              explicitRules: explicitRawMocks,
              caseMockCount: caseReqMocks.length,
              ruleScopes: mockRuleScopes,
              passthroughLogs,
              mockRequestTimings,
              wxApiMocks: Object.keys(mergedWxApiMocks).length ? mergedWxApiMocks : null,
              usedWxStubs
            });
            runtimeOptions.configureSessionHook?.(session);
          }
        });
      } catch (err) {
        await cleanupPrepared();
        throw err;
      }
      const session = handle.session;

      const currentPages = session.getCurrentPages();
      const currentRoute = currentPages.length ? `/${currentPages[currentPages.length - 1].route.replace(/^\//, '')}` : null;
      const targetRouteRaw = typeof testCase.route === 'string' && testCase.route.trim() ? testCase.route.trim() : null;
      const targetRouteNorm = targetRouteRaw ? (targetRouteRaw.startsWith('/') ? targetRouteRaw : `/${targetRouteRaw}`) : null;
      const targetRoutePath = targetRouteNorm ? targetRouteNorm.split('?')[0] : null;
      const hasQuery = Boolean(targetRouteNorm && targetRouteNorm.includes('?'));
      if (targetRouteNorm && (currentRoute !== targetRoutePath || (bootMode === 'entry-navigate' && hasQuery))) {
        if (bootMode === 'entry-navigate') {
          const entrySettle = typeof testCase.entrySettleMs === 'number' ? testCase.entrySettleMs : 15;
          if (entrySettle > 0) await settleMs(entrySettle);
        }
        await handle.reLaunch(targetRouteNorm);
      }

      async function waitForStable({ timeoutMs = 1200, stableFrames = 2, pollMs = 15 } = {}) {
        const deadline = Date.now() + timeoutMs;
        let lastRender = null;
        let lastEpoch = -1;
        let lastRoute = null;
        let sameCount = 0;
        const interval = Math.max(5, Math.min(50, Number(pollMs) || 15));

        while (Date.now() <= deadline) {
          const isDirty = typeof session.__isRenderDirty === 'function' ? session.__isRenderDirty() : true;
          let curRender = lastRender;
          if (!curRender || isDirty || (session.__renderEpoch ?? 0) !== lastEpoch) {
            try {
              curRender = session.renderCurrentPage();
            } catch {
              curRender = null;
            }
          }
          const curEpoch = session.__renderEpoch ?? 0;
          const curRoute = session.currentPageInstance?.route ?? null;
          const stillDirty = typeof session.__isRenderDirty === 'function' ? session.__isRenderDirty() : false;

          if (
            curRender?.root &&
            !stillDirty &&
            curRender === lastRender &&
            curEpoch === lastEpoch &&
            curRoute === lastRoute
          ) {
            sameCount += 1;
            if (sameCount >= stableFrames) return true;
          } else {
            lastRender = curRender;
            lastEpoch = curEpoch;
            lastRoute = curRoute;
            sameCount = 0;
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await settleMs(Math.min(interval, remaining));
        }
        return false;
      }

      async function waitForAdaptiveQuiescence({
        maxSettleMs = 4000,
        quietWindowMs = 60,
        pollMs = 15
      } = {}) {
        const started = Date.now();
        const budgetMs =
          typeof maxSettleMs === 'number' && Number.isFinite(maxSettleMs)
            ? Math.max(0, maxSettleMs)
            : 4000;
        const deadline = started + budgetMs;
        const quietTarget = Math.max(0, Number.isFinite(Number(quietWindowMs)) ? Number(quietWindowMs) : 60);
        const interval = Math.max(5, Math.min(40, Number(pollMs) || 15));
        let lastRender = null;
        let lastEpoch = -1;
        let lastRoute = null;
        let quietSince = null;
        let cleanFrames = 0;

        while (Date.now() <= deadline) {
          if (session.isClosed) {
            return {
              converged: false,
              strategy: 'adaptive',
              elapsedMs: Date.now() - started,
              inFlightRequests: 0,
              activeShortTimers: 0,
              reason: 'closed'
            };
          }
          const isDirty = typeof session.__isRenderDirty === 'function' ? session.__isRenderDirty() : true;
          let curRender = lastRender;
          if (!curRender || isDirty || (session.__renderEpoch ?? 0) !== lastEpoch) {
            try {
              curRender = session.renderCurrentPage();
            } catch {
              curRender = null;
            }
          }
          const inFlight = typeof session.__getInFlightRequestCount === 'function' ? session.__getInFlightRequestCount() : 0;
          const shortTimers = typeof session.__getActiveShortTimerCount === 'function' ? session.__getActiveShortTimerCount() : 0;
          const pendingNextTicks =
            typeof session.__getPendingNextTickCount === 'function' ? session.__getPendingNextTickCount() : 0;
          const stillDirty = typeof session.__isRenderDirty === 'function' ? session.__isRenderDirty() : false;
          const curEpoch = session.__renderEpoch ?? 0;
          const curRoute = session.currentPageInstance?.route ?? null;
          const now = Date.now();

          const quiescentNow =
            inFlight === 0 &&
            shortTimers === 0 &&
            pendingNextTicks === 0 &&
            !stillDirty &&
            Boolean(curRender?.root) &&
            curRender === lastRender &&
            curEpoch === lastEpoch &&
            curRoute === lastRoute;

          if (quiescentNow) {
            if (quietSince === null) quietSince = now;
            cleanFrames += 1;
            if (cleanFrames >= 2 && now - quietSince >= quietTarget) {
              return {
                converged: true,
                strategy: 'adaptive',
                elapsedMs: now - started,
                inFlightRequests: 0,
                activeShortTimers: 0,
                reason: 'quiescent'
              };
            }
          } else {
            quietSince = null;
            cleanFrames = 0;
            lastRender = curRender;
            lastEpoch = curEpoch;
            lastRoute = curRoute;
          }

          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await settleMs(Math.min(interval, remaining));
        }
        return {
          converged: false,
          strategy: 'adaptive',
          elapsedMs: Date.now() - started,
          inFlightRequests: typeof session.__getInFlightRequestCount === 'function' ? session.__getInFlightRequestCount() : 0,
          activeShortTimers: typeof session.__getActiveShortTimerCount === 'function' ? session.__getActiveShortTimerCount() : 0,
          reason: 'timeout'
        };
      }

      const settleStrategy = testCase.settleStrategy || runtimeOptions.settleStrategy || 'auto';
      let lastQuiescenceInfo = null;
      if (settleStrategy === 'adaptive') {
        lastQuiescenceInfo = await waitForAdaptiveQuiescence({
          maxSettleMs: testCase.maxSettleMs ?? runtimeOptions.maxSettleMs ?? 4000,
          quietWindowMs: testCase.quietWindowMs ?? runtimeOptions.quietWindowMs ?? 60
        });
      } else if (settleStrategy === 'fixed' || typeof testCase.initialSettleMs === 'number') {
        const fixedMs = typeof testCase.initialSettleMs === 'number' ? Math.max(0, testCase.initialSettleMs) : 0;
        if (fixedMs > 0) await settleMs(fixedMs);
        lastQuiescenceInfo = { converged: true, strategy: 'fixed', elapsedMs: fixedMs, reason: 'fixed-delay' };
      } else {
        const stable = await waitForStable({ timeoutMs: 800, stableFrames: 2, pollMs: 20 });
        lastQuiescenceInfo = { converged: stable, strategy: 'auto', reason: stable ? 'render-stable' : 'timeout' };
      }

      function buildLightweightPageSnapshot(page, rendered) {
        const tree = rendered || session.renderCurrentPage();
        if (!tree.__lightLogicalRoot) {
          const rootNode = tree.root?.type === 'root' ? (tree.root.children?.[0] ?? tree.root) : tree.root;
          tree.__lightLogicalRoot = createLogicalNode(rootNode);
        }
        return {
          data: page.page?.data ?? {},
          path: page.path,
          query: page.query,
          root: tree.__lightLogicalRoot,
          get wxml() {
            return tree.wxml;
          }
        };
      }

      async function getScreenAndUser(preRendered = null) {
        const page = await handle.currentPage();
        if (!page) throw new Error('no active current page');
        const rendered = preRendered || session.renderCurrentPage();
        const snap = buildLightweightPageSnapshot(page, rendered);
        const screen = new MiniProgramScreen(page, snap);
        const user = new MiniProgramUser(page, screen, async () => {
          await waitForStable({ timeoutMs: 600, stableFrames: 2, pollMs: 15 });
        });
        return { page, screen, user, snap, rendered };
      }

      async function queryAllMatchingNodes(page, screen, snap, step, allowedNodeIds = null, preRendered = null) {
        let scopeIds = allowedNodeIds;
        if (!scopeIds && step.within && typeof step.within === 'object') {
          const container = await queryTargetNode(page, screen, snap, step.within, preRendered);
          if (!container?.nodeId) return [];
          scopeIds = collectSubtreeNodeIds(snap?.root, container.nodeId);
          if (!scopeIds || scopeIds.size === 0) return [];
        }

        const filterScope = (nodes) =>
          scopeIds ? nodes.filter((n) => n?.nodeId && scopeIds.has(n.nodeId)) : nodes;

        const rawDirectNodeId = extractDirectSimNodeId(step);
        if (rawDirectNodeId) {
          const directNodeId =
            typeof session.__toFullSimNodeId === 'function'
              ? session.__toFullSimNodeId(rawDirectNodeId)
              : rawDirectNodeId;
          if (scopeIds && !scopeIds.has(directNodeId)) return [];
          const rendered = preRendered || session.renderCurrentPage();
          const domNode = findRenderedDomNodeById(rendered, directNodeId, session);
          if (domNode) {
            const pageRootHandle = await page.$('page');
            const directHandle = pageRootHandle?.interactions
              ? new HeadlessTestingNodeHandle(domNode, pageRootHandle.interactions)
              : null;
            const attribs = domNode.attribs ?? {};
            return [
              {
                nodeId: attribs['data-sim-node'] ?? directNodeId,
                tagName: domNode.name ?? '',
                role: attribs.role ?? attribs['aria-role'] ?? '',
                textContent: collectDomNodeText(domNode),
                attributes: attribs,
                ...(directHandle ? { _handle: directHandle } : {})
              }
            ];
          }
          // Fall back to selector lookup (e.g. unprojected slot nodes visible only via inspection tree)
          if (!step.selector) return [];
        }
        if (step.selector) {
          const handles = await page.$$(step.selector);
          const wrapped = [];
          for (const h of handles) {
            const attribs = h.node?.attribs ?? {};
            const nodeId = attribs['data-sim-node'] ?? null;
            if (scopeIds && (!nodeId || !scopeIds.has(nodeId))) continue;
            wrapped.push({
              nodeId,
              tagName: h.node?.name ?? '',
              role: attribs.role ?? attribs['aria-role'] ?? '',
              textContent: await h.text(),
              attributes: attribs,
              _handle: h
            });
          }
          return wrapped;
        }
        if (step.id) {
          const byAttr = filterScope(screen.queryAllByAttribute('id', step.id));
          if (byAttr.length > 0) return byAttr;
          const handles = await page.$$(`#${step.id}`);
          const wrapped = [];
          for (const h of handles) {
            const attribs = h.node?.attribs ?? {};
            const nodeId = attribs['data-sim-node'] ?? null;
            if (scopeIds && (!nodeId || !scopeIds.has(nodeId))) continue;
            wrapped.push({
              nodeId,
              tagName: h.node?.name ?? '',
              role: attribs.role ?? attribs['aria-role'] ?? '',
              textContent: await h.text(),
              attributes: attribs,
              _handle: h
            });
          }
          return wrapped;
        }
        if (step.role) {
          return filterScope(screen.queryAllByRole(step.role, step.name ? { name: step.name } : undefined));
        }
        if (step.placeholder) {
          return filterScope(screen.queryAllByAttribute('placeholder', step.placeholder));
        }
        if (step.dataKey) {
          return filterScope(screen.queryAllByAttribute('data-key', step.dataKey));
        }
        if (step.className) {
          return filterScope(
            screen.queryAllByAttribute('class', new RegExp(`(^|\\s)${escapeRegex(step.className)}(\\s|$)`))
          );
        }
        if (step.text) {
          return filterScope(screen.queryAllByText(step.text));
        }
        throw new Error('unsupported locator for headless-logic');
      }

      async function queryTargetNode(page, screen, snap, step, preRendered = null) {
        const matches = await queryAllMatchingNodes(page, screen, snap, step, null, preRendered);
        return pickAtIndex(matches, step);
      }

      async function waitForTargetNode(step) {
        // Fast path: reuse pre-resolved nodeId from browser-visual assertActionable on identical render epoch
        if (
          step?._resolvedNodeId &&
          step._resolvedEpoch === (session.__renderEpoch ?? 0) &&
          !(typeof session.__isRenderDirty === 'function' && session.__isRenderDirty())
        ) {
          const rendered = session.renderCurrentPage();
          const domNode = findRenderedDomNodeById(rendered, step._resolvedNodeId, session);
          if (domNode) {
            const page = await handle.currentPage();
            const pageRootHandle = page ? await page.$('page') : null;
            const directHandle = pageRootHandle?.interactions
              ? new HeadlessTestingNodeHandle(domNode, pageRootHandle.interactions)
              : null;
            const attribs = domNode.attribs ?? {};
            return {
              page,
              rendered,
              node: {
                nodeId: attribs['data-sim-node'] ?? step._resolvedNodeId,
                tagName: domNode.name ?? '',
                role: attribs.role ?? attribs['aria-role'] ?? '',
                textContent: collectDomNodeText(domNode),
                attributes: attribs,
                ...(directHandle ? { _handle: directHandle } : {})
              }
            };
          }
        }

        const timeoutMs = step.timeoutMs ?? 2000;
        const deadline = Date.now() + timeoutMs;
        let lastCheckedRender = null;
        let lastCheckedEpoch = -1;
        const directIdOnly = Boolean(extractDirectSimNodeId(step) && !step.within);

        while (Date.now() <= deadline) {
          const isDirty = typeof session.__isRenderDirty === 'function' ? session.__isRenderDirty() : true;
          const curEpoch = session.__renderEpoch ?? 0;
          if (!lastCheckedRender || isDirty || curEpoch !== lastCheckedEpoch) {
            let currentRender = null;
            try {
              currentRender = session.renderCurrentPage();
            } catch {
              currentRender = null;
            }
            lastCheckedEpoch = session.__renderEpoch ?? 0;
            if (currentRender && currentRender !== lastCheckedRender) {
              lastCheckedRender = currentRender;
              if (directIdOnly) {
                const rawId = extractDirectSimNodeId(step);
                const fullId =
                  typeof session.__toFullSimNodeId === 'function' ? session.__toFullSimNodeId(rawId) : rawId;
                const domNode = findRenderedDomNodeById(currentRender, fullId, session);
                if (domNode) {
                  const page = await handle.currentPage();
                  const pageRootHandle = page ? await page.$('page') : null;
                  const directHandle = pageRootHandle?.interactions
                    ? new HeadlessTestingNodeHandle(domNode, pageRootHandle.interactions)
                    : null;
                  const attribs = domNode.attribs ?? {};
                  return {
                    page,
                    rendered: currentRender,
                    node: {
                      nodeId: attribs['data-sim-node'] ?? fullId,
                      tagName: domNode.name ?? '',
                      role: attribs.role ?? attribs['aria-role'] ?? '',
                      textContent: collectDomNodeText(domNode),
                      attributes: attribs,
                      ...(directHandle ? { _handle: directHandle } : {})
                    }
                  };
                }
              }
              const ctx = await getScreenAndUser(currentRender);
              const node = await queryTargetNode(ctx.page, ctx.screen, ctx.snap, step, currentRender);
              if (node) return { ...ctx, node };
            }
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          await settleMs(Math.min(20, remaining));
        }
        const desc = step.nodeId
          ? `nodeId=${step.nodeId}`
          : step.selector
          ? `selector=${step.selector}`
          : step.id
          ? `id=${step.id}`
          : step.role
          ? `role=${step.role} name=${step.name ?? ''}`
          : step.placeholder
          ? `placeholder=${step.placeholder}`
          : step.dataKey
          ? `data-key=${step.dataKey}`
          : step.className
          ? `className=${step.className}`
          : `text=${step.text ?? ''}`;
        const withinDesc = step.within ? ` within=${JSON.stringify(step.within)}` : '';
        throw new Error(`timeout (${timeoutMs}ms) waiting for target node: ${desc}${withinDesc}`);
      }

      async function resolveLiveHandle(page, user, node, rendered = null) {
        if (node?._handle) return node._handle;
        if (node?.nodeId) {
          const tree = rendered ?? session.renderCurrentPage();
          const domNode = findRenderedDomNodeById(tree, node.nodeId, session);
          if (domNode) {
            const pageRootHandle = await page.$('page');
            if (pageRootHandle?.interactions) {
              return new HeadlessTestingNodeHandle(domNode, pageRootHandle.interactions);
            }
          }
        }
        if (user) return user.nodeHandle(node);
        const ctx = await getScreenAndUser(rendered);
        return ctx.user.nodeHandle(node);
      }

      async function settleAfterAction(step, defaultTimeoutMs = 800) {
        if (typeof step?.settleMs === 'number') {
          if (step.settleMs > 0) await settleMs(step.settleMs);
        } else {
          await waitForStable({ timeoutMs: defaultTimeoutMs, stableFrames: 2, pollMs: 15 });
        }
      }

      return {
        session,
        handle,
        async resolveTarget(step) {
          const { node, rendered } = await waitForTargetNode(step);
          const effective = step?._preferNativeInput
            ? resolveCustomComponentInputTarget(rendered, node, step, session)
            : node;
          return {
            nodeId: effective.nodeId,
            tagName: effective.tagName,
            role: effective.role ?? node.role,
            textContent: effective.textContent ?? node.textContent,
            className: effective.attributes?.class ?? ''
          };
        },
        async waitForStable(opts) {
          return waitForStable(opts);
        },
        async runtimeIdentity(seed = 7) {
          const app = session.getApp();
          const ri = app?.__runtimeIdentity || app?.globalData || null;
          const buildNonce = ri?.buildNonce ?? null;
          let sentinel = null;
          if (typeof ri?.sentinelCheck === 'function') {
            sentinel = String(ri.sentinelCheck(seed));
          }
          return {
            source: 'LIVE_APP_MODULE',
            buildNonce,
            sentinel,
            seed
          };
        },
        async waitText(expected, timeoutMs = 2000) {
          const deadline = Date.now() + timeoutMs;
          let attempt = 0;
          let lastCheckedRender = null;
          let lastCheckedEpoch = -1;
          while (Date.now() <= deadline) {
            const isDirty = typeof session.__isRenderDirty === 'function' ? session.__isRenderDirty() : true;
            const curEpoch = session.__renderEpoch ?? 0;
            if (!lastCheckedRender || isDirty || curEpoch !== lastCheckedEpoch) {
              let currentRender = null;
              try {
                currentRender = session.renderCurrentPage();
              } catch {
                currentRender = null;
              }
              lastCheckedEpoch = session.__renderEpoch ?? 0;
              if (currentRender && currentRender !== lastCheckedRender) {
                lastCheckedRender = currentRender;
                const { screen } = await getScreenAndUser(currentRender);
                if (screen.queryAllByText(expected).length > 0) return true;
              }
            }
            const backoffMs = Math.min(120, 20 * (1 + Math.floor(attempt / 4)));
            attempt += 1;
            const remaining = deadline - Date.now();
            if (remaining <= 0) break;
            await settleMs(Math.min(backoffMs, remaining));
          }
          throw new Error(`timeout waiting for text: ${expected}`);
        },
        async hasText(expected, opts = {}) {
          const { screen, rendered } = await getScreenAndUser();
          const exact = opts?.exact !== false;
          if (expected instanceof RegExp) {
            if (rendered?.root) {
              const fullText = collectVisibleDomNodeText(rendered.root);
              expected.lastIndex = 0;
              return expected.test(fullText);
            }
            expected.lastIndex = 0;
            return screen.queryAllByText(expected).length > 0;
          }
          const needle = String(expected);
          if (!exact) {
            const fullText = rendered?.root ? collectVisibleDomNodeText(rendered.root) : '';
            if (fullText.includes(needle)) return true;
            const normalizedFull = fullText.replace(/\s+/g, ' ');
            const normalizedNeedle = needle.replace(/\s+/g, ' ');
            return normalizedFull.includes(normalizedNeedle);
          }
          return screen.queryAllByText(needle).length > 0;
        },
        async countElements(step) {
          const { page, screen, snap } = await getScreenAndUser();
          const matches = await queryAllMatchingNodes(page, screen, snap, step);
          return matches.length;
        },
        async elementState(step) {
          let target = null;
          try {
            const { page, screen, snap } = await getScreenAndUser();
            const matches = await queryAllMatchingNodes(page, screen, snap, step);
            target = pickAtIndex(matches, step);
          } catch {
            target = null;
          }
          if (!target) {
            return { found: false, visible: false, disabled: false, checked: false, inViewport: false, value: '', text: '', attributes: {}, boundingBox: null };
          }
          const attrs = target.attributes || {};
          const disabled = attrs.disabled !== undefined && attrs.disabled !== 'false' && attrs.disabled !== false;
          const checked = attrs.checked !== undefined && attrs.checked !== 'false' && attrs.checked !== false && attrs.checked !== '0';
          return {
            found: true,
            nodeId: target.nodeId || null,
            visible: true,
            inViewport: true,
            disabled,
            checked,
            value: attrs.value !== undefined ? String(attrs.value) : '',
            text: String(target.textContent || '').trim(),
            attributes: { ...attrs },
            boundingBox: null
          };
        },
        async tap(step) {
          const { page, user, node, rendered } = await waitForTargetNode(step);
          const effectiveNode = resolveCustomComponentTapTarget(rendered, node, session);
          const rawHandle = await resolveLiveHandle(page, user, effectiveNode, rendered);
          await rawHandle.tap();
          await settleAfterAction(step, 800);
        },
        async longpress(step) {
          const { page, user, node, rendered } = await waitForTargetNode(step);
          const rawHandle = await resolveLiveHandle(page, user, node, rendered);
          await rawHandle.trigger('longpress', { detail: step.detail ?? {} });
          await settleAfterAction(step, 800);
        },
        async trigger(step) {
          const { page, user, node, rendered } = await waitForTargetNode(step);
          const rawHandle = await resolveLiveHandle(page, user, node, rendered);
          const eventArg =
            step.detail !== undefined
              ? { detail: step.detail }
              : step.payload && typeof step.payload === 'object'
              ? step.payload
              : { detail: {} };
          await rawHandle.trigger(step.event, eventArg);
          await settleAfterAction(step, 800);
        },
        async switchTab(step) {
          session.switchTab(step.route);
          await settleAfterAction(step, 800);
        },
        async back(step = {}) {
          const delta = Number.isInteger(step.delta) && step.delta >= 1 ? step.delta : 1;
          session.navigateBack(delta);
          await settleAfterAction(step, 800);
        },
        async input(step) {
          const { page, user, node, rendered } = await waitForTargetNode(step);
          const effectiveNode = resolveCustomComponentInputTarget(rendered, node, step, session);
          const rawHandle = await resolveLiveHandle(page, user, effectiveNode, rendered);
          await rawHandle.input(step.value);
          await settleAfterAction(step, 800);
        },
        async blur(step) {
          const { page, user, node, rendered } = await waitForTargetNode(step);
          const effectiveNode = resolveCustomComponentInputTarget(rendered, node, step, session);
          const rawHandle = await resolveLiveHandle(page, user, effectiveNode, rendered);
          await rawHandle.blur(step.value);
          await settleAfterAction(step, 600);
        },
        async change(step) {
          const { page, user, node, rendered } = await waitForTargetNode(step);
          const rawHandle = await resolveLiveHandle(page, user, node, rendered);
          const targetHandle = resolveChangeTargetHandle(rawHandle);
          const extraEvent = step.detail && typeof step.detail === 'object' ? { detail: step.detail } : {};
          await targetHandle.change(step.value, extraEvent);
          await settleAfterAction(step, 600);
        },
        async confirm(step) {
          const { page, user, node, rendered } = await waitForTargetNode(step);
          const effectiveNode = resolveCustomComponentInputTarget(rendered, node, step, session);
          const rawHandle = await resolveLiveHandle(page, user, effectiveNode, rendered);
          await rawHandle.trigger('confirm', { detail: { value: step.value ?? '' } });
          await settleAfterAction(step, 600);
        },
        async scroll(step) {
          if (step.scrollToLower || step.scrollToUpper) {
            const eventName = step.scrollToLower ? 'scrolltolower' : 'scrolltoupper';
            const { page, user, node, rendered } = await waitForTargetNode(step);
            const rawHandle = await resolveLiveHandle(page, user, node, rendered);
            await rawHandle.trigger(eventName, { detail: { direction: step.scrollToLower ? 'bottom' : 'top' } });
          } else if (step.reachBottom) {
            session.triggerReachBottom();
          } else if (step.pullDownRefresh) {
            session.triggerPullDownRefresh();
          } else {
            session.pageScrollTo({
              scrollTop: step.scrollTop ?? 400,
              selector: step.selector
            });
          }
          await settleAfterAction(step, 600);
        },
        async wait(ms = 80) {
          await settleMs(ms);
        },
        async setKeyboardHeight(heightPx = 0) {
          const next =
            typeof session.__setKeyboardHeight === 'function'
              ? session.__setKeyboardHeight(heightPx)
              : Math.max(0, Math.round(Number(heightPx) || 0));
          await settleMs(40);
          return { height: next };
        },
        async requestLog() {
          const usedTimingIdx = new Set();
          const mockLogs = session.getRequestLogs().map((r, idx) => {
            let timing = null;
            if (mockRequestTimings[idx] && mockRequestTimings[idx].url === r.url && !usedTimingIdx.has(idx)) {
              timing = mockRequestTimings[idx];
              usedTimingIdx.add(idx);
            } else {
              for (let j = 0; j < mockRequestTimings.length; j += 1) {
                if (!usedTimingIdx.has(j) && mockRequestTimings[j].url === r.url) {
                  timing = mockRequestTimings[j];
                  usedTimingIdx.add(j);
                  break;
                }
              }
            }
            return {
              url: r.url,
              method: r.method,
              header: r.header ?? {},
              matched: r.matched,
              passthrough: false,
              data: r.data ?? null,
              statusCode: r.response?.statusCode ?? null,
              responseHeader: r.response?.header ?? null,
              responseData: r.response?.data ?? null,
              ...(timing
                ? {
                    startedAt: timing.startedAt,
                    endedAt: timing.endedAt,
                    durationMs: timing.durationMs
                  }
                : {})
            };
          });
          return [...mockLogs, ...passthroughLogs];
        },
        async usedWxStubs() {
          return [...usedWxStubs];
        },
        async usedBuiltInStubs() {
          return [...(session.__mpBuiltInStubHits || [])];
        },
        async setDataTelemetry() {
          return Array.isArray(session.__mpSetDataLog) ? [...session.__mpSetDataLog] : [];
        },
        async tabBarSnapshot() {
          return typeof session.getTabBarSnapshot === 'function' ? session.getTabBarSnapshot() : null;
        },
        async routeInfo() {
          const pages = session.getCurrentPages();
          const top = pages[pages.length - 1];
          const rawQuery = top?.options && typeof top.options === 'object' ? { ...top.options } : {};
          return {
            route: top ? `/${top.route.replace(/^\//, '')}` : null,
            query: rawQuery,
            stackDepth: pages.length,
            routes: pages.map((p) => `/${p.route.replace(/^\//, '')}`)
          };
        },
        async pageDataSnapshot() {
          const pages = session.getCurrentPages();
          const top = pages[pages.length - 1];
          if (!top) return null;
          let uniState = null;
          try {
            const vm = top.$vm;
            if (vm && typeof vm === 'object') {
              const extracted = {};
              const rawSetup = vm.$?.setupState && typeof vm.$.setupState === 'object' ? vm.$.setupState : null;
              const rawData =
                (vm.$?.data && typeof vm.$.data === 'object' ? vm.$.data : null) ||
                (vm._data && typeof vm._data === 'object' ? vm._data : null);
              const collectEntries = (src) => {
                if (!src) return;
                for (const [k, v] of Object.entries(src)) {
                  if (k.startsWith('_') || k.startsWith('$')) continue;
                  const unwrapped = v && typeof v === 'object' && '__v_isRef' in v ? v.value : v;
                  if (typeof unwrapped === 'function') continue;
                  // Skip Pinia store proxy / Vue component definition objects unless simple state
                  if (unwrapped && typeof unwrapped === 'object' && ('$id' in unwrapped || '__name' in unwrapped || '__v_isVNode' in unwrapped)) {
                    if (typeof unwrapped.$id === 'string' && unwrapped.$state && typeof unwrapped.$state === 'object') {
                      extracted[`store:${unwrapped.$id}`] = unwrapped.$state;
                    }
                    continue;
                  }
                  extracted[k] = unwrapped;
                }
              };
              collectEntries(rawSetup);
              collectEntries(rawData);
              const unwrapVueVal = (val, depth = 0) => {
                if (depth > 4 || val === null || val === undefined || typeof val !== 'object') return val;
                if ('__v_isRef' in val && val.__v_isRef) return unwrapVueVal(val.value, depth + 1);
                if (Array.isArray(val)) return val.map((x) => unwrapVueVal(x, depth + 1));
                const out = {};
                for (const [kk, vv] of Object.entries(val)) {
                  if (kk.startsWith('_') || kk.startsWith('$') || typeof vv === 'function') continue;
                  out[kk] = unwrapVueVal(vv, depth + 1);
                }
                return out;
              };
              const pinia = vm.$?.appContext?.config?.globalProperties?.$pinia;
              const piniaState = pinia?.state?.value;
              if (piniaState && typeof piniaState === 'object') {
                for (const [storeId, stObj] of Object.entries(piniaState)) {
                  if (stObj && typeof stObj === 'object') {
                    extracted[`pinia:${storeId}`] = unwrapVueVal(stObj);
                  }
                }
              } else if (pinia?._s && typeof pinia._s.entries === 'function') {
                for (const [storeId, storeObj] of pinia._s.entries()) {
                  if (storeObj?.$state && typeof storeObj.$state === 'object') {
                    extracted[`pinia:${storeId}`] = unwrapVueVal(storeObj.$state);
                  }
                }
              }
              if (Object.keys(extracted).length > 0) {
                uniState = sanitizeStateForTrace(extracted);
              }
            }
          } catch {
            // ignore VM state extraction errors
          }
          return {
            route: `/${top.route.replace(/^\//, '')}`,
            query: sanitizeStateForTrace(top.options || {}),
            data: sanitizeStateForTrace(top.data || {}),
            ...(uniState ? { uniState } : {})
          };
        },
        async storageSnapshot() {
          return session.getStorageSnapshot();
        },
        async toastInfo() {
          return session.getToast();
        },
        async modalLogs() {
          return session.getModalLogs();
        },
        async navTitle() {
          return session.getCurrentPageNavigationBarTitle();
        },
        async lastWxml() {
          try {
            return session.renderCurrentPage().wxml;
          } catch {
            return '';
          }
        },
        async diagnostics() {
          return serializeDiagnostics(session.getDiagnostics());
        },
        async renderTelemetry() {
          return typeof session.__getRenderTelemetry === 'function' ? session.__getRenderTelemetry() : null;
        },
        async deadMockRules() {
          return typeof session.__getDeadMockRules === 'function' ? session.__getDeadMockRules() : [];
        },
        async sharedMockRuleUsage() {
          return typeof session.__getSharedMockRuleUsage === 'function' ? session.__getSharedMockRuleUsage() : [];
        },
        async quiescenceInfo() {
          return lastQuiescenceInfo;
        },
        async consoleLogs() {
          const rawLogs = Array.isArray(session.__mpConsoleLogs) ? session.__mpConsoleLogs : [];
          if (rawLogs.length === 0) return [];
          const secretSet = new Set();
          try {
            collectSensitiveValues(session.getStorageSnapshot(), secretSet);
          } catch {
            // ignore storage errors
          }
          try {
            collectSensitiveValues(session.getRequestLogs(), secretSet);
          } catch {
            // ignore request log errors
          }
          try {
            const pages = typeof session.getCurrentPages === 'function' ? session.getCurrentPages() : [];
            for (const p of pages || []) {
              if (p?.options) collectSensitiveValues(p.options, secretSet);
            }
          } catch {
            // ignore page options errors
          }
          const redactOpts = { extraSecretValues: secretSet };
          return rawLogs.slice(-200).map((entry) => {
            const rawArgs = (entry.args || []).map((a) => serializeDiagnosticValue(a));
            const args = rawArgs.map((a) => redactForEvidence(a, redactOpts));
            const rawText = args
              .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
              .join(' ');
            const text = rawText.length > 1000 ? `${rawText.slice(0, 1000)}…(truncated)` : rawText;
            return {
              at: entry.at,
              level: entry.level || 'log',
              text,
              args
            };
          });
        },
        async screenshot() {
          throw Object.assign(new Error('screenshot is UNSUPPORTED in headless-logic provider'), {
            code: 'UNSUPPORTED'
          });
        },
        async layoutCheck() {
          throw Object.assign(new Error('layoutAssert is UNSUPPORTED in headless-logic provider'), {
            code: 'UNSUPPORTED'
          });
        },
        async checkVisibility() {
          throw Object.assign(
            new Error(
              'visible/hidden requires computed CSS/layout and is UNSUPPORTED in headless-logic provider; switch to --provider browser-visual (or use absentText / elementCount for WXML presence checks in headless-logic)'
            ),
            {
              code: 'UNSUPPORTED'
            }
          );
        },
        async close() {
          try {
            await handle.close();
          } finally {
            await cleanupPrepared();
          }
        }
      };
    }
  };
}
