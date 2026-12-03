import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

async function fileExists(p) {
  try {
    await fs.access(p);
    return true;
  } catch {
    return false;
  }
}

async function readJsonSafe(p) {
  try {
    return JSON.parse(await fs.readFile(p, 'utf8'));
  } catch {
    return null;
  }
}

async function detectTaroOutputRoot(projectRoot) {
  const configCandidates = [
    path.join(projectRoot, 'config', 'index.js'),
    path.join(projectRoot, 'config', 'index.ts'),
    path.join(projectRoot, 'config', 'index.cjs'),
    path.join(projectRoot, 'config', 'index.mjs')
  ];
  for (const cfgPath of configCandidates) {
    try {
      const content = await fs.readFile(cfgPath, 'utf8');
      const m = content.match(/outputRoot\s*:\s*['"`]([^'"`]+)['"`]/);
      if (m && m[1]) {
        const raw = m[1].trim();
        if (!raw.includes('${') && !raw.includes('process.env')) {
          return raw;
        }
      }
    } catch {
      // ignore missing config
    }
  }
  return null;
}

/**
 * Pure read-only resolution of the actual miniprogram root directory (containing app.json)
 * without creating any temporary files. Supports:
 *  1) Standard project root with project.config.json -> miniprogramRoot
 *  2) Direct compiled output dir (e.g. dist/weapp) containing app.json even without project.config.json
 *  3) Taro / WeChat project root whose project.config.json omits miniprogramRoot (probes dist/weapp, miniprogram, outputRoot)
 */
export async function resolveMiniprogramRootReadOnly(inputPath) {
  const root = path.resolve(inputPath);
  const projectConfig =
    (await readJsonSafe(path.join(root, 'project.private.config.json'))) ||
    (await readJsonSafe(path.join(root, 'project.config.json')));
  const baseProjectConfig = await readJsonSafe(path.join(root, 'project.config.json'));

  const configuredRoot =
    (typeof projectConfig?.miniprogramRoot === 'string' && projectConfig.miniprogramRoot.trim()) ||
    (typeof baseProjectConfig?.miniprogramRoot === 'string' && baseProjectConfig.miniprogramRoot.trim()) ||
    null;

  // 1. Explicit project.config.json with miniprogramRoot pointing to valid app.json
  if (configuredRoot) {
    const mpRoot = path.resolve(root, configuredRoot);
    if (await fileExists(path.join(mpRoot, 'app.json'))) {
      return {
        inputRoot: root,
        miniprogramRoot: mpRoot,
        hasNativeProjectConfig: true,
        projectConfig: { ...(baseProjectConfig || {}), ...(projectConfig || {}) }
      };
    }
  }

  // 2. Direct compiled output directory containing app.json (e.g., Taro dist/weapp)
  if (await fileExists(path.join(root, 'app.json'))) {
    // Also check parent/grandparent for project.config.json metadata (appid/projectname)
    const parentCfg =
      (await readJsonSafe(path.join(root, '..', 'project.config.json'))) ||
      (await readJsonSafe(path.join(root, '..', '..', 'project.config.json')));
    return {
      inputRoot: root,
      miniprogramRoot: root,
      hasNativeProjectConfig: false,
      projectConfig: { ...(parentCfg || {}), ...(baseProjectConfig || {}), ...(projectConfig || {}) }
    };
  }

  // 3. Taro or WeChat project root without miniprogramRoot: probe common output directories
  const taroOut = await detectTaroOutputRoot(root);
  const candidates = [
    taroOut,
    'dist/weapp',
    'dist/build/mp-weixin',
    'dist/dev/mp-weixin',
    'miniprogram',
    'dist',
    'unpackage/dist/build/mp-weixin',
    'unpackage/dist/dev/mp-weixin'
  ].filter(Boolean);

  for (const rel of candidates) {
    const cand = path.resolve(root, rel);
    if (await fileExists(path.join(cand, 'app.json'))) {
      return {
        inputRoot: root,
        miniprogramRoot: cand,
        hasNativeProjectConfig: false,
        detectedSubdir: rel,
        projectConfig: { ...(baseProjectConfig || {}), ...(projectConfig || {}) }
      };
    }
  }

  throw new Error(
    `Cannot find compiled WeChat mini-program (app.json) under "${root}". ` +
    `Checked: app.json, ${candidates.map((c) => `${c}/app.json`).join(', ')}. ` +
    `Fix: run your mini-program build first (e.g. "npm run build:weapp") and pass --artifact pointing to dist/weapp or the project root.`
  );
}

/**
 * Prepares a launchable project path for @mpcore/simulator without EVER modifying
 * the user's original artifact directory. If project.config.json is missing or lacks
 * miniprogramRoot (standard Taro dist/weapp layout), creates a tiny temp wrapper
 * directory containing only a synthesized project.config.json pointing to the real
 * miniprogramRoot. Caller MUST invoke cleanup() when finished.
 */
export async function prepareArtifactForSimulator(inputPath) {
  const info = await resolveMiniprogramRootReadOnly(inputPath);
  if (info.hasNativeProjectConfig) {
    return {
      ...info,
      launchProjectPath: info.inputRoot,
      synthesizedConfig: false,
      async cleanup() {}
    };
  }

  const wrapperDir = await fs.mkdtemp(path.join(os.tmpdir(), 'mp-artifact-wrap-'));
  const synthesized = {
    ...(info.projectConfig || {}),
    compileType: info.projectConfig?.compileType || 'miniprogram',
    appid: info.projectConfig?.appid || 'touristappid',
    projectname: info.projectConfig?.projectname || path.basename(info.miniprogramRoot),
    miniprogramRoot: info.miniprogramRoot
  };
  await fs.writeFile(path.join(wrapperDir, 'project.config.json'), JSON.stringify(synthesized, null, 2));

  return {
    ...info,
    launchProjectPath: wrapperDir,
    synthesizedConfig: true,
    async cleanup() {
      await fs.rm(wrapperDir, { recursive: true, force: true }).catch(() => {});
    }
  };
}
