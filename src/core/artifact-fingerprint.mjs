import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { resolveMiniprogramRootReadOnly } from './artifact-resolver.mjs';
import { sha256 } from './evidence.mjs';

const SKIP_DIRS = new Set(['node_modules', '.git', '.DS_Store']);
const MAX_VISITED_DIRS = 2000;

/**
 * Computes a fast, strictly read-only metadata fingerprint (`size` + nanosecond `mtimeNs`
 * + `ctimeNs` + `ino`) over the compiled Mini Program directory so MCP warm pools never
 * serve stale cached code after an AI coding agent edits or rebuilds files (while handling
 * symlinked workspace packages without infinite cycles).
 */
export async function computeArtifactFingerprint(artifactRoot) {
  const t0 = performance.now();
  const inputRoot = path.resolve(artifactRoot);
  let mpRoot = inputRoot;
  try {
    const resolved = await resolveMiniprogramRootReadOnly(inputRoot);
    mpRoot = resolved.miniprogramRoot;
  } catch {
    mpRoot = inputRoot;
  }

  const entries = [];
  const visitedRealDirs = new Set();

  async function walk(dir) {
    if (visitedRealDirs.size >= MAX_VISITED_DIRS) return;
    let realDir = dir;
    try {
      realDir = await fs.realpath(dir);
    } catch {
      return;
    }
    if (visitedRealDirs.has(realDir)) return;
    visitedRealDirs.add(realDir);

    let dirEntries = [];
    try {
      dirEntries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of dirEntries) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs);
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        try {
          const st = await fs.stat(abs, { bigint: true });
          if (st.isDirectory()) {
            await walk(abs);
            continue;
          }
          if (!st.isFile()) continue;
          const rel = path.relative(mpRoot, abs).split(path.sep).join('/');
          entries.push([
            rel,
            Number(st.size),
            st.mtimeNs.toString(),
            st.ctimeNs.toString(),
            st.ino.toString()
          ]);
        } catch {
          // ignore broken symlink or transient file vanished during rebuild
        }
      }
    }
  }

  await walk(mpRoot);

  if (mpRoot !== inputRoot) {
    for (const metaName of ['project.config.json', 'project.private.config.json', 'package.json']) {
      try {
        const st = await fs.stat(path.join(inputRoot, metaName), { bigint: true });
        if (st.isFile()) {
          entries.push([
            `__root__/${metaName}`,
            Number(st.size),
            st.mtimeNs.toString(),
            st.ctimeNs.toString(),
            st.ino.toString()
          ]);
        }
      } catch {
        // optional metadata file absent
      }
    }
  }

  entries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const fingerprint = sha256(JSON.stringify(entries));
  return {
    fingerprint,
    fileCount: entries.length,
    mpRoot,
    computedMs: Math.round((performance.now() - t0) * 100) / 100
  };
}
