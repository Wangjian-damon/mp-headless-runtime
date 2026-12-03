#!/usr/bin/env node
/**
 * Zero-dependency engineering quality gate (`npm run check`).
 *
 * Enforces:
 *   1. Syntax check (`node --check`) across all `.mjs` files in src/, scripts/, tests/
 *   2. Static relative import existence check across src/
 *   3. Runtime export <-> TypeScript `.d.ts` parity check (`sdk.mjs`, `test.mjs`, `mcp/server.mjs`)
 *   4. Package `exports` path integrity
 *   5. Architecture guardrails:
 *      - Only `src/core/simulator-adapter.mjs` may import `@mpcore/simulator` or `@mpcore/test`
 *      - Zero `eval(` / `new Function(` in `src/`
 *      - Zero raw shell `exec(` / `execSync(` in `src/`
 *      - Zero unallowlisted `.innerHTML =` in `src/`
 *      - Max module size cap (<= 1500 lines per `.mjs` file in `src/`)
 *      - Zero internal sensitive terms across public source & docs
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath, pathToFileURL } from 'node:url';

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MAX_SRC_FILE_LINES = 1500;
const ALLOWED_INNER_HTML_FILES = new Set(['src/core/report/report-client-script.mjs']);
const ALLOWED_MPCORE_IMPORT_FILES = new Set(['src/core/simulator-adapter.mjs']);

async function walkFiles(dir, predicate) {
  const results = [];
  async function visit(cur) {
    let entries = [];
    try {
      entries = await fs.readdir(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      if (e.name === 'node_modules' || e.name === '.git' || e.name === 'runs' || e.name === 'dist-offline') continue;
      const abs = path.join(cur, e.name);
      if (e.isDirectory()) {
        await visit(abs);
      } else if (e.isFile() && predicate(abs, e.name)) {
        results.push(abs);
      }
    }
  }
  await visit(dir);
  results.sort();
  return results;
}

function rel(abs) {
  return path.relative(ROOT, abs).split(path.sep).join('/');
}

async function checkSyntax(files, errors) {
  await Promise.all(
    files.map(async (f) => {
      try {
        await execFileAsync(process.execPath, ['--check', f], { timeout: 15000 });
      } catch (err) {
        errors.push(`SYNTAX_ERROR [${rel(f)}]: ${String(err.stderr || err.message).trim()}`);
      }
    })
  );
}

async function checkSourceGuardrails(srcFiles, errors) {
  const importRe = /(?:^|\n)(?:import|export)\s+(?:[^`]*?\s+from\s+)?['"]([^'"]+)['"]/g;

  for (const abs of srcFiles) {
    const r = rel(abs);
    const content = await fs.readFile(abs, 'utf8');
    const lineCount = content.split('\n').length;

    if (lineCount > MAX_SRC_FILE_LINES) {
      errors.push(`FILE_TOO_LARGE [${r}]: ${lineCount} lines exceeds limit ${MAX_SRC_FILE_LINES}`);
    }

    // Check imports
    for (const m of content.matchAll(importRe)) {
      const spec = m[1];
      if (spec === '@mpcore/simulator' || spec === '@mpcore/test' || spec.startsWith('@mpcore/')) {
        if (!ALLOWED_MPCORE_IMPORT_FILES.has(r)) {
          errors.push(`SIMULATOR_ADAPTER_BYPASS [${r}]: direct import "${spec}" must go through src/core/simulator-adapter.mjs`);
        }
      }
      if (spec.startsWith('./') || spec.startsWith('../')) {
        const resolved = path.resolve(path.dirname(abs), spec);
        try {
          await fs.access(resolved);
        } catch {
          errors.push(`BROKEN_RELATIVE_IMPORT [${r}]: "${spec}" -> ${rel(resolved)} does not exist`);
        }
      }
    }

    // Strip line & block comments for security regex checks
    const stripped = content
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

    if (/\beval\s*\(/.test(stripped) || /\bnew\s+Function\s*\(/.test(stripped)) {
      errors.push(`FORBIDDEN_DYNAMIC_EVAL [${r}]: avoid eval() or new Function() in runtime source`);
    }

    if (/\b(?:exec|execSync)\s*\(/.test(stripped) && /child_process/.test(content)) {
      errors.push(`FORBIDDEN_SHELL_EXEC [${r}]: use parameterized execFile/fork instead of exec/execSync`);
    }

    if (/\.innerHTML\s*=/.test(stripped) && !ALLOWED_INNER_HTML_FILES.has(r)) {
      errors.push(`UNALLOWED_INNER_HTML [${r}]: use textContent/DOM APIs or add to XSS-audited allowlist`);
    }
  }
}

async function checkDtsParity(errors) {
  const pkg = JSON.parse(await fs.readFile(path.join(ROOT, 'package.json'), 'utf8'));

  // Verify package.json exports targets exist
  for (const [subpath, target] of Object.entries(pkg.exports || {})) {
    const paths = typeof target === 'string' ? [target] : Object.values(target || {});
    for (const p of paths) {
      const abs = path.resolve(ROOT, p);
      try {
        await fs.access(abs);
      } catch {
        errors.push(`MISSING_PACKAGE_EXPORT [${subpath}]: ${p} does not exist`);
      }
    }
  }

  const pairs = [
    { runtime: 'src/sdk.mjs', dts: 'types/index.d.ts' },
    { runtime: 'src/test.mjs', dts: 'types/test.d.ts' },
    { runtime: 'src/mcp/server.mjs', dts: 'types/mcp.d.ts' }
  ];

  for (const { runtime, dts } of pairs) {
    const mod = await import(pathToFileURL(path.join(ROOT, runtime)).href);
    const dtsText = await fs.readFile(path.join(ROOT, dts), 'utf8');
    const exportNames = Object.keys(mod).filter((k) => k !== 'default');
    for (const name of exportNames) {
      const declared = new RegExp(
        `export\\s+(?:declare\\s+)?(?:function|const|let|var|class|async\\s+function)\\s+${name}\\b|export\\s*\\{[^}]*\\b${name}\\b`
      ).test(dtsText);
      if (!declared) {
        errors.push(`DTS_EXPORT_MISMATCH [${dts}]: runtime export "${name}" from ${runtime} is missing a declaration`);
      }
    }
  }
}

async function checkSensitiveLeaks(errors) {
  const genericSecretPatterns = [
    /\b(?:ghp|gho|ghu|ghs)_[A-Za-z0-9]{20,}\b/,
    /\bAKIA[0-9A-Z]{16}\b/,
    /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/
  ];
  const customTerms = String(process.env.MP_FORBIDDEN_TERMS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const targets = [
    ...(await walkFiles(path.join(ROOT, 'src'), (_, n) => n.endsWith('.mjs'))),
    ...(await walkFiles(path.join(ROOT, 'types'), (_, n) => n.endsWith('.d.ts'))),
    ...(await walkFiles(path.join(ROOT, 'pilot-kit'), (_, n) => /\.(md|json|mjs|yml|yaml)$/.test(n))),
    ...(await walkFiles(path.join(ROOT, 'ci-templates'), (_, n) => /\.(md|json|mjs|yml|yaml|Jenkinsfile)$/.test(n) || n === 'Jenkinsfile')),
    ...(await walkFiles(path.join(ROOT, '.github'), (_, n) => /\.(md|yml|yaml)$/.test(n)))
  ];
  for (const topFile of ['README.md', 'README.en.md', 'CHANGELOG.md', 'CONTRIBUTING.md', 'SECURITY.md', 'CODE_OF_CONDUCT.md']) {
    targets.push(path.join(ROOT, topFile));
  }
  for (const abs of targets) {
    try {
      const txt = await fs.readFile(abs, 'utf8');
      for (const re of genericSecretPatterns) {
        const m = re.exec(txt);
        if (m) errors.push(`HARDCODED_SECRET [${rel(abs)}]: matched sensitive pattern`);
      }
      for (const term of customTerms) {
        if (txt.includes(term)) {
          errors.push(`FORBIDDEN_TERM [${rel(abs)}]: matched custom forbidden term`);
        }
      }
    } catch {
      // ignore optional files
    }
  }
}

async function main() {
  const started = Date.now();
  const errors = [];

  const srcFiles = await walkFiles(path.join(ROOT, 'src'), (_, n) => n.endsWith('.mjs'));
  const scriptFiles = await walkFiles(path.join(ROOT, 'scripts'), (_, n) => n.endsWith('.mjs'));
  const testFiles = await walkFiles(path.join(ROOT, 'tests'), (_, n) => n.endsWith('.mjs'));

  await checkSyntax([...srcFiles, ...scriptFiles, ...testFiles], errors);
  await checkSourceGuardrails(srcFiles, errors);
  await checkDtsParity(errors);
  await checkSensitiveLeaks(errors);

  const summary = {
    ok: errors.length === 0,
    checkedFiles: {
      src: srcFiles.length,
      scripts: scriptFiles.length,
      tests: testFiles.length
    },
    maxSrcFileLinesCap: MAX_SRC_FILE_LINES,
    durationMs: Date.now() - started,
    errors
  };

  console.log(JSON.stringify(summary, null, 2));
  if (errors.length > 0) {
    process.exitCode = 1;
  }
}

main();
