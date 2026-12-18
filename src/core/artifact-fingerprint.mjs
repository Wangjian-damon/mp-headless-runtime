import fs from 'node:fs/promises';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { resolveMiniprogramRootReadOnly } from './artifact-resolver.mjs';
import { sha256 } from './evidence.mjs';

const SKIP_DIRS = new Set(['node_modules', '.git', '.DS_Store']);
const MAX_VISITED_DIRS = 2000;
const MAX_VIRTUAL_NPM_FILES = 600;

async function readJsonQuiet(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

async function collectVirtualNpmRoots(mpRoot, inputRoot) {
  const pkgCandidates = [path.join(mpRoot, 'package.json')];
  if (inputRoot !== mpRoot) pkgCandidates.push(path.join(inputRoot, 'package.json'));

  const depNames = new Set();
  for (const pkgPath of pkgCandidates) {
    const pkg = await readJsonQuiet(pkgPath);
    if (pkg?.dependencies && typeof pkg.dependencies === 'object') {
      for (const name of Object.keys(pkg.dependencies)) {
        if (name) depNames.add(name);
      }
    }
  }
  if (depNames.size === 0) return [];

  const nmRoots = [];
  let cur = mpRoot;
  for (let d = 0; d < 3; d += 1) {
    const nm = path.join(cur, 'node_modules');
    try {
      const st = await fs.stat(nm);
      if (st.isDirectory() && !nmRoots.includes(nm)) nmRoots.push(nm);
    } catch {
      // absent
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (nmRoots.length === 0) return [];

  const targets = [];
  for (const depName of depNames) {
    for (const nmRoot of nmRoots) {
      const pkgDir = path.join(nmRoot, ...depName.split('/'));
      const depPkg = await readJsonQuiet(path.join(pkgDir, 'package.json'));
      if (!depPkg) continue;
      let subDir = null;
      if (typeof depPkg.miniprogram === 'string' && depPkg.miniprogram.trim()) {
        subDir = path.join(pkgDir, depPkg.miniprogram.trim());
      } else {
        for (const candidate of ['miniprogram_dist', 'dist']) {
          try {
            if ((await fs.stat(path.join(pkgDir, candidate))).isDirectory()) {
              subDir = path.join(pkgDir, candidate);
              break;
            }
          } catch {
            // absent
          }
        }
      }
      targets.push({
        depName,
        pkgJsonPath: path.join(pkgDir, 'package.json'),
        scanDir: subDir || pkgDir
      });
      break;
    }
  }
  return targets;
}

/**
 * Computes a fast, strictly read-only metadata fingerprint (`size` + nanosecond `mtimeNs`
 * + `ctimeNs` + `ino`) over the compiled Mini Program directory (plus runtime `dependencies`
 * backing virtual `miniprogram_npm`) so MCP warm pools never serve stale cached code after
 * an AI coding agent edits or rebuilds files (while handling symlinks without infinite cycles).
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

  async function walk(dir, { keyBase = mpRoot, keyPrefix = '', fileBudget = null } = {}) {
    if (visitedRealDirs.size >= MAX_VISITED_DIRS) return;
    if (fileBudget && fileBudget.count >= fileBudget.max) return;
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
      if (fileBudget && fileBudget.count >= fileBudget.max) return;
      if (SKIP_DIRS.has(entry.name)) continue;
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(abs, { keyBase, keyPrefix, fileBudget });
      } else if (entry.isFile() || entry.isSymbolicLink()) {
        try {
          const st = await fs.stat(abs, { bigint: true });
          if (st.isDirectory()) {
            await walk(abs, { keyBase, keyPrefix, fileBudget });
            continue;
          }
          if (!st.isFile()) continue;
          const rel = path.relative(keyBase, abs).split(path.sep).join('/');
          entries.push([
            keyPrefix ? `${keyPrefix}/${rel}` : rel,
            Number(st.size),
            st.mtimeNs.toString(),
            st.ctimeNs.toString(),
            st.ino.toString()
          ]);
          if (fileBudget) fileBudget.count += 1;
        } catch {
          // ignore broken symlink or transient file vanished during rebuild
        }
      }
    }
  }

  await walk(mpRoot);

  // Include runtime dependencies backing virtual miniprogram_npm so edits inside
  // workspace/linked component libraries invalidate MCP warm-pool caches cleanly.
  const virtualNpmTargets = await collectVirtualNpmRoots(mpRoot, inputRoot);
  if (virtualNpmTargets.length > 0) {
    const npmBudget = { count: 0, max: MAX_VIRTUAL_NPM_FILES };
    for (const target of virtualNpmTargets) {
      if (npmBudget.count >= npmBudget.max) break;
      try {
        const st = await fs.stat(target.pkgJsonPath, { bigint: true });
        if (st.isFile()) {
          entries.push([
            `__virtual_npm__/${target.depName}/package.json`,
            Number(st.size),
            st.mtimeNs.toString(),
            st.ctimeNs.toString(),
            st.ino.toString()
          ]);
          npmBudget.count += 1;
        }
      } catch {
        // ignore
      }
      await walk(target.scanDir, {
        keyBase: target.scanDir,
        keyPrefix: `__virtual_npm__/${target.depName}`,
        fileBudget: npmBudget
      });
    }
  }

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
