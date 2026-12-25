/**
 * Executes a single frozen schemaVersion=2 contract step (action or assertion)
 * against an active provider session and records machine-verifiable evidence.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { sha256 } from '../evidence.mjs';
import { isSensitiveKey, redactSensitiveData, redactUrl } from '../redaction.mjs';
import {
  getByDotPath,
  matchRequestEntry,
  matchRouteQuery
} from './shared-matchers.mjs';
import {
  normalizeUpdateSnapshotsMode,
  shouldWriteBaselineBeforeCompare,
  shouldWriteBaselineAfterCompare
} from '../snapshots.mjs';

export async function executeContractStep(step, {
  session,
  tc,
  iteration,
  attempt,
  stepIdx,
  stepRecord,
  ri,
  dir,
  runId,
  provider,
  caps,
  caseResult,
  assertionRows,
  evidenceIndex,
  vars,
  createdExplicitFiles,
  interactionMetrics,
  requestCodec,
  updateBaselines,
  updateSnapshots,
  shouldTrace,
  recordEvent,
  captureTraceScreenshot,
  getPrevFrameShot,
  setPrevFrameShot,
  addInteractionMs,
  addScreenshotMs
}) {
          if (step.op === 'waitText') {
            const t0 = performance.now();
            await session.waitText(step.expected, step.timeoutMs ?? 2000);
            addInteractionMs(performance.now() - t0);
            recordEvent({ caseId: tc.id, iteration, step: stepIdx, kind: 'waitText', expected: step.expected });
            stepRecord.expected = step.expected;
            stepRecord.actual = 'found';
          } else if (step.op === 'waitForSelector') {
            const t0 = performance.now();
            const timeoutMs = step.timeoutMs ?? step.timeout ?? 5000;
            const state = step.state || 'attached';
            const deadline = Date.now() + timeoutMs;
            let matched = false;
            let lastCount = 0;
            while (Date.now() <= deadline) {
              lastCount = await session.countElements(step);
              if (state === 'detached') {
                if (lastCount === 0) {
                  matched = true;
                  break;
                }
              } else if (state === 'visible' && caps.layout && typeof session.checkVisibility === 'function') {
                if (lastCount > 0) {
                  const vis = await session.checkVisibility(step);
                  if (vis?.visible) {
                    matched = true;
                    break;
                  }
                }
              } else if (state === 'hidden' && caps.layout && typeof session.checkVisibility === 'function') {
                if (lastCount === 0) {
                  matched = true;
                  break;
                }
                const vis = await session.checkVisibility(step);
                if (!vis?.visible) {
                  matched = true;
                  break;
                }
              } else if (lastCount > 0) {
                matched = true;
                break;
              }
              await new Promise((r) => setTimeout(r, 50));
            }
            if (!matched) {
              throw new Error(`waitForSelector timeout (${timeoutMs}ms, state=${state}) for target: ${stepRecord.target}`);
            }
            addInteractionMs(performance.now() - t0);
            recordEvent({ caseId: tc.id, iteration, step: stepIdx, kind: 'waitForSelector', target: stepRecord.target, state, count: lastCount });
            stepRecord.expected = `${stepRecord.target} (${state})`;
            stepRecord.actual = `matched:${lastCount}`;
          } else if (step.op === 'wait') {
            const t0 = performance.now();
            await session.wait(step.ms ?? 80);
            addInteractionMs(performance.now() - t0);
            recordEvent({ caseId: tc.id, iteration, step: stepIdx, kind: 'wait', ms: step.ms ?? 80 });
            stepRecord.actual = `${step.ms ?? 80}ms`;
          } else if (step.op === 'setKeyboardHeight') {
            const t0 = performance.now();
            const h = Math.max(0, Math.round(Number(step.height ?? step.heightPx ?? 0) || 0));
            if (typeof session.setKeyboardHeight === 'function') {
              await session.setKeyboardHeight(h);
            }
            addInteractionMs(performance.now() - t0);
            recordEvent({ caseId: tc.id, iteration, step: stepIdx, kind: 'setKeyboardHeight', height: h });
            stepRecord.expected = h;
            stepRecord.actual = h;
          } else if (step.op === 'tap') {
            if (shouldTrace && !getPrevFrameShot() && caps.screenshot) {
              const initShot = await captureTraceScreenshot(session, tc, iteration, stepIdx, 'before-tap');
              if (initShot?.path) {
                stepRecord.beforeScreenshot = initShot.path;
                setPrevFrameShot(initShot.path);
              }
            }
            const beforeRoute = (await session.routeInfo().catch(() => null))?.route || null;
            const beforeSetDataCount = typeof session.setDataTelemetry === 'function' ? (await session.setDataTelemetry()).length : 0;
            const beforeReqCount = (await session.requestLog().catch(() => [])).length;
            const beforeModalCount = (await session.modalLogs().catch(() => [])).length;
            const beforeToast = JSON.stringify(await session.toastInfo().catch(() => null));
            const t0 = performance.now();
            const actionability = await session.tap(step);
            const tapDur = Math.round((performance.now() - t0) * 100) / 100;
            addInteractionMs(tapDur);
            const afterRoute = (await session.routeInfo().catch(() => null))?.route || null;
            const afterSetDataCount = typeof session.setDataTelemetry === 'function' ? (await session.setDataTelemetry()).length : 0;
            const afterReqCount = (await session.requestLog().catch(() => [])).length;
            const afterModalCount = (await session.modalLogs().catch(() => [])).length;
            const afterToast = JSON.stringify(await session.toastInfo().catch(() => null));
            const deadTap =
              beforeRoute === afterRoute &&
              beforeSetDataCount === afterSetDataCount &&
              beforeReqCount === afterReqCount &&
              beforeModalCount === afterModalCount &&
              beforeToast === afterToast;
            interactionMetrics.push({
              op: 'tap',
              target: stepRecord.target,
              durationMs: tapDur,
              rect: actionability?.rect ?? null,
              point: actionability?.point ?? null,
              deadTap
            });
            recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'tap',
              role: step.role,
              name: step.name,
              text: step.text,
              className: step.className,
              actionability: actionability ?? null
            });
            stepRecord.detail = actionability ?? null;
            stepRecord.screenshot = await captureTraceScreenshot(session, tc, iteration, stepIdx, 'after-tap');
          } else if (step.op === 'longpress') {
            const t0 = performance.now();
            const actionability = await session.longpress(step);
            addInteractionMs(performance.now() - t0);
            recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'longpress',
              target: stepRecord.target,
              actionability: actionability ?? null
            });
            stepRecord.detail = actionability ?? null;
            stepRecord.actual = 'longpressed';
            stepRecord.screenshot = await captureTraceScreenshot(session, tc, iteration, stepIdx, 'after-longpress');
          } else if (step.op === 'trigger' || step.op === 'selectorTrigger') {
            const t0 = performance.now();
            await session.trigger(step);
            addInteractionMs(performance.now() - t0);
            recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: step.op,
              event: step.event,
              target: stepRecord.target
            });
            stepRecord.actual = `triggered:${step.event}`;
            stepRecord.screenshot = await captureTraceScreenshot(session, tc, iteration, stepIdx, `after-${step.event}`);
          } else if (step.op === 'back') {
            const t0 = performance.now();
            await session.back(step);
            addInteractionMs(performance.now() - t0);
            const afterRoute = await session.routeInfo();
            recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'back',
              delta: step.delta ?? 1,
              routeAfter: afterRoute.route
            });
            stepRecord.target = `delta=${step.delta ?? 1}`;
            stepRecord.actual = afterRoute.route;
            stepRecord.screenshot = await captureTraceScreenshot(session, tc, iteration, stepIdx, 'after-back');
          } else if (step.op === 'extract') {
            let extracted;
            if (step.from === 'storage') {
              const snap = await session.storageSnapshot();
              extracted = step.path ? getByDotPath(snap[step.key], step.path) : snap[step.key];
            } else if (step.from === 'routeQuery') {
              const info = await session.routeInfo();
              extracted = step.key ? info.query?.[step.key] : info.query;
            } else if (step.from === 'pageData') {
              const pd = typeof session.pageDataSnapshot === 'function' ? await session.pageDataSnapshot() : null;
              extracted = getByDotPath(pd?.data, step.path || step.key);
            } else if (step.from === 'request') {
              const logs = await session.requestLog();
              const matched = step.urlIncludes ? logs.filter((l) => l.url.includes(step.urlIncludes)) : logs;
              const entry = matched[step.nth ?? matched.length - 1];
              let sourceObj = step.source === 'request' ? entry?.data : entry?.responseData;
              if (entry && step.source === 'request' && typeof requestCodec?.decodeRequest === 'function') {
                try {
                  sourceObj = requestCodec.decodeRequest(entry);
                } catch {
                  // fallback to raw
                }
              } else if (entry && step.source !== 'request' && typeof requestCodec?.decodeResponse === 'function') {
                try {
                  sourceObj = requestCodec.decodeResponse(entry);
                } catch {
                  // fallback to raw
                }
              }
              extracted = step.path ? getByDotPath(sourceObj, step.path) : sourceObj;
            } else if (step.from === 'text') {
              const resolved = await session.resolveTarget(step);
              extracted = resolved?.textContent ?? '';
            }
            if (typeof step.regex === 'string' && extracted !== undefined && extracted !== null) {
              const m = new RegExp(step.regex).exec(String(extracted));
              extracted = m ? (m[step.group ?? 1] ?? m[0]) : undefined;
            }
            if (extracted === undefined && step.required !== false) {
              throw new Error(`extract failed for var "${step.name}" from ${step.from}`);
            }
            vars[step.name] = extracted;
            const safeExtracted = isSensitiveKey(step.name) ? '[REDACTED]' : redactSensitiveData(extracted);
            caseResult.extractedVars[step.name] = safeExtracted;
            recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'extract',
              name: step.name,
              from: step.from,
              hasValue: extracted !== undefined
            });
            stepRecord.target = `${step.name} <= ${step.from}`;
            stepRecord.actual = safeExtracted === undefined ? null : String(safeExtracted).slice(0, 120);
          } else if (step.op === 'switchTab') {
            const t0 = performance.now();
            await session.switchTab(step);
            addInteractionMs(performance.now() - t0);
            recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'switchTab',
              route: step.route
            });
            stepRecord.target = step.route;
            stepRecord.actual = step.route;
            stepRecord.screenshot = await captureTraceScreenshot(session, tc, iteration, stepIdx, 'after-switchTab');
          } else if (step.op === 'input') {
            const t0 = performance.now();
            const actionability = await session.input(step);
            addInteractionMs(performance.now() - t0);
            recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'input',
              placeholder: step.placeholder,
              value: step.value,
              actionability: actionability ?? null
            });
            stepRecord.expected = step.value;
            stepRecord.actual = step.value;
            stepRecord.screenshot = await captureTraceScreenshot(session, tc, iteration, stepIdx, 'after-input');
          } else if (step.op === 'blur') {
            const t0 = performance.now();
            await session.blur(step);
            addInteractionMs(performance.now() - t0);
            recordEvent({ caseId: tc.id, iteration, step: stepIdx, kind: 'blur', target: stepRecord.target, value: step.value ?? null });
            stepRecord.actual = 'blurred';
            stepRecord.screenshot = await captureTraceScreenshot(session, tc, iteration, stepIdx, 'after-blur');
          } else if (step.op === 'change') {
            const t0 = performance.now();
            const actionability = await session.change(step);
            addInteractionMs(performance.now() - t0);
            recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'change',
              target: stepRecord.target,
              value: step.value,
              actionability: actionability ?? null
            });
            stepRecord.expected = step.value;
            stepRecord.actual = step.value;
            stepRecord.screenshot = await captureTraceScreenshot(session, tc, iteration, stepIdx, 'after-change');
          } else if (step.op === 'confirm') {
            const t0 = performance.now();
            await session.confirm(step);
            addInteractionMs(performance.now() - t0);
            recordEvent({ caseId: tc.id, iteration, step: stepIdx, kind: 'confirm', target: stepRecord.target, value: step.value ?? '' });
            stepRecord.actual = step.value ?? '';
            stepRecord.screenshot = await captureTraceScreenshot(session, tc, iteration, stepIdx, 'after-confirm');
          } else if (step.op === 'scroll') {
            const t0 = performance.now();
            await session.scroll(step);
            addInteractionMs(performance.now() - t0);
            recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'scroll',
              reachBottom: Boolean(step.reachBottom),
              pullDownRefresh: Boolean(step.pullDownRefresh),
              scrollTop: step.scrollTop ?? null
            });
            stepRecord.actual = step.scrollToLower
              ? 'scrollToLower'
              : step.scrollToUpper
              ? 'scrollToUpper'
              : step.reachBottom
              ? 'reachBottom'
              : step.pullDownRefresh
              ? 'pullDownRefresh'
              : `scrollTop=${step.scrollTop ?? 400}`;
            stepRecord.screenshot = await captureTraceScreenshot(session, tc, iteration, stepIdx, 'after-scroll');
          } else if (step.op === 'screenshot') {
            const t0 = performance.now();
            const shotName = `${tc.id}-iter${iteration}${attempt > 0 ? `-a${attempt}` : ''}-step${stepIdx}.png`;
            const shotRel = path.join('screenshots', shotName);
            const shotAbs = path.join(dir, shotRel);
            const shotOpts = {};
            if (step.fullPage !== undefined) shotOpts.fullPage = Boolean(step.fullPage);
            if (step.includeWeChatChrome !== undefined) shotOpts.includeWeChatChrome = Boolean(step.includeWeChatChrome);
            const meta = await session.screenshot(shotAbs, shotOpts);
            addScreenshotMs(performance.now() - t0);
            const shotHash = sha256(await fs.readFile(shotAbs));
            const eid = recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'screenshot',
              path: shotRel,
              sha256: shotHash,
              viewport: meta.viewport,
              deviceScaleFactor: meta.deviceScaleFactor,
              fontFamily: meta.fontFamily
            });
            caseResult.screenshots.push({ step: stepIdx, evidenceId: eid, path: shotRel, sha256: shotHash, ...meta });
            evidenceIndex.push({ evidenceId: eid, type: 'screenshot', path: shotRel, sha256: shotHash });
            createdExplicitFiles.push(shotRel);
            stepRecord.screenshot = { evidenceId: eid, path: shotRel, sha256: shotHash, tag: 'explicit' };
          } else if (step.op === 'text' || step.op === 'absentText') {
            const found = await session.hasText(step.expected);
            const expectedBool = step.op === 'text';
            const pass = found === expectedBool;
            const status = pass ? 'PASS' : 'FAIL';
            const eid = recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'assertion',
              op: step.op,
              query: step.expected,
              expected: expectedBool,
              actual: found,
              pass
            });
            caseResult.assertions.push({
              step: stepIdx,
              op: step.op,
              evidenceId: eid,
              expected: expectedBool,
              actual: found,
              status,
              pass,
              evidenceLevel: provider.evidenceLevel
            });
            assertionRows.push({
              run_id: runId,
              ac_id: tc.ac,
              case_id: tc.id,
              assertion_id: `${tc.id}#${stepIdx}`,
              expected: `${step.op}:${step.expected}`,
              actual: String(found),
              status,
              provider: provider.name,
              runtime_identity: ri.sentinel || ri.buildNonce || 'NONE',
              evidence_id: eid,
              evidence_path: 'events.jsonl'
            });
            stepRecord.status = status;
            stepRecord.expected = expectedBool;
            stepRecord.actual = found;
            if (!pass) {
              caseResult.status = 'FAIL';
              stepRecord.screenshot = await captureTraceScreenshot(session, tc, iteration, stepIdx, 'fail');
            }
          } else if (step.op === 'elementCount') {
            const actualCount = await session.countElements(step);
            let pass = true;
            if (typeof step.expected === 'number') pass = actualCount === step.expected;
            if (typeof step.min === 'number' && actualCount < step.min) pass = false;
            if (typeof step.max === 'number' && actualCount > step.max) pass = false;
            const status = pass ? 'PASS' : 'FAIL';
            const expectedDesc = typeof step.expected === 'number' ? `==${step.expected}` : `>=${step.min}`;
            const eid = recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'assertion',
              op: 'elementCount',
              expected: expectedDesc,
              actual: actualCount,
              pass
            });
            caseResult.assertions.push({
              step: stepIdx,
              op: 'elementCount',
              evidenceId: eid,
              expected: expectedDesc,
              actual: actualCount,
              status,
              pass,
              evidenceLevel: provider.evidenceLevel
            });
            assertionRows.push({
              run_id: runId,
              ac_id: tc.ac,
              case_id: tc.id,
              assertion_id: `${tc.id}#${stepIdx}`,
              expected: expectedDesc,
              actual: String(actualCount),
              status,
              provider: provider.name,
              runtime_identity: ri.sentinel || ri.buildNonce || 'NONE',
              evidence_id: eid,
              evidence_path: 'events.jsonl'
            });
            stepRecord.status = status;
            stepRecord.expected = expectedDesc;
            stepRecord.actual = actualCount;
            if (!pass) caseResult.status = 'FAIL';
          } else if (step.op === 'visible' || step.op === 'hidden') {
            const metrics = await session.checkVisibility(step);
            const expectedVis = step.op === 'visible';
            const pass = metrics.visible === expectedVis;
            const status = pass ? 'PASS' : 'FAIL';
            const eid = recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'assertion',
              op: step.op,
              expected: expectedVis,
              actual: metrics,
              pass
            });
            caseResult.assertions.push({
              step: stepIdx,
              op: step.op,
              evidenceId: eid,
              expected: expectedVis,
              actual: metrics.visible,
              status,
              pass,
              evidenceLevel: 'BROWSER_VISUAL'
            });
            assertionRows.push({
              run_id: runId,
              ac_id: tc.ac,
              case_id: tc.id,
              assertion_id: `${tc.id}#${stepIdx}`,
              expected: `${step.op}:${stepRecord.target}`,
              actual: JSON.stringify(metrics),
              status,
              provider: provider.name,
              runtime_identity: ri.sentinel || ri.buildNonce || 'NONE',
              evidence_id: eid,
              evidence_path: 'events.jsonl'
            });
            stepRecord.status = status;
            stepRecord.expected = expectedVis;
            stepRecord.actual = metrics;
            if (!pass) {
              caseResult.status = 'FAIL';
              stepRecord.screenshot = await captureTraceScreenshot(session, tc, iteration, stepIdx, 'fail');
            }
          } else if (step.op === 'requestAssert') {
            const logs = await session.requestLog();
            const matching = logs.filter((l) => matchRequestEntry(l, step, requestCodec));
            const minCount = step.minCount ?? 1;
            const maxCount = typeof step.maxCount === 'number' ? step.maxCount : Infinity;
            const pass = matching.length >= minCount && matching.length <= maxCount;
            const status = pass ? 'PASS' : 'FAIL';
            const safeQueryParams = step.queryParams ? redactSensitiveData(step.queryParams) : null;
            const safeBodyContains = step.bodyContains !== undefined ? redactSensitiveData(step.bodyContains) : null;
            const safeHeaderContains = step.headerContains ? redactSensitiveData(step.headerContains) : null;
            const expectedParts = [
              step.method ? `${step.method.toUpperCase()} ` : '',
              redactUrl(step.urlIncludes),
              ` [${minCount}..${maxCount === Infinity ? '∞' : maxCount}]`,
              safeQueryParams ? ` query=${JSON.stringify(safeQueryParams)}` : '',
              safeBodyContains !== null ? ` body=${JSON.stringify(safeBodyContains)}` : '',
              safeHeaderContains ? ` header=${JSON.stringify(safeHeaderContains)}` : ''
            ].join('');
            const eid = recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'assertion',
              op: 'requestAssert',
              urlIncludes: redactUrl(step.urlIncludes),
              method: step.method ?? null,
              queryParams: safeQueryParams,
              bodyContains: safeBodyContains,
              headerContains: safeHeaderContains,
              minCount,
              maxCount: maxCount === Infinity ? null : maxCount,
              actualCount: matching.length,
              matchedUrls: matching.map((m) => `${m.method} ${redactUrl(m.url)}`),
              pass
            });
            caseResult.assertions.push({
              step: stepIdx,
              op: 'requestAssert',
              evidenceId: eid,
              expected: expectedParts,
              actual: matching.length,
              status,
              pass,
              evidenceLevel: provider.evidenceLevel
            });
            assertionRows.push({
              run_id: runId,
              ac_id: tc.ac,
              case_id: tc.id,
              assertion_id: `${tc.id}#${stepIdx}`,
              expected: expectedParts,
              actual: `${matching.length}`,
              status,
              provider: provider.name,
              runtime_identity: ri.sentinel || ri.buildNonce || 'NONE',
              evidence_id: eid,
              evidence_path: 'events.jsonl'
            });
            stepRecord.status = status;
            stepRecord.expected = expectedParts;
            stepRecord.actual = matching.length;
            if (!pass) caseResult.status = 'FAIL';
          } else if (step.op === 'routeAssert') {
            const info = await session.routeInfo();
            const routeMatch = info.route === step.expectedRoute;
            const depthMatch = typeof step.expectedDepth === 'number' ? info.stackDepth === step.expectedDepth : true;
            const queryMatch = matchRouteQuery(info.query, step.expectedQueryContains);
            const pass = routeMatch && depthMatch && queryMatch;
            const status = pass ? 'PASS' : 'FAIL';
            const safeExpectedQuery = step.expectedQueryContains ? redactSensitiveData(step.expectedQueryContains) : null;
            const safeActualQuery = redactSensitiveData(info.query ?? {});
            const eid = recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'assertion',
              op: 'routeAssert',
              expectedRoute: step.expectedRoute,
              expectedDepth: step.expectedDepth ?? null,
              expectedQueryContains: safeExpectedQuery,
              actualRoute: info.route,
              actualDepth: info.stackDepth,
              actualQuery: safeActualQuery,
              pass
            });
            const expectedDesc = safeExpectedQuery
              ? `${step.expectedRoute} query~=${typeof safeExpectedQuery === 'string' ? safeExpectedQuery : JSON.stringify(safeExpectedQuery)}`
              : step.expectedRoute;
            const actualDesc = `${info.route} (depth=${info.stackDepth}${safeActualQuery && Object.keys(safeActualQuery).length ? `, query=${JSON.stringify(safeActualQuery)}` : ''})`;
            caseResult.assertions.push({
              step: stepIdx,
              op: 'routeAssert',
              evidenceId: eid,
              expected: expectedDesc,
              actual: actualDesc,
              status,
              pass,
              evidenceLevel: provider.evidenceLevel
            });
            assertionRows.push({
              run_id: runId,
              ac_id: tc.ac,
              case_id: tc.id,
              assertion_id: `${tc.id}#${stepIdx}`,
              expected: expectedDesc,
              actual: actualDesc,
              status,
              provider: provider.name,
              runtime_identity: ri.sentinel || ri.buildNonce || 'NONE',
              evidence_id: eid,
              evidence_path: 'events.jsonl'
            });
            stepRecord.status = status;
            stepRecord.expected = expectedDesc;
            stepRecord.actual = actualDesc;
            if (!pass) caseResult.status = 'FAIL';
          } else if (step.op === 'storageAssert') {
            const snap = await session.storageSnapshot();
            const actualVal = snap[step.key];
            const pass = actualVal === step.expected;
            const status = pass ? 'PASS' : 'FAIL';
            const sensitiveStorageKey = isSensitiveKey(step.key);
            const loggedExpected = sensitiveStorageKey ? '[REDACTED]' : redactSensitiveData(step.expected);
            const loggedActual = sensitiveStorageKey ? (actualVal !== undefined ? '[REDACTED]' : undefined) : redactSensitiveData(actualVal);
            const eid = recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'assertion',
              op: 'storageAssert',
              key: step.key,
              expected: loggedExpected,
              actual: loggedActual,
              pass
            });
            caseResult.assertions.push({
              step: stepIdx,
              op: 'storageAssert',
              evidenceId: eid,
              expected: loggedExpected,
              actual: loggedActual,
              status,
              pass,
              evidenceLevel: provider.evidenceLevel
            });
            assertionRows.push({
              run_id: runId,
              ac_id: tc.ac,
              case_id: tc.id,
              assertion_id: `${tc.id}#${stepIdx}`,
              expected: `${step.key}=${JSON.stringify(loggedExpected)}`,
              actual: JSON.stringify(loggedActual),
              status,
              provider: provider.name,
              runtime_identity: ri.sentinel || ri.buildNonce || 'NONE',
              evidence_id: eid,
              evidence_path: 'events.jsonl'
            });
            stepRecord.status = status;
            stepRecord.expected = loggedExpected;
            stepRecord.actual = loggedActual;
            if (!pass) caseResult.status = 'FAIL';
          } else if (step.op === 'toastAssert') {
            const toast = await session.toastInfo();
            const title = toast?.title ?? null;
            const pass = step.expected !== undefined
              ? title === step.expected
              : typeof title === 'string' && title.includes(step.includes);
            const status = pass ? 'PASS' : 'FAIL';
            const expectedDesc = step.expected !== undefined ? step.expected : `includes:${step.includes}`;
            const eid = recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'assertion',
              op: 'toastAssert',
              expected: expectedDesc,
              actual: toast,
              pass
            });
            caseResult.assertions.push({
              step: stepIdx,
              op: 'toastAssert',
              evidenceId: eid,
              expected: expectedDesc,
              actual: title,
              status,
              pass,
              evidenceLevel: provider.evidenceLevel
            });
            assertionRows.push({
              run_id: runId,
              ac_id: tc.ac,
              case_id: tc.id,
              assertion_id: `${tc.id}#${stepIdx}`,
              expected: expectedDesc,
              actual: String(title),
              status,
              provider: provider.name,
              runtime_identity: ri.sentinel || ri.buildNonce || 'NONE',
              evidence_id: eid,
              evidence_path: 'events.jsonl'
            });
            stepRecord.status = status;
            stepRecord.expected = expectedDesc;
            stepRecord.actual = title;
            if (!pass) caseResult.status = 'FAIL';
          } else if (step.op === 'modalAssert') {
            const logs = await session.modalLogs();
            const matching = step.includes
              ? logs.filter((m) => `${m.title || ''} ${m.content || ''}`.includes(step.includes))
              : logs;
            const minCount = step.minCount ?? 1;
            const pass = matching.length >= minCount;
            const status = pass ? 'PASS' : 'FAIL';
            const expectedDesc = step.includes ? `>=${minCount} modal(${step.includes})` : `>=${minCount} modal`;
            const eid = recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'assertion',
              op: 'modalAssert',
              expected: expectedDesc,
              actualCount: matching.length,
              logs: matching,
              pass
            });
            caseResult.assertions.push({
              step: stepIdx,
              op: 'modalAssert',
              evidenceId: eid,
              expected: expectedDesc,
              actual: matching.length,
              status,
              pass,
              evidenceLevel: provider.evidenceLevel
            });
            assertionRows.push({
              run_id: runId,
              ac_id: tc.ac,
              case_id: tc.id,
              assertion_id: `${tc.id}#${stepIdx}`,
              expected: expectedDesc,
              actual: String(matching.length),
              status,
              provider: provider.name,
              runtime_identity: ri.sentinel || ri.buildNonce || 'NONE',
              evidence_id: eid,
              evidence_path: 'events.jsonl'
            });
            stepRecord.status = status;
            stepRecord.expected = expectedDesc;
            stepRecord.actual = matching.length;
            if (!pass) caseResult.status = 'FAIL';
          } else if (step.op === 'navTitleAssert') {
            const actualTitle = await session.navTitle();
            const pass = actualTitle === step.expected;
            const status = pass ? 'PASS' : 'FAIL';
            const eid = recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'assertion',
              op: 'navTitleAssert',
              expected: step.expected,
              actual: actualTitle,
              pass
            });
            caseResult.assertions.push({
              step: stepIdx,
              op: 'navTitleAssert',
              evidenceId: eid,
              expected: step.expected,
              actual: actualTitle,
              status,
              pass,
              evidenceLevel: provider.evidenceLevel
            });
            assertionRows.push({
              run_id: runId,
              ac_id: tc.ac,
              case_id: tc.id,
              assertion_id: `${tc.id}#${stepIdx}`,
              expected: step.expected,
              actual: String(actualTitle),
              status,
              provider: provider.name,
              runtime_identity: ri.sentinel || ri.buildNonce || 'NONE',
              evidence_id: eid,
              evidence_path: 'events.jsonl'
            });
            stepRecord.status = status;
            stepRecord.expected = step.expected;
            stepRecord.actual = actualTitle;
            if (!pass) caseResult.status = 'FAIL';
          } else if (step.op === 'runtimeIdentityAssert') {
            const liveRi = await session.runtimeIdentity(step.seed ?? 7);
            const nonceOk = step.expectedNonce ? liveRi.buildNonce === step.expectedNonce : Boolean(liveRi.buildNonce);
            const sentinelOk = step.expectedSentinel ? liveRi.sentinel === step.expectedSentinel : Boolean(liveRi.sentinel);
            const pass = nonceOk && sentinelOk;
            const status = pass ? 'PASS' : 'FAIL';
            const eid = recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'assertion',
              op: 'runtimeIdentityAssert',
              expectedNonce: step.expectedNonce ?? null,
              expectedSentinel: step.expectedSentinel ?? null,
              actual: liveRi,
              pass
            });
            caseResult.assertions.push({
              step: stepIdx,
              op: 'runtimeIdentityAssert',
              evidenceId: eid,
              expected: step.expectedSentinel || step.expectedNonce || 'NON_EMPTY',
              actual: liveRi.sentinel || liveRi.buildNonce,
              status,
              pass,
              evidenceLevel: provider.evidenceLevel
            });
            assertionRows.push({
              run_id: runId,
              ac_id: tc.ac,
              case_id: tc.id,
              assertion_id: `${tc.id}#${stepIdx}`,
              expected: step.expectedSentinel || step.expectedNonce || 'NON_EMPTY',
              actual: liveRi.sentinel || liveRi.buildNonce || 'NONE',
              status,
              provider: provider.name,
              runtime_identity: liveRi.sentinel || liveRi.buildNonce || 'NONE',
              evidence_id: eid,
              evidence_path: 'events.jsonl'
            });
            stepRecord.status = status;
            stepRecord.expected = step.expectedSentinel || step.expectedNonce || 'NON_EMPTY';
            stepRecord.actual = liveRi.sentinel || liveRi.buildNonce;
            if (!pass) caseResult.status = 'FAIL';
          } else if (step.op === 'visualDiff') {
            const t0 = performance.now();
            const curName = `visualdiff-cur-${tc.id}-iter${iteration}${attempt > 0 ? `-a${attempt}` : ''}-step${stepIdx}.png`;
            const curRel = path.join('screenshots', curName);
            const curAbs = path.join(dir, curRel);
            await session.screenshot(curAbs);
            const curHash = sha256(await fs.readFile(curAbs));
            evidenceIndex.push({ evidenceId: `${tc.id}-${stepIdx}-cur`, type: 'screenshot', path: curRel, sha256: curHash });
            createdExplicitFiles.push(curRel);

            const baselineAbs = path.resolve(step.baseline);
            let baselineExists = true;
            try {
              await fs.access(baselineAbs);
            } catch {
              baselineExists = false;
            }

            const snapMode = normalizeUpdateSnapshotsMode({ updateSnapshots, updateBaselines });
            let diffResult;
            let diffRel = null;
            let baseCopyRel = null;

            if (
              shouldWriteBaselineBeforeCompare({
                mode: snapMode,
                baselineExists,
                createBaselineIfMissing: Boolean(step.createBaselineIfMissing),
                updateBaseline: Boolean(step.updateBaseline)
              })
            ) {
              await fs.mkdir(path.dirname(baselineAbs), { recursive: true });
              await fs.copyFile(curAbs, baselineAbs);
              diffResult = {
                pass: true,
                ...(baselineExists ? { baselineUpdated: true } : { baselineCreated: true }),
                diffRatio: 0,
                diffPixels: 0,
                maxDiffRatio: step.maxDiffRatio ?? 0.01
              };
            } else if (!baselineExists) {
              diffResult = {
                pass: false,
                error: `baseline not found: ${baselineAbs} (run with --update-snapshots missing or approve via "mp-headless snapshots approve")`,
                diffRatio: 1
              };
            } else {
              const baseCopyName = `visualdiff-base-${tc.id}-iter${iteration}${attempt > 0 ? `-a${attempt}` : ''}-step${stepIdx}.png`;
              baseCopyRel = path.join('screenshots', baseCopyName);
              const baseCopyAbs = path.join(dir, baseCopyRel);
              await fs.copyFile(baselineAbs, baseCopyAbs);
              const baseHash = sha256(await fs.readFile(baseCopyAbs));
              evidenceIndex.push({ evidenceId: `${tc.id}-${stepIdx}-base`, type: 'screenshot', path: baseCopyRel, sha256: baseHash });
              createdExplicitFiles.push(baseCopyRel);

              const diffName = `visualdiff-diff-${tc.id}-iter${iteration}${attempt > 0 ? `-a${attempt}` : ''}-step${stepIdx}.png`;
              diffRel = path.join('screenshots', diffName);
              const diffAbs = path.join(dir, diffRel);
              diffResult = await session.compareScreenshots(baselineAbs, curAbs, diffAbs, {
                channelTolerance: step.channelTolerance ?? 24,
                maxDiffRatio: step.maxDiffRatio ?? 0.01,
                mask: Array.isArray(step.mask) ? step.mask : []
              });
              const diffHash = sha256(await fs.readFile(diffAbs));
              evidenceIndex.push({ evidenceId: `${tc.id}-${stepIdx}-diff`, type: 'screenshot', path: diffRel, sha256: diffHash });
              createdExplicitFiles.push(diffRel);
              if (shouldWriteBaselineAfterCompare({ mode: snapMode, diffPassed: diffResult.pass })) {
                await fs.copyFile(curAbs, baselineAbs);
                diffResult = { ...diffResult, pass: true, baselineUpdated: true };
              }
            }

            addScreenshotMs(performance.now() - t0);
            const status = diffResult.pass ? 'PASS' : 'FAIL';
            const eid = recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'assertion',
              op: 'visualDiff',
              baseline: step.baseline,
              currentPath: curRel,
              diffPath: diffRel,
              metrics: diffResult,
              pass: diffResult.pass
            });
            caseResult.assertions.push({
              step: stepIdx,
              op: 'visualDiff',
              evidenceId: eid,
              expected: `diffRatio <= ${step.maxDiffRatio ?? 0.01}`,
              actual: diffResult,
              status,
              pass: diffResult.pass,
              evidenceLevel: 'BROWSER_VISUAL'
            });
            assertionRows.push({
              run_id: runId,
              ac_id: tc.ac,
              case_id: tc.id,
              assertion_id: `${tc.id}#${stepIdx}`,
              expected: `visualDiff(${step.baseline}) <= ${step.maxDiffRatio ?? 0.01}`,
              actual: JSON.stringify(diffResult),
              status,
              provider: provider.name,
              runtime_identity: ri.sentinel || ri.buildNonce || 'NONE',
              evidence_id: eid,
              evidence_path: 'events.jsonl'
            });
            stepRecord.status = status;
            stepRecord.expected = `diffRatio <= ${step.maxDiffRatio ?? 0.01}`;
            stepRecord.actual = diffResult;
            stepRecord.visualDiff = {
              baselinePath: baseCopyRel,
              baselineTargetPath: baselineAbs,
              currentPath: curRel,
              diffPath: diffRel,
              metrics: diffResult
            };
            if (!diffResult.pass) caseResult.status = 'FAIL';
          } else if (step.op === 'layoutAssert') {
            const res = await session.layoutCheck(step);
            const status = res.pass ? 'PASS' : 'FAIL';
            const eid = recordEvent({
              caseId: tc.id,
              iteration,
              step: stepIdx,
              kind: 'assertion',
              op: 'layoutAssert',
              check: step.check,
              selector: step.selector ?? null,
              metrics: res.metrics,
              pass: res.pass
            });
            caseResult.assertions.push({
              step: stepIdx,
              op: 'layoutAssert',
              evidenceId: eid,
              expected: step.check,
              actual: res.metrics,
              status,
              pass: res.pass,
              evidenceLevel: 'BROWSER_VISUAL'
            });
            assertionRows.push({
              run_id: runId,
              ac_id: tc.ac,
              case_id: tc.id,
              assertion_id: `${tc.id}#${stepIdx}`,
              expected: `${step.check}${step.selector ? `(${step.selector})` : ''}`,
              actual: JSON.stringify(res.metrics),
              status,
              provider: provider.name,
              runtime_identity: ri.sentinel || ri.buildNonce || 'NONE',
              evidence_id: eid,
              evidence_path: 'events.jsonl'
            });
            stepRecord.status = status;
            stepRecord.expected = step.check;
            stepRecord.actual = res.metrics;
            if (!res.pass) {
              caseResult.status = 'FAIL';
              stepRecord.screenshot = await captureTraceScreenshot(session, tc, iteration, stepIdx, 'layout-fail');
            }
          } else if (step.op === 'uxAudit') {
            if (typeof session.runUxAudit !== 'function') {
              const eid = recordEvent({
                caseId: tc.id,
                iteration,
                step: stepIdx,
                kind: 'unsupported',
                op: 'uxAudit',
                provider: provider.name
              });
              caseResult.assertions.push({
                step: stepIdx,
                op: 'uxAudit',
                evidenceId: eid,
                expected: true,
                actual: 'UNSUPPORTED',
                status: 'UNSUPPORTED',
                pass: false,
                evidenceLevel: provider.evidenceLevel
              });
              stepRecord.status = 'UNSUPPORTED';
              caseResult.status = 'UNSUPPORTED';
            } else {
              const audit = await session.runUxAudit({ ...step, interactionMetrics });
              caseResult.uxAudit = audit;
              const status = audit.pass ? 'PASS' : 'FAIL';
              const eid = recordEvent({
                caseId: tc.id,
                iteration,
                step: stepIdx,
                kind: 'assertion',
                op: 'uxAudit',
                score: audit.score,
                errorCount: audit.errorCount,
                warningCount: audit.warningCount,
                pass: audit.pass
              });
              caseResult.assertions.push({
                step: stepIdx,
                op: 'uxAudit',
                evidenceId: eid,
                expected: `score>=${audit.thresholds.minScore}, errors<=${audit.thresholds.maxErrors}`,
                actual: `score=${audit.score}, errors=${audit.errorCount}, warnings=${audit.warningCount}`,
                status,
                pass: audit.pass,
                evidenceLevel: 'BROWSER_VISUAL'
              });
              assertionRows.push({
                run_id: runId,
                ac_id: tc.ac,
                case_id: tc.id,
                assertion_id: `${tc.id}#${stepIdx}`,
                expected: `uxAudit(score>=${audit.thresholds.minScore})`,
                actual: `score=${audit.score},errors=${audit.errorCount}`,
                status,
                provider: provider.name,
                runtime_identity: ri.sentinel || ri.buildNonce || 'NONE',
                evidence_id: eid,
                evidence_path: 'events.jsonl'
              });
              stepRecord.status = status;
              stepRecord.expected = `score>=${audit.thresholds.minScore}, errors<=${audit.thresholds.maxErrors}`;
              stepRecord.actual = { score: audit.score, grade: audit.grade, errorCount: audit.errorCount, warningCount: audit.warningCount };
              stepRecord.detail = audit;
              if (caps.screenshot) {
                stepRecord.screenshot = await captureTraceScreenshot(session, tc, iteration, stepIdx, 'ux-audit');
              }
              if (!audit.pass) caseResult.status = 'FAIL';
            }
          }

}
