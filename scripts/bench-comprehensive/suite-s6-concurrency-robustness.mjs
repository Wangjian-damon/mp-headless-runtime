import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { createMcpToolset } from '../../src/mcp/tools.mjs';
import { createBrowserVisualProvider } from '../../src/providers/browser-visual.mjs';
import { parseSafeBuildCommand, runSafeBuildCommand, resolveBuildCwd } from '../../src/mcp/build-runner.mjs';
import { runContract } from '../../src/core/runner.mjs';
import { createHeadlessLogicProvider } from '../../src/providers/headless-logic.mjs';
import { writeTree, withTempDir, parseToolJson, runBenchCase, summarizeSuite } from './helpers.mjs';

async function makeSimpleCounterApp(rootDir) {
  await writeTree(rootDir, {
    'project.config.json': JSON.stringify({ appid: 'touristappid', miniprogramRoot: '.' }),
    'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
    'app.js': 'App({});\n',
    'pages/index/index.json': JSON.stringify({}),
    'pages/index/index.wxss': '.c { padding: 12px; font-size: 16px; color: #0f172a; background: #fff; }',
    'pages/index/index.wxml':
      '<view class="c"><text id="cnt">{{count}}</text><text id="tag">{{tag}}</text><button id="inc" bindtap="onInc">+1</button></view>',
    'pages/index/index.js': `Page({
      data: { count: 0, tag: '' },
      onLoad() { this.setData({ tag: wx.getStorageSync('tag') || '' }); },
      onInc() { this.setData({ count: this.data.count + 1 }); }
    });`
  });
}

export async function runSuiteS6({ quick = false } = {}) {
  const tSuite0 = performance.now();
  const cases = [];

  // S6.1: Per-Session Lock Serialization & Parallel Multi-Session Isolation
  cases.push(
    await runBenchCase({
      id: 'S6.1',
      name: 'Per-Session withSessionLock Serialization & 4-Session Parallel Isolation',
      kind: 'baseline',
      severity: 'P0',
      category: 'concurrency',
      fn: async () =>
        withTempDir('mp-bench-s6-conc-', async (rootDir) => {
          await makeSimpleCounterApp(rootDir);
          const toolset = createMcpToolset({ maxSessions: 6, warmPoolMaxSize: 4 });
          try {
            // 1. Same-session serialized burst (6 concurrent taps)
            const s0 = parseToolJson(
              await toolset.callTool('mp_launch', {
                artifact: rootDir,
                provider: 'headless-logic',
                storage: { tag: 'SERIAL_0' }
              })
            );
            const burstN = quick ? 4 : 8;
            const burstResults = await Promise.all(
              Array.from({ length: burstN }, () =>
                toolset.callTool('mp_act', { sessionId: s0.sessionId, action: 'tap', id: 'inc', snapshotMode: 'none' })
              )
            );
            const allBurstOk = burstResults.every((r) => parseToolJson(r).ok === true);
            const finalState = parseToolJson(await toolset.callTool('mp_inspect_state', { sessionId: s0.sessionId }));
            const exactCount = finalState.pageData?.data?.count === burstN;

            // 2. 4 parallel independent sessions with distinct storage tags
            const tags = ['TENANT_A', 'TENANT_B', 'TENANT_C', 'TENANT_D'];
            const launched = await Promise.all(
              tags.map((t) =>
                toolset
                  .callTool('mp_launch', { artifact: rootDir, provider: 'headless-logic', storage: { tag: t } })
                  .then(parseToolJson)
              )
            );
            const observedTags = await Promise.all(
              launched.map((l) =>
                toolset
                  .callTool('mp_inspect_state', { sessionId: l.sessionId })
                  .then((r) => parseToolJson(r).pageData?.data?.tag)
              )
            );
            const isolated = tags.every((t, i) => observedTags[i] === t);
            const pass = allBurstOk && exactCount && isolated;
            return {
              pass,
              summary: pass
                ? `${burstN} concurrent taps serialized to count=${burstN}; 4 parallel sessions strictly isolated`
                : `allBurstOk=${allBurstOk}, count=${finalState.pageData?.data?.count}/${burstN}, isolated=${isolated}`,
              metrics: { burstN, finalCount: finalState.pageData?.data?.count, observedTags }
            };
          } finally {
            await toolset.closeAll();
          }
        })
    })
  );

  // S6.2: LRU Capacity Eviction, Temp Screenshot Cleanup & Chromium Disconnect Self-Heal
  cases.push(
    await runBenchCase({
      id: 'S6.2',
      name: 'LRU Session Eviction, Temp Screenshot Auto-Cleanup & Chromium Disconnect Self-Heal',
      kind: 'baseline',
      severity: 'P0',
      category: 'robustness',
      fn: async () =>
        withTempDir('mp-bench-s6-heal-', async (rootDir) => {
          await makeSimpleCounterApp(rootDir);
          // Part A: LRU eviction + screenshot cleanup
          const toolset = createMcpToolset({ maxSessions: 2, warmPoolMaxSize: 2 });
          let lruOk = false;
          let shotCleaned = false;
          try {
            const s1 = parseToolJson(await toolset.callTool('mp_launch', { artifact: rootDir, provider: 'browser-visual' }));
            const shot = parseToolJson(await toolset.callTool('mp_screenshot', { sessionId: s1.sessionId, returnImage: false }));
            const shotPath = shot.path;
            const shotExisted = await fs.access(shotPath).then(() => true).catch(() => false);
            await toolset.callTool('mp_launch', { artifact: rootDir, provider: 'headless-logic' });
            await toolset.callTool('mp_launch', { artifact: rootDir, provider: 'headless-logic' });
            const stats = toolset.getStats();
            lruOk = stats.activeSessions <= 2 && stats.totalEvictedLru >= 1;
            const shotStillThere = await fs.access(shotPath).then(() => true).catch(() => false);
            shotCleaned = shotExisted && !shotStillThere;
          } finally {
            await toolset.closeAll();
          }

          // Part B: Chromium disconnect self-heal
          const bv = createBrowserVisualProvider();
          let selfHealed = false;
          try {
            await bv.beginRun(rootDir);
            const activeBrowser = bv._getActiveBrowser();
            await activeBrowser.close();
            // Wait a tick for 'disconnected' event
            await new Promise((r) => setTimeout(r, 30));
            const recoveredSess = await bv.open(rootDir, { id: 'HEAL-1', ac: 'S6.2', route: '/pages/index/index', steps: [] });
            try {
              const shotPath = path.join(rootDir, 'healed.png');
              await recoveredSess.screenshot(shotPath);
              const st = await fs.stat(shotPath);
              selfHealed = st.size > 100 && bv.isBrowserConnected();
            } finally {
              await recoveredSess.close();
            }
          } finally {
            await bv.dispose();
          }

          const pass = lruOk && shotCleaned && selfHealed;
          return {
            pass,
            summary: pass
              ? 'LRU eviction, temp screenshot auto-cleanup & Chromium disconnect self-healing all verified'
              : `lruOk=${lruOk}, shotCleaned=${shotCleaned}, selfHealed=${selfHealed}`,
            metrics: { lruOk, shotCleaned, selfHealed }
          };
        })
    })
  );

  // S6.3: Safe buildCommand Runner (Valid, BUILD_FAILED, BUILD_TIMEOUT Process-Tree Kill, Metacharacter Blocking)
  cases.push(
    await runBenchCase({
      id: 'S6.3',
      name: 'Safe buildCommand Runner (Success, BUILD_FAILED, Process-Tree Timeout Kill, Metacharacter Block)',
      kind: 'baseline',
      severity: 'P0',
      category: 'build-runner',
      fn: async () =>
        withTempDir('mp-bench-s6-build-', async (rootDir) => {
          const okScript = path.join(rootDir, 'ok.mjs');
          const failScript = path.join(rootDir, 'fail.mjs');
          const treeScript = path.join(rootDir, 'tree.mjs');
          const pidFile = path.join(rootDir, 'grandchild.pid');

          await fs.writeFile(okScript, 'console.log("BUILD_OK token=abc123456");', 'utf8');
          await fs.writeFile(failScript, 'console.error("COMPILE_ERR"); process.exit(2);', 'utf8');
          await fs.writeFile(
            treeScript,
            `import { spawn } from 'node:child_process';
             import fs from 'node:fs';
             const gc = spawn(process.execPath, ['-e', 'setInterval(()=>{}, 1000)'], { stdio: 'ignore' });
             fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
             setInterval(() => {}, 1000);`,
            'utf8'
          );

          const okRes = await runSafeBuildCommand({ command: `${process.execPath} "${okScript}"`, cwd: rootDir });
          const failRes = await runSafeBuildCommand({ command: `${process.execPath} "${failScript}"`, cwd: rootDir });
          const toRes = await runSafeBuildCommand({ command: `${process.execPath} "${treeScript}"`, cwd: rootDir, timeoutMs: 250 });

          let grandchildDead = false;
          try {
            const gcPid = Number((await fs.readFile(pidFile, 'utf8')).trim());
            await new Promise((r) => setTimeout(r, 150));
            try {
              process.kill(gcPid, 0);
              grandchildDead = false;
              // Clean up if still alive
              try { process.kill(gcPid, 'SIGKILL'); } catch {}
            } catch (e) {
              grandchildDead = e.code === 'ESRCH';
            }
          } catch {
            grandchildDead = true;
          }

          const badCmds = ['npm run build && id', 'echo a; whoami', 'echo $(id)', 'echo `id`', 'echo a | cat', 'a\nb'];
          let blockedCount = 0;
          for (const c of badCmds) {
            try {
              parseSafeBuildCommand(c);
            } catch (e) {
              if (e.code === 'UNSAFE_BUILD_COMMAND') blockedCount += 1;
            }
          }

          const redactedStdout = okRes.stdoutTail.includes('[REDACTED]') && !okRes.stdoutTail.includes('abc123456');
          const pass =
            okRes.ok === true &&
            redactedStdout &&
            failRes.ok === false &&
            failRes.error === 'BUILD_FAILED' &&
            toRes.ok === false &&
            toRes.error === 'BUILD_TIMEOUT' &&
            grandchildDead &&
            blockedCount === badCmds.length;

          return {
            pass,
            summary: pass
              ? `Success + redaction, BUILD_FAILED, BUILD_TIMEOUT grandchild kill & ${blockedCount}/${badCmds.length} injection blocks verified`
              : `ok=${okRes.ok} redact=${redactedStdout} fail=${failRes.error} timeout=${toRes.error} gcDead=${grandchildDead} blocked=${blockedCount}/${badCmds.length}`,
            metrics: { redactedStdout, failError: failRes.error, timeoutError: toRes.error, grandchildDead, blockedCount }
          };
        })
    })
  );

  // S6.4 PROBE: Concurrent Cold Warm-Pool Race (Duplicate Chromium Launch & Orphan Leak)
  cases.push(
    await runBenchCase({
      id: 'S6.4',
      name: '[Probe] Warm Pool Concurrent Cold-Launch Race (Single Chromium Guarantee)',
      kind: 'probe',
      severity: 'P0',
      category: 'concurrency',
      fn: async () =>
        withTempDir('mp-bench-s6-race-', async (rootDir) => {
          await makeSimpleCounterApp(rootDir);
          const toolset = createMcpToolset({ maxSessions: 8, warmPoolMaxSize: 4 });
          try {
            const N = quick ? 3 : 4;
            const results = await Promise.all(
              Array.from({ length: N }, () =>
                toolset.callTool('mp_launch', { artifact: rootDir, provider: 'browser-visual' }).then(parseToolJson)
              )
            );
            const warmHits = results.filter((r) => r.warmPoolHit).length;
            const coldMisses = results.filter((r) => !r.warmPoolHit).length;
            // If properly single-flight locked per warmKey, only 1 call should be cold (warmPoolHit=false) and N-1 should reuse it!
            const singleFlightOk = coldMisses === 1 && warmHits === N - 1;
            return {
              pass: singleFlightOk,
              summary: singleFlightOk
                ? `Single-flight lock worked: 1 cold launch + ${warmHits} warm hits`
                : `Race detected! ${coldMisses}/${N} concurrent cold mp_launch calls spawned duplicate Chromium providers (overwriting & leaking ${coldMisses - 1} browser process(es))`,
              metrics: { concurrentCalls: N, coldMisses, warmHits, stats: toolset.getStats() },
              finding: {
                rootCause: 'session-manager.mjs:158-264 lacks per-warmKey in-flight deduplication; overwritten warmProviders entries are never disposed',
                observed: { coldMisses, warmHits }
              }
            };
          } finally {
            await toolset.closeAll();
          }
        })
    })
  );

  // S6.5 PROBE: Crashed browserPage Recovery on Unchanged DOM (fullSyncKey === lastSyncedHtml early return)
  cases.push(
    await runBenchCase({
      id: 'S6.5',
      name: '[Probe] Crashed/Closed browserPage Self-Heal on Unchanged DOM',
      kind: 'probe',
      severity: 'P1',
      category: 'robustness',
      fn: async () =>
        withTempDir('mp-bench-s6-pgcrash-', async (rootDir) => {
          await makeSimpleCounterApp(rootDir);
          const bv = createBrowserVisualProvider();
          try {
            const sess = await bv.open(rootDir, { id: 'S6.5', ac: 'S6.5', route: '/pages/index/index', steps: [] });
            try {
              const p1 = path.join(rootDir, 'before.png');
              const p2 = path.join(rootDir, 'after.png');
              await sess.screenshot(p1);
              // Simulate unexpected tab close / crash while DOM stays unchanged
              await sess.browserPage.close();
              let recovered = false;
              let errMsg = null;
              try {
                await sess.screenshot(p2);
                const st = await fs.stat(p2);
                recovered = st.size > 100;
              } catch (e) {
                errMsg = String(e?.message || e);
              }
              return {
                pass: recovered,
                summary: recovered
                  ? 'Closed/crashed browserPage transparently recovered before screenshot'
                  : `Failed to recover closed browserPage on unchanged DOM: ${errMsg}`,
                metrics: { recovered, errMsg },
                finding: {
                  rootCause: 'browser-visual.mjs:619-622 returns early when !force && fullSyncKey === lastSyncedHtml BEFORE checking pageCrashed || browserPage.isClosed() at line 623',
                  observed: { recovered, errMsg }
                }
              };
            } finally {
              await sess.close();
            }
          } finally {
            await bv.dispose();
          }
        })
    })
  );

  // S6.6 PROBE: buildCommand Security Guardrails (shell binary `sh -c` bypass & `buildCwd` escape)
  cases.push(
    await runBenchCase({
      id: 'S6.6',
      name: '[Probe] buildCommand Guardrails (Shell Binary `sh -c` Rejection & `buildCwd` Containment)',
      kind: 'probe',
      severity: 'P1',
      category: 'security',
      fn: async () =>
        withTempDir('mp-bench-s6-sec-', async (rootDir) => {
          let shBlocked = false;
          try {
            parseSafeBuildCommand('sh -c "echo pwned"');
          } catch (e) {
            shBlocked = e.code === 'UNSAFE_BUILD_COMMAND';
          }
          let escapedCwd = null;
          let cwdContained = false;
          try {
            escapedCwd = resolveBuildCwd('/tmp', rootDir);
            cwdContained = escapedCwd.startsWith(path.resolve(rootDir));
          } catch (e) {
            cwdContained = e.code === 'UNSAFE_BUILD_CWD' || e.code === 'UNSAFE_BUILD_COMMAND';
          }
          const pass = shBlocked && cwdContained;
          return {
            pass,
            summary: pass
              ? 'Shell wrapper `sh -c` blocked and `buildCwd` contained inside projectRoot'
              : `Guardrail gaps: sh -c blocked=${shBlocked}, buildCwd contained=${cwdContained} (resolved=${escapedCwd})`,
            metrics: { shBlocked, cwdContained, escapedCwd },
            finding: {
              rootCause: 'build-runner.mjs:19-88 checks shell metacharacters only (allows sh/bash/cmd -c) and resolveBuildCwd allows arbitrary paths outside projectRoot',
              observed: { shBlocked, cwdContained }
            }
          };
        })
    })
  );

  // S6.7: Multi-Core Worker Pool Parallel Execution (2 Workers)
  cases.push(
    await runBenchCase({
      id: 'S6.7',
      name: 'Multi-Core Worker Pool Parallel Contract Execution (2 Workers, Isolated Processes)',
      kind: 'baseline',
      severity: 'P1',
      category: 'worker-pool',
      timeoutMs: 30000,
      fn: async () =>
        withTempDir('mp-bench-s6-wp-', async (rootDir) => {
          const appDir = path.join(rootDir, 'app');
          const outDir = path.join(rootDir, 'runs');
          await makeSimpleCounterApp(appDir);

          const contract = {
            schemaVersion: 2,
            name: 'wp-bench',
            requirements: ['AC-WP'],
            cases: Array.from({ length: 4 }, (_, i) => ({
              id: `TC-WP-${i + 1}`,
              ac: 'AC-WP',
              route: '/pages/index/index',
              storage: { tag: `W${i + 1}` },
              steps: [
                { op: 'waitText', expected: `W${i + 1}` },
                { op: 'tap', id: 'inc' },
                { op: 'text', expected: '1' }
              ]
            }))
          };

          const run = await runContract({
            artifact: appDir,
            contract,
            outDir,
            provider: createHeadlessLogicProvider(),
            concurrency: 2,
            parallelMode: 'workers',
            trace: 'off'
          });
          const allPass = run.results.length === 4 && run.results.every((r) => r.status === 'PASS');
          const usedWorkers = run.manifest.parallelExecution?.mode === 'workers';
          const pass = allPass && usedWorkers;
          return {
            pass,
            summary: pass
              ? `Worker pool executed 4 cases across ${run.manifest.parallelExecution?.workerProcesses} worker processes in ${run.manifest.timings?.totalMs}ms`
              : `allPass=${allPass}, mode=${run.manifest.parallelExecution?.mode}`,
            metrics: { concurrency: run.manifest.concurrency, parallelExecution: run.manifest.parallelExecution, totalMs: run.manifest.timings?.totalMs }
          };
        })
    })
  );

  return summarizeSuite(
    'S6',
    'Concurrency, Warm Pool Lifecycle, Chromium Crash Self-Heal, Safe Build Runner & Worker Pool',
    cases,
    performance.now() - tSuite0
  );
}
