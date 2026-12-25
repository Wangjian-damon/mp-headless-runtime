import fs from 'node:fs/promises';
import path from 'node:path';
import util from 'node:util';
import { performance } from 'node:perf_hooks';
import { sha256 } from '../evidence.mjs';
import { isSensitiveKey, redactSensitiveData } from '../redaction.mjs';
import { PAGE_SYMBOL, LOCATOR_SYMBOL, activeContextStorage, ExpectAssertionError } from './programmatic-context.mjs';
import { describeLocator, matchRouteQuery, matchRequestEntry, pollUntil } from './shared-matchers.mjs';
import {
  normalizeUpdateSnapshotsMode,
  shouldWriteBaselineBeforeCompare,
  shouldWriteBaselineAfterCompare
} from '../snapshots.mjs';

function makeExpect(actual, { soft = false, negated = false } = {}) {
  const getCtx = () => activeContextStorage.getStore() || null;

  const finalizeAssertion = async ({ op, contractStep, target, expected, actualVal, pass, evidenceLevel, detail = null, screenshot = null }) => {
    const ctx = getCtx();
    if (ctx) {
      const stepIdx = ctx.nextStepIndex();
      ctx.recordedSteps.push(contractStep);
      const status = pass ? 'PASS' : 'FAIL';
      const eid = ctx.recordEvent({
        caseId: ctx.tc.id,
        iteration: ctx.iteration,
        step: stepIdx,
        kind: 'assertion',
        op,
        expected,
        actual: actualVal,
        pass
      });
      ctx.caseResult.assertions.push({
        step: stepIdx,
        op,
        evidenceId: eid,
        expected,
        actual: actualVal,
        status,
        pass,
        evidenceLevel: evidenceLevel || ctx.provider.evidenceLevel
      });
      ctx.assertionRows.push({
        run_id: ctx.runId,
        ac_id: ctx.tc.ac,
        case_id: ctx.tc.id,
        assertion_id: `${ctx.tc.id}#${stepIdx}`,
        expected: typeof expected === 'string' ? expected : JSON.stringify(expected),
        actual: typeof actualVal === 'string' ? actualVal : JSON.stringify(actualVal),
        status,
        provider: ctx.provider.name,
        runtime_identity: ctx.ri.sentinel || ctx.ri.buildNonce || 'NONE',
        evidence_id: eid,
        evidence_path: 'events.jsonl'
      });
      let failShot = screenshot;
      if (!pass && !failShot && ctx.session) {
        failShot = await ctx.captureTraceScreenshot(stepIdx, 'fail');
      }
      ctx.caseResult.steps.push({
        index: stepIdx,
        op,
        target: ctx.stepPrefix ? `${ctx.stepPrefix} :: ${target}` : target,
        status,
        durationMs: 0,
        expected,
        actual: actualVal,
        screenshot: failShot,
        detail
      });
      if (!pass) {
        ctx.caseResult.status = 'FAIL';
      }
    }
    if (!pass && !soft) {
      const msg = `expect(${target}).${negated ? 'not.' : ''}${op} failed: expected ${JSON.stringify(expected)}, received ${JSON.stringify(actualVal)}`;
      throw new ExpectAssertionError(msg);
    }
  };

  const handleUnsupported = (op, contractStep, target, requiredCap) => {
    const ctx = getCtx();
    if (ctx) {
      const stepIdx = ctx.nextStepIndex();
      ctx.recordedSteps.push(contractStep);
      ctx.recordUnsupported(stepIdx, op, requiredCap, target);
    }
    if (!soft) {
      throw new ExpectAssertionError(`UNSUPPORTED: provider lacks "${requiredCap}" capability required by ${op}`, {
        unsupported: true
      });
    }
  };

  // 1. Page matchers
  if (actual && typeof actual === 'object' && actual[PAGE_SYMBOL]) {
    const matchers = {
      async toHaveText(expected, { timeout = 2000 } = {}) {
        const ctx = getCtx();
        const session = await ctx.ensureSession();
        const op = negated ? 'absentText' : 'text';
        const matcherArg = expected instanceof RegExp ? expected : String(expected);
        const res = await pollUntil(async () => {
          const found = await session.hasText(matcherArg);
          return { pass: negated ? !found : found, found };
        }, timeout);
        await finalizeAssertion({
          op,
          contractStep: { op, expected: String(expected) },
          target: String(expected),
          expected: !negated,
          actualVal: res.found,
          pass: res.pass
        });
      },
      async toContainText(expected, { timeout = 2000 } = {}) {
        const ctx = getCtx();
        const session = await ctx.ensureSession();
        const op = negated ? 'absentText' : 'text';
        const matcherArg = expected instanceof RegExp ? expected : String(expected);
        const res = await pollUntil(async () => {
          const found = await session.hasText(matcherArg, { exact: false });
          return { pass: negated ? !found : found, found };
        }, timeout);
        await finalizeAssertion({
          op,
          contractStep: { op, expected: String(expected), contains: true },
          target: String(expected),
          expected: !negated,
          actualVal: res.found,
          pass: res.pass
        });
      },
      async toHaveRoute(expectedRoute, { depth, query, timeout = 2000 } = {}) {
        const ctx = getCtx();
        const session = await ctx.ensureSession();
        const normExpected = String(expectedRoute).startsWith('/') ? String(expectedRoute) : `/${expectedRoute}`;
        const res = await pollUntil(async () => {
          const info = await session.routeInfo();
          const routeOk = info.route === normExpected;
          const depthOk = typeof depth === 'number' ? info.stackDepth === depth : true;
          const queryOk = query !== undefined ? matchRouteQuery(info.query, query) : true;
          const rawPass = routeOk && depthOk && queryOk;
          return { pass: negated ? !rawPass : rawPass, info };
        }, timeout);
        await finalizeAssertion({
          op: 'routeAssert',
          contractStep: {
            op: 'routeAssert',
            expectedRoute: normExpected,
            ...(typeof depth === 'number' ? { expectedDepth: depth } : {}),
            ...(query !== undefined ? { expectedQueryContains: query } : {})
          },
          target: normExpected,
          expected: { route: normExpected, ...(depth !== undefined ? { depth } : {}), ...(query !== undefined ? { query } : {}) },
          actualVal: { route: res.info.route, depth: res.info.stackDepth, query: res.info.query },
          pass: res.pass
        });
      },
      async toHaveToast(expectedOrOpts, { timeout = 2000 } = {}) {
        const ctx = getCtx();
        const session = await ctx.ensureSession();
        const spec = typeof expectedOrOpts === 'string' ? { includes: expectedOrOpts } : expectedOrOpts || {};
        const res = await pollUntil(async () => {
          const toast = await session.toastInfo();
          const title = toast?.title ?? null;
          const rawPass =
            spec.expected !== undefined
              ? title === spec.expected
              : typeof title === 'string' && title.includes(String(spec.includes ?? ''));
          return { pass: negated ? !rawPass : rawPass, toast };
        }, timeout);
        await finalizeAssertion({
          op: 'toastAssert',
          contractStep: { op: 'toastAssert', ...spec },
          target: spec.expected ?? spec.includes ?? 'toast',
          expected: spec.expected ?? `includes:${spec.includes}`,
          actualVal: res.toast,
          pass: res.pass
        });
      },
      async toHaveModal(includesOrOpts) {
        const ctx = getCtx();
        const session = await ctx.ensureSession();
        const spec = typeof includesOrOpts === 'string' ? { includes: includesOrOpts, minCount: 1 } : includesOrOpts || { minCount: 1 };
        const modals = await session.modalLogs();
        const matched = spec.includes
          ? modals.filter((m) => `${m.title || ''} ${m.content || ''}`.includes(spec.includes))
          : modals;
        const rawPass = matched.length >= (spec.minCount ?? 1);
        await finalizeAssertion({
          op: 'modalAssert',
          contractStep: { op: 'modalAssert', ...spec },
          target: spec.includes || 'modal',
          expected: `count>=${spec.minCount ?? 1}`,
          actualVal: matched.length,
          pass: negated ? !rawPass : rawPass
        });
      },
      async toHaveNavTitle(expected) {
        const ctx = getCtx();
        const session = await ctx.ensureSession();
        const actualTitle = await session.navTitle();
        const rawPass = actualTitle === String(expected);
        await finalizeAssertion({
          op: 'navTitleAssert',
          contractStep: { op: 'navTitleAssert', expected: String(expected) },
          target: String(expected),
          expected: String(expected),
          actualVal: actualTitle,
          pass: negated ? !rawPass : rawPass
        });
      },
      async toHaveRequest(urlIncludes, opts = {}) {
        const ctx = getCtx();
        const session = await ctx.ensureSession();
        const spec = { urlIncludes: String(urlIncludes), ...opts };
        const timeout = opts.timeout ?? 1500;
        const res = await pollUntil(async () => {
          const allLogs = await session.requestLog();
          const logs = ctx.clearedRequestCount > 0 ? allLogs.slice(ctx.clearedRequestCount) : allLogs;
          const matched = logs.filter((entry) => matchRequestEntry(entry, spec, ctx.requestCodec));
          const minCount = spec.minCount ?? 1;
          let rawPass = matched.length >= minCount;
          if (typeof spec.maxCount === 'number' && matched.length > spec.maxCount) rawPass = false;
          return { pass: negated ? !rawPass : rawPass, count: matched.length };
        }, timeout);
        await finalizeAssertion({
          op: 'requestAssert',
          contractStep: {
            op: 'requestAssert',
            urlIncludes: spec.urlIncludes,
            ...(spec.method ? { method: spec.method } : {}),
            ...(spec.minCount !== undefined ? { minCount: spec.minCount } : {}),
            ...(spec.maxCount !== undefined ? { maxCount: spec.maxCount } : {})
          },
          target: spec.urlIncludes,
          expected: redactSensitiveData({ urlIncludes: spec.urlIncludes, method: spec.method ?? null, minCount: spec.minCount ?? 1 }),
          actualVal: res.count,
          pass: res.pass
        });
      },
      async toHaveStorage(key, expected) {
        const ctx = getCtx();
        const session = await ctx.ensureSession();
        const snap = await session.storageSnapshot();
        const actualVal = snap[key];
        const rawPass = util.isDeepStrictEqual(actualVal, expected);
        const sensitive = isSensitiveKey(key);
        await finalizeAssertion({
          op: 'storageAssert',
          contractStep: { op: 'storageAssert', key: String(key), expected: sensitive ? '[REDACTED]' : redactSensitiveData(expected) },
          target: String(key),
          expected: sensitive ? '[REDACTED]' : redactSensitiveData(expected),
          actualVal: sensitive ? (actualVal !== undefined ? '[REDACTED]' : undefined) : redactSensitiveData(actualVal),
          pass: negated ? !rawPass : rawPass
        });
      },
      async toHaveNoOverflow(tolerancePx = 1) {
        const ctx = getCtx();
        const contractStep = { op: 'layoutAssert', check: 'noHorizontalOverflow', tolerancePx };
        if (!ctx.caps.layout) return handleUnsupported('layoutAssert', contractStep, 'noHorizontalOverflow', 'layout');
        const session = await ctx.ensureSession();
        const metrics = await session.layoutCheck(contractStep);
        const rawPass = Boolean(metrics?.pass);
        await finalizeAssertion({
          op: 'layoutAssert',
          contractStep,
          target: 'noHorizontalOverflow',
          expected: !negated,
          actualVal: metrics,
          pass: negated ? !rawPass : rawPass,
          evidenceLevel: 'BROWSER_VISUAL'
        });
      },
      async toHaveNoOverlap(selector = '*', tolerancePx = 1) {
        const ctx = getCtx();
        const contractStep = { op: 'layoutAssert', check: 'noOverlap', selector, tolerancePx };
        if (!ctx.caps.layout) return handleUnsupported('layoutAssert', contractStep, 'noOverlap', 'layout');
        const session = await ctx.ensureSession();
        const metrics = await session.layoutCheck(contractStep);
        const rawPass = Boolean(metrics?.pass);
        await finalizeAssertion({
          op: 'layoutAssert',
          contractStep,
          target: 'noOverlap',
          expected: !negated,
          actualVal: metrics,
          pass: negated ? !rawPass : rawPass,
          evidenceLevel: 'BROWSER_VISUAL'
        });
      },
      async toHaveNoTextTruncation(selector = 'text, view, button', tolerancePx = 2) {
        const ctx = getCtx();
        const contractStep = { op: 'layoutAssert', check: 'noTextTruncation', selector, tolerancePx };
        if (!ctx.caps.layout) return handleUnsupported('layoutAssert', contractStep, 'noTextTruncation', 'layout');
        const session = await ctx.ensureSession();
        const metrics = await session.layoutCheck(contractStep);
        const rawPass = Boolean(metrics?.pass);
        await finalizeAssertion({
          op: 'layoutAssert',
          contractStep,
          target: 'noTextTruncation',
          expected: !negated,
          actualVal: metrics,
          pass: negated ? !rawPass : rawPass,
          evidenceLevel: 'BROWSER_VISUAL'
        });
      },
      async toPassUxAudit(opts = {}) {
        const ctx = getCtx();
        const contractStep = { op: 'uxAudit', ...opts };
        if (!ctx.caps.layout) return handleUnsupported('uxAudit', contractStep, 'uxAudit', 'layout');
        const session = await ctx.ensureSession();
        if (typeof session.runUxAudit !== 'function') {
          return handleUnsupported('uxAudit', contractStep, 'uxAudit', 'layout');
        }
        const audit = await session.runUxAudit({ ...opts, interactionMetrics: ctx.interactionMetrics || [] });
        ctx.caseResult.uxAudit = audit;
        const shot = ctx.caps.screenshot ? await ctx.captureTraceScreenshot(ctx.caseResult.steps.length, 'ux-audit') : null;
        await finalizeAssertion({
          op: 'uxAudit',
          contractStep,
          target: `UX 体检 (score=${audit.score}, errors=${audit.errorCount}, warnings=${audit.warningCount})`,
          expected: negated ? 'fail' : `score>=${audit.thresholds.minScore}, errors<=${audit.thresholds.maxErrors}`,
          actualVal: { score: audit.score, grade: audit.grade, errorCount: audit.errorCount, warningCount: audit.warningCount },
          pass: negated ? !audit.pass : audit.pass,
          evidenceLevel: 'BROWSER_VISUAL',
          detail: audit,
          screenshot: shot
        });
      },
      async toMatchScreenshot(baseline, opts = {}) {
        const ctx = getCtx();
        const contractStep = { op: 'visualDiff', baseline: String(baseline), ...opts };
        if (!ctx.caps.screenshot) return handleUnsupported('visualDiff', contractStep, String(baseline), 'screenshot');
        const session = await ctx.ensureSession();
        const stepIdx = ctx.nextStepIndex();
        ctx.recordedSteps.push(contractStep);
        const t0 = performance.now();
        const curName = `visualdiff-cur-${ctx.tc.id}-iter${ctx.iteration}${ctx.attempt > 0 ? `-a${ctx.attempt}` : ''}-step${stepIdx}.png`;
        const curRel = path.join('screenshots', curName);
        const curAbs = path.join(ctx.dir, curRel);
        await session.screenshot(curAbs);
        const curHash = sha256(await fs.readFile(curAbs));
        ctx.evidenceIndex.push({ evidenceId: `${ctx.tc.id}-${stepIdx}-cur`, type: 'screenshot', path: curRel, sha256: curHash });
        ctx.createdExplicitFiles.push(curRel);

        const baselineAbs = path.resolve(baseline);
        let baselineExists = true;
        try {
          await fs.access(baselineAbs);
        } catch {
          baselineExists = false;
        }
        const snapMode = normalizeUpdateSnapshotsMode({
          updateSnapshots: ctx.updateSnapshots,
          updateBaselines: ctx.updateBaselines
        });
        let diffResult;
        let diffRel = null;
        let baseCopyRel = null;
        if (
          shouldWriteBaselineBeforeCompare({
            mode: snapMode,
            baselineExists,
            createBaselineIfMissing: Boolean(opts.createBaselineIfMissing),
            updateBaseline: Boolean(opts.updateBaseline)
          })
        ) {
          await fs.mkdir(path.dirname(baselineAbs), { recursive: true });
          await fs.copyFile(curAbs, baselineAbs);
          diffResult = {
            pass: true,
            ...(baselineExists ? { baselineUpdated: true } : { baselineCreated: true }),
            diffRatio: 0,
            diffPixels: 0,
            maxDiffRatio: opts.maxDiffRatio ?? 0.01
          };
        } else if (!baselineExists) {
          diffResult = {
            pass: false,
            error: `baseline not found: ${baselineAbs} (run with --update-snapshots missing or approve via "mp-headless snapshots approve")`,
            diffRatio: 1
          };
        } else {
          const baseCopyName = `visualdiff-base-${ctx.tc.id}-iter${ctx.iteration}${ctx.attempt > 0 ? `-a${ctx.attempt}` : ''}-step${stepIdx}.png`;
          baseCopyRel = path.join('screenshots', baseCopyName);
          const baseCopyAbs = path.join(ctx.dir, baseCopyRel);
          await fs.copyFile(baselineAbs, baseCopyAbs);
          ctx.evidenceIndex.push({
            evidenceId: `${ctx.tc.id}-${stepIdx}-base`,
            type: 'screenshot',
            path: baseCopyRel,
            sha256: sha256(await fs.readFile(baseCopyAbs))
          });
          ctx.createdExplicitFiles.push(baseCopyRel);

          const diffName = `visualdiff-diff-${ctx.tc.id}-iter${ctx.iteration}${ctx.attempt > 0 ? `-a${ctx.attempt}` : ''}-step${stepIdx}.png`;
          diffRel = path.join('screenshots', diffName);
          const diffAbs = path.join(ctx.dir, diffRel);
          diffResult = await session.compareScreenshots(baselineAbs, curAbs, diffAbs, {
            channelTolerance: opts.channelTolerance ?? 24,
            maxDiffRatio: opts.maxDiffRatio ?? 0.01,
            mask: Array.isArray(opts.mask) ? opts.mask : []
          });
          ctx.evidenceIndex.push({
            evidenceId: `${ctx.tc.id}-${stepIdx}-diff`,
            type: 'screenshot',
            path: diffRel,
            sha256: sha256(await fs.readFile(diffAbs))
          });
          ctx.createdExplicitFiles.push(diffRel);
          if (shouldWriteBaselineAfterCompare({ mode: snapMode, diffPassed: diffResult.pass })) {
            await fs.copyFile(curAbs, baselineAbs);
            diffResult = { ...diffResult, pass: true, baselineUpdated: true };
          }
        }
        ctx.timings.screenshotMs += performance.now() - t0;
        const pass = negated ? !diffResult.pass : Boolean(diffResult.pass);
        const status = pass ? 'PASS' : 'FAIL';
        const eid = ctx.recordEvent({
          caseId: ctx.tc.id,
          iteration: ctx.iteration,
          step: stepIdx,
          kind: 'assertion',
          op: 'visualDiff',
          baseline: String(baseline),
          currentPath: curRel,
          baselineCopyPath: baseCopyRel,
          diffPath: diffRel,
          result: diffResult,
          pass
        });
        ctx.caseResult.assertions.push({
          step: stepIdx,
          op: 'visualDiff',
          evidenceId: eid,
          expected: `diffRatio<=${opts.maxDiffRatio ?? 0.01}`,
          actual: diffResult.diffRatio ?? 1,
          status,
          pass,
          evidenceLevel: 'BROWSER_VISUAL',
          visualDiff: { currentPath: curRel, baselinePath: baseCopyRel, diffPath: diffRel, ...diffResult }
        });
        ctx.assertionRows.push({
          run_id: ctx.runId,
          ac_id: ctx.tc.ac,
          case_id: ctx.tc.id,
          assertion_id: `${ctx.tc.id}#${stepIdx}`,
          expected: `visualDiff<=${opts.maxDiffRatio ?? 0.01}`,
          actual: String(diffResult.diffRatio ?? 1),
          status,
          provider: ctx.provider.name,
          runtime_identity: ctx.ri.sentinel || ctx.ri.buildNonce || 'NONE',
          evidence_id: eid,
          evidence_path: diffRel || curRel
        });
        ctx.caseResult.steps.push({
          index: stepIdx,
          op: 'visualDiff',
          target: String(baseline),
          status,
          durationMs: Math.round((performance.now() - t0) * 100) / 100,
          expected: `diffRatio<=${opts.maxDiffRatio ?? 0.01}`,
          actual: diffResult.diffRatio ?? 1,
          screenshot: { evidenceId: eid, path: curRel, sha256: curHash, tag: 'visualDiff' },
          visualDiff: { currentPath: curRel, baselinePath: baseCopyRel, baselineTargetPath: baselineAbs, diffPath: diffRel, metrics: diffResult },
          detail: { currentPath: curRel, baselinePath: baseCopyRel, baselineTargetPath: baselineAbs, diffPath: diffRel, ...diffResult }
        });
        if (!pass) {
          ctx.caseResult.status = 'FAIL';
          if (!soft) {
            throw new ExpectAssertionError(`expect(page).toMatchScreenshot("${baseline}") failed: diffRatio=${diffResult.diffRatio}`);
          }
        }
      }
    };
    return negated ? matchers : { ...matchers, get not() { return makeExpect(actual, { soft, negated: true }); } };
  }

  // 2. Locator matchers
  if (actual && typeof actual === 'object' && actual[LOCATOR_SYMBOL]) {
    const spec = actual.spec;
    const label = describeLocator(spec);
    const matchers = {
      async toBeVisible({ timeout = 1500 } = {}) {
        const ctx = getCtx();
        const op = negated ? 'hidden' : 'visible';
        const contractStep = { op, ...spec };
        if (!ctx.caps.layout) return handleUnsupported(op, contractStep, label, 'layout');
        const session = await ctx.ensureSession();
        const res = await pollUntil(async () => {
          const metrics = await session.checkVisibility(spec);
          return { pass: negated ? !metrics.visible : Boolean(metrics.visible), metrics };
        }, timeout);
        await finalizeAssertion({
          op,
          contractStep,
          target: label,
          expected: !negated,
          actualVal: res.metrics.visible,
          pass: res.pass,
          evidenceLevel: 'BROWSER_VISUAL',
          detail: res.metrics
        });
      },
      async toBeHidden(opts = {}) {
        return await makeExpect(actual, { soft, negated: !negated }).toBeVisible(opts);
      },
      async toHaveCount(expectedOrRange, { timeout = 1500 } = {}) {
        const ctx = getCtx();
        const session = await ctx.ensureSession();
        const countSpec =
          typeof expectedOrRange === 'number' ? { expected: expectedOrRange } : expectedOrRange || { min: 1 };
        const res = await pollUntil(async () => {
          const count = await session.countElements(spec);
          let rawPass = true;
          if (typeof countSpec.expected === 'number') rawPass = count === countSpec.expected;
          if (typeof countSpec.min === 'number' && count < countSpec.min) rawPass = false;
          if (typeof countSpec.max === 'number' && count > countSpec.max) rawPass = false;
          return { pass: negated ? !rawPass : rawPass, count };
        }, timeout);
        const expectedDesc = typeof countSpec.expected === 'number' ? `==${countSpec.expected}` : `>=${countSpec.min}`;
        await finalizeAssertion({
          op: 'elementCount',
          contractStep: { op: 'elementCount', ...spec, ...countSpec },
          target: label,
          expected: negated ? `not ${expectedDesc}` : expectedDesc,
          actualVal: res.count,
          pass: res.pass
        });
      },
      async toHaveText(expected, { timeout = 1500 } = {}) {
        const ctx = getCtx();
        const session = await ctx.ensureSession();
        const op = negated ? 'absentText' : 'text';
        if (expected instanceof RegExp) {
          const res = await pollUntil(async () => {
            const st = await session.elementState(spec);
            expected.lastIndex = 0;
            const matched = Boolean(st.found && expected.test(String(st.text ?? '')));
            return { pass: negated ? !matched : matched, text: st.text ?? '' };
          }, timeout);
          await finalizeAssertion({
            op,
            contractStep: { op, expected: String(expected) },
            target: `${label} :: ${String(expected)}`,
            expected: !negated,
            actualVal: res.text,
            pass: res.pass
          });
          return;
        }
        const merged = { ...spec, text: String(expected) };
        const res = await pollUntil(async () => {
          const count = await session.countElements(merged);
          return { pass: negated ? count === 0 : count > 0, count };
        }, timeout);
        await finalizeAssertion({
          op,
          contractStep: { op, expected: String(expected) },
          target: `${label} :: ${expected}`,
          expected: !negated,
          actualVal: res.count > 0,
          pass: res.pass
        });
      },
      async toContainText(expected, { timeout = 1500 } = {}) {
        const ctx = getCtx();
        const session = await ctx.ensureSession();
        const op = negated ? 'absentText' : 'text';
        const res = await pollUntil(async () => {
          const st = await session.elementState(spec);
          const actualText = String(st.text ?? '');
          if (expected instanceof RegExp) expected.lastIndex = 0;
          const matched = Boolean(
            st.found &&
              (expected instanceof RegExp ? expected.test(actualText) : actualText.includes(String(expected)))
          );
          return { pass: negated ? !matched : matched, matched, actualText };
        }, timeout);
        await finalizeAssertion({
          op,
          contractStep: { op, expected: String(expected), contains: true },
          target: `${label} :: ${String(expected)}`,
          expected: !negated,
          actualVal: res.actualText,
          pass: res.pass
        });
      },
      async toHaveCSS(propertyName, expected, { timeout = 1500 } = {}) {
        const ctx = getCtx();
        const contractStep = { op: 'expectAssert', matcher: 'toHaveCSS', property: propertyName, expected: String(expected) };
        if (!ctx.caps.layout) return handleUnsupported('expectAssert', contractStep, `${label} css(${propertyName})`, 'layout');
        const session = await ctx.ensureSession();
        const res = await pollUntil(async () => {
          const cssRes = await session.elementComputedStyle(spec, propertyName);
          const actualVal = cssRes.found ? cssRes.value : null;
          const rawPass =
            cssRes.found &&
            (expected instanceof RegExp ? expected.test(String(actualVal)) : String(actualVal) === String(expected));
          return { pass: negated ? !rawPass : rawPass, actualVal, found: cssRes.found };
        }, timeout);
        await finalizeAssertion({
          op: 'expectAssert',
          contractStep,
          target: `${label} css(${propertyName})`,
          expected: negated ? `not ${String(expected)}` : String(expected),
          actualVal: res.actualVal,
          pass: res.pass,
          evidenceLevel: 'BROWSER_VISUAL'
        });
      },
      async toBeInViewport({ timeout = 1500 } = {}) {
        const ctx = getCtx();
        const contractStep = { op: 'expectAssert', matcher: 'toBeInViewport', ...spec };
        if (!ctx.caps.layout) return handleUnsupported('expectAssert', contractStep, `${label} inViewport`, 'layout');
        const session = await ctx.ensureSession();
        const res = await pollUntil(async () => {
          const box = await session.elementBoundingBox(spec);
          const rawPass = Boolean(box && box.inViewport);
          return { pass: negated ? !rawPass : rawPass, box };
        }, timeout);
        await finalizeAssertion({
          op: 'expectAssert',
          contractStep,
          target: `${label} inViewport`,
          expected: !negated,
          actualVal: Boolean(res.box?.inViewport),
          pass: res.pass,
          evidenceLevel: 'BROWSER_VISUAL',
          detail: res.box
        });
      },
      async toBeDisabled({ timeout = 1500 } = {}) {
        const ctx = getCtx();
        const session = await ctx.ensureSession();
        const res = await pollUntil(async () => {
          const st = await session.elementState(spec);
          const rawPass = Boolean(st.found && st.disabled);
          return { pass: negated ? !rawPass : rawPass, st };
        }, timeout);
        await finalizeAssertion({
          op: 'expectAssert',
          contractStep: { op: 'expectAssert', matcher: 'toBeDisabled', ...spec },
          target: `${label} disabled`,
          expected: !negated,
          actualVal: Boolean(res.st?.disabled),
          pass: res.pass
        });
      },
      async toBeEnabled(opts = {}) {
        return await makeExpect(actual, { soft, negated: !negated }).toBeDisabled(opts);
      },
      async toBeChecked({ timeout = 1500 } = {}) {
        const ctx = getCtx();
        const session = await ctx.ensureSession();
        const res = await pollUntil(async () => {
          const st = await session.elementState(spec);
          const rawPass = Boolean(st.found && st.checked);
          return { pass: negated ? !rawPass : rawPass, st };
        }, timeout);
        await finalizeAssertion({
          op: 'expectAssert',
          contractStep: { op: 'expectAssert', matcher: 'toBeChecked', ...spec },
          target: `${label} checked`,
          expected: !negated,
          actualVal: Boolean(res.st?.checked),
          pass: res.pass
        });
      },
      async toHaveValue(expected, { timeout = 1500 } = {}) {
        const ctx = getCtx();
        const session = await ctx.ensureSession();
        const res = await pollUntil(async () => {
          const st = await session.elementState(spec);
          const rawPass =
            st.found &&
            (expected instanceof RegExp ? expected.test(String(st.value)) : String(st.value) === String(expected));
          return { pass: negated ? !rawPass : rawPass, actualVal: st.found ? st.value : null };
        }, timeout);
        await finalizeAssertion({
          op: 'expectAssert',
          contractStep: { op: 'expectAssert', matcher: 'toHaveValue', expected: String(expected) },
          target: `${label} value`,
          expected: negated ? `not ${String(expected)}` : String(expected),
          actualVal: res.actualVal,
          pass: res.pass
        });
      },
      async toHaveAttribute(attrName, expected = undefined, { timeout = 1500 } = {}) {
        const ctx = getCtx();
        const session = await ctx.ensureSession();
        const res = await pollUntil(async () => {
          const st = await session.elementState(spec);
          const has = Boolean(st.found && st.attributes && Object.prototype.hasOwnProperty.call(st.attributes, attrName));
          const val = has ? st.attributes[attrName] : null;
          let rawPass = has;
          if (has && expected !== undefined) {
            rawPass = expected instanceof RegExp ? expected.test(String(val)) : String(val) === String(expected);
          }
          return { pass: negated ? !rawPass : rawPass, val, has };
        }, timeout);
        await finalizeAssertion({
          op: 'expectAssert',
          contractStep: { op: 'expectAssert', matcher: 'toHaveAttribute', attrName, ...(expected !== undefined ? { expected: String(expected) } : {}) },
          target: `${label} [${attrName}]`,
          expected: expected === undefined ? (!negated ? 'present' : 'absent') : negated ? `not ${String(expected)}` : String(expected),
          actualVal: res.has ? res.val : null,
          pass: res.pass
        });
      },
      async toMatchScreenshot(baseline, opts = {}) {
        const ctx = getCtx();
        const contractStep = { op: 'visualDiff', ...spec, baseline: String(baseline), maxDiffRatio: opts.maxDiffRatio ?? 0.01 };
        if (!ctx.caps.screenshot) return handleUnsupported('visualDiff', contractStep, `${label} :: ${baseline}`, 'screenshot');
        const session = await ctx.ensureSession();
        if (typeof session.elementScreenshot !== 'function') {
          return handleUnsupported('visualDiff', contractStep, `${label} :: ${baseline}`, 'screenshot');
        }
        const stepIdx = ctx.nextStepIndex();
        ctx.recordedSteps.push(contractStep);
        const t0 = performance.now();
        const curRel = path.join('screenshots', `${ctx.tc.id}-el-diff-${stepIdx}-current.png`);
        const curAbs = path.join(ctx.dir, curRel);
        await session.elementScreenshot(spec, curAbs);
        const curHash = sha256(await fs.readFile(curAbs));
        ctx.evidenceIndex.push({ evidenceId: `${ctx.tc.id}-${stepIdx}-el-cur`, type: 'screenshot', path: curRel, sha256: curHash });
        ctx.createdExplicitFiles.push(curRel);

        const baseAbs = path.resolve(String(baseline));
        let baseExists = true;
        try {
          await fs.access(baseAbs);
        } catch {
          baseExists = false;
        }
        const elSnapMode = normalizeUpdateSnapshotsMode({
          updateSnapshots: ctx.updateSnapshots,
          updateBaselines: ctx.updateBaselines
        });
        let diffResult;
        let diffRel = null;
        let baseCopyRel = null;
        if (
          shouldWriteBaselineBeforeCompare({
            mode: elSnapMode,
            baselineExists: baseExists,
            createBaselineIfMissing: Boolean(opts.createBaselineIfMissing),
            updateBaseline: Boolean(opts.updateBaseline)
          })
        ) {
          await fs.mkdir(path.dirname(baseAbs), { recursive: true });
          await fs.copyFile(curAbs, baseAbs);
          diffResult = {
            pass: true,
            ...(baseExists ? { baselineUpdated: true } : { baselineCreated: true }),
            diffRatio: 0,
            diffPixels: 0
          };
        } else if (!baseExists) {
          diffResult = { pass: false, error: `baseline not found: ${baseAbs}`, diffRatio: 1 };
        } else {
          baseCopyRel = path.join('screenshots', `${ctx.tc.id}-el-diff-${stepIdx}-baseline.png`);
          const baseCopyAbs = path.join(ctx.dir, baseCopyRel);
          await fs.copyFile(baseAbs, baseCopyAbs);
          ctx.evidenceIndex.push({
            evidenceId: `${ctx.tc.id}-${stepIdx}-el-base`,
            type: 'screenshot',
            path: baseCopyRel,
            sha256: sha256(await fs.readFile(baseCopyAbs))
          });
          ctx.createdExplicitFiles.push(baseCopyRel);
          diffRel = path.join('screenshots', `${ctx.tc.id}-el-diff-${stepIdx}-diff.png`);
          const diffAbs = path.join(ctx.dir, diffRel);
          diffResult = await session.compareScreenshots(baseAbs, curAbs, diffAbs, {
            channelTolerance: opts.channelTolerance ?? 24,
            maxDiffRatio: opts.maxDiffRatio ?? 0.01
          });
          ctx.evidenceIndex.push({
            evidenceId: `${ctx.tc.id}-${stepIdx}-el-diff`,
            type: 'screenshot',
            path: diffRel,
            sha256: sha256(await fs.readFile(diffAbs))
          });
          ctx.createdExplicitFiles.push(diffRel);
          if (shouldWriteBaselineAfterCompare({ mode: elSnapMode, diffPassed: diffResult.pass })) {
            await fs.copyFile(curAbs, baseAbs);
            diffResult = { ...diffResult, pass: true, baselineUpdated: true };
          }
        }
        ctx.timings.screenshotMs += performance.now() - t0;
        const pass = negated ? !diffResult.pass : Boolean(diffResult.pass);
        const status = pass ? 'PASS' : 'FAIL';
        const eid = ctx.recordEvent({
          caseId: ctx.tc.id,
          iteration: ctx.iteration,
          step: stepIdx,
          kind: 'assertion',
          op: 'visualDiff',
          scope: 'element',
          locator: label,
          baseline: String(baseline),
          currentPath: curRel,
          baselineCopyPath: baseCopyRel,
          diffPath: diffRel,
          result: diffResult,
          pass
        });
        ctx.caseResult.assertions.push({
          step: stepIdx,
          op: 'visualDiff',
          evidenceId: eid,
          expected: `element diffRatio<=${opts.maxDiffRatio ?? 0.01}`,
          actual: diffResult.diffRatio ?? 1,
          status,
          pass,
          evidenceLevel: 'BROWSER_VISUAL',
          visualDiff: { currentPath: curRel, baselinePath: baseCopyRel, diffPath: diffRel, ...diffResult }
        });
        ctx.assertionRows.push({
          run_id: ctx.runId,
          ac_id: ctx.tc.ac,
          case_id: ctx.tc.id,
          assertion_id: `${ctx.tc.id}#${stepIdx}`,
          expected: `element visualDiff<=${opts.maxDiffRatio ?? 0.01}`,
          actual: String(diffResult.diffRatio ?? 1),
          status,
          provider: ctx.provider.name,
          runtime_identity: ctx.ri.sentinel || ctx.ri.buildNonce || 'NONE',
          evidence_id: eid,
          evidence_path: diffRel || curRel
        });
        ctx.caseResult.steps.push({
          index: stepIdx,
          op: 'visualDiff',
          target: `${label} :: ${baseline}`,
          status,
          durationMs: Math.round((performance.now() - t0) * 100) / 100,
          expected: `element diffRatio<=${opts.maxDiffRatio ?? 0.01}`,
          actual: diffResult.diffRatio ?? 1,
          screenshot: { evidenceId: eid, path: curRel, sha256: curHash, tag: 'elementVisualDiff' },
          visualDiff: { currentPath: curRel, baselinePath: baseCopyRel, baselineTargetPath: baseAbs, diffPath: diffRel, metrics: diffResult },
          detail: { currentPath: curRel, baselinePath: baseCopyRel, baselineTargetPath: baseAbs, diffPath: diffRel, ...diffResult }
        });
        if (!pass) {
          ctx.caseResult.status = 'FAIL';
          if (!soft) {
            throw new ExpectAssertionError(`expect(${label}).toMatchScreenshot("${baseline}") failed: diffRatio=${diffResult.diffRatio}`);
          }
        }
      }
    };
    return negated ? matchers : { ...matchers, get not() { return makeExpect(actual, { soft, negated: true }); } };
  }

  // 3. Sync JS value matchers (also emit verified evidence rows!)
  const recordSync = (matcherName, expectedDesc, pass) => {
    const finalPass = negated ? !pass : pass;
    const ctx = getCtx();
    const safeExpected = redactSensitiveData(expectedDesc);
    const safeActual = redactSensitiveData(actual);
    if (ctx) {
      const stepIdx = ctx.nextStepIndex();
      ctx.recordedSteps.push({
        op: 'expectAssert',
        matcher: negated ? `not.${matcherName}` : matcherName,
        expected: safeExpected
      });
      const status = finalPass ? 'PASS' : 'FAIL';
      const eid = ctx.recordEvent({
        caseId: ctx.tc.id,
        iteration: ctx.iteration,
        step: stepIdx,
        kind: 'assertion',
        op: 'expectAssert',
        matcher: negated ? `not.${matcherName}` : matcherName,
        expected: safeExpected,
        actual: safeActual,
        pass: finalPass
      });
      ctx.caseResult.assertions.push({
        step: stepIdx,
        op: 'expectAssert',
        evidenceId: eid,
        expected: safeExpected,
        actual: safeActual,
        status,
        pass: finalPass,
        evidenceLevel: ctx.provider.evidenceLevel
      });
      ctx.assertionRows.push({
        run_id: ctx.runId,
        ac_id: ctx.tc.ac,
        case_id: ctx.tc.id,
        assertion_id: `${ctx.tc.id}#${stepIdx}`,
        expected: `${negated ? 'not.' : ''}${matcherName}(${JSON.stringify(safeExpected)})`,
        actual: JSON.stringify(safeActual),
        status,
        provider: ctx.provider.name,
        runtime_identity: ctx.ri.sentinel || ctx.ri.buildNonce || 'NONE',
        evidence_id: eid,
        evidence_path: 'events.jsonl'
      });
      ctx.caseResult.steps.push({
        index: stepIdx,
        op: 'expectAssert',
        target: ctx.stepPrefix ? `${ctx.stepPrefix} :: ${matcherName}` : matcherName,
        status,
        durationMs: 0,
        expected: safeExpected,
        actual: safeActual,
        screenshot: null,
        detail: null
      });
      if (!finalPass) {
        ctx.caseResult.status = 'FAIL';
      }
    }
    if (!finalPass && !soft) {
      throw new ExpectAssertionError(
        `expect(${JSON.stringify(safeActual)}).${negated ? 'not.' : ''}${matcherName}(${JSON.stringify(safeExpected)}) failed`
      );
    }
  };

  const syncMatchers = {
    toBe(expected) {
      recordSync('toBe', expected, Object.is(actual, expected));
    },
    toEqual(expected) {
      recordSync('toEqual', expected, util.isDeepStrictEqual(actual, expected));
    },
    toContain(item) {
      const ok =
        typeof actual === 'string'
          ? actual.includes(String(item))
          : Array.isArray(actual)
          ? actual.includes(item)
          : false;
      recordSync('toContain', item, ok);
    },
    toMatch(pattern) {
      const re = pattern instanceof RegExp ? pattern : new RegExp(String(pattern));
      recordSync('toMatch', String(pattern), typeof actual === 'string' && re.test(actual));
    },
    toBeTruthy() {
      recordSync('toBeTruthy', true, Boolean(actual));
    },
    toBeFalsy() {
      recordSync('toBeFalsy', false, !actual);
    },
    toBeNull() {
      recordSync('toBeNull', null, actual === null);
    },
    toBeUndefined() {
      recordSync('toBeUndefined', 'undefined', actual === undefined);
    },
    toBeDefined() {
      recordSync('toBeDefined', 'defined', actual !== undefined);
    },
    toBeGreaterThan(n) {
      recordSync('toBeGreaterThan', `>${n}`, typeof actual === 'number' && actual > n);
    },
    toBeGreaterThanOrEqual(n) {
      recordSync('toBeGreaterThanOrEqual', `>=${n}`, typeof actual === 'number' && actual >= n);
    },
    toBeLessThan(n) {
      recordSync('toBeLessThan', `<${n}`, typeof actual === 'number' && actual < n);
    },
    toBeLessThanOrEqual(n) {
      recordSync('toBeLessThanOrEqual', `<=${n}`, typeof actual === 'number' && actual <= n);
    },
    toHaveLength(n) {
      const len = actual && typeof actual.length === 'number' ? actual.length : -1;
      recordSync('toHaveLength', n, len === n);
    },
    toHaveProperty(key, val) {
      const has = actual !== null && actual !== undefined && typeof actual === 'object' && key in actual;
      const ok = val === undefined ? has : has && util.isDeepStrictEqual(actual[key], val);
      recordSync('toHaveProperty', val === undefined ? key : { [key]: val }, ok);
    }
  };
  return negated ? syncMatchers : { ...syncMatchers, get not() { return makeExpect(actual, { soft, negated: true }); } };
}

export function expect(actual) {
  return makeExpect(actual, { soft: false, negated: false });
}
expect.soft = (actual) => makeExpect(actual, { soft: true, negated: false });
