import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  isSensitiveKey,
  redactForEvidence,
  redactString,
  redactUrl,
  collectSensitiveValues
} from '../../src/core/redaction.mjs';
import { runContract } from '../../src/core/runner.mjs';
import { createHeadlessLogicProvider } from '../../src/providers/headless-logic.mjs';
import { createMcpToolset } from '../../src/mcp/tools.mjs';
import { writeTree, withTempDir, parseToolJson, runBenchCase, summarizeSuite } from './helpers.mjs';

export async function runSuiteS9() {
  const tSuite0 = performance.now();
  const cases = [];

  // S9.1: Core Redaction Calibration (TP Secrets + Zero Non-Sensitive False Positives)
  cases.push(
    await runBenchCase({
      id: 'S9.1',
      name: 'Core Redaction Calibration (Auth/WeChat/Bank PII + Zero Benign-Key False Positives)',
      kind: 'baseline',
      severity: 'P0',
      category: 'redaction',
      fn: async () => {
        const sensitiveKeys = [
          'authorization',
          'token',
          'access_token',
          'password',
          'open_id',
          'unionId',
          'custNo',
          'operNo',
          'bankCardNo',
          'phoneNumber',
          'apiKey'
        ];
        const benignKeys = ['sid', 'uid', 'genuine', 'hotel', 'detail', 'author', 'orderId', 'title', 'status'];
        const tpKeys = sensitiveKeys.filter((k) => isSensitiveKey(k)).length;
        const fpKeys = benignKeys.filter((k) => isSensitiveKey(k)).length;

        const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1c2VyMTIzIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c';
        const sample = {
          header: { Authorization: `Bearer topsecret_tok_999` },
          jwtText: `auth=${jwt}`,
          escapedJson: '\\"open_id\\":\\"wx_open_secret_88\\"',
          url: 'https://api.example.com/v1/user?token=tok_q_777&page=1',
          detail: 'keep_benign_detail',
          orderId: 'ORD-2026-001'
        };
        const secrets = collectSensitiveValues(sample);
        const out = redactForEvidence({ ...sample, copiedAnon: 'topsecret_tok_999' }, { extraSecretValues: secrets });
        const blob = JSON.stringify(out);
        const zeroSecretLeak =
          !blob.includes('topsecret_tok_999') &&
          !blob.includes('SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c') &&
          !blob.includes('wx_open_secret_88') &&
          !blob.includes('tok_q_777');
        const benignPreserved = out.detail === 'keep_benign_detail' && out.orderId === 'ORD-2026-001';

        const pass = tpKeys === sensitiveKeys.length && fpKeys === 0 && zeroSecretLeak && benignPreserved;
        return {
          pass,
          summary: `Keys TP=${tpKeys}/${sensitiveKeys.length}, FP=${fpKeys}/${benignKeys.length}, zeroLeak=${zeroSecretLeak}, benignPreserved=${benignPreserved}`,
          metrics: { tpKeys, fpKeys, zeroSecretLeak, benignPreserved }
        };
      }
    })
  );

  // S9.2: End-to-End Sealed Evidence Files & Console Ring-Buffer Redaction
  cases.push(
    await runBenchCase({
      id: 'S9.2',
      name: 'Sealed Run Evidence (results/events/csv/html/ai-summary) & Console Ring-Buffer Redaction',
      kind: 'baseline',
      severity: 'P0',
      category: 'redaction',
      fn: async () =>
        withTempDir('mp-bench-s9-e2e-', async (tmp) => {
          const appDir = path.join(tmp, 'app');
          const runsDir = path.join(tmp, 'runs');
          const SECRET_TOK = 'tok_live_e2e_secret_987654';
          await writeTree(appDir, {
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxml': '<view>{{msg}}</view>',
            'pages/index/index.js': `Page({
              data: { msg: 'INIT', token: '' },
              onLoad() {
                const t = wx.getStorageSync('token');
                this.setData({ token: t });
                wx.request({
                  url: 'https://bank.local/api/me?token=' + t,
                  header: { Authorization: 'Bearer ' + t },
                  success: (r) => this.setData({ msg: r.data.msg || 'OK' })
                });
              }
            });`
          });

          const run = await runContract({
            artifact: appDir,
            outDir: runsDir,
            provider: createHeadlessLogicProvider(),
            contract: {
              schemaVersion: 2,
              name: 's92',
              requirements: ['AC-1'],
              cases: [
                {
                  id: 'TC-1',
                  ac: 'AC-1',
                  route: '/pages/index/index',
                  storage: { token: SECRET_TOK },
                  mocks: { request: [{ urlRegex: '/api/me', response: { msg: 'DONE', secret: SECRET_TOK } }] },
                  steps: [{ op: 'waitText', expected: 'DONE' }, { op: 'text', expected: 'DONE' }]
                }
              ]
            }
          });

          const filesToCheck = ['results.json', 'events.jsonl', 'assertions.csv', 'report.html', 'ai-summary.json'];
          const leaks = [];
          for (const fname of filesToCheck) {
            const p = path.join(run.dir, fname);
            try {
              const txt = await fs.readFile(p, 'utf8');
              if (txt.includes(SECRET_TOK)) leaks.push(fname);
            } catch {
              // optional
            }
          }
          const pass = leaks.length === 0;
          return {
            pass,
            summary: pass
              ? `Zero secret leaks across ${filesToCheck.length} sealed/report evidence files`
              : `Secret leaked in: ${leaks.join(', ')}`,
            metrics: { checked: filesToCheck, leaks }
          };
        })
    })
  );

  // S9.3 PROBE: Cross-Surface Privacy Leaks (contract.json, mp_snapshot rawWxml/query/input, raw console stdout)
  cases.push(
    await runBenchCase({
      id: 'S9.3',
      name: '[Probe] Cross-Surface Secret Leaks (sealed contract.json, mp_snapshot rawWxml/query, raw stdout console.log)',
      kind: 'probe',
      severity: 'P0',
      category: 'security-privacy',
      fn: async () =>
        withTempDir('mp-bench-s9-leaks-', async (tmp) => {
          const appDir = path.join(tmp, 'app');
          const runsDir = path.join(tmp, 'runs');
          const S_CONTRACT = 'sec_contract_tok_111222';
          const S_QUERY = 'sec_query_tok_333444';
          const S_CONSOLE = 'sec_console_tok_555666';

          await writeTree(appDir, {
            'project.config.json': JSON.stringify({ appid: 'touristappid', miniprogramRoot: '.' }),
            'app.json': JSON.stringify({ pages: ['pages/index/index'] }),
            'app.js': 'App({});\n',
            'pages/index/index.json': JSON.stringify({}),
            'pages/index/index.wxml': '<view><input id="pwd" value="{{token}}" /><text>READY</text></view>',
            'pages/index/index.js': `Page({
              data: { token: '' },
              onLoad(opts) {
                const t = opts.token || wx.getStorageSync('token') || '';
                this.setData({ token: t });
                console.log('BOOT_LOG token=' + '${S_CONSOLE}');
              }
            });`
          });

          // 1. Sealed contract.json leak check
          const run = await runContract({
            artifact: appDir,
            outDir: runsDir,
            provider: createHeadlessLogicProvider(),
            contract: {
              schemaVersion: 2,
              name: 's93',
              requirements: ['AC-1'],
              cases: [
                {
                  id: 'TC-1',
                  ac: 'AC-1',
                  route: '/pages/index/index',
                  storage: { token: S_CONTRACT },
                  steps: [{ op: 'text', expected: 'READY' }]
                }
              ]
            }
          });
          const contractJsonTxt = await fs.readFile(path.join(run.dir, 'contract.json'), 'utf8');
          const contractJsonClean = !contractJsonTxt.includes(S_CONTRACT);

          // 2. MCP mp_snapshot (semantic tree + includeRawWxml) + raw console.log stdout intercept
          const origLog = console.log;
          const capturedStdout = [];
          console.log = (...args) => {
            capturedStdout.push(args.map(String).join(' '));
          };
          let snapshotTreeClean = false;
          let rawWxmlClean = false;
          let stdoutClean = false;
          const toolset = createMcpToolset();
          try {
            const launched = parseToolJson(
              await toolset.callTool('mp_launch', {
                artifact: appDir,
                provider: 'headless-logic',
                route: `/pages/index/index?token=${S_QUERY}`
              })
            );
            const snap = parseToolJson(
              await toolset.callTool('mp_snapshot', {
                sessionId: launched.sessionId,
                includeRawWxml: true
              })
            );
            snapshotTreeClean = !String(snap.snapshot || '').includes(S_QUERY) && !JSON.stringify(snap.query || {}).includes(S_QUERY);
            rawWxmlClean = !String(snap.rawWxml || '').includes(S_QUERY);
            stdoutClean = !capturedStdout.join('\n').includes(S_CONSOLE);
          } finally {
            console.log = origLog;
            await toolset.closeAll();
          }

          const pass = contractJsonClean && snapshotTreeClean && rawWxmlClean && stdoutClean;
          return {
            pass,
            summary: pass
              ? 'Zero plaintext leaks across contract.json, mp_snapshot, rawWxml & console stdout'
              : `Leaks detected: contractJsonClean=${contractJsonClean}, snapshotTreeClean=${snapshotTreeClean}, rawWxmlClean=${rawWxmlClean}, stdoutClean=${stdoutClean}`,
            metrics: { contractJsonClean, snapshotTreeClean, rawWxmlClean, stdoutClean },
            finding: {
              rootCause: 'runner.mjs:1399 writes contract.json unredacted; tools.mjs:567/573 exposes unredacted query & rawWxml in mp_snapshot; @mpcore/simulator echoes raw mini-program console.log directly to host stdout',
              observed: { contractJsonClean, snapshotTreeClean, rawWxmlClean, stdoutClean }
            }
          };
        })
    })
  );

  // S9.4 PROBE: Redaction Fuzzing (Lowercase Compound Keys, Unquoted Headers, >512-char Secrets, URL Userinfo/Fragment, Taint Structural Corruption)
  cases.push(
    await runBenchCase({
      id: 'S9.4',
      name: '[Probe] Redaction Fuzzing (Compound Keys, Unquoted Headers, Long Secrets, URL Userinfo/Fragment, Taint Corruption)',
      kind: 'probe',
      severity: 'P1',
      category: 'redaction',
      fn: async () => {
        const compoundKeys = ['appsecret', 'accesstoken', 'refreshtoken', 'sessionid', 'clientsecret', 'userphone'];
        const caughtCompound = compoundKeys.filter((k) => isSensitiveKey(k));

        const unquotedHeader = redactString('X-Api-Key: sk-secret-99887766\nCookie: sid=cookie_val_99');
        const unquotedClean = !unquotedHeader.includes('sk-secret-99887766') && !unquotedHeader.includes('cookie_val_99');

        const longSecret = 'S'.repeat(600);
        const longStr = redactString(`{"token":"${longSecret}"}`);
        const longClean = !longStr.includes(longSecret);
        // Also test truncated JSON >512 chars where JSON.parse fails and inline regex runs
        const longInlineStr = redactString(`prefix {"token":"${longSecret}"`);
        const longInlineClean = !longInlineStr.includes(longSecret);

        const urlUserFrag = redactUrl('https://alice:SuperPass99@api.example.com/v1?x=1#access_token=frag_tok_888');
        const urlClean = !urlUserFrag.includes('SuperPass99') && !urlUserFrag.includes('frag_tok_888');

        // Taint structural corruption check: if a mock/test has password: "PASS_SECRET" or "TC-001"
        const taintSet = collectSensitiveValues({ password: 'TC-001' });
        const resultObj = redactForEvidence(
          { caseId: 'TC-001', status: 'PASS', note: 'TC-001' },
          { extraSecretValues: taintSet }
        );
        const structurePreserved = resultObj.caseId === 'TC-001';

        const pass =
          caughtCompound.length === compoundKeys.length &&
          unquotedClean &&
          longClean &&
          longInlineClean &&
          urlClean &&
          structurePreserved;

        return {
          pass,
          summary: pass
            ? 'All redaction fuzz probes passed without structural corruption'
            : `Gaps: compoundKeys=${caughtCompound.length}/${compoundKeys.length}, unquotedHeaderClean=${unquotedClean}, longInlineClean=${longInlineClean}, urlUserinfoFragClean=${urlClean}, structurePreserved=${structurePreserved} (caseId=${resultObj.caseId})`,
          metrics: {
            caughtCompound,
            missedCompound: compoundKeys.filter((k) => !isSensitiveKey(k)),
            unquotedClean,
            longClean,
            longInlineClean,
            urlClean,
            structurePreserved,
            corruptedCaseId: resultObj.caseId
          },
          finding: {
            rootCause: 'redaction.mjs:144-184 misses lowercase compound keys; lines 134-138 cap inline values at 512 chars & miss unquoted headers; line 186 misses URL userinfo & hash fragment; line 503 applies taint regex to structural keys like caseId/status',
            observed: {
              missedCompoundCount: compoundKeys.length - caughtCompound.length,
              unquotedClean,
              longInlineClean,
              urlClean,
              structurePreserved
            }
          }
        };
      }
    })
  );

  return summarizeSuite(
    'S9',
    'Zero-Plaintext Redaction & Privacy Leak Audit Across All Evidence & MCP Surfaces',
    cases,
    performance.now() - tSuite0
  );
}
