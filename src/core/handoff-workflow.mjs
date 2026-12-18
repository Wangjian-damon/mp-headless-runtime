import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256, stableJson, toCsv } from './evidence.mjs';
import { validateContract } from './contract.mjs';
import { buildHandoffManifest } from './handoff.mjs';
import { evaluateGate } from './gate.mjs';
import { evaluatePolicyGate } from './ci-export.mjs';
import { generateHtmlReport } from './html-report.mjs';
import { buildAiRunSummary } from './ai-summary.mjs';
import { buildPageFlowGraph } from './observability.mjs';
import { getRuntimeMetadata } from './runtime-meta.mjs';

const SEALED_FILES = [
  'contract.json',
  'manifest.json',
  'results.json',
  'events.jsonl',
  'assertions.csv',
  'evidence-index.json'
];

function normalizeRoute(route) {
  if (!route || typeof route !== 'string') return null;
  const clean = route.split('?')[0].split('#')[0].trim().replace(/^\/+/, '');
  return clean ? `/${clean}` : null;
}

function makeRouteSlug(route) {
  return String(route || 'GLOBAL')
    .replace(/^\/+/, '')
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .toUpperCase()
    .slice(0, 40);
}

function parseCsvRows(csvText) {
  const lines = csvText.trim().split(/\r?\n/).filter(Boolean);
  if (lines.length <= 1) return [];
  const parseLine = (line) => {
    const out = [];
    let cur = '';
    let inQuotes = false;
    for (let i = 0; i < line.length; i += 1) {
      const ch = line[i];
      if (inQuotes) {
        if (ch === '"' && line[i + 1] === '"') {
          cur += '"';
          i += 1;
        } else if (ch === '"') {
          inQuotes = false;
        } else {
          cur += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        out.push(cur);
        cur = '';
      } else {
        cur += ch;
      }
    }
    out.push(cur);
    return out;
  };
  const headers = parseLine(lines[0]);
  return lines.slice(1).map((line) => {
    const cols = parseLine(line);
    const row = {};
    headers.forEach((h, idx) => {
      row[h] = cols[idx] ?? '';
    });
    return row;
  });
}

async function resolveContainedReadPath(absDir, relPath, errorPrefix) {
  if (typeof relPath !== 'string' || !relPath.trim() || path.isAbsolute(relPath)) {
    throw new Error(`${errorPrefix}: ${relPath} escapes ${absDir}`);
  }
  const root = path.resolve(absDir);
  const resolved = path.resolve(root, relPath);
  if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`${errorPrefix}: ${relPath} escapes ${absDir}`);
  }
  const [realRoot, realTarget] = await Promise.all([fs.realpath(root), fs.realpath(resolved)]);
  if (realTarget === realRoot || !realTarget.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error(`${errorPrefix}: ${relPath} escapes ${absDir}`);
  }
  return realTarget;
}

function resolveContainedWritePath(absDir, relPath, errorPrefix) {
  if (typeof relPath !== 'string' || !relPath.trim() || path.isAbsolute(relPath)) {
    throw new Error(`${errorPrefix}: ${relPath} escapes ${absDir}`);
  }
  const root = path.resolve(absDir);
  const resolved = path.resolve(root, relPath);
  if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`${errorPrefix}: ${relPath} escapes ${absDir}`);
  }
  return resolved;
}

async function readVerifiedRun(runDir, label) {
  const absDir = path.resolve(runDir);
  const seal = JSON.parse(await fs.readFile(path.join(absDir, 'seal.json'), 'utf8'));
  const raw = {};
  for (const file of SEALED_FILES) {
    raw[file] = await fs.readFile(path.join(absDir, file), 'utf8');
    if (sha256(raw[file]) !== seal[file]) {
      throw new Error(`HANDOFF_SEAL_MISMATCH (${label}): ${file} in ${absDir}`);
    }
  }
  const contract = JSON.parse(raw['contract.json']);
  const manifest = JSON.parse(raw['manifest.json']);
  const results = JSON.parse(raw['results.json']);
  const events = raw['events.jsonl'].trim().split('\n').filter(Boolean).map(JSON.parse);
  const assertionRows = parseCsvRows(raw['assertions.csv']);
  const evidenceIndex = JSON.parse(raw['evidence-index.json']);

  for (const item of evidenceIndex) {
    if (item.type === 'screenshot' || item.type === 'trace') {
      const safePath = await resolveContainedReadPath(absDir, item.path, `HANDOFF_ASSET_PATH_TRAVERSAL (${label})`);
      const bytes = await fs.readFile(safePath);
      if (sha256(bytes) !== item.sha256) {
        throw new Error(`HANDOFF_ASSET_HASH_MISMATCH (${label}): ${item.path} in ${absDir}`);
      }
    }
  }
  return { absDir, contract, manifest, results, events, assertionRows, evidenceIndex };
}

function mergeRouteCoveragesFromRuns(runs) {
  const firstRc = runs.find((r) => r.manifest?.routeCoverage?.totalDeclaredRoutes > 0)?.manifest?.routeCoverage;
  if (!firstRc) return null;
  const declared = new Set([...(firstRc.coveredRoutes || []), ...(firstRc.uncoveredRoutes || [])]);
  const covered = new Set();
  const extra = new Set();
  for (const run of runs) {
    for (const rt of run.manifest?.routeCoverage?.coveredRoutes || []) covered.add(rt);
    for (const rt of run.manifest?.routeCoverage?.extraVisitedRoutes || []) extra.add(rt);
    for (const res of run.results || []) {
      const n = normalizeRoute(res?.route);
      if (n && declared.has(n)) covered.add(n);
    }
  }
  const coveredRoutes = [...declared].filter((r) => covered.has(r)).sort();
  const uncoveredRoutes = [...declared].filter((r) => !covered.has(r)).sort();
  const totalDeclaredRoutes = declared.size;
  const coveragePct = totalDeclaredRoutes > 0 ? Math.round((coveredRoutes.length / totalDeclaredRoutes) * 1000) / 10 : 0;
  return {
    totalDeclaredRoutes,
    coveredCount: coveredRoutes.length,
    uncoveredCount: uncoveredRoutes.length,
    coveragePct,
    coveredRoutes,
    uncoveredRoutes,
    extraVisitedRoutes: [...extra].sort()
  };
}

function summarizeMergedUx(results) {
  const withUx = results
    .map((r) => r.uxAudit || r.ux)
    .filter((u) => u && typeof u.score === 'number');
  if (withUx.length === 0) return { auditedCases: 0, avgScore: null, minScore: null, totalErrors: 0, totalWarnings: 0 };
  const scores = withUx.map((u) => u.score);
  const avgScore = Math.round((scores.reduce((a, b) => a + b, 0) / scores.length) * 10) / 10;
  return {
    auditedCases: withUx.length,
    avgScore,
    grade: avgScore >= 90 ? 'A' : avgScore >= 75 ? 'B' : avgScore >= 60 ? 'C' : 'D',
    minScore: Math.min(...scores),
    totalErrors: withUx.reduce((acc, u) => acc + (u.errorCount || 0), 0),
    totalWarnings: withUx.reduce((acc, u) => acc + (u.warningCount || 0), 0),
    totalSetDataCalls: withUx.reduce((acc, u) => acc + (u.telemetry?.setDataCalls || 0), 0),
    maxSetDataBytes: withUx.reduce((acc, u) => Math.max(acc, u.telemetry?.setDataMaxBytes || 0), 0),
    maxTapLatencyMs: withUx.reduce((acc, u) => Math.max(acc, u.telemetry?.maxTapLatencyMs || 0), 0),
    deadTapCount: withUx.reduce((acc, u) => acc + (u.telemetry?.deadTapCount || 0), 0)
  };
}

function reconstructRouteRiskProfile(runs, results) {
  const routeMap = new Map();
  const ensure = (rt) => {
    let entry = routeMap.get(rt);
    if (!entry) {
      entry = { skyline: false, strictSet: new Set(), bridgedSet: new Set() };
      routeMap.set(rt, entry);
    }
    return entry;
  };
  for (const run of runs) {
    for (const item of run.manifest?.handoff?.handoffRequired || []) {
      if (!item?.route) continue;
      const entry = ensure(item.route);
      if (item.category === 'skyline') {
        entry.skyline = true;
        entry.strictSet.add('renderer:skyline');
      } else if (item.category === 'bridged-visual-parity') {
        for (const r of item.reasons || []) entry.bridgedSet.add(r);
      } else if (item.severity === 'required') {
        for (const r of item.reasons || []) entry.strictSet.add(r);
      }
    }
  }
  if (routeMap.size === 0) return null;
  const routes = {};
  for (const [rt, entry] of routeMap.entries()) {
    routes[rt] = {
      skyline: entry.skyline,
      strictNativeReasons: [...entry.strictSet],
      bridgedReasons: [...entry.bridgedSet]
    };
  }
  const allVisited = new Set((results || []).map((r) => normalizeRoute(r?.route)).filter(Boolean));
  for (const rt of routeMap.keys()) allVisited.add(rt);
  return { routes, visitedRoutes: [...allVisited] };
}

function renderHandoffTicketMarkdown({
  sourceRunId,
  manifest,
  handoff,
  requiredRoutes,
  slicedCases,
  synthesizedCases,
  commands
}) {
  const verified = handoff.verifiedInHeadless || [];
  const items = handoff.handoffRequired || [];
  const lines = [
    `# Handoff Verification Ticket · \`${sourceRunId}\``,
    '',
    `- **Source Provider**: \`${manifest.provider}\` (\`${manifest.evidenceLevel}\`)`,
    `- **Artifact SHA-256**: \`${manifest.artifactBefore?.sha256 || 'N/A'}\``,
    `- **Headless Covered Routes**: **${verified.length}**`,
    `- **Required Handoff Routes**: **${requiredRoutes.length}** (\`${items.filter((h) => h.severity === 'required').length}\` items · sliced **${slicedCases.length}** case(s) incl. **${synthesizedCases.length}** synthesized)`,
    '',
    '## 1. Verified in Headless',
    ...(verified.length > 0
      ? ['| Route | Status | Cases | Screenshots |', '|---|---|---|---|', ...verified.map((v) => `| \`${v.route}\` | \`${v.status}\` | ${(v.cases || []).join(', ') || '-'} | ${v.screenshotsCount ?? 0} |`)]
      : ['_No routes recorded in headless._']),
    '',
    '## 2. Out-of-Scope Routes Requiring Official IDE / Real-Device Handoff'
  ];

  if (items.length === 0) {
    lines.push('', '_No out-of-scope routes flagged; all tested routes stayed within headless fidelity._');
  } else {
    for (const h of items) {
      lines.push(
        '',
        `### [${String(h.severity).toUpperCase()}] ${h.category} · \`${h.route || 'GLOBAL'}\` (target: \`${h.target}\`)`,
        `- **Reasons**: ${(h.reasons || []).map((r) => `\`${r}\``).join(', ')}`,
        `- **Suggested Command**: \`${h.suggestedCommand}\``,
        ...(h.manualChecklist || []).map((step) => `- [ ] ${step}`)
      );
    }
  }

  lines.push(
    '',
    '## 3. Re-Run & Merge Closure Commands',
    '```bash',
    '# 1) Execute sliced out-of-scope contract in official WeChat DevTools',
    commands.runOfficial,
    '',
    '# 2) Cryptographically merge headless + official-ide runs into a sealed HYBRID release run',
    commands.mergeBack,
    '```',
    ''
  );
  return lines.join('\n');
}

/**
 * Exports an actionable handoff package (sliced contract for official-ide, structured
 * handoff manifest, and copy-pasteable GFM checklist + merge commands) from an existing
 * sealed headless run without mutating any sealed evidence files.
 */
export async function exportHandoffPackage(runDir, { outDir = null } = {}) {
  const absRunDir = path.resolve(runDir);
  const manifest = JSON.parse(await fs.readFile(path.join(absRunDir, 'manifest.json'), 'utf8'));
  const results = JSON.parse(await fs.readFile(path.join(absRunDir, 'results.json'), 'utf8'));
  const contract = JSON.parse(await fs.readFile(path.join(absRunDir, 'contract.json'), 'utf8'));

  const handoff =
    manifest.handoff ||
    buildHandoffManifest({
      provider: manifest.provider,
      evidenceLevel: manifest.evidenceLevel,
      riskProfile: manifest.riskProfile || null,
      results,
      wxApiStubsUsed: manifest.wxApiStubsUsed || [],
      builtInStubHits: manifest.builtInStubHits || [],
      hybridSummary: manifest.hybridSummary || null
    });

  const requiredItems = (handoff.handoffRequired || []).filter((h) => h.severity === 'required');
  const requiredRoutes = [...new Set(requiredItems.map((h) => normalizeRoute(h.route)).filter(Boolean))].sort();
  const requiredRouteSet = new Set(requiredRoutes);

  const slicedCases = [];
  const coveredRoutes = new Set();
  const existingCaseIds = new Set();

  for (const tc of contract.cases || []) {
    existingCaseIds.add(tc.id);
    const rt = normalizeRoute(tc.route);
    if (rt && requiredRouteSet.has(rt)) {
      slicedCases.push(JSON.parse(JSON.stringify(tc)));
      coveredRoutes.add(rt);
    }
  }

  const synthesizedCases = [];
  for (const rt of requiredRoutes) {
    if (coveredRoutes.has(rt)) continue;
    let baseId = `TC-HANDOFF-${makeRouteSlug(rt)}`;
    let candidateId = baseId;
    let seq = 2;
    while (existingCaseIds.has(candidateId) || slicedCases.some((c) => c.id === candidateId)) {
      candidateId = `${baseId}-${seq}`;
      seq += 1;
    }
    const synth = {
      id: candidateId,
      ac: 'AC-HANDOFF',
      route: rt,
      title: `Handoff verification: ${rt}`,
      steps: [
        { op: 'wait', ms: 300 },
        { op: 'layoutAssert', check: 'noHorizontalOverflow' }
      ]
    };
    slicedCases.push(synth);
    synthesizedCases.push(synth);
  }

  const slicedReqs = [...new Set(slicedCases.map((c) => c.ac).filter(Boolean))];
  const rawHandoffContract = {
    schemaVersion: contract.schemaVersion || 2,
    name: `${contract.name || manifest.runId}-handoff`,
    requirements: slicedReqs,
    ...(contract.sharedStorage ? { sharedStorage: contract.sharedStorage } : {}),
    ...(contract.sharedMocks ? { sharedMocks: contract.sharedMocks } : {}),
    ...(Array.isArray(contract.beforeSteps) && contract.beforeSteps.length > 0 ? { beforeSteps: contract.beforeSteps } : {}),
    ...(contract.presets ? { presets: contract.presets } : {}),
    cases: slicedCases
  };
  const handoffContract = slicedCases.length > 0 ? validateContract(rawHandoffContract) : rawHandoffContract;

  const targetOutDir = outDir ? path.resolve(outDir) : path.join(absRunDir, 'handoff');
  await fs.mkdir(targetOutDir, { recursive: true });

  const manifestPath = path.join(targetOutDir, 'handoff-manifest.json');
  const contractPath = path.join(targetOutDir, 'handoff-contract.json');
  const ticketPath = path.join(targetOutDir, 'handoff-ticket.md');

  const commands = {
    runOfficial: `npx mp-headless-runtime run --artifact <ARTIFACT_PATH> --contract "${contractPath}" --provider official-ide --out runs`,
    mergeBack: `npx mp-headless-runtime handoff merge --headless "${absRunDir}" --official runs/<OFFICIAL_RUN_ID> --out runs`
  };

  const ticketMd = renderHandoffTicketMarkdown({
    sourceRunId: manifest.runId,
    manifest,
    handoff,
    requiredRoutes,
    slicedCases,
    synthesizedCases,
    commands
  });

  await Promise.all([
    fs.writeFile(
      manifestPath,
      stableJson({
        schemaVersion: 1,
        sourceRunId: manifest.runId,
        artifactBefore: manifest.artifactBefore || null,
        requiredRoutes,
        slicedCaseIds: slicedCases.map((c) => c.id),
        synthesizedCaseIds: synthesizedCases.map((c) => c.id),
        handoff,
        commands
      })
    ),
    fs.writeFile(contractPath, stableJson(handoffContract)),
    fs.writeFile(ticketPath, ticketMd, 'utf8')
  ]);

  return {
    outDir: targetOutDir,
    sourceRunId: manifest.runId,
    artifactSha256: manifest.artifactBefore?.sha256 || null,
    requiredCount: requiredItems.length,
    advisoryCount: (handoff.handoffRequired || []).filter((h) => h.severity !== 'required').length,
    requiredRoutes,
    slicedCaseCount: slicedCases.length,
    synthesizedCaseCount: synthesizedCases.length,
    files: { manifestPath, contractPath, ticketPath },
    commands,
    handoff
  };
}

/**
 * Cryptographically verifies and merges a fast headless run and a targeted official-ide
 * handoff run for the exact same compiled artifact SHA-256 into a newly sealed HYBRID run
 * eligible for RELEASE_GATE_PASS_HYBRID.
 */
export async function mergeHandoffRun({ headlessRunDir, officialRunDir, outDir = 'runs', gateOptions = {} } = {}) {
  if (!headlessRunDir || !officialRunDir) {
    throw new Error('mergeHandoffRun requires both headlessRunDir and officialRunDir');
  }

  const [headless, official] = await Promise.all([
    readVerifiedRun(headlessRunDir, 'headless'),
    readVerifiedRun(officialRunDir, 'official')
  ]);

  if (official.manifest.evidenceLevel !== 'OFFICIAL_SIMULATOR' || official.manifest.provider !== 'official-ide') {
    throw new Error(
      `HANDOFF_INVALID_OFFICIAL_RUN: expected provider=official-ide and evidenceLevel=OFFICIAL_SIMULATOR, got provider=${official.manifest.provider} evidenceLevel=${official.manifest.evidenceLevel}`
    );
  }
  if (headless.manifest.runId && official.manifest.runId && headless.manifest.runId === official.manifest.runId) {
    throw new Error(`HANDOFF_SELF_MERGE_REJECTED: runId=${headless.manifest.runId}`);
  }

  const headBefore = headless.manifest.artifactBefore?.sha256;
  const offBefore = official.manifest.artifactBefore?.sha256;
  const headAfter = headless.manifest.artifactAfter?.sha256;
  const offAfter = official.manifest.artifactAfter?.sha256;
  if (!headBefore || headBefore !== offBefore || headAfter !== offAfter || headBefore !== headAfter) {
    throw new Error(`HANDOFF_ARTIFACT_MISMATCH: headless=${headBefore} official=${offBefore}`);
  }

  const expectedRepeat = headless.manifest.repeat ?? 1;
  if (!Number.isInteger(expectedRepeat) || expectedRepeat < 1 || (official.manifest.repeat ?? 1) !== expectedRepeat) {
    throw new Error(`HANDOFF_REPEAT_MISMATCH: headless=${expectedRepeat} official=${official.manifest.repeat}`);
  }

  const officialCaseMap = new Map((official.contract.cases || []).map((c) => [c.id, c]));
  const mergedCases = [];
  const seenCaseIds = new Set();

  for (const hc of headless.contract.cases || []) {
    if (officialCaseMap.has(hc.id)) {
      mergedCases.push(JSON.parse(JSON.stringify(officialCaseMap.get(hc.id))));
    } else {
      mergedCases.push(JSON.parse(JSON.stringify(hc)));
    }
    seenCaseIds.add(hc.id);
  }
  for (const oc of official.contract.cases || []) {
    if (!seenCaseIds.has(oc.id)) {
      mergedCases.push(JSON.parse(JSON.stringify(oc)));
      seenCaseIds.add(oc.id);
    }
  }

  const mergedRequirements = [...new Set(mergedCases.map((tc) => tc.ac).filter(Boolean))];
  const mergedContract = {
    ...headless.contract,
    requirements: mergedRequirements,
    cases: mergedCases
  };

  const runId = randomUUID();
  const mergedDir = path.join(path.resolve(outDir), runId);
  await fs.mkdir(mergedDir, { recursive: true });

  const headlessResultMap = new Map(headless.results.map((r) => [`${r.caseId}#${r.iteration}`, r]));
  const officialResultMap = new Map(official.results.map((r) => [`${r.caseId}#${r.iteration}`, r]));

  const copiedRelPaths = new Set();
  const offPathRemap = new Map();
  const mergedEvidenceIndex = [];

  const copyRunAssets = async (run, isOfficial) => {
    for (const item of run.evidenceIndex || []) {
      const copyItem = { ...item };
      if (item.type === 'screenshot' || item.type === 'trace') {
        let destRel = item.path;
        if (copiedRelPaths.has(destRel)) {
          destRel = isOfficial ? path.posix.join('official', item.path) : path.posix.join('headless', item.path);
        }
        copiedRelPaths.add(destRel);
        if (destRel !== item.path) {
          offPathRemap.set(item.path, destRel);
        }
        const srcAbs = await resolveContainedReadPath(run.absDir, item.path, 'HANDOFF_ASSET_PATH_TRAVERSAL');
        const dstAbs = resolveContainedWritePath(mergedDir, destRel, 'HANDOFF_ASSET_PATH_TRAVERSAL');
        await fs.mkdir(path.dirname(dstAbs), { recursive: true });
        await fs.copyFile(srcAbs, dstAbs);
        copyItem.path = destRel;
      }
      mergedEvidenceIndex.push(copyItem);
    }
  };

  // Copy headless assets used by surviving headless cases, and official assets used by official cases
  const officialCaseSet = new Set(officialCaseMap.keys());
  const filteredHeadlessRun = {
    ...headless,
    evidenceIndex: (headless.evidenceIndex || []).filter((item) => !item.caseId || !officialCaseSet.has(item.caseId))
  };
  await copyRunAssets(filteredHeadlessRun, false);
  await copyRunAssets(official, true);

  const remapPath = (p) => (p && offPathRemap.has(p) ? offPathRemap.get(p) : p);

  const mergedResults = [];
  const mergedEvents = [];
  const seenEventIds = new Set();
  const seenCsvEvidenceIds = new Set();
  const assertionRows = [];

  const pushEvent = (ev, remapOfficial) => {
    if (!ev?.id || seenEventIds.has(ev.id)) return;
    seenEventIds.add(ev.id);
    const clone = JSON.parse(JSON.stringify(ev));
    if (remapOfficial && clone.path) clone.path = remapPath(clone.path);
    mergedEvents.push(clone);
  };

  for (let iter = 1; iter <= expectedRepeat; iter += 1) {
    for (const tc of mergedCases) {
      const key = `${tc.id}#${iter}`;
      const fromOfficial = officialResultMap.has(key);
      const rawRes = fromOfficial ? officialResultMap.get(key) : headlessResultMap.get(key);
      if (!rawRes) continue;
      const cloned = JSON.parse(JSON.stringify(rawRes));
      if (fromOfficial && !cloned.uxAudit && !cloned.ux) {
        const headlessPeer = headlessResultMap.get(key);
        if (headlessPeer?.uxAudit) {
          cloned.uxAudit = JSON.parse(JSON.stringify(headlessPeer.uxAudit));
        } else if (headlessPeer?.ux) {
          cloned.ux = JSON.parse(JSON.stringify(headlessPeer.ux));
        }
      }
      const srcManifest = fromOfficial ? official.manifest : headless.manifest;
      cloned.providerUsed = cloned.providerUsed || srcManifest.provider;
      cloned.evidenceLevel = cloned.evidenceLevel || srcManifest.evidenceLevel;
      cloned.routing = fromOfficial
        ? {
            ...(cloned.routing || {}),
            target: 'official',
            providerUsed: srcManifest.provider,
            evidenceLevel: srcManifest.evidenceLevel,
            reason: cloned.routing?.reason || 'handoff-merged-official',
            fallback: false,
            escalated: false
          }
        : {
            ...(cloned.routing || {}),
            target: 'headless',
            providerUsed: srcManifest.provider,
            evidenceLevel: srcManifest.evidenceLevel,
            reason: cloned.routing?.reason || 'handoff-headless-clean',
            fallback: false,
            escalated: false
          };
      if (fromOfficial) {
        if (cloned.tracePath) cloned.tracePath = remapPath(cloned.tracePath);
        if (Array.isArray(cloned.screenshots)) cloned.screenshots = cloned.screenshots.map(remapPath);
        for (const a of cloned.assertions || []) {
          if (a.evidencePath) a.evidencePath = remapPath(a.evidencePath);
        }
      }
      mergedResults.push(cloned);

      const srcEvents = fromOfficial ? official.events : headless.events;
      for (const ev of srcEvents) {
        if (ev.caseId === tc.id && ev.iteration === iter) {
          pushEvent(ev, fromOfficial);
        }
      }

      const srcRows = fromOfficial ? official.assertionRows : headless.assertionRows;
      const caseEvidenceIds = new Set((cloned.assertions || []).map((a) => a.evidenceId).filter(Boolean));
      for (const row of srcRows) {
        if (row.case_id !== tc.id) continue;
        if (caseEvidenceIds.size > 0 && row.evidence_id && !caseEvidenceIds.has(row.evidence_id)) {
          continue;
        }
        const dedupKey = row.evidence_id ? `${fromOfficial ? 'O' : 'H'}:${row.evidence_id}` : null;
        if (dedupKey && seenCsvEvidenceIds.has(dedupKey)) {
          continue;
        }
        if (dedupKey) seenCsvEvidenceIds.add(dedupKey);
        assertionRows.push({
          ...row,
          run_id: runId,
          evidence_path: fromOfficial ? remapPath(row.evidence_path) : row.evidence_path
        });
      }
    }
  }

  for (const ev of [...headless.events, ...official.events]) {
    if (!ev.caseId) pushEvent(ev, false);
  }

  const officialCount = mergedResults.filter((r) => r.routing?.target === 'official').length;
  const headlessCount = mergedResults.length - officialCount;
  const hybridSummary = {
    policy: headless.manifest.hybridSummary?.policy || 'smart',
    onOfficialUnavailable: 'block',
    autoEscalate: true,
    primaryProvider: headless.manifest.provider,
    officialProvider: official.manifest.provider,
    total: mergedResults.length,
    headlessCount,
    officialCount,
    escalatedCount: 0,
    fallbackCount: 0,
    blockedCount: mergedResults.filter((r) => r.status === 'BLOCKED').length,
    routeRiskSummary: headless.manifest.hybridSummary?.routeRiskSummary || null
  };

  const uniqueNonces = [
    ...new Set([
      ...(headless.manifest.runtimeIdentity?.observedNonces || []),
      ...(official.manifest.runtimeIdentity?.observedNonces || [])
    ])
  ];
  const uniqueSentinels = [
    ...new Set([
      ...(headless.manifest.runtimeIdentity?.observedSentinels || []),
      ...(official.manifest.runtimeIdentity?.observedSentinels || [])
    ])
  ];
  const allWxStubs = [
    ...new Set([...(headless.manifest.wxApiStubsUsed || []), ...(official.manifest.wxApiStubsUsed || [])])
  ];
  const allBuiltInStubs = [
    ...new Set([...(headless.manifest.builtInStubHits || []), ...(official.manifest.builtInStubHits || [])])
  ];

  const reconstructedRisk = reconstructRouteRiskProfile([headless, official], mergedResults);
  const handoff = buildHandoffManifest({
    provider: 'hybrid',
    evidenceLevel: 'HYBRID',
    riskProfile: headless.manifest.riskProfile || official.manifest.riskProfile || null,
    routeRiskProfile: reconstructedRisk,
    results: mergedResults,
    visitedRoutes: reconstructedRisk?.visitedRoutes || [],
    wxApiStubsUsed: allWxStubs,
    builtInStubHits: allBuiltInStubs,
    hybridSummary
  });

  const runtimeMeta = await getRuntimeMetadata();
  const sumCaseMs = Math.round(mergedResults.reduce((acc, r) => acc + (r.durationMs || 0), 0) * 100) / 100;
  const wallTotalMs = Math.max(
    headless.manifest.timings?.totalMs || 0,
    official.manifest.timings?.totalMs || 0
  );

  const mergedManifest = {
    schemaVersion: 2,
    runId,
    createdAt: new Date().toISOString(),
    runtime: runtimeMeta,
    provider: 'hybrid',
    evidenceLevel: 'HYBRID',
    capabilities: official.manifest.capabilities || headless.manifest.capabilities,
    mergedHandoffFrom: {
      headlessRunId: headless.manifest.runId,
      headlessProvider: headless.manifest.provider,
      officialRunId: official.manifest.runId,
      officialProvider: official.manifest.provider
    },
    concurrency: headless.manifest.concurrency || { requested: 1, effective: 1 },
    retries: headless.manifest.retries ?? 0,
    caseTimeoutMs: headless.manifest.caseTimeoutMs ?? 0,
    globalTimeoutMs: headless.manifest.globalTimeoutMs ?? 0,
    maxFailures: headless.manifest.maxFailures ?? 0,
    strictMocks: Boolean(headless.manifest.strictMocks && official.manifest.strictMocks),
    networkMode: headless.manifest.networkMode ?? 'mock',
    allowHosts: headless.manifest.allowHosts ?? [],
    wxApiStubsUsed: allWxStubs,
    builtInStubHits: allBuiltInStubs,
    riskProfile: headless.manifest.riskProfile || official.manifest.riskProfile || null,
    hybridSummary,
    handoff,
    uxSummary: summarizeMergedUx(mergedResults),
    routeCoverage: mergeRouteCoveragesFromRuns([headless, official]),
    flowGraph: buildPageFlowGraph(mergedResults),
    runtimeIdentity: {
      source: 'LIVE_APP_MODULE',
      expectedNonce: headless.manifest.runtimeIdentity?.expectedNonce ?? null,
      observedNonces: uniqueNonces,
      observedSentinels: uniqueSentinels,
      attested: uniqueNonces.length > 0 && uniqueSentinels.length > 0
    },
    artifactBefore: headless.manifest.artifactBefore,
    artifactAfter: headless.manifest.artifactAfter,
    contractSha256: sha256(stableJson(mergedContract)),
    repeat: expectedRepeat,
    timings: {
      totalMs: wallTotalMs,
      sumCaseMs,
      loadMs: (headless.manifest.timings?.loadMs || 0) + (official.manifest.timings?.loadMs || 0),
      interactionMs:
        (headless.manifest.timings?.interactionMs || 0) + (official.manifest.timings?.interactionMs || 0),
      screenshotMs:
        (headless.manifest.timings?.screenshotMs || 0) + (official.manifest.timings?.screenshotMs || 0)
    }
  };

  const assertionsCsv = toCsv(
    [
      'run_id',
      'ac_id',
      'case_id',
      'assertion_id',
      'expected',
      'actual',
      'status',
      'provider',
      'runtime_identity',
      'evidence_id',
      'evidence_path'
    ],
    assertionRows
  );

  const sealedFiles = {
    'contract.json': stableJson(mergedContract),
    'manifest.json': stableJson(mergedManifest),
    'results.json': stableJson(mergedResults),
    'events.jsonl': `${mergedEvents.map((e) => JSON.stringify(e)).join('\n')}\n`,
    'assertions.csv': assertionsCsv,
    'evidence-index.json': stableJson(mergedEvidenceIndex)
  };
  for (const [name, data] of Object.entries(sealedFiles)) {
    await fs.writeFile(path.join(mergedDir, name), data, { flag: 'wx' });
  }
  const seal = {
    ...Object.fromEntries(Object.entries(sealedFiles).map(([k, v]) => [k, sha256(v)])),
    _meta: {
      runtimeVersion: runtimeMeta.version,
      runtimeCommit: runtimeMeta.commit,
      runtimeShortCommit: runtimeMeta.shortCommit,
      sealedAt: new Date().toISOString(),
      mergedHandoff: true
    }
  };
  await fs.writeFile(path.join(mergedDir, 'seal.json'), stableJson(seal), { flag: 'wx' });

  const gate = await evaluateGate(mergedDir, gateOptions);
  const releasePolicy = await evaluatePolicyGate({ runDir: mergedDir, mode: 'release', gateOptions });
  const htmlReport = path.join(mergedDir, 'report.html');
  const aiSummaryPath = path.join(mergedDir, 'ai-summary.json');
  const html = await generateHtmlReport(mergedDir);
  const aiSummary = buildAiRunSummary({ manifest: mergedManifest, results: mergedResults, gate });
  await Promise.all([
    fs.writeFile(htmlReport, html, 'utf8'),
    fs.writeFile(aiSummaryPath, stableJson(aiSummary), 'utf8')
  ]);

  return {
    dir: mergedDir,
    runId,
    manifest: mergedManifest,
    results: mergedResults,
    gate,
    releasePolicy,
    htmlReport,
    aiSummaryPath
  };
}
