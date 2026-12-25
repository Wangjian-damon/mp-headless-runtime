import fs from 'node:fs/promises';
import path from 'node:path';
import { sha256 } from './evidence.mjs';
import { validateContract, ASSERTION_OPS } from './contract.mjs';
import { buildMissingMockSuggestions } from './network-mocks.mjs';

function matchesUnmatchedAllowlist(endpoint, allowlist = []) {
  if (!Array.isArray(allowlist) || allowlist.length === 0) return false;
  const pathname = String(endpoint?.pathname || '');
  const sampleUrl = String(endpoint?.sampleUrl || '');
  const methodPath = `${String(endpoint?.method || 'GET').toUpperCase()} ${pathname}`;
  for (const raw of allowlist) {
    if (raw instanceof RegExp) {
      const stateless = new RegExp(raw.source, raw.flags.replace(/[gy]/g, ''));
      if (stateless.test(pathname) || stateless.test(sampleUrl) || stateless.test(methodPath)) return true;
      continue;
    }
    const pat = String(raw || '').trim();
    if (!pat) continue;
    // Explicit `regex:` prefix avoids misparsing URL paths like `/api/msg` or `/api/ui` as regex literals.
    if (pat.startsWith('regex:')) {
      const expr = pat.slice('regex:'.length).trim();
      if (!expr) continue;
      let body = expr;
      let flags = '';
      if (expr.startsWith('/') && expr.lastIndexOf('/') > 0) {
        const lastSlash = expr.lastIndexOf('/');
        const tail = expr.slice(lastSlash + 1);
        if (/^[gimsuy]*$/.test(tail)) {
          body = expr.slice(1, lastSlash);
          flags = tail.replace(/[gy]/g, '');
        }
      }
      try {
        const re = new RegExp(body, flags);
        if (re.test(pathname) || re.test(sampleUrl) || re.test(methodPath)) return true;
      } catch {
        // ignore invalid regex
      }
      continue;
    }
    if (pat.includes('*')) {
      const globRe = new RegExp(
        '^' +
          pat
            .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
            .replace(/\*/g, '.*') +
          '$'
      );
      if (globRe.test(pathname) || globRe.test(sampleUrl) || globRe.test(methodPath)) return true;
      continue;
    }
    if (pathname.includes(pat) || sampleUrl.includes(pat) || methodPath.includes(pat)) {
      return true;
    }
  }
  return false;
}

const SEALED_FILES = [
  'contract.json',
  'manifest.json',
  'results.json',
  'events.jsonl',
  'assertions.csv',
  'evidence-index.json'
];

const PERF_WARNING_RULES = new Set([
  'redundant-setdata',
  'duplicate-network-request',
  'serial-request-waterfall',
  'setdata-payload-large',
  'setdata-high-frequency'
]);

async function readContainedAssetBytes(absDir, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim() || path.isAbsolute(relPath)) {
    return { escaped: true, bytes: null };
  }
  const root = path.resolve(absDir);
  const resolved = path.resolve(root, relPath);
  if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) {
    return { escaped: true, bytes: null };
  }
  const [realRoot, realTarget] = await Promise.all([fs.realpath(root), fs.realpath(resolved)]);
  if (realTarget === realRoot || !realTarget.startsWith(`${realRoot}${path.sep}`)) {
    return { escaped: true, bytes: null };
  }
  const bytes = await fs.readFile(realTarget);
  return { escaped: false, bytes };
}

export async function evaluateGate(runDir, options = {}) {
  const reasons = [];
  const bad = (code) => reasons.push(code);

  try {
    const absDir = path.resolve(runDir);
    const seal = JSON.parse(await fs.readFile(path.join(absDir, 'seal.json'), 'utf8'));
    const raw = {};

    for (const file of SEALED_FILES) {
      raw[file] = await fs.readFile(path.join(absDir, file), 'utf8');
      if (sha256(raw[file]) !== seal[file]) {
        bad(`HASH_MISMATCH:${file}`);
      }
    }

    const contract = validateContract(JSON.parse(raw['contract.json']));
    const manifest = JSON.parse(raw['manifest.json']);
    const results = JSON.parse(raw['results.json']);
    const events = raw['events.jsonl'].trim().split('\n').filter(Boolean).map(JSON.parse);
    const evidenceIndex = JSON.parse(raw['evidence-index.json']);

    const dirName = path.basename(absDir);
    const directoryRenamed = Boolean(manifest.runId && dirName !== manifest.runId);
    if (options.strictDirName && directoryRenamed) {
      bad('RUN_ID_MISMATCH');
    }
    // Verify internal cross-file runId consistency (manifest.runId vs assertions.csv run_id column)
    const csvLines = raw['assertions.csv'].trim().split(/\r?\n/).slice(1).filter(Boolean);
    for (const line of csvLines) {
      const firstComma = line.indexOf(',');
      const csvRunId = (firstComma >= 0 ? line.slice(0, firstComma) : line).replace(/^"|"$/g, '');
      if (csvRunId && csvRunId !== manifest.runId) {
        bad('RUN_ID_MISMATCH');
        break;
      }
    }
    if (manifest.contractSha256 !== sha256(raw['contract.json'])) {
      bad('CONTRACT_HASH_MISMATCH');
    }
    if (
      typeof manifest.artifactBefore?.sha256 !== 'string' ||
      !manifest.artifactBefore.sha256 ||
      typeof manifest.artifactAfter?.sha256 !== 'string' ||
      !manifest.artifactAfter.sha256 ||
      manifest.artifactBefore.sha256 !== manifest.artifactAfter.sha256
    ) {
      bad('ARTIFACT_MUTATED_DURING_RUN');
    }
    if (options.requireRuntimeIdentity && !manifest.runtimeIdentity?.attested) {
      bad('RUNTIME_IDENTITY_NOT_ATTESTED');
    }
    if (
      options.expectedNonce &&
      (!manifest.runtimeIdentity?.observedNonces?.includes(options.expectedNonce) ||
        manifest.runtimeIdentity?.observedNonces?.length !== 1)
    ) {
      bad(`RUNTIME_IDENTITY_NONCE_MISMATCH:expected=${options.expectedNonce}`);
    }

    // P0-4 Automatic Risk-Routing Gate enforcement
    const enforceRisk = Boolean(options.enforceRiskRouting || contract.enforceRiskRouting);
    const hasRemainingHandoffRequired = Number(manifest.handoff?.summary?.requiredCount || 0) > 0;
    const hybridSatisfiedOfficial =
      manifest.evidenceLevel === 'HYBRID' &&
      manifest.hybridSummary &&
      manifest.hybridSummary.fallbackCount === 0 &&
      manifest.hybridSummary.blockedCount === 0 &&
      !hasRemainingHandoffRequired &&
      (manifest.hybridSummary.officialCount > 0 ||
        (manifest.hybridSummary.routeRiskSummary &&
          manifest.hybridSummary.routeRiskSummary.strictOfficialRoutes === 0));
    if (
      enforceRisk &&
      manifest.riskProfile?.requiresOfficialVerify &&
      manifest.evidenceLevel !== 'OFFICIAL_SIMULATOR' &&
      !hybridSatisfiedOfficial
    ) {
      const comps = (manifest.riskProfile.nativeComponentsFound || []).map((c) => c.tag);
      const apis = (manifest.riskProfile.nativeApisFound || []).map((a) => `wx.${a.api}`);
      bad(`RISK_ROUTING_REQUIRES_OFFICIAL_VERIFY:${[...comps, ...apis].join(',')}`);
    }

    // P0-1 Strict Mock Gate verification
    if (options.strictMocks || manifest.strictMocks) {
      for (const r of results) {
        const unmatched = (r.networkLogs || []).filter((l) => l.matched === false);
        if (unmatched.length > 0) {
          bad(`UNMATCHED_NETWORK_REQUEST:${r.caseId}:${unmatched.map((u) => u.url).join('|')}`);
        }
      }
    }

    // Verify screenshot & trace files referenced in evidence-index stay inside absDir and match sha256
    for (const item of evidenceIndex) {
      if (item.type === 'screenshot' || item.type === 'trace') {
        const { escaped, bytes } = await readContainedAssetBytes(absDir, item.path);
        if (escaped) {
          bad(`ASSET_PATH_TRAVERSAL:${item.path}`);
          continue;
        }
        if (sha256(bytes) !== item.sha256) {
          bad(`${item.type === 'trace' ? 'TRACE' : 'SCREENSHOT'}_HASH_MISMATCH:${item.path}`);
        }
      }
    }

    const eventMap = new Map();
    for (const e of events) {
      if (!e.id || eventMap.has(e.id)) {
        bad('DUPLICATE_OR_MISSING_EVENT_ID');
      } else {
        eventMap.set(e.id, e);
      }
    }

    const validRepeat = Number.isInteger(manifest.repeat) && manifest.repeat >= 1;
    if (!validRepeat) {
      bad(`INVALID_REPEAT:${manifest.repeat}`);
    }
    const effectiveRepeat = validRepeat ? manifest.repeat : 1;
    const expectedCount = contract.cases.length * effectiveRepeat;
    if (results.length !== expectedCount) {
      bad(`RESULT_COUNT_MISMATCH:${results.length}!=${expectedCount}`);
    }

    const usedEvidenceIds = new Set();
    let totalAssertions = 0;
    let passedAssertions = 0;
    let blockedCases = 0;
    let unsupportedCases = 0;
    let flakyCases = 0;
    let expectedFailCases = 0;
    let unexpectedPassCases = 0;
    let skippedCases = 0;

    for (const tc of contract.cases) {
      for (let iter = 1; iter <= effectiveRepeat; iter++) {
        const matches = results.filter((r) => r.caseId === tc.id && r.iteration === iter);
        if (matches.length !== 1) {
          bad(`CASE_RESULT_MISSING_OR_DUPLICATE:${tc.id}:${iter}`);
          continue;
        }
        const r = matches[0];
        if (r.ac !== tc.ac) {
          bad(`AC_MISMATCH:${tc.id}:${iter}`);
        }
        if (r.status === 'BLOCKED') blockedCases += 1;
        if (r.status === 'UNSUPPORTED') unsupportedCases += 1;
        if (r.status === 'FLAKY') flakyCases += 1;
        if (r.status === 'EXPECTED_FAIL') expectedFailCases += 1;
        if (r.status === 'UNEXPECTED_PASS') unexpectedPassCases += 1;
        if (r.status === 'SKIPPED') skippedCases += 1;

        const isExpectedFail = r.status === 'EXPECTED_FAIL';
        const isFlaky = r.status === 'FLAKY';
        const allowStatus =
          r.status === 'PASS' ||
          (isFlaky && !options.failOnFlaky) ||
          (isExpectedFail && Boolean(tc.expectedFail) && !r.expectedFail?.expired) ||
          (r.status === 'SKIPPED' && tc.skipped === true);

        if (isFlaky && options.failOnFlaky) {
          bad(`FLAKY_CASE_REJECTED:${tc.id}:${iter}`);
        } else if (r.status === 'UNEXPECTED_PASS') {
          bad(`UNEXPECTED_PASS:${tc.id}:${iter}`);
        } else if (!allowStatus) {
          bad(`CASE_NOT_PASS:${tc.id}:${iter}:${r.status}`);
        }

        if (r.status === 'SKIPPED') {
          continue;
        }

        const expectedAssertionSteps = tc.steps
          .map((s, idx) => [s, idx])
          .filter(([s]) => ASSERTION_OPS.has(s.op));

        for (const [step, idx] of expectedAssertionSteps) {
          totalAssertions += 1;
          const a = r.assertions.find((x) => x.step === idx);
          const ev = a && eventMap.get(a.evidenceId);
          // For EXPECTED_FAIL cases that threw/errored before reaching a later step, skip missing-assertion check
          if (isExpectedFail && !a) {
            continue;
          }
          if (!a || !ev || usedEvidenceIds.has(a.evidenceId)) {
            bad(`ASSERTION_EVIDENCE_MISSING_OR_REUSED:${tc.id}:${iter}:${idx}`);
            continue;
          }
          usedEvidenceIds.add(a.evidenceId);
          if (ev.caseId !== tc.id || ev.iteration !== iter || ev.step !== idx) {
            bad(`ASSERTION_EVENT_MISMATCH:${tc.id}:${iter}:${idx}`);
            continue;
          }
          if (ev.kind === 'unsupported') {
            bad(`ASSERTION_UNSUPPORTED:${tc.id}:${iter}:${idx}:${step.op}`);
            continue;
          }
          if (ev.pass !== true || a.pass !== true || a.status !== 'PASS') {
            if (!isExpectedFail) {
              bad(`ASSERTION_FAILED:${tc.id}:${iter}:${idx}:${step.op}`);
            }
            continue;
          }
          passedAssertions += 1;
        }
      }
    }

    // Report 3.0 Quality Gate Thresholds (v0.20.0, opt-in)
    const qualityThresholds = {};
    const hasMinRouteCoverage =
      typeof options.minRouteCoverage === 'number' &&
      Number.isFinite(options.minRouteCoverage) &&
      options.minRouteCoverage > 0;
    const hasMinUxScore =
      typeof options.minUxScore === 'number' &&
      Number.isFinite(options.minUxScore) &&
      options.minUxScore > 0;
    const hasMaxUxErrors =
      typeof options.maxUxErrors === 'number' &&
      Number.isFinite(options.maxUxErrors) &&
      options.maxUxErrors >= 0;
    const failOnPerfWarnings = Boolean(options.failOnPerfWarnings);

    if (hasMinRouteCoverage) {
      const rc = manifest.routeCoverage;
      const actualPct = rc && rc.totalDeclaredRoutes > 0 ? Number(rc.coveragePct) || 0 : null;
      const passCov = actualPct !== null && actualPct >= options.minRouteCoverage;
      qualityThresholds.minRouteCoverage = {
        required: options.minRouteCoverage,
        actual: actualPct,
        pass: passCov
      };
      if (actualPct === null) {
        bad(`ROUTE_COVERAGE_UNAVAILABLE:required>=${options.minRouteCoverage}%`);
      } else if (!passCov) {
        bad(`ROUTE_COVERAGE_BELOW_THRESHOLD:${actualPct}%<${options.minRouteCoverage}%`);
      }
    }

    if (hasMinUxScore) {
      const ux = manifest.uxSummary;
      const audited = Boolean(ux && ux.auditedCases > 0);
      const actualScore = audited ? Number(ux.avgScore) : null;
      const passScore = audited && actualScore >= options.minUxScore;
      qualityThresholds.minUxScore = {
        required: options.minUxScore,
        actual: actualScore,
        pass: passScore
      };
      if (!audited) {
        bad(`UX_AUDIT_REQUIRED_FOR_THRESHOLD:minUxScore=${options.minUxScore}`);
      } else if (!passScore) {
        bad(`UX_SCORE_BELOW_THRESHOLD:${actualScore}<${options.minUxScore}`);
      }
    }

    if (hasMaxUxErrors) {
      const ux = manifest.uxSummary;
      const audited = Boolean(ux && ux.auditedCases > 0);
      const actualErrors = audited ? Number(ux.totalErrors) || 0 : null;
      const passErr = audited && actualErrors <= options.maxUxErrors;
      qualityThresholds.maxUxErrors = {
        allowed: options.maxUxErrors,
        actual: actualErrors,
        pass: passErr
      };
      if (!audited) {
        bad(`UX_AUDIT_REQUIRED_FOR_THRESHOLD:maxUxErrors=${options.maxUxErrors}`);
      } else if (!passErr) {
        bad(`UX_ERRORS_EXCEEDED:${actualErrors}>${options.maxUxErrors}`);
      }
    }

    if (failOnPerfWarnings) {
      const ux = manifest.uxSummary;
      const audited = Boolean(ux && ux.auditedCases > 0);
      const perfIssues = [];
      for (const r of results) {
        for (const iss of r.uxAudit?.issues || []) {
          if (PERF_WARNING_RULES.has(iss.rule)) {
            perfIssues.push({ caseId: r.caseId, rule: iss.rule, selector: iss.selector || null });
          }
        }
      }
      const uniqueRules = [...new Set(perfIssues.map((p) => p.rule))];
      qualityThresholds.failOnPerfWarnings = {
        enabled: true,
        audited,
        count: perfIssues.length,
        rules: uniqueRules,
        pass: audited && perfIssues.length === 0
      };
      if (!audited) {
        bad('UX_AUDIT_REQUIRED_FOR_THRESHOLD:failOnPerfWarnings');
      } else if (perfIssues.length > 0) {
        bad(`PERF_WARNINGS_DETECTED:${perfIssues.length}:${uniqueRules.join(',')}`);
      }
    }

    // L2 Render Telemetry & Fast-Renderer Zero-Fallback Gates (v1.6.0, opt-in)
    const hasMaxFastFallbacks =
      typeof options.maxFastRendererFallbacks === 'number' &&
      Number.isFinite(options.maxFastRendererFallbacks) &&
      options.maxFastRendererFallbacks >= 0;
    const hasMaxSingleRenderMs =
      typeof options.maxSingleRenderMs === 'number' &&
      Number.isFinite(options.maxSingleRenderMs) &&
      options.maxSingleRenderMs > 0;

    if (hasMaxFastFallbacks || hasMaxSingleRenderMs) {
      const rt = manifest.renderTelemetry || null;
      const casesWithTelemetry =
        typeof rt?.casesWithTelemetry === 'number'
          ? rt.casesWithTelemetry
          : results.filter((r) => r?.renderTelemetry && typeof r.renderTelemetry === 'object').length;
      const telemetryAvailable = casesWithTelemetry > 0;
      const totalFallbacks = telemetryAvailable
        ? typeof rt?.totalFallbackCount === 'number'
          ? rt.totalFallbackCount
          : results.reduce((acc, r) => acc + Number(r.renderTelemetry?.fallbackCount || 0), 0)
        : null;
      const peakRenderMs = telemetryAvailable
        ? typeof rt?.maxSingleRenderMs === 'number'
          ? rt.maxSingleRenderMs
          : results.reduce((acc, r) => Math.max(acc, Number(r.renderTelemetry?.maxSingleRenderMs || 0)), 0)
        : null;

      if (hasMaxFastFallbacks) {
        const passFb = telemetryAvailable && totalFallbacks <= options.maxFastRendererFallbacks;
        qualityThresholds.maxFastRendererFallbacks = {
          allowed: options.maxFastRendererFallbacks,
          actual: totalFallbacks,
          fallbackCases: rt?.fallbackCases || [],
          pass: passFb
        };
        if (!telemetryAvailable) {
          bad(`RENDER_TELEMETRY_UNAVAILABLE:maxFastRendererFallbacks=${options.maxFastRendererFallbacks}`);
        } else if (!passFb) {
          bad(`FAST_RENDERER_FALLBACK_DETECTED:${totalFallbacks}>${options.maxFastRendererFallbacks}`);
        }
      }
      if (hasMaxSingleRenderMs) {
        const passLatency = telemetryAvailable && peakRenderMs <= options.maxSingleRenderMs;
        qualityThresholds.maxSingleRenderMs = {
          allowed: options.maxSingleRenderMs,
          actual: peakRenderMs,
          slowestCase: rt?.slowestCase || null,
          pass: passLatency
        };
        if (!telemetryAvailable) {
          bad(`RENDER_TELEMETRY_UNAVAILABLE:maxSingleRenderMs=${options.maxSingleRenderMs}`);
        } else if (!passLatency) {
          bad(`RENDER_LATENCY_EXCEEDED:${peakRenderMs}ms>${options.maxSingleRenderMs}ms`);
        }
      }
    }

    // L3 Anti-False-Green Contract Hygiene Gates (v1.6.0, opt-in)
    const failOnDeadMocks = Boolean(options.failOnDeadMocks);
    if (failOnDeadMocks) {
      const skippedOrExpectedFailIds = new Set(
        results
          .filter((r) => r.status === 'SKIPPED' || (r.status === 'EXPECTED_FAIL' && !r.expectedFail?.expired))
          .map((r) => r.caseId)
      );
      const rawDeadList = Array.isArray(manifest.deadMockRules)
        ? manifest.deadMockRules
        : results.flatMap((r) =>
            (Array.isArray(r.deadMockRules) ? r.deadMockRules : []).map((d) => ({
              caseId: r.caseId,
              ...d
            }))
          );
      const deadList = rawDeadList.filter((d) => !d?.caseId || !skippedOrExpectedFailIds.has(d.caseId));
      qualityThresholds.failOnDeadMocks = {
        enabled: true,
        count: deadList.length,
        rules: deadList.slice(0, 20),
        pass: deadList.length === 0
      };
      for (const d of deadList.slice(0, 20)) {
        const pat = d.pattern || d.urlRegex || d.url || 'unknown';
        bad(`DEAD_MOCK_RULE:${d.caseId ? `${d.caseId}:` : ''}${pat}`);
      }
    }

    const hasMaxUnmatchedEndpoints =
      typeof options.maxUnmatchedEndpoints === 'number' &&
      Number.isFinite(options.maxUnmatchedEndpoints) &&
      options.maxUnmatchedEndpoints >= 0;
    if (hasMaxUnmatchedEndpoints) {
      const allowlist = Array.isArray(options.unmatchedAllowlist) ? options.unmatchedAllowlist : [];
      // Unbounded scan so endpoints beyond top-30 cannot silently bypass the gate
      const unmatchedSummary = buildMissingMockSuggestions(results, { maxEndpoints: Infinity });
      const allEndpoints = unmatchedSummary.endpoints || [];
      const remaining = [];
      let allowlistedCount = 0;
      for (const ep of allEndpoints) {
        if (matchesUnmatchedAllowlist(ep, allowlist)) {
          allowlistedCount += 1;
        } else {
          remaining.push(`${ep.method} ${ep.pathname}`);
        }
      }
      const passUnmatched = remaining.length <= options.maxUnmatchedEndpoints;
      qualityThresholds.maxUnmatchedEndpoints = {
        allowed: options.maxUnmatchedEndpoints,
        actual: remaining.length,
        totalObserved: allEndpoints.length,
        allowlistedCount,
        unmatchedEndpoints: remaining.slice(0, 20),
        pass: passUnmatched
      };
      if (!passUnmatched) {
        bad(`UNMATCHED_ENDPOINTS_EXCEEDED:${remaining.length}>${options.maxUnmatchedEndpoints}:${remaining.slice(0, 10).join(',')}`);
      }
    }

    const ok = reasons.length === 0;
    const isBlocked = blockedCases > 0;
    const evidenceLevel = manifest.evidenceLevel;

    let layerVerdict = 'FAIL';
    if (isBlocked) {
      layerVerdict = 'BLOCKED';
    } else if (ok) {
      if (manifest.filtered) layerVerdict = 'PASS_INCREMENTAL_FILTERED';
      else if (evidenceLevel === 'HEADLESS_LOGIC') layerVerdict = 'PASS_HEADLESS_LOGIC';
      else if (evidenceLevel === 'BROWSER_VISUAL') layerVerdict = 'PASS_BROWSER_VISUAL';
      else if (evidenceLevel === 'HYBRID') layerVerdict = 'PASS_HYBRID';
      else if (evidenceLevel === 'OFFICIAL_SIMULATOR') layerVerdict = 'PASS_OFFICIAL_SIMULATOR';
      else layerVerdict = 'PASS_SELF_TEST_ONLY';
    }

    const nativeVerdict =
      evidenceLevel === 'OFFICIAL_SIMULATOR' && ok
        ? 'PASS'
        : evidenceLevel === 'HYBRID' &&
          ok &&
          !hasRemainingHandoffRequired &&
          manifest.hybridSummary?.officialCount > 0 &&
          manifest.hybridSummary?.fallbackCount === 0
        ? 'PASS_HYBRID'
        : 'NOT_RUN';

    return {
      ok,
      layerVerdict,
      evidenceLevel,
      nativeVerdict,
      releaseVerdict: 'NOT_EVALUATED',
      reasons,
      summary: {
        runId: manifest.runId,
        ...(directoryRenamed ? { archivedDirectoryName: dirName } : {}),
        provider: manifest.provider,
        cases: results.length,
        passedCases: results.filter((r) => r.status === 'PASS' || r.status === 'FLAKY').length,
        flakyCases,
        expectedFailCases,
        unexpectedPassCases,
        skippedCases,
        blockedCases,
        unsupportedCases,
        assertions: totalAssertions,
        passedAssertions,
        shard: manifest.shard ?? null,
        riskProfile: manifest.riskProfile ?? null,
        ...(Object.keys(qualityThresholds).length > 0 ? { qualityThresholds } : {}),
        runtimeIdentity: manifest.runtimeIdentity,
        timings: manifest.timings
      }
    };
  } catch (err) {
    bad(`INVALID_OR_MISSING_EVIDENCE:${err.message}`);
    return {
      ok: false,
      layerVerdict: 'FAIL',
      evidenceLevel: 'UNKNOWN',
      nativeVerdict: 'NOT_RUN',
      releaseVerdict: 'NOT_EVALUATED',
      reasons
    };
  }
}
