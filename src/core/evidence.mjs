import fs from 'node:fs/promises';
import path from 'node:path';
import util from 'node:util';
import { createHash } from 'node:crypto';

export const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

export const stableJson = (obj) => `${JSON.stringify(obj, null, 2)}\n`;

export async function digestTree(root) {
  const list = [];
  async function walk(dir) {
    const entries = (await fs.readdir(dir, { withFileTypes: true }))
      .sort((a, b) => a.name.localeCompare(b.name, 'en'));
    for (const e of entries) {
      if (e.name === '.DS_Store' || e.name === '.git' || e.name === 'node_modules') continue;
      const p = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        throw new Error(`symlink not allowed in artifact: ${p}`);
      }
      if (e.isDirectory()) {
        await walk(p);
      } else if (e.isFile()) {
        const rel = path.relative(root, p).split(path.sep).join('/');
        list.push([rel, sha256(await fs.readFile(p))]);
      } else {
        throw new Error(`unsupported file type in artifact: ${p}`);
      }
    }
  }
  await walk(root);
  list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  if (!list.length) {
    throw new Error(`empty artifact directory: ${root}`);
  }
  return {
    files: list.length,
    manifest: list,
    sha256: sha256(stableJson(list))
  };
}

export function csvEscape(value) {
  const s = value === undefined || value === null ? '' : String(value);
  if (/[",\n\r]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

export function toCsv(headers, rows) {
  const lines = [headers.map(csvEscape).join(',')];
  for (const row of rows) {
    lines.push(headers.map((h) => csvEscape(row[h])).join(','));
  }
  return `${lines.join('\n')}\n`;
}

export function serializeDiagnosticValue(val, seen = new WeakSet(), depth = 0) {
  if (val === undefined) return '[undefined]';
  if (val === null) return null;
  const t = typeof val;
  if (t === 'string' || t === 'number' || t === 'boolean') return val;
  if (t === 'bigint') return `${val}n`;
  if (t === 'symbol') return String(val);
  if (t === 'function') return `[Function${val.name ? `: ${val.name}` : ''}]`;

  // Detect both standard Error and cross-realm VM Error objects
  const isErrorLike =
    val instanceof Error ||
    (t === 'object' &&
      typeof val.message === 'string' &&
      (typeof val.stack === 'string' || typeof val.name === 'string') &&
      (val.stack !== undefined || /Error$/i.test(String(val.name || ''))));

  if (isErrorLike) {
    const out = {
      __type: 'Error',
      name: String(val.name || 'Error'),
      message: String(val.message || ''),
      ...(typeof val.code === 'string' || typeof val.code === 'number' ? { code: val.code } : {}),
      ...(typeof val.stack === 'string'
        ? { stack: val.stack.split('\n').slice(0, 10).join('\n') }
        : {})
    };
    for (const k of Object.keys(val)) {
      if (!(k in out)) {
        out[k] = serializeDiagnosticValue(val[k], seen, depth + 1);
      }
    }
    return out;
  }

  if (depth >= 6) {
    return util.inspect(val, { depth: 2, maxStringLength: 300, breakLength: Infinity });
  }

  if (t === 'object') {
    if (seen.has(val)) return '[Circular]';
    seen.add(val);
    if (Array.isArray(val)) {
      return val.slice(0, 50).map((item) => serializeDiagnosticValue(item, seen, depth + 1));
    }
    const keys = Object.keys(val);
    if (keys.length === 0) {
      const inspected = util.inspect(val, { depth: 2, maxStringLength: 300, breakLength: Infinity });
      if (inspected !== '{}') return inspected;
      return {};
    }
    const out = {};
    for (const k of keys.slice(0, 50)) {
      out[k] = serializeDiagnosticValue(val[k], seen, depth + 1);
    }
    return out;
  }

  return String(val);
}

export function serializeDiagnostics(entries = []) {
  if (!Array.isArray(entries)) return [];
  return entries.map((entry) => {
    if (!entry || typeof entry !== 'object') return serializeDiagnosticValue(entry);
    return {
      ...entry,
      ...(Array.isArray(entry.args)
        ? { args: entry.args.map((a) => serializeDiagnosticValue(a)) }
        : {})
    };
  });
}
