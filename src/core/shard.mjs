import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256, stableJson, toCsv } from './evidence.mjs';
import { evaluateGate } from './gate.mjs';
import { getRuntimeMetadata } from './runtime-meta.mjs';
import { buildPageFlowGraph } from './observability.mjs';

function mergeRouteCoverages(shards) {
  const firstRc = shards.find((s) => s.manifest?.routeCoverage?.totalDeclaredRoutes > 0)?.manifest?.routeCoverage;
  if (!firstRc) return null;
  const declared = new Set([...(firstRc.coveredRoutes || []), ...(firstRc.uncoveredRoutes || [])]);
  const covered = new Set();
  const extra = new Set();
  for (const s of shards) {
    for (const r of s.manifest?.routeCoverage?.coveredRoutes || []) covered.add(r);
    for (const r of s.manifest?.routeCoverage?.extraVisitedRoutes || []) extra.add(r);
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
    extraVisitedRoutes: [...extra].sort(),
    byPackage: (firstRc.byPackage || []).map((pkg) => {
      const pkgUncovered = (pkg.uncoveredRoutes || []).filter((r) => !covered.has(r));
      const pkgCovered = Math.max(0, pkg.total - pkgUncovered.length);
      return {
        package: pkg.package,
        total: pkg.total,
        covered: pkgCovered,
        coveragePct: pkg.total > 0 ? Math.round((pkgCovered / pkg.total) * 1000) / 10 : 0,
        uncoveredRoutes: pkgUncovered
      };
    })
  };
}

const SEALED_FILES = [
  'contract.json',
  'manifest.json',
  'results.json',
  'events.jsonl',
  'assertions.csv',
  'evidence-index.json'
];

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

async function resolveContainedShardReadPath(absDir, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim() || path.isAbsolute(relPath)) {
    throw new Error(`SHARD_ASSET_PATH_TRAVERSAL: ${relPath} escapes ${absDir}`);
  }
  const root = path.resolve(absDir);
  const resolved = path.resolve(root, relPath);
  if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`SHARD_ASSET_PATH_TRAVERSAL: ${relPath} escapes ${absDir}`);
  }
  const [realRoot, realTarget] = await Promise.all([fs.realpath(root), fs.realpath(resolved)]);
  if (realTarget === realRoot || !realTarget.startsWith(`${realRoot}${path.sep}`)) {
    throw new Error(`SHARD_ASSET_PATH_TRAVERSAL: ${relPath} escapes ${absDir}`);
  }
  return realTarget;
}

function resolveContainedShardWritePath(absDir, relPath) {
  if (typeof relPath !== 'string' || !relPath.trim() || path.isAbsolute(relPath)) {
    throw new Error(`SHARD_ASSET_PATH_TRAVERSAL: ${relPath} escapes ${absDir}`);
  }
  const root = path.resolve(absDir);
  const resolved = path.resolve(root, relPath);
  if (resolved === root || !resolved.startsWith(`${root}${path.sep}`)) {
    throw new Error(`SHARD_ASSET_PATH_TRAVERSAL: ${relPath} escapes ${absDir}`);
  }
  return resolved;
}

async function readVerifiedShard(shardDir) {
  const absDir = path.resolve(shardDir);
  const seal = JSON.parse(await fs.readFile(path.join(absDir, 'seal.json'), 'utf8'));
  const raw = {};
  for (const file of SEALED_FILES) {
    raw[file] = await fs.readFile(path.join(absDir, file), 'utf8');
    if (sha256(raw[file]) !== seal[file]) {
      throw new Error(`SHARD_SEAL_MISMATCH: ${file} in ${absDir}`);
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
      const safePath = await resolveContainedShardReadPath(absDir, item.path);
      const bytes = await fs.readFile(safePath);
      if (sha256(bytes) !== item.sha256) {
        throw new Error(`SHARD_ASSET_HASH_MISMATCH: ${item.path} in ${absDir}`);
      }
    }
  }

  return { absDir, contract, manifest, results, events, assertionRows, evidenceIndex };
}

/**
 * Cryptographically verifies and merges multiple `--shard K/N` run directories into a
 * single sealed run directory compatible with `gate`, `report --format html`, `junit`, and `pr-summary`.
 */
export async function mergeShardRuns({ shardDirs, outDir, gateOptions = {} }) {
  if (!Array.isArray(shardDirs) || shardDirs.length === 0) {
    throw new Error('mergeShardRuns requires at least one shard directory');
  }

  const shards = [];
  for (const dirPath of shardDirs) {
    shards.push(await readVerifiedShard(dirPath));
  }

  // Sort by shard index when present
  shards.sort((a, b) => (a.manifest.shard?.index ?? 0) - (b.manifest.shard?.index ?? 0));

  const first = shards[0];
  const expectedArtifactSha = first.manifest.artifactBefore?.sha256;
  const expectedProvider = first.manifest.provider;
  const expectedEvidenceLevel = first.manifest.evidenceLevel;
  const expectedRepeat = first.manifest.repeat;

  if (typeof expectedArtifactSha !== 'string' || !expectedArtifactSha) {
    throw new Error(`SHARD_ARTIFACT_MISMATCH: missing artifact SHA-256 in ${first.absDir}`);
  }
  if (!Number.isInteger(expectedRepeat) || expectedRepeat < 1) {
    throw new Error(`SHARD_REPEAT_MISMATCH: invalid repeat=${expectedRepeat} in ${first.absDir}`);
  }

  for (const s of shards) {
    if (s.manifest.artifactBefore?.sha256 !== expectedArtifactSha || s.manifest.artifactAfter?.sha256 !== expectedArtifactSha) {
      throw new Error(`SHARD_ARTIFACT_MISMATCH: ${s.absDir} does not match artifact SHA-256 ${expectedArtifactSha}`);
    }
    if (s.manifest.provider !== expectedProvider || s.manifest.evidenceLevel !== expectedEvidenceLevel) {
      throw new Error(`SHARD_PROVIDER_MISMATCH: ${s.absDir} (${s.manifest.provider}) != ${expectedProvider}`);
    }
    if (s.manifest.repeat !== expectedRepeat) {
      throw new Error(`SHARD_REPEAT_MISMATCH: ${s.absDir} (${s.manifest.repeat}) != ${expectedRepeat}`);
    }
  }

  // Validate shard completeness if shard metadata is present
  const shardTotal = first.manifest.shard?.total ?? null;
  if (shardTotal !== null) {
    const expectedFullContractSha = first.manifest.shard.fullContractSha256;
    const seenIndices = new Set();
    for (const s of shards) {
      if (!s.manifest.shard || s.manifest.shard.total !== shardTotal) {
        throw new Error(`SHARD_TOTAL_MISMATCH in ${s.absDir}`);
      }
      if (s.manifest.shard.fullContractSha256 !== expectedFullContractSha) {
        throw new Error(`SHARD_CONTRACT_MISMATCH in ${s.absDir}`);
      }
      if (seenIndices.has(s.manifest.shard.index)) {
        throw new Error(`DUPLICATE_SHARD_INDEX: ${s.manifest.shard.index}/${shardTotal}`);
      }
      seenIndices.add(s.manifest.shard.index);
    }
    for (let idx = 1; idx <= shardTotal; idx += 1) {
      if (!seenIndices.has(idx)) {
        throw new Error(`MISSING_SHARD: ${idx}/${shardTotal}`);
      }
    }
  }

  // Reconstruct original round-robin case order when all shards 1..N are merged
  const mergedCases = [];
  const seenCaseIds = new Set();
  if (shardTotal !== null && shards.length === shardTotal) {
    const maxLen = Math.max(...shards.map((s) => s.contract.cases.length));
    for (let row = 0; row < maxLen; row += 1) {
      for (const s of shards) {
        const tc = s.contract.cases[row];
        if (!tc) continue;
        if (seenCaseIds.has(tc.id)) {
          throw new Error(`DUPLICATE_CASE_ACROSS_SHARDS: ${tc.id}`);
        }
        seenCaseIds.add(tc.id);
        mergedCases.push(tc);
      }
    }
  } else {
    for (const s of shards) {
      for (const tc of s.contract.cases) {
        if (seenCaseIds.has(tc.id)) {
          throw new Error(`DUPLICATE_CASE_ACROSS_SHARDS: ${tc.id}`);
        }
        seenCaseIds.add(tc.id);
        mergedCases.push(tc);
      }
    }
  }

  const mergedRequirements = [...new Set(mergedCases.map((tc) => tc.ac))];
  const mergedContract = {
    ...first.contract,
    requirements: mergedRequirements,
    cases: mergedCases
  };

  const runId = randomUUID();
  const outRoot = path.resolve(outDir);
  const mergedDir = path.join(outRoot, runId);
  await fs.mkdir(mergedDir, { recursive: true });

  // Copy all screenshot & trace artifacts cleanly (verifying no path collisions)
  const copiedPaths = new Set();
  const mergedEvidenceIndex = [];
  for (const s of shards) {
    for (const item of s.evidenceIndex) {
      if (item.type === 'screenshot' || item.type === 'trace') {
        if (!copiedPaths.has(item.path)) {
          const srcAbs = await resolveContainedShardReadPath(s.absDir, item.path);
          const dstAbs = resolveContainedShardWritePath(mergedDir, item.path);
          await fs.mkdir(path.dirname(dstAbs), { recursive: true });
          await fs.copyFile(srcAbs, dstAbs);
          copiedPaths.add(item.path);
        }
      }
      mergedEvidenceIndex.push(item);
    }
  }

  // Order merged results strictly by iteration -> mergedContract.cases order
  const resultLookup = new Map();
  for (const s of shards) {
    for (const r of s.results) {
      resultLookup.set(`${r.caseId}#${r.iteration}`, r);
    }
  }
  const mergedResults = [];
  for (let iter = 1; iter <= expectedRepeat; iter += 1) {
    for (const tc of mergedCases) {
      const r = resultLookup.get(`${tc.id}#${iter}`);
      if (r) mergedResults.push(r);
    }
  }

  const mergedEvents = shards.flatMap((s) => s.events);
  const mergedAssertionRows = shards.flatMap((s) =>
    s.assertionRows.map((row) => ({ ...row, run_id: runId }))
  );

  const uniqueNonces = [...new Set(shards.flatMap((s) => s.manifest.runtimeIdentity?.observedNonces || []))];
  const uniqueSentinels = [...new Set(shards.flatMap((s) => s.manifest.runtimeIdentity?.observedSentinels || []))];
  const allWxStubs = [...new Set(shards.flatMap((s) => s.manifest.wxApiStubsUsed || []))];

  const wallTotalMs = Math.max(...shards.map((s) => s.manifest.timings?.totalMs || 0));
  const sumCaseMs = Math.round(mergedResults.reduce((acc, r) => acc + (r.durationMs || 0), 0) * 100) / 100;
  const loadMs = Math.round(shards.reduce((acc, s) => acc + (s.manifest.timings?.loadMs || 0), 0) * 100) / 100;
  const interactionMs = Math.round(shards.reduce((acc, s) => acc + (s.manifest.timings?.interactionMs || 0), 0) * 100) / 100;
  const screenshotMs = Math.round(shards.reduce((acc, s) => acc + (s.manifest.timings?.screenshotMs || 0), 0) * 100) / 100;

  const runtimeMeta = await getRuntimeMetadata();
  const mergedManifest = {
    schemaVersion: 2,
    runId,
    createdAt: new Date().toISOString(),
    runtime: runtimeMeta,
    provider: expectedProvider,
    evidenceLevel: expectedEvidenceLevel,
    capabilities: first.manifest.capabilities,
    concurrency: first.manifest.concurrency,
    retries: first.manifest.retries ?? 0,
    caseTimeoutMs: first.manifest.caseTimeoutMs ?? 0,
    globalTimeoutMs: first.manifest.globalTimeoutMs ?? 0,
    maxFailures: first.manifest.maxFailures ?? 0,
    shard: null,
    mergedFromShards: shards.map((s) => ({
      runId: s.manifest.runId,
      shard: s.manifest.shard ?? null,
      cases: s.results.length,
      totalMs: s.manifest.timings?.totalMs ?? 0
    })),
    filtered: shards.some((s) => Boolean(s.manifest.filtered)),
    filterSummary: first.manifest.filterSummary
      ? { ...first.manifest.filterSummary, selectedCases: mergedCases.length }
      : null,
    traceEnabled: shards.some((s) => Boolean(s.manifest.traceEnabled)),
    traceMode: first.manifest.traceMode ?? (first.manifest.traceEnabled ? 'on' : 'off'),
    strictMocks: shards.every((s) => Boolean(s.manifest.strictMocks)),
    networkMode: first.manifest.networkMode ?? 'mock',
    allowHosts: first.manifest.allowHosts ?? [],
    replayMocksUsed: shards.some((s) => Boolean(s.manifest.replayMocksUsed)),
    recordedMocks: null,
    wxApiStubsUsed: allWxStubs,
    riskProfile: first.manifest.riskProfile,
    routeCoverage: mergeRouteCoverages(shards),
    flowGraph: buildPageFlowGraph(mergedResults),
    runtimeIdentity: {
      source: 'LIVE_APP_MODULE',
      expectedNonce: first.manifest.runtimeIdentity?.expectedNonce ?? null,
      observedNonces: uniqueNonces,
      observedSentinels: uniqueSentinels,
      attested: uniqueNonces.length > 0 && uniqueSentinels.length > 0
    },
    artifactBefore: first.manifest.artifactBefore,
    artifactAfter: first.manifest.artifactAfter,
    contractSha256: sha256(stableJson(mergedContract)),
    repeat: expectedRepeat,
    timings: {
      totalMs: wallTotalMs,
      sumCaseMs,
      loadMs,
      interactionMs,
      screenshotMs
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
    mergedAssertionRows
  );

  const files = {
    'contract.json': stableJson(mergedContract),
    'manifest.json': stableJson(mergedManifest),
    'results.json': stableJson(mergedResults),
    'events.jsonl': `${mergedEvents.map((e) => JSON.stringify(e)).join('\n')}\n`,
    'assertions.csv': assertionsCsv,
    'evidence-index.json': stableJson(mergedEvidenceIndex)
  };

  for (const [name, data] of Object.entries(files)) {
    await fs.writeFile(path.join(mergedDir, name), data, { flag: 'wx' });
  }
  const seal = {
    ...Object.fromEntries(Object.entries(files).map(([k, v]) => [k, sha256(v)])),
    _meta: {
      runtimeVersion: runtimeMeta.version,
      runtimeCommit: runtimeMeta.commit,
      runtimeShortCommit: runtimeMeta.shortCommit,
      simulatorVersion: runtimeMeta.dependencies?.['@mpcore/simulator'] ?? null,
      testVersion: runtimeMeta.dependencies?.['@mpcore/test'] ?? null,
      sealedAt: new Date().toISOString(),
      mergedShards: shards.length
    }
  };
  await fs.writeFile(path.join(mergedDir, 'seal.json'), stableJson(seal), { flag: 'wx' });

  const gate = await evaluateGate(mergedDir, gateOptions);
  return { dir: mergedDir, runId, manifest: mergedManifest, results: mergedResults, gate };
}
