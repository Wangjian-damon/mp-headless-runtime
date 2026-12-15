import fs from 'node:fs/promises';
import path from 'node:path';
import { evaluateGate } from './gate.mjs';
import { collectVisualSnapshotsFromRun } from './snapshots.mjs';
import { redactString } from './redaction.mjs';

export const PR_COMMENT_MARKER_PREFIX = '<!-- mp-headless-runtime-pr-comment';

export function buildStickyPrMarker(markerKey = 'default') {
  const safeKey = String(markerKey || 'default')
    .trim()
    .replace(/[^A-Za-z0-9._-]/g, '-')
    .slice(0, 64) || 'default';
  return `${PR_COMMENT_MARKER_PREFIX}:${safeKey} -->`;
}

function mdCell(val) {
  return redactString(String(val ?? ''))
    .replace(/\|/g, '\\|')
    .replace(/\r?\n/g, ' ')
    .trim();
}

async function readJsonSafe(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Formats a compact, zero-plaintext GitHub PR Comment card with an embedded sticky HTML marker
 * so repeated CI runs update the same PR comment in place rather than spamming duplicates.
 */
export async function formatStickyPrComment(
  runDir,
  {
    title = null,
    markerKey = 'default',
    gateOptions = {},
    reportUrl = null,
    maxFailures = 8
  } = {}
) {
  const absDir = path.resolve(runDir);
  const manifest = await readJsonSafe(path.join(absDir, 'manifest.json'));
  const results = (await readJsonSafe(path.join(absDir, 'results.json'))) || [];
  const contract = (await readJsonSafe(path.join(absDir, 'contract.json'))) || {};
  const aiSummary = await readJsonSafe(path.join(absDir, 'ai-summary.json'));
  if (!manifest) {
    throw new Error(`manifest.json not found in run directory: ${absDir}`);
  }

  const gate = await evaluateGate(absDir, gateOptions);
  const snapshots = await collectVisualSnapshotsFromRun(absDir);
  const marker = buildStickyPrMarker(markerKey);

  const failedCases = results.filter(
    (r) => r.status !== 'PASS' && r.status !== 'FLAKY' && r.status !== 'EXPECTED_FAIL'
  );
  const flakyCount = results.filter((r) => r.status === 'FLAKY').length;

  const badge = gate.ok
    ? '✅ PASS'
    : gate.layerVerdict === 'BLOCKED'
    ? '⚠️ BLOCKED'
    : '❌ FAIL';

  const heading = title || contract.title || contract.name || manifest.runId;
  const durationSec = ((manifest.timings?.totalMs ?? 0) / 1000).toFixed(2);
  const rc = manifest.routeCoverage;
  const routeCoverageText =
    rc && rc.totalDeclaredRoutes > 0 ? `${rc.coveredCount}/${rc.totalDeclaredRoutes} (${rc.coveragePct}%)` : 'N/A';

  const ux = manifest.uxSummary;
  const uxText = ux
    ? `${ux.avgScore}/100 (${ux.grade}) · ${ux.totalErrors} err / ${ux.totalWarnings} warn`
    : 'Not run';

  const perfCount = aiSummary?.perfAudit?.totalWarnings ?? gate.summary?.qualityThresholds?.failOnPerfWarnings?.count ?? 0;
  const handoffSum = manifest.handoff?.summary || null;
  const handoffText = handoffSum
    ? handoffSum.requiredCount > 0
      ? `🤝 **${handoffSum.requiredCount} required**${handoffSum.advisoryCount > 0 ? ` · ${handoffSum.advisoryCount} advisory` : ''}`
      : handoffSum.advisoryCount > 0
      ? `ℹ️ ${handoffSum.advisoryCount} advisory`
      : '✅ None (100% headless-covered)'
    : 'N/A';
  const snapText =
    snapshots.total > 0
      ? snapshots.needsReview > 0
        ? `⚠️ ${snapshots.changed} changed / ${snapshots.missing} missing (${snapshots.total} total)`
        : `✅ ${snapshots.matched}/${snapshots.total} matched`
      : 'None';

  const lines = [
    marker,
    `### ${badge} · WeChat Mini Program Quality Gate — ${mdCell(heading)}`,
    '',
    '| Metric | Result |',
    '|---|---|',
    `| **Verdict / Provider** | \`${gate.layerVerdict}\` · \`${manifest.provider}\` (\`${manifest.evidenceLevel}\`) |`,
    `| **Cases / Assertions** | **${gate.summary?.passedCases ?? 0}/${gate.summary?.cases ?? results.length}** cases${flakyCount ? ` (${flakyCount} flaky)` : ''} · **${gate.summary?.passedAssertions ?? 0}/${gate.summary?.assertions ?? 0}** assertions |`,
    `| **Route Coverage** | **${routeCoverageText}** |`,
    `| **UX Scorecard** | **${uxText}** |`,
    `| **Perf Audits** | ${perfCount > 0 ? `⚠️ **${perfCount}** warning(s)` : '✅ 0 warnings'} |`,
    `| **Visual Snapshots** | ${snapText} |`,
    ...(handoffSum ? [`| **Handoff Required** | ${handoffText} |`] : []),
    `| **Duration / Device** | **${durationSec}s**${manifest.device?.label ? ` · ${mdCell(manifest.device.label)}` : ''} |`
  ];

  // Gate Thresholds summary row
  const qt = gate.summary?.qualityThresholds;
  if (qt && Object.keys(qt).length > 0) {
    const checks = [];
    if (qt.minRouteCoverage) {
      checks.push(`Route >=${qt.minRouteCoverage.required}% (${qt.minRouteCoverage.actual ?? 'N/A'}%) ${qt.minRouteCoverage.pass ? '✅' : '❌'}`);
    }
    if (qt.minUxScore) {
      checks.push(`UX >=${qt.minUxScore.required} (${qt.minUxScore.actual ?? 'N/A'}) ${qt.minUxScore.pass ? '✅' : '❌'}`);
    }
    if (qt.maxUxErrors) {
      checks.push(`UX Errors <=${qt.maxUxErrors.allowed} (${qt.maxUxErrors.actual ?? 'N/A'}) ${qt.maxUxErrors.pass ? '✅' : '❌'}`);
    }
    if (qt.failOnPerfWarnings) {
      checks.push(`Perf Warnings=0 (${qt.failOnPerfWarnings.count}) ${qt.failOnPerfWarnings.pass ? '✅' : '❌'}`);
    }
    lines.push(`| **Quality Thresholds** | ${checks.join(' · ')} |`);
  }

  if (reportUrl) {
    lines.push('', `📊 **[Open Interactive Report 3.0](${reportUrl})**`);
  }

  // Gate failure reasons (e.g. threshold breaches)
  if (!gate.ok && Array.isArray(gate.reasons) && gate.reasons.length > 0) {
    lines.push('', `> **Gate Reasons**: ${gate.reasons.slice(0, 6).map((r) => `\`${mdCell(r)}\``).join(', ')}`);
  }

  // Collapsible failed cases table
  if (failedCases.length > 0) {
    lines.push(
      '',
      `<details open><summary><strong>❌ Failed / Blocked Cases (${failedCases.length})</strong></summary>`,
      '',
      '| Case | AC | Status | Root Cause |',
      '|---|---|---|---|'
    );
    for (const r of failedCases.slice(0, maxFailures)) {
      const firstFail = (r.assertions || []).find((a) => !a.pass);
      const cause =
        r.errorMessage ||
        (firstFail ? `${firstFail.op}@step${firstFail.step}: expected ${JSON.stringify(firstFail.expected)}` : r.status);
      lines.push(`| \`${mdCell(r.caseId)}\` | \`${mdCell(r.ac)}\` | \`${r.status}\` | ${mdCell(cause).slice(0, 140)} |`);
    }
    lines.push('', '</details>');
  }

  // Collapsible visual snapshot diffs
  if (snapshots.needsReview > 0) {
    lines.push(
      '',
      `<details><summary><strong>🖼️ Visual Snapshots Needing Review (${snapshots.needsReview})</strong></summary>`,
      '',
      '| Snapshot ID | Status | Diff Ratio | Baseline |',
      '|---|---|---|---|'
    );
    for (const s of snapshots.items.filter((i) => i.needsReview).slice(0, 10)) {
      const pct = s.diffRatio !== null ? `${(s.diffRatio * 100).toFixed(3)}%` : 'N/A';
      lines.push(`| \`${mdCell(s.id)}\` | \`${s.status}\` | ${pct} | \`${mdCell(path.basename(s.baselineTargetPath || s.target))}\` |`);
    }
    lines.push(
      '',
      'To review interactively and approve updated baselines locally:',
      '```bash',
      `npx mp-headless-runtime snapshots --run "${absDir}"`,
      `npx mp-headless-runtime snapshots approve --run "${absDir}" --all`,
      '```',
      '</details>'
    );
  }

  // Collapsible Handoff items (official-ide / real-device boundary)
  const handoffItems = Array.isArray(manifest.handoff?.handoffRequired) ? manifest.handoff.handoffRequired : [];
  if (handoffItems.length > 0) {
    lines.push(
      '',
      `<details${handoffSum?.requiredCount > 0 ? ' open' : ''}><summary><strong>🤝 Handoff Required (Official IDE / Real Device) (${handoffItems.length})</strong></summary>`,
      '',
      '| Route | Category | Severity | Reasons | Target | Suggested Command |',
      '|---|---|---|---|---|---|'
    );
    for (const h of handoffItems.slice(0, 15)) {
      const reasonsStr = (h.reasons || []).slice(0, 3).map((x) => mdCell(x)).join(', ');
      lines.push(
        `| \`${mdCell(h.route || 'global')}\` | \`${mdCell(h.category)}\` | \`${mdCell(h.severity)}\` | ${reasonsStr} | \`${mdCell(h.target)}\` | \`${mdCell(h.suggestedCommand || '')}\` |`
      );
    }
    lines.push('', '</details>');
  }

  // Collapsible AI suggested coverage tests
  const suggested = Array.isArray(aiSummary?.suggestedCoverageTests) ? aiSummary.suggestedCoverageTests : [];
  if (suggested.length > 0) {
    lines.push(
      '',
      `<details><summary><strong>🧭 Suggested Coverage Gaps (${suggested.length})</strong></summary>`,
      ''
    );
    for (const s of suggested.slice(0, 6)) {
      lines.push(`- \`${mdCell(s.route)}\` (${mdCell(s.packageName || 'main')}) — suggested case \`${mdCell(s.suggestedCaseId || '')}\``);
    }
    lines.push('', '</details>');
  }

  const shaShort = (manifest.artifactBefore?.sha256 || '').slice(0, 12);
  lines.push(
    '',
    `<sub>Sealed by <a href="https://github.com/Wangjian-damon/mp-headless-runtime">mp-headless-runtime</a> · Artifact SHA-256 <code>${shaShort || 'n/a'}</code> · Zero-plaintext redacted</sub>`
  );

  return {
    marker,
    ok: gate.ok,
    verdict: gate.layerVerdict,
    markdown: `${lines.join('\n')}\n`,
    stats: {
      cases: gate.summary?.cases ?? results.length,
      passedCases: gate.summary?.passedCases ?? 0,
      routeCoveragePct: rc?.coveragePct ?? null,
      uxScore: ux?.avgScore ?? null,
      perfWarnings: perfCount,
      snapshotsNeedsReview: snapshots.needsReview
    }
  };
}

/**
 * Upserts (creates or updates in place) a sticky GitHub PR comment identified by `marker`.
 */
export async function upsertGitHubPrComment({
  body,
  marker,
  repo,
  prNumber,
  token,
  apiBaseUrl = 'https://api.github.com',
  fetchImpl = globalThis.fetch
}) {
  if (!repo || !/^[^/\s]+\/[^/\s]+$/.test(String(repo))) {
    throw new Error(`invalid GitHub repo "${repo}" (expected "owner/repo")`);
  }
  const pr = Number(prNumber);
  if (!Number.isInteger(pr) || pr <= 0) {
    throw new Error(`invalid PR number "${prNumber}"`);
  }
  if (!token) {
    throw new Error('missing GitHub token (pass --token or set GITHUB_TOKEN)');
  }
  if (typeof fetchImpl !== 'function') {
    throw new Error('global fetch is unavailable in this Node runtime');
  }

  const base = String(apiBaseUrl).replace(/\/+$/, '');
  const headers = {
    Accept: 'application/vnd.github+json',
    Authorization: `Bearer ${token}`,
    'X-GitHub-Api-Version': '2022-11-28',
    'Content-Type': 'application/json',
    'User-Agent': 'mp-headless-runtime'
  };

  // Search existing PR comments (up to 100 per page) for our sticky marker
  const listUrl = `${base}/repos/${repo}/issues/${pr}/comments?per_page=100`;
  const listResp = await fetchImpl(listUrl, { method: 'GET', headers });
  if (!listResp.ok) {
    const errText = await listResp.text().catch(() => '');
    throw new Error(`GitHub list comments failed (${listResp.status}): ${errText.slice(0, 200)}`);
  }
  const comments = await listResp.json();
  const existing = Array.isArray(comments)
    ? comments.find((c) => typeof c?.body === 'string' && c.body.includes(marker))
    : null;

  if (existing && existing.id) {
    const patchUrl = `${base}/repos/${repo}/issues/comments/${existing.id}`;
    const patchResp = await fetchImpl(patchUrl, {
      method: 'PATCH',
      headers,
      body: JSON.stringify({ body })
    });
    if (!patchResp.ok) {
      const errText = await patchResp.text().catch(() => '');
      throw new Error(`GitHub update comment failed (${patchResp.status}): ${errText.slice(0, 200)}`);
    }
    const updated = await patchResp.json();
    return {
      ok: true,
      action: 'updated',
      commentId: updated.id ?? existing.id,
      htmlUrl: updated.html_url || existing.html_url || null,
      repo,
      prNumber: pr,
      marker
    };
  }

  const postUrl = `${base}/repos/${repo}/issues/${pr}/comments`;
  const postResp = await fetchImpl(postUrl, {
    method: 'POST',
    headers,
    body: JSON.stringify({ body })
  });
  if (!postResp.ok) {
    const errText = await postResp.text().catch(() => '');
    throw new Error(`GitHub create comment failed (${postResp.status}): ${errText.slice(0, 200)}`);
  }
  const created = await postResp.json();
  return {
    ok: true,
    action: 'created',
    commentId: created.id ?? null,
    htmlUrl: created.html_url || null,
    repo,
    prNumber: pr,
    marker
  };
}
