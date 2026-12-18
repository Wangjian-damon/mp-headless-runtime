import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngToRgba(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    return null;
  }
  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  const idatChunks = [];

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) break;
    if (type === 'IHDR' && length >= 13) {
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      bitDepth = buf[dataStart + 8];
      colorType = buf[dataStart + 9];
      interlace = buf[dataStart + 12];
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }
    offset = dataEnd + 4;
  }

  // Pure-Node fast decoder supports standard 8-bit non-interlaced Gray/RGB/GrayA/RGBA PNGs
  if (!width || !height || bitDepth !== 8 || interlace !== 0 || idatChunks.length === 0) {
    return null;
  }
  const channelsByColorType = { 0: 1, 2: 3, 4: 2, 6: 4 };
  const bpp = channelsByColorType[colorType];
  if (!bpp) return null;

  let raw;
  try {
    raw = zlib.inflateSync(Buffer.concat(idatChunks));
  } catch {
    return null;
  }

  const stride = width * bpp;
  const expectedLen = height * (stride + 1);
  if (raw.length < expectedLen) return null;

  const recon = new Uint8Array(height * stride);
  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * (stride + 1)];
    const rowIn = y * (stride + 1) + 1;
    const rowOut = y * stride;
    for (let x = 0; x < stride; x += 1) {
      const byte = raw[rowIn + x];
      const left = x >= bpp ? recon[rowOut + x - bpp] : 0;
      const up = y > 0 ? recon[rowOut - stride + x] : 0;
      const upLeft = y > 0 && x >= bpp ? recon[rowOut - stride + x - bpp] : 0;
      let val = byte;
      if (filter === 1) val = (byte + left) & 0xff;
      else if (filter === 2) val = (byte + up) & 0xff;
      else if (filter === 3) val = (byte + ((left + up) >> 1)) & 0xff;
      else if (filter === 4) val = (byte + paethPredictor(left, up, upLeft)) & 0xff;
      recon[rowOut + x] = val;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  for (let p = 0; p < width * height; p += 1) {
    const src = p * bpp;
    const dst = p * 4;
    if (colorType === 6) {
      rgba[dst] = recon[src];
      rgba[dst + 1] = recon[src + 1];
      rgba[dst + 2] = recon[src + 2];
      rgba[dst + 3] = recon[src + 3];
    } else if (colorType === 2) {
      rgba[dst] = recon[src];
      rgba[dst + 1] = recon[src + 1];
      rgba[dst + 2] = recon[src + 2];
      rgba[dst + 3] = 255;
    } else if (colorType === 4) {
      rgba[dst] = recon[src];
      rgba[dst + 1] = recon[src];
      rgba[dst + 2] = recon[src];
      rgba[dst + 3] = recon[src + 1];
    } else {
      rgba[dst] = recon[src];
      rgba[dst + 1] = recon[src];
      rgba[dst + 2] = recon[src];
      rgba[dst + 3] = 255;
    }
  }
  return { width, height, rgba };
}

/**
 * Pure zero-dependency Node.js PNG pixel comparator (no Chromium required).
 * Falls back cleanly to SHA-256 byte equality for non-standard PNG encodings.
 */
export function comparePngBuffersNode(bufA, bufB, options = {}) {
  const channelTolerance = options.channelTolerance ?? 24;
  const maxDiffRatio = options.maxDiffRatio ?? 0.05;
  const hashA = crypto.createHash('sha256').update(bufA).digest('hex');
  const hashB = crypto.createHash('sha256').update(bufB).digest('hex');
  if (hashA === hashB) {
    const decoded = decodePngToRgba(bufA);
    const totalPixels = decoded ? decoded.width * decoded.height : 0;
    return {
      pass: true,
      identicalBytes: true,
      sizeMismatch: false,
      leftSize: decoded ? { width: decoded.width, height: decoded.height } : null,
      rightSize: decoded ? { width: decoded.width, height: decoded.height } : null,
      diffPixels: 0,
      totalPixels,
      diffRatio: 0,
      similarityPct: 100
    };
  }

  const a = decodePngToRgba(bufA);
  const b = decodePngToRgba(bufB);
  if (!a || !b) {
    return {
      pass: false,
      identicalBytes: false,
      sizeMismatch: false,
      leftSize: a ? { width: a.width, height: a.height } : null,
      rightSize: b ? { width: b.width, height: b.height } : null,
      diffPixels: null,
      totalPixels: null,
      diffRatio: null,
      similarityPct: null
    };
  }

  const w = Math.max(a.width, b.width);
  const h = Math.max(a.height, b.height);
  const sizeMismatch = a.width !== b.width || a.height !== b.height;
  const totalPixels = w * h;
  let diffPixels = 0;

  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      const inA = x < a.width && y < a.height;
      const inB = x < b.width && y < b.height;
      if (!inA || !inB) {
        diffPixels += 1;
        continue;
      }
      const ia = (y * a.width + x) * 4;
      const ib = (y * b.width + x) * 4;
      const dr = Math.abs(a.rgba[ia] - b.rgba[ib]);
      const dg = Math.abs(a.rgba[ia + 1] - b.rgba[ib + 1]);
      const db = Math.abs(a.rgba[ia + 2] - b.rgba[ib + 2]);
      const da = Math.abs(a.rgba[ia + 3] - b.rgba[ib + 3]);
      if (Math.max(dr, dg, db, da) > channelTolerance) {
        diffPixels += 1;
      }
    }
  }

  const diffRatio = totalPixels > 0 ? Math.round((diffPixels / totalPixels) * 100000) / 100000 : 0;
  const similarityPct = Math.round((1 - diffRatio) * 1000) / 10;
  return {
    pass: !sizeMismatch && diffRatio <= maxDiffRatio,
    identicalBytes: false,
    sizeMismatch,
    leftSize: { width: a.width, height: a.height },
    rightSize: { width: b.width, height: b.height },
    diffPixels,
    totalPixels,
    diffRatio,
    similarityPct
  };
}

function collectUxDataFromResults(results, manifest) {
  const scores = [];
  const rules = new Set();
  for (const r of results || []) {
    const ux = r?.uxAudit || r?.uxSummary || null;
    if (ux && typeof ux.score === 'number' && Number.isFinite(ux.score)) {
      scores.push(ux.score);
    }
    const issues = Array.isArray(ux?.issues) ? ux.issues : [];
    for (const iss of issues) {
      if (iss?.rule) rules.add(String(iss.rule));
    }
    if (ux?.byRule && typeof ux.byRule === 'object') {
      for (const rule of Object.keys(ux.byRule)) rules.add(rule);
    }
  }
  if (scores.length === 0 && typeof manifest?.uxSummary?.avgScore === 'number') {
    scores.push(manifest.uxSummary.avgScore);
  }
  if (manifest?.uxSummary?.topRules && Array.isArray(manifest.uxSummary.topRules)) {
    for (const r of manifest.uxSummary.topRules) {
      if (typeof r === 'string') rules.add(r);
      else if (r?.rule) rules.add(String(r.rule));
    }
  }
  const avgScore =
    scores.length > 0 ? Math.round((scores.reduce((acc, s) => acc + s, 0) / scores.length) * 10) / 10 : null;
  return { avgScore, rules };
}

async function resolveCaseScreenshotPath(runDir, resultRow) {
  const candidates = [];
  if (typeof resultRow?.screenshotPath === 'string') candidates.push(resultRow.screenshotPath);
  if (Array.isArray(resultRow?.screenshots)) {
    for (const s of resultRow.screenshots) {
      if (typeof s === 'string') candidates.push(s);
      else if (typeof s?.path === 'string') candidates.push(s.path);
      else if (typeof s?.file === 'string') candidates.push(s.file);
    }
  }
  for (const a of resultRow?.assertions || []) {
    if (typeof a?.actualPath === 'string') candidates.push(a.actualPath);
    if (typeof a?.screenshotPath === 'string') candidates.push(a.screenshotPath);
  }
  const caseIdSafe = String(resultRow?.caseId || '').replace(/[^a-zA-Z0-9._-]+/g, '_');
  if (caseIdSafe) {
    candidates.push(path.join('screenshots', `${caseIdSafe}.png`), `${caseIdSafe}.png`);
  }
  const runAbs = path.resolve(runDir);
  for (const raw of candidates) {
    const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(runAbs, raw);
    const rel = path.relative(runAbs, abs);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    try {
      const st = await fs.stat(abs);
      if (st.isFile() && abs.toLowerCase().endsWith('.png')) return abs;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function computeParityGrade(overallParityPct, blockedCount, comparableCount) {
  if (comparableCount === 0 && blockedCount > 0) return 'BLOCKED';
  if (overallParityPct === null) return 'N/A';
  if (overallParityPct >= 98) return 'A+';
  if (overallParityPct >= 95) return 'A';
  if (overallParityPct >= 85) return 'B';
  if (overallParityPct >= 70) return 'C';
  return 'D';
}

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Structured differential analyzer comparing two provider run directories
 * (e.g. headless-logic vs browser-visual, or browser-visual vs official-ide),
 * including a quantitative Parity Scorecard covering logic, layout, UX rule
 * overlap, and zero-dependency PNG pixel similarity.
 */
export async function computeStructuredDiff(leftDir, rightDir, options = {}) {
  const leftManifest = JSON.parse(await fs.readFile(path.join(leftDir, 'manifest.json'), 'utf8'));
  const rightManifest = JSON.parse(await fs.readFile(path.join(rightDir, 'manifest.json'), 'utf8'));
  const leftResults = JSON.parse(await fs.readFile(path.join(leftDir, 'results.json'), 'utf8'));
  const rightResults = JSON.parse(await fs.readFile(path.join(rightDir, 'results.json'), 'utf8'));

  const rightByCase = new Map(rightResults.map((r) => [`${r.caseId}#${r.iteration}`, r]));
  const comparisons = [];
  const screenshotPairs = [];
  let matchCount = 0;
  let bothFailedCount = 0;
  let blockedCount = 0;
  let logicDiffCount = 0;
  let visualDiffCount = 0;
  let capabilityDiffCount = 0;

  for (const lr of leftResults) {
    const key = `${lr.caseId}#${lr.iteration}`;
    const rr = rightByCase.get(key);
    let category = 'MATCH';
    let riskRouting = 'HEADLESS_OK';
    let note = '';

    if (!rr) {
      category = 'MISSING_RIGHT';
      riskRouting = 'INVESTIGATE';
      note = 'case missing on right provider';
    } else if (rr.status === 'BLOCKED' || lr.status === 'BLOCKED') {
      category = 'ENV_BLOCKED';
      riskRouting = 'REQUIRE_OFFICIAL_AUTH';
      blockedCount += 1;
      note = rr.errorMessage || lr.errorMessage || 'provider blocked';
    } else if (lr.status === 'UNSUPPORTED' || rr.status === 'UNSUPPORTED') {
      category = 'CAPABILITY_DIFF';
      riskRouting = 'ROUTE_TO_BROWSER_VISUAL_OR_OFFICIAL';
      capabilityDiffCount += 1;
      note = `left=${lr.status}, right=${rr.status}`;
    } else if (lr.status !== rr.status) {
      const hasVisualFail = [...(lr.assertions || []), ...(rr.assertions || [])].some(
        (a) => !a.pass && (a.op === 'layoutAssert' || a.op === 'visible' || a.op === 'hidden')
      );
      if (hasVisualFail) {
        category = 'LAYOUT_DIFF';
        riskRouting = 'ROUTE_TO_OFFICIAL_SIMULATOR';
        visualDiffCount += 1;
      } else {
        category = 'LOGIC_DIFF';
        riskRouting = 'ROUTE_TO_OFFICIAL_SIMULATOR';
        logicDiffCount += 1;
      }
      note = `left=${lr.status} (${lr.errorMessage || 'assertion'}), right=${rr.status} (${rr.errorMessage || 'assertion'})`;
    } else if (lr.status === 'ERROR' || lr.status === 'FAIL') {
      category = 'BOTH_FAILED';
      riskRouting = 'INVESTIGATE_APP_OR_TEST';
      bothFailedCount += 1;
      note = `both providers returned ${lr.status}`;
    } else {
      matchCount += 1;
    }

    let pixelCheck = null;
    if (rr && category !== 'ENV_BLOCKED' && options.compareScreenshots !== false) {
      const [leftPng, rightPng] = await Promise.all([
        resolveCaseScreenshotPath(leftDir, lr),
        resolveCaseScreenshotPath(rightDir, rr)
      ]);
      if (leftPng && rightPng) {
        const [bufL, bufR] = await Promise.all([fs.readFile(leftPng), fs.readFile(rightPng)]);
        pixelCheck = comparePngBuffersNode(bufL, bufR, {
          channelTolerance: options.channelTolerance ?? 24,
          maxDiffRatio: options.maxPixelDiffRatio ?? 0.05
        });
        screenshotPairs.push({
          caseId: lr.caseId,
          iteration: lr.iteration,
          leftFile: path.relative(leftDir, leftPng),
          rightFile: path.relative(rightDir, rightPng),
          ...pixelCheck
        });
      }
    }

    comparisons.push({
      caseId: lr.caseId,
      ac: lr.ac,
      leftStatus: lr.status,
      rightStatus: rr?.status ?? 'MISSING',
      leftMs: lr.durationMs,
      rightMs: rr?.durationMs ?? null,
      category,
      riskRouting,
      note,
      ...(pixelCheck ? { pixelSimilarityPct: pixelCheck.similarityPct, pixelPass: pixelCheck.pass } : {})
    });
  }

  const overallStatus =
    blockedCount > 0
      ? 'BLOCKED'
      : logicDiffCount > 0 || visualDiffCount > 0
      ? 'DIVERGED'
      : capabilityDiffCount > 0
      ? 'PARTIAL_CAPABILITY_DIFF'
      : bothFailedCount > 0 && matchCount === 0
      ? 'BOTH_FAILED'
      : 'MATCH';

  const comparableCount = comparisons.length - blockedCount;
  const fullyComparable = Math.max(0, comparisons.length - blockedCount - capabilityDiffCount);
  const overallParityPct =
    comparableCount > 0 ? Math.round((matchCount / comparableCount) * 1000) / 10 : null;
  const logicParityPct =
    fullyComparable > 0
      ? Math.round(((fullyComparable - logicDiffCount) / fullyComparable) * 1000) / 10
      : null;

  const pixelFailedCount = screenshotPairs.filter((p) => !p.pass).length;
  const visualComparable = Math.max(fullyComparable, screenshotPairs.length);
  const visualParityPct =
    visualComparable > 0
      ? Math.round(
          ((Math.max(0, visualComparable - Math.max(visualDiffCount, pixelFailedCount))) / visualComparable) * 1000
        ) / 10
      : null;

  // UX scorecard parity (score delta + rule Jaccard/recall)
  const leftUx = collectUxDataFromResults(leftResults, leftManifest);
  const rightUx = collectUxDataFromResults(rightResults, rightManifest);
  const sharedRules = [...leftUx.rules].filter((r) => rightUx.rules.has(r)).sort();
  const leftOnlyRules = [...leftUx.rules].filter((r) => !rightUx.rules.has(r)).sort();
  const rightOnlyRules = [...rightUx.rules].filter((r) => !leftUx.rules.has(r)).sort();
  const unionSize = new Set([...leftUx.rules, ...rightUx.rules]).size;
  const ruleJaccardPct = unionSize > 0 ? Math.round((sharedRules.length / unionSize) * 1000) / 10 : null;
  const ruleRecallPct =
    rightUx.rules.size > 0 ? Math.round((sharedRules.length / rightUx.rules.size) * 1000) / 10 : null;
  const uxScoreDelta =
    leftUx.avgScore !== null && rightUx.avgScore !== null
      ? Math.round(Math.abs(leftUx.avgScore - rightUx.avgScore) * 10) / 10
      : null;

  // Screenshot pixel parity summary
  const validSims = screenshotPairs.map((p) => p.similarityPct).filter((v) => typeof v === 'number');
  const avgPixelSimilarityPct =
    validSims.length > 0
      ? Math.round((validSims.reduce((acc, s) => acc + s, 0) / validSims.length) * 10) / 10
      : null;

  const parityScorecard = {
    grade: computeParityGrade(overallParityPct, blockedCount, comparableCount),
    overallParityPct,
    logicParityPct,
    visualParityPct,
    comparableCases: comparableCount,
    divergedCases: logicDiffCount + visualDiffCount,
    uxParity: {
      leftAvgScore: leftUx.avgScore,
      rightAvgScore: rightUx.avgScore,
      uxScoreDelta,
      sharedRules,
      leftOnlyRules,
      rightOnlyRules,
      ruleJaccardPct,
      ruleRecallPct
    },
    screenshotParity: {
      comparedCount: screenshotPairs.length,
      matchedCount: screenshotPairs.filter((p) => p.pass).length,
      sizeMismatchCount: screenshotPairs.filter((p) => p.sizeMismatch).length,
      avgPixelSimilarityPct,
      pairs: screenshotPairs
    },
    ...(options.ecosystemMatrix ? { ecosystemMatrix: options.ecosystemMatrix } : {})
  };

  return {
    status: overallStatus,
    left: {
      provider: leftManifest.provider,
      evidenceLevel: leftManifest.evidenceLevel,
      runId: leftManifest.runId,
      artifactSha256: leftManifest.artifactBefore?.sha256 ?? null,
      totalMs: leftManifest.timings.totalMs
    },
    right: {
      provider: rightManifest.provider,
      evidenceLevel: rightManifest.evidenceLevel,
      runId: rightManifest.runId,
      artifactSha256: rightManifest.artifactBefore?.sha256 ?? null,
      totalMs: rightManifest.timings.totalMs
    },
    summary: {
      total: comparisons.length,
      match: matchCount,
      bothFailed: bothFailedCount,
      blocked: blockedCount,
      logicDiff: logicDiffCount,
      visualDiff: visualDiffCount,
      capabilityDiff: capabilityDiffCount,
      speedupRatio:
        blockedCount === 0 && leftManifest.timings.totalMs > 0
          ? Math.round((rightManifest.timings.totalMs / leftManifest.timings.totalMs) * 100) / 100
          : null
    },
    parityScorecard,
    comparisons
  };
}

/**
 * Formats a `computeStructuredDiff()` report into a GitHub-Flavored Markdown
 * Official-IDE Parity Scorecard suitable for PR comments, release notes, or CI summaries.
 */
export function formatParityScorecardMarkdown(diffReport) {
  const sc = diffReport?.parityScorecard || {};
  const sum = diffReport?.summary || {};
  const fmtPct = (v) => (typeof v === 'number' ? `${v.toFixed(1)}%` : 'N/A');
  const lines = [
    `## Provider Parity Scorecard — Grade \`${sc.grade || 'N/A'}\` (\`${diffReport?.status || 'UNKNOWN'}\`)`,
    '',
    `- **Left Provider**: \`${diffReport?.left?.provider || 'unknown'}\` (${diffReport?.left?.totalMs ?? '-'} ms)`,
    `- **Right Provider**: \`${diffReport?.right?.provider || 'unknown'}\` (${diffReport?.right?.totalMs ?? '-'} ms)`,
    `- **Speedup Ratio**: ${sum.speedupRatio ? `${sum.speedupRatio}x` : 'N/A'}`,
    '',
    '| Metric | Score / Value |',
    '|---|---:|',
    `| Overall Parity | **${fmtPct(sc.overallParityPct)}** (${sum.match ?? 0}/${sc.comparableCases ?? 0}) |`,
    `| Logic Parity | ${fmtPct(sc.logicParityPct)} (logicDiff=${sum.logicDiff ?? 0}) |`,
    `| Visual Parity | ${fmtPct(sc.visualParityPct)} (visualDiff=${sum.visualDiff ?? 0}) |`,
    `| Screenshot Pixel Similarity | ${fmtPct(sc.screenshotParity?.avgPixelSimilarityPct)} (${sc.screenshotParity?.matchedCount ?? 0}/${sc.screenshotParity?.comparedCount ?? 0} pairs) |`,
    `| UX Score Delta | ${sc.uxParity?.uxScoreDelta !== null && sc.uxParity?.uxScoreDelta !== undefined ? sc.uxParity.uxScoreDelta : 'N/A'} (left=${sc.uxParity?.leftAvgScore ?? 'N/A'}, right=${sc.uxParity?.rightAvgScore ?? 'N/A'}) |`,
    `| UX Rule Recall / Jaccard | ${fmtPct(sc.uxParity?.ruleRecallPct)} / ${fmtPct(sc.uxParity?.ruleJaccardPct)} |`,
    ''
  ];

  const diverged = (diffReport?.comparisons || []).filter(
    (c) => c.category !== 'MATCH' && c.category !== 'ENV_BLOCKED'
  );
  if (diverged.length > 0) {
    lines.push('### Divergences & Capability Differences', '');
    lines.push('| Case | Category | Left | Right | Risk Routing | Note |');
    lines.push('|---|---|---|---|---|---|');
    for (const c of diverged) {
      lines.push(
        `| \`${c.caseId}\` | \`${c.category}\` | ${c.leftStatus} | ${c.rightStatus} | \`${c.riskRouting}\` | ${String(c.note || '').replace(/\|/g, '\\|')} |`
      );
    }
    lines.push('');
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Renders a self-contained, zero-network, XSS-safe HTML Parity Scorecard Dashboard
 * comparing headless execution against Official WeChat DevTools (or another provider).
 */
export function renderParityDashboardHtml(diffReport, { title = 'mp-headless-runtime Provider Parity Scorecard' } = {}) {
  const sc = diffReport?.parityScorecard || {};
  const sum = diffReport?.summary || {};
  const fmtPct = (v) => (typeof v === 'number' ? `${v.toFixed(1)}%` : 'N/A');
  const grade = String(sc.grade || 'N/A');
  const gradeColor =
    grade === 'A+' || grade === 'A'
      ? '#16a34a'
      : grade === 'B'
      ? '#d97706'
      : grade === 'BLOCKED'
      ? '#64748b'
      : '#dc2626';

  const caseRows = (diffReport?.comparisons || [])
    .map(
      (c) =>
        `<tr><td><code>${escapeHtml(c.caseId)}</code></td><td>${escapeHtml(c.ac || '')}</td>` +
        `<td>${escapeHtml(c.category)}</td><td>${escapeHtml(c.leftStatus)}</td><td>${escapeHtml(c.rightStatus)}</td>` +
        `<td>${typeof c.pixelSimilarityPct === 'number' ? `${c.pixelSimilarityPct.toFixed(1)}%` : '-'}</td>` +
        `<td><code>${escapeHtml(c.riskRouting)}</code></td><td>${escapeHtml(c.note || '')}</td></tr>`
    )
    .join('\n');

  const ecoRows = Array.isArray(sc.ecosystemMatrix)
    ? sc.ecosystemMatrix
        .map(
          (e) =>
            `<tr><td><strong>${escapeHtml(e.library)}</strong></td><td>${escapeHtml(e.framework)}</td>` +
            `<td>${e.logicOk ? 'PASS' : 'FAIL'}</td><td>${e.visualOk ? 'PASS' : 'FAIL'}</td>` +
            `<td>${typeof e.uxScore === 'number' ? e.uxScore : '-'}</td><td>${escapeHtml(e.idioms || '')}</td></tr>`
        )
        .join('\n')
    : '';

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>${escapeHtml(title)}</title>
<style>
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; margin: 0; padding: 24px; background: #0f172a; color: #e2e8f0; }
  .wrap { max-width: 1120px; margin: 0 auto; }
  .hdr { display: flex; justify-content: space-between; align-items: center; gap: 16px; border-bottom: 1px solid #1e293b; padding-bottom: 16px; margin-bottom: 20px; }
  .badge { padding: 8px 16px; border-radius: 999px; font-weight: 700; font-size: 18px; color: #fff; background: ${gradeColor}; }
  .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(180px, 1fr)); gap: 12px; margin-bottom: 24px; }
  .card { background: #1e293b; border: 1px solid #334155; border-radius: 10px; padding: 14px; }
  .card .k { font-size: 12px; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.04em; }
  .card .v { font-size: 24px; font-weight: 700; margin-top: 6px; color: #f8fafc; }
  h2 { font-size: 16px; margin: 24px 0 10px; color: #cbd5e1; }
  table { width: 100%; border-collapse: collapse; background: #1e293b; border-radius: 10px; overflow: hidden; font-size: 13px; }
  th, td { text-align: left; padding: 10px 12px; border-bottom: 1px solid #334155; }
  th { background: #0b1220; color: #94a3b8; font-weight: 600; }
  code { background: #0b1220; padding: 2px 6px; border-radius: 4px; color: #93c5fd; }
</style>
</head>
<body>
<div class="wrap">
  <div class="hdr">
    <div>
      <h1 style="margin:0;font-size:22px;">${escapeHtml(title)}</h1>
      <div style="margin-top:6px;color:#94a3b8;font-size:13px;">
        Left: <code>${escapeHtml(diffReport?.left?.provider || 'unknown')}</code> (${escapeHtml(diffReport?.left?.totalMs ?? '-')} ms)
        &nbsp;vs&nbsp;
        Right: <code>${escapeHtml(diffReport?.right?.provider || 'unknown')}</code> (${escapeHtml(diffReport?.right?.totalMs ?? '-')} ms)
        &nbsp;&middot;&nbsp; Status: <code>${escapeHtml(diffReport?.status || 'UNKNOWN')}</code>
      </div>
    </div>
    <div class="badge">Grade ${escapeHtml(grade)}</div>
  </div>
  <div class="grid">
    <div class="card"><div class="k">Overall Parity</div><div class="v">${escapeHtml(fmtPct(sc.overallParityPct))}</div></div>
    <div class="card"><div class="k">Logic Parity</div><div class="v">${escapeHtml(fmtPct(sc.logicParityPct))}</div></div>
    <div class="card"><div class="k">Visual Parity</div><div class="v">${escapeHtml(fmtPct(sc.visualParityPct))}</div></div>
    <div class="card"><div class="k">Pixel Similarity</div><div class="v">${escapeHtml(fmtPct(sc.screenshotParity?.avgPixelSimilarityPct))}</div></div>
    <div class="card"><div class="k">UX Rule Recall</div><div class="v">${escapeHtml(fmtPct(sc.uxParity?.ruleRecallPct))}</div></div>
    <div class="card"><div class="k">Speedup</div><div class="v">${escapeHtml(sum.speedupRatio ? `${sum.speedupRatio}x` : 'N/A')}</div></div>
  </div>
  ${
    ecoRows
      ? `<h2>Ecosystem Compatibility Matrix</h2>
  <table><thead><tr><th>UI Library</th><th>Framework</th><th>Logic</th><th>Visual</th><th>UX Score</th><th>Verified Idioms</th></tr></thead><tbody>${ecoRows}</tbody></table>`
      : ''
  }
  <h2>Case-by-Case Differential Comparison (${escapeHtml(sum.total ?? 0)})</h2>
  <table>
    <thead><tr><th>Case</th><th>AC</th><th>Category</th><th>Left</th><th>Right</th><th>Pixel Sim</th><th>Routing</th><th>Note</th></tr></thead>
    <tbody>${caseRows}</tbody>
  </table>
</div>
</body>
</html>
`;
}
