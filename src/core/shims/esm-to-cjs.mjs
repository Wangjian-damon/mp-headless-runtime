/**
 * Zero-dependency, lexically-aware top-level ESM -> CJS rewriter used as fallback
 * when a mini-program `.js` file fails CJS `vm.Script` compilation with a `SyntaxError`.
 *
 * Skips comments (`//`, `/* *\/`), string literals (`'`, `"`, `` `...${...}` ``), and
 * nested `{}`/`()`/`[]` scopes so multiline strings/comments containing `import`/`export`
 * are never corrupted. Supports:
 *   - `import 'spec'`
 *   - `import * as ns from 'spec'`
 *   - `import def, * as ns from 'spec'`
 *   - `import def, { a, b as c } from 'spec'`
 *   - `import { a, b as c } from 'spec'`
 *   - `import def from 'spec'`
 *   - `export * as ns from 'spec'`
 *   - `export * from 'spec'`
 *   - `export { a, b as c } from 'spec'`
 *   - `export { a, b as c }`
 *   - `export default [async] function Name(...)` / `export default class Name` (preserves local binding)
 *   - `export default <expr>`
 *   - `export [async] function Name` / `export class Name`
 *   - `export const|let|var` including comma-separated declarators & object/array destructuring
 */

const IDENT_START = /[A-Za-z_$]/;
const IDENT_CONT = /[\w$]/;

function isWordBoundary(src, idx) {
  if (idx < 0 || idx >= src.length) return true;
  return !IDENT_CONT.test(src[idx]);
}

function skipSpacesAndComments(src, idx, { stopAtNewline = false } = {}) {
  let i = idx;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\r' || (!stopAtNewline && ch === '\n')) {
      i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      if (i < n) i += 2;
      continue;
    }
    break;
  }
  return i;
}

function skipString(src, idx) {
  const q = src[idx];
  let i = idx + 1;
  const n = src.length;
  while (i < n) {
    if (src[i] === '\\') {
      i += 2;
      continue;
    }
    if (src[i] === q) return i + 1;
    i += 1;
  }
  return n;
}

function skipTemplateLiteral(src, idx) {
  let i = idx + 1;
  const n = src.length;
  while (i < n) {
    if (src[i] === '\\') {
      i += 2;
      continue;
    }
    if (src[i] === '`') return i + 1;
    if (src[i] === '$' && src[i + 1] === '{') {
      i = skipBalanced(src, i + 1, '{', '}');
      continue;
    }
    i += 1;
  }
  return n;
}

function skipRegexLiteral(src, idx) {
  let i = idx + 1;
  const n = src.length;
  let inClass = false;
  while (i < n) {
    const ch = src[i];
    if (ch === '\\') {
      i += 2;
      continue;
    }
    if (ch === '\n' || ch === '\r') return idx + 1; // invalid regex literal -> treat as division
    if (ch === '[') {
      inClass = true;
    } else if (ch === ']') {
      inClass = false;
    } else if (ch === '/' && !inClass) {
      i += 1;
      while (i < n && /[a-z]/i.test(src[i])) i += 1;
      return i;
    }
    i += 1;
  }
  return idx + 1;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'typeof',
  'void',
  'delete',
  'in',
  'of',
  'instanceof',
  'new',
  'yield',
  'await',
  'else',
  'do'
]);

function canStartRegex(prevChar, prevWord) {
  if (!prevChar) return true;
  if ('=([{:;,?!&|^+-*%<>~'.includes(prevChar)) return true;
  if (prevWord && REGEX_PRECEDING_KEYWORDS.has(prevWord)) return true;
  return false;
}

function skipBalanced(src, idx, openCh, closeCh) {
  let i = idx + 1;
  let depth = 1;
  const n = src.length;
  let prevChar = openCh;
  let prevWord = '';
  while (i < n && depth > 0) {
    const ch = src[i];
    if (ch === '\'' || ch === '"') {
      i = skipString(src, i);
      prevChar = '"';
      prevWord = '';
      continue;
    }
    if (ch === '`') {
      i = skipTemplateLiteral(src, i);
      prevChar = '`';
      prevWord = '';
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      if (i < n) i += 2;
      continue;
    }
    if (ch === '/' && canStartRegex(prevChar, prevWord)) {
      const end = skipRegexLiteral(src, i);
      if (end > i + 1) {
        i = end;
        prevChar = '0';
        prevWord = '';
        continue;
      }
    }
    if (ch === openCh) depth += 1;
    else if (ch === closeCh) depth -= 1;
    if (IDENT_START.test(ch)) {
      const id = readIdent(src, i);
      if (id) {
        prevWord = id.name;
        prevChar = id.name[id.name.length - 1];
        i = id.end;
        continue;
      }
    }
    if (!/\s/.test(ch)) {
      prevChar = ch;
      prevWord = '';
    }
    i += 1;
  }
  return i;
}

function readIdent(src, idx) {
  if (idx >= src.length || !IDENT_START.test(src[idx])) return null;
  let end = idx + 1;
  while (end < src.length && IDENT_CONT.test(src[end])) end += 1;
  return { name: src.slice(idx, end), end };
}

function readStringLiteral(src, idx) {
  const ch = src[idx];
  if (ch !== '\'' && ch !== '"') return null;
  const end = skipString(src, idx);
  return { raw: src.slice(idx, end), value: src.slice(idx + 1, end - 1), end };
}

function matchKeyword(src, idx, kw) {
  if (!src.startsWith(kw, idx)) return false;
  return isWordBoundary(src, idx - 1) && isWordBoundary(src, idx + kw.length);
}

/**
 * Skips an initializer expression inside a destructuring default or variable declarator
 * until a top-level `,`, `;`, `}`, `]`, or statement-ending newline is reached.
 */
function skipInitializerExpr(src, idx, stopChars) {
  let i = idx;
  const n = src.length;
  let paren = 0;
  let brace = 0;
  let bracket = 0;
  let prevChar = '=';
  let prevWord = '';
  while (i < n) {
    const ch = src[i];
    if (ch === '\'' || ch === '"') {
      i = skipString(src, i);
      prevChar = '"';
      prevWord = '';
      continue;
    }
    if (ch === '`') {
      i = skipTemplateLiteral(src, i);
      prevChar = '`';
      prevWord = '';
      continue;
    }
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      if (i < n) i += 2;
      continue;
    }
    if (ch === '/' && canStartRegex(prevChar, prevWord)) {
      const end = skipRegexLiteral(src, i);
      if (end > i + 1) {
        i = end;
        prevChar = '0';
        prevWord = '';
        continue;
      }
    }
    if (paren === 0 && brace === 0 && bracket === 0) {
      if (ch !== '\n' && stopChars.has(ch)) return i;
      if (ch === '\n' && stopChars.has('\n')) {
        // Continue across newlines after infix/assignment/arrow operators or when next token is a continuation
        if (!'=([{:?,+-*&|>/%<^!~'.includes(prevChar)) {
          const next = skipSpacesAndComments(src, i + 1);
          const nc = src[next];
          if (!nc || (nc !== ',' && nc !== '.' && nc !== '?' && nc !== '+' && nc !== '-' && nc !== '*' && nc !== '/' && nc !== '&' && nc !== '|' && nc !== ':')) {
            return i;
          }
        }
      }
    }
    if (ch === '(') paren += 1;
    else if (ch === ')') paren = Math.max(0, paren - 1);
    else if (ch === '{') brace += 1;
    else if (ch === '}') {
      if (brace === 0 && stopChars.has('}')) return i;
      brace = Math.max(0, brace - 1);
    } else if (ch === '[') bracket += 1;
    else if (ch === ']') {
      if (bracket === 0 && stopChars.has(']')) return i;
      bracket = Math.max(0, bracket - 1);
    }
    if (IDENT_START.test(ch)) {
      const id = readIdent(src, i);
      if (id) {
        prevWord = id.name;
        prevChar = id.name[id.name.length - 1];
        i = id.end;
        continue;
      }
    }
    if (!/\s/.test(ch)) {
      prevChar = ch;
      prevWord = '';
    }
    i += 1;
  }
  return i;
}

/**
 * Recursively parses a JS binding pattern (`id`, `{ a, b: c = 1, ...r }`, `[x, y = 2, ...r]`)
 * and appends every bound identifier name into `outNames`.
 */
function parseBindingPattern(src, idx, outNames) {
  let i = skipSpacesAndComments(src, idx);
  const ch = src[i];
  if (ch === '{') {
    i += 1;
    while (i < src.length) {
      const iterStart = i;
      i = skipSpacesAndComments(src, i);
      if (src[i] === '}') return i + 1;
      if (src[i] === ',') {
        i += 1;
        continue;
      }
      if (src.startsWith('...', i)) {
        i = parseBindingPattern(src, i + 3, outNames);
        if (i <= iterStart) i = iterStart + 1;
        continue;
      }
      // Property key: computed `[expr]`, string literal, number, or identifier
      let keyIdent = null;
      if (src[i] === '[') {
        i = skipBalanced(src, i, '[', ']');
      } else if (src[i] === '\'' || src[i] === '"') {
        i = skipString(src, i);
      } else {
        const id = readIdent(src, i);
        if (id) {
          keyIdent = id.name;
          i = id.end;
        } else {
          // numeric key or unexpected token
          while (i < src.length && !/[:,=}\s]/.test(src[i])) i += 1;
        }
      }
      i = skipSpacesAndComments(src, i);
      if (src[i] === ':') {
        i = parseBindingPattern(src, i + 1, outNames);
        i = skipSpacesAndComments(src, i);
      } else if (keyIdent) {
        outNames.push(keyIdent);
      }
      if (src[i] === '=') {
        i = skipInitializerExpr(src, i + 1, new Set([',', '}']));
      }
      if (src[i] === ',') i += 1;
      if (i <= iterStart) i = iterStart + 1;
    }
    return i;
  }
  if (ch === '[') {
    i += 1;
    while (i < src.length) {
      const iterStart = i;
      i = skipSpacesAndComments(src, i);
      if (src[i] === ']') return i + 1;
      if (src[i] === ',') {
        i += 1;
        continue;
      }
      if (src.startsWith('...', i)) {
        i = parseBindingPattern(src, i + 3, outNames);
      } else {
        i = parseBindingPattern(src, i, outNames);
      }
      i = skipSpacesAndComments(src, i);
      if (src[i] === '=') {
        i = skipInitializerExpr(src, i + 1, new Set([',', ']']));
      }
      if (src[i] === ',') i += 1;
      if (i <= iterStart) i = iterStart + 1;
    }
    return i;
  }
  const id = readIdent(src, i);
  if (id) {
    outNames.push(id.name);
    return id.end;
  }
  return i;
}

function collectVarDeclarationNames(src, afterKindIdx) {
  const names = [];
  let i = afterKindIdx;
  const stopSet = new Set([',', ';', '\n']);
  while (i < src.length) {
    i = parseBindingPattern(src, i, names);
    i = skipSpacesAndComments(src, i, { stopAtNewline: true });
    if (src[i] === '=') {
      i = skipInitializerExpr(src, i + 1, stopSet);
    }
    i = skipSpacesAndComments(src, i, { stopAtNewline: true });
    if (src[i] === ',') {
      i += 1;
      continue;
    }
    break;
  }
  return names;
}

function parseNamedList(inner) {
  return inner
    .split(',')
    .map((p) => p.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '').trim())
    .filter(Boolean)
    .map((part) => {
      const m = /^([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)$/.exec(part);
      return m ? { local: m[1], alias: m[2] } : { local: part, alias: part };
    });
}

function consumeOptionalSemi(src, idx) {
  const i = skipSpacesAndComments(src, idx, { stopAtNewline: true });
  return src[i] === ';' ? i + 1 : idx;
}

export function transpileEsmToCjs(source) {
  let out = '';
  let i = 0;
  const n = source.length;
  let braceDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  let atStmtStart = true;
  let hasExports = false;
  let seq = 0;
  let prevChar = '';
  let prevWord = '';
  const deferredExports = [];
  const deferredMappedExports = [];
  const defaultBindings = [];

  while (i < n) {
    const ch = source[i];

    // Preserve comments verbatim
    if (ch === '/' && source[i + 1] === '/') {
      const start = i;
      i += 2;
      while (i < n && source[i] !== '\n') i += 1;
      out += source.slice(start, i);
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      const start = i;
      i += 2;
      while (i < n && !(source[i] === '*' && source[i + 1] === '/')) i += 1;
      if (i < n) i += 2;
      out += source.slice(start, i);
      continue;
    }
    // Preserve strings & template literals verbatim
    if (ch === '\'' || ch === '"') {
      const end = skipString(source, i);
      out += source.slice(i, end);
      i = end;
      atStmtStart = false;
      prevChar = '"';
      prevWord = '';
      continue;
    }
    if (ch === '`') {
      const end = skipTemplateLiteral(source, i);
      out += source.slice(i, end);
      i = end;
      atStmtStart = false;
      prevChar = '`';
      prevWord = '';
      continue;
    }
    // Preserve RegExp literals verbatim so quotes/braces inside `/.../` never desync scanner
    if (ch === '/' && (atStmtStart || canStartRegex(prevChar, prevWord))) {
      const end = skipRegexLiteral(source, i);
      if (end > i + 1) {
        out += source.slice(i, end);
        i = end;
        atStmtStart = false;
        prevChar = '0';
        prevWord = '';
        continue;
      }
    }

    // Track whitespace / statement boundaries
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      out += ch;
      i += 1;
      if (ch === ';') {
        prevChar = ';';
        prevWord = '';
      }
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        atStmtStart = true;
      }
      continue;
    }

    // Top-level ESM statements
    if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0 && atStmtStart) {
      if (matchKeyword(source, i, 'import')) {
        const afterKw = skipSpacesAndComments(source, i + 6);
        // Ignore dynamic `import(...)` and `import.meta`
        if (source[afterKw] !== '(' && source[afterKw] !== '.') {
          let p = afterKw;
          // 1) import 'spec'
          const directSpec = readStringLiteral(source, p);
          if (directSpec) {
            out += `require(${directSpec.raw});`;
            i = consumeOptionalSemi(source, directSpec.end);
            atStmtStart = true;
            continue;
          }
          let defName = null;
          let nsName = null;
          let namedEntries = null;

          if (source[p] === '*') {
            p = skipSpacesAndComments(source, p + 1);
            if (matchKeyword(source, p, 'as')) {
              p = skipSpacesAndComments(source, p + 2);
              const id = readIdent(source, p);
              if (id) {
                nsName = id.name;
                p = id.end;
              }
            }
          } else if (source[p] === '{') {
            const closeIdx = skipBalanced(source, p, '{', '}');
            namedEntries = parseNamedList(source.slice(p + 1, closeIdx - 1));
            p = closeIdx;
          } else {
            const id = readIdent(source, p);
            if (id) {
              defName = id.name;
              p = skipSpacesAndComments(source, id.end);
              if (source[p] === ',') {
                p = skipSpacesAndComments(source, p + 1);
                if (source[p] === '*') {
                  p = skipSpacesAndComments(source, p + 1);
                  if (matchKeyword(source, p, 'as')) {
                    p = skipSpacesAndComments(source, p + 2);
                    const nsId = readIdent(source, p);
                    if (nsId) {
                      nsName = nsId.name;
                      p = nsId.end;
                    }
                  }
                } else if (source[p] === '{') {
                  const closeIdx = skipBalanced(source, p, '{', '}');
                  namedEntries = parseNamedList(source.slice(p + 1, closeIdx - 1));
                  p = closeIdx;
                }
              }
            }
          }

          p = skipSpacesAndComments(source, p);
          if (matchKeyword(source, p, 'from')) {
            p = skipSpacesAndComments(source, p + 4);
            const spec = readStringLiteral(source, p);
            if (spec) {
              const tmp = `__mp_imp_${seq++}`;
              const parts = [`const ${tmp} = require(${spec.raw});`];
              if (defName) {
                parts.push(`const ${defName} = (${tmp} && ${tmp}.__esModule ? ${tmp}.default : ${tmp});`);
              }
              if (nsName) {
                parts.push(`const ${nsName} = ${tmp};`);
              }
              if (namedEntries && namedEntries.length > 0) {
                const bindings = namedEntries.map((e) => (e.local === e.alias ? e.local : `${e.local}: ${e.alias}`)).join(', ');
                parts.push(`const { ${bindings} } = ${tmp};`);
              }
              out += parts.join(' ');
              i = consumeOptionalSemi(source, spec.end);
              atStmtStart = true;
              continue;
            }
          }
        }
      }

      if (matchKeyword(source, i, 'export')) {
        const afterKw = skipSpacesAndComments(source, i + 6);
        hasExports = true;

        // 1) export * [as ns] from 'spec'
        if (source[afterKw] === '*') {
          let p = skipSpacesAndComments(source, afterKw + 1);
          let nsAlias = null;
          if (matchKeyword(source, p, 'as')) {
            p = skipSpacesAndComments(source, p + 2);
            const id = readIdent(source, p);
            if (id) {
              nsAlias = id.name;
              p = skipSpacesAndComments(source, id.end);
            }
          }
          if (matchKeyword(source, p, 'from')) {
            p = skipSpacesAndComments(source, p + 4);
            const spec = readStringLiteral(source, p);
            if (spec) {
              if (nsAlias) {
                out += `exports[${JSON.stringify(nsAlias)}] = require(${spec.raw});`;
              } else {
                const tmp = `__mp_star_${seq++}`;
                out += `const ${tmp} = require(${spec.raw}); for (const __k of Object.keys(${tmp})) { if (__k !== 'default' && __k !== '__esModule') exports[__k] = ${tmp}[__k]; }`;
              }
              i = consumeOptionalSemi(source, spec.end);
              atStmtStart = true;
              continue;
            }
          }
        }

        // 2) export { ... } [from 'spec']
        if (source[afterKw] === '{') {
          const closeIdx = skipBalanced(source, afterKw, '{', '}');
          const entries = parseNamedList(source.slice(afterKw + 1, closeIdx - 1));
          let p = skipSpacesAndComments(source, closeIdx);
          if (matchKeyword(source, p, 'from')) {
            p = skipSpacesAndComments(source, p + 4);
            const spec = readStringLiteral(source, p);
            if (spec) {
              const tmp = `__mp_reexp_${seq++}`;
              const assigns = entries
                .map((e) => {
                  const valExpr =
                    e.local === 'default'
                      ? `(${tmp} && ${tmp}.__esModule ? ${tmp}.default : ${tmp})`
                      : `${tmp}[${JSON.stringify(e.local)}]`;
                  return `exports[${JSON.stringify(e.alias)}] = ${valExpr};`;
                })
                .join(' ');
              out += `const ${tmp} = require(${spec.raw}); ${assigns}`;
              i = consumeOptionalSemi(source, spec.end);
              atStmtStart = true;
              continue;
            }
          } else {
            for (const e of entries) {
              deferredMappedExports.push(e);
            }
            i = consumeOptionalSemi(source, closeIdx);
            atStmtStart = true;
            continue;
          }
        }

        // 3) export default ...
        if (matchKeyword(source, afterKw, 'default')) {
          const afterDef = skipSpacesAndComments(source, afterKw + 7);
          // Preserve local binding for `export default [async] function Name` and `export default class Name`
          let declPos = afterDef;
          let isAsync = false;
          if (matchKeyword(source, declPos, 'async')) {
            const nextPos = skipSpacesAndComments(source, declPos + 5);
            if (matchKeyword(source, nextPos, 'function')) {
              isAsync = true;
              declPos = nextPos;
            }
          }
          if (matchKeyword(source, declPos, 'function')) {
            let namePos = skipSpacesAndComments(source, declPos + 8);
            if (source[namePos] === '*') namePos = skipSpacesAndComments(source, namePos + 1);
            const id = readIdent(source, namePos);
            if (id) {
              defaultBindings.push(id.name);
              // Drop `export default ` so the named function declaration stays in module scope
              i = afterDef;
              atStmtStart = false;
              continue;
            }
          } else if (!isAsync && matchKeyword(source, declPos, 'class')) {
            const namePos = skipSpacesAndComments(source, declPos + 5);
            const id = readIdent(source, namePos);
            if (id) {
              defaultBindings.push(id.name);
              i = afterDef;
              atStmtStart = false;
              continue;
            }
          }
          out += 'exports.default = ';
          i = afterDef;
          atStmtStart = false;
          prevChar = '=';
          prevWord = '';
          continue;
        }

        // 4) export [async] function Name / export class Name
        let declPos = afterKw;
        if (matchKeyword(source, declPos, 'async')) {
          const nextPos = skipSpacesAndComments(source, declPos + 5);
          if (matchKeyword(source, nextPos, 'function')) declPos = nextPos;
        }
        if (matchKeyword(source, declPos, 'function')) {
          let namePos = skipSpacesAndComments(source, declPos + 8);
          if (source[namePos] === '*') namePos = skipSpacesAndComments(source, namePos + 1);
          const id = readIdent(source, namePos);
          if (id) {
            deferredExports.push(id.name);
            i = afterKw;
            atStmtStart = false;
            continue;
          }
        }
        if (matchKeyword(source, afterKw, 'class')) {
          const namePos = skipSpacesAndComments(source, afterKw + 5);
          const id = readIdent(source, namePos);
          if (id) {
            deferredExports.push(id.name);
            i = afterKw;
            atStmtStart = false;
            continue;
          }
        }

        // 5) export const | let | var <declarators>
        for (const kind of ['const', 'let', 'var']) {
          if (matchKeyword(source, afterKw, kind)) {
            const names = collectVarDeclarationNames(source, afterKw + kind.length);
            for (const name of names) deferredExports.push(name);
            i = afterKw;
            atStmtStart = false;
            break;
          }
        }
        if (i === afterKw) continue;
      }
    }

    // Track nesting depth & last token for regex-vs-division disambiguation
    if (IDENT_START.test(ch)) {
      const id = readIdent(source, i);
      if (id) {
        out += id.name;
        prevWord = id.name;
        prevChar = id.name[id.name.length - 1];
        i = id.end;
        atStmtStart = false;
        continue;
      }
    }
    if (ch === '{') braceDepth += 1;
    else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
      if (braceDepth === 0 && parenDepth === 0 && bracketDepth === 0) {
        out += ch;
        prevChar = '}';
        prevWord = '';
        i += 1;
        atStmtStart = true;
        continue;
      }
    } else if (ch === '(') parenDepth += 1;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth += 1;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);

    out += ch;
    prevChar = ch;
    prevWord = '';
    i += 1;
    atStmtStart = false;
  }

  const footer = [];
  if (hasExports) {
    footer.push('Object.defineProperty(exports, "__esModule", { value: true });');
  }
  for (const name of new Set(deferredExports)) {
    footer.push(`exports[${JSON.stringify(name)}] = ${name};`);
  }
  for (const e of deferredMappedExports) {
    footer.push(`exports[${JSON.stringify(e.alias)}] = ${e.local};`);
  }
  for (const defName of defaultBindings) {
    footer.push(`exports.default = ${defName};`);
  }
  return footer.length > 0 ? `${out}\n${footer.join('\n')}` : out;
}
