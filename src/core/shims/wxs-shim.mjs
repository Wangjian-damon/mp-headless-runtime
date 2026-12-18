/**
 * Clean-room WXS lexical tokenizer & semantic transformer.
 */

const WXS_CTOR_HELPER_NAME = '__mpcoreWxsCtorName';
const WXS_CTOR_HELPER_DECL =
  `\n;function ${WXS_CTOR_HELPER_NAME}(value,opt){` +
  `if(value===null||value===void 0)return opt?void 0:value;` +
  `var kind=typeof value;` +
  `if(kind==='string')return 'String';` +
  `if(kind==='number')return 'Number';` +
  `if(kind==='boolean')return 'Boolean';` +
  `if(kind==='function')return 'Function';` +
  `if(kind==='object'){` +
  `if(Array.isArray(value))return 'Array';` +
  `var tag=Object.prototype.toString.call(value);` +
  `if(tag==='[object Array]')return 'Array';` +
  `if(tag==='[object Date]')return 'Date';` +
  `if(tag==='[object RegExp]')return 'RegExp';` +
  `return 'Object';` +
  `}` +
  `return Object.prototype.toString.call(value).slice(8,-1);` +
  `}\n`;

const WXS_NON_VALUE_KEYWORDS = new Set([
  'return',
  'typeof',
  'void',
  'delete',
  'throw',
  'in',
  'instanceof',
  'case',
  'else',
  'do',
  'new',
  'var',
  'let',
  'const',
  'function',
  'if',
  'for',
  'while',
  'switch',
  'with',
  'try',
  'catch',
  'finally',
  'break',
  'continue',
  'default',
  'debugger',
  'export',
  'import',
  'yield',
  'await',
  'of'
]);

const WXS_CONTROL_PAREN_KEYWORDS = new Set(['if', 'while', 'for', 'with', 'catch', 'switch']);

const WXS_REGEX_PRECEDING_KEYWORDS = new Set([
  'return',
  'typeof',
  'void',
  'delete',
  'throw',
  'in',
  'instanceof',
  'case',
  'else',
  'do',
  'new',
  'yield',
  'await',
  'of'
]);

const WXS_ASSIGN_OPS = new Set([
  '=',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '<<=',
  '>>=',
  '>>>=',
  '&=',
  '|=',
  '^=',
  '++',
  '--'
]);

const WXS_MULTI_PUNCTS = [
  '>>>=',
  '===',
  '!==',
  '>>>',
  '<<=',
  '>>=',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '++',
  '--',
  '<<',
  '>>',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^=',
  '?.',
  '??'
];

function isWxsTrivia(tok) {
  return tok.type === 'ws' || tok.type === 'comment';
}

function canStartWxsRegex(prevSig) {
  if (!prevSig) return true;
  if (prevSig.type === 'ident') return WXS_REGEX_PRECEDING_KEYWORDS.has(prevSig.value);
  if (prevSig.type === 'punct') {
    return prevSig.value !== ')' && prevSig.value !== ']' && prevSig.value !== '++' && prevSig.value !== '--';
  }
  return false;
}

function tokenizeWxs(source) {
  const tokens = [];
  const len = source.length;
  let i = 0;
  let prevSig = null;

  const push = (type, value) => {
    const tok = { type, value };
    tokens.push(tok);
    if (!isWxsTrivia(tok)) prevSig = tok;
  };

  while (i < len) {
    const ch = source[i];

    // Whitespace
    if (/\s/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /\s/.test(source[i])) i += 1;
      push('ws', source.slice(start, i));
      continue;
    }

    // Comments: // ... or /* ... */
    if (ch === '/' && i + 1 < len) {
      const next = source[i + 1];
      if (next === '/') {
        const start = i;
        i += 2;
        while (i < len && source[i] !== '\n' && source[i] !== '\r') i += 1;
        push('comment', source.slice(start, i));
        continue;
      }
      if (next === '*') {
        const start = i;
        const end = source.indexOf('*/', i + 2);
        i = end === -1 ? len : end + 2;
        push('comment', source.slice(start, i));
        continue;
      }
      // Possible regex literal (WXS forbids them, but handle gracefully if present)
      if (canStartWxsRegex(prevSig)) {
        let j = i + 1;
        let inClass = false;
        let closed = false;
        while (j < len) {
          const c = source[j];
          if (c === '\n' || c === '\r') break;
          if (c === '\\') {
            j += 2;
            continue;
          }
          if (c === '[') inClass = true;
          else if (c === ']') inClass = false;
          else if (c === '/' && !inClass) {
            j += 1;
            while (j < len && /[a-z]/i.test(source[j])) j += 1;
            closed = true;
            break;
          }
          j += 1;
        }
        if (closed) {
          push('regex', source.slice(i, j));
          i = j;
          continue;
        }
      }
    }

    // String literals '...' or "..."
    if (ch === "'" || ch === '"') {
      const start = i;
      const quote = ch;
      i += 1;
      while (i < len) {
        const c = source[i];
        if (c === '\\') {
          i += source[i + 1] === '\r' && source[i + 2] === '\n' ? 3 : 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          break;
        }
        if (c === '\n' || c === '\r') break;
        i += 1;
      }
      push('string', source.slice(start, i));
      continue;
    }

    // Identifier
    if (/[A-Za-z_$]/.test(ch)) {
      const start = i;
      i += 1;
      while (i < len && /[\w$]/.test(source[i])) i += 1;
      push('ident', source.slice(start, i));
      continue;
    }

    // Number literal (hex, decimal, float, exponent; keep trailing member `.` separate on `123..constructor`)
    if (/[0-9]/.test(ch) || (ch === '.' && i + 1 < len && /[0-9]/.test(source[i + 1]))) {
      const start = i;
      if (ch === '0' && (source[i + 1] === 'x' || source[i + 1] === 'X')) {
        i += 2;
        while (i < len && /[0-9a-fA-F]/.test(source[i])) i += 1;
      } else {
        while (i < len && /[0-9]/.test(source[i])) i += 1;
        if (i < len && source[i] === '.' && !/[A-Za-z_$]/.test(source[i + 1] || '')) {
          i += 1;
          while (i < len && /[0-9]/.test(source[i])) i += 1;
        }
        if (i < len && (source[i] === 'e' || source[i] === 'E')) {
          let k = i + 1;
          if (source[k] === '+' || source[k] === '-') k += 1;
          if (k < len && /[0-9]/.test(source[k])) {
            i = k + 1;
            while (i < len && /[0-9]/.test(source[i])) i += 1;
          }
        }
      }
      push('number', source.slice(start, i));
      continue;
    }

    // Multi-char punctuators
    let matchedPunct = '';
    for (const op of WXS_MULTI_PUNCTS) {
      if (source.startsWith(op, i)) {
        matchedPunct = op;
        break;
      }
    }
    if (matchedPunct) {
      push('punct', matchedPunct);
      i += matchedPunct.length;
      continue;
    }

    // Single-char punctuator / other
    push('punct', ch);
    i += 1;
  }

  return tokens;
}

/**
 * Preserves WeChat WXS regex escape semantics inside `getRegExp(pattern[, flags])` string literals:
 *  - Converts unescaped regex escapes (e.g. `\1`..`\9` backreferences, `\w`/`\W`/`\d`/`\D`/`\s`/`\S`/`\b`/`\B`,
 *    `\.`, `\+`, etc.) to `\\...` so Node/V8 does not drop the backslash or misparse `\1` as octal / strict error.
 *  - Keeps already double-escaped sequences (`\\`, `\\d`, `\\1`), quote escapes (`\'`, `\"`), and valid JS+RegExp
 *    escapes (`\n`, `\r`, `\t`, `\f`, `\v`, `\0` non-octal, `\xHH`, `\uHHHH`) untouched — avoiding double-escaping.
 */
function normalizeWxsRegExpStringLiteral(tokenValue) {
  if (tokenValue.length < 2) return tokenValue;
  const quote = tokenValue[0];
  if ((quote !== '"' && quote !== "'") || tokenValue[tokenValue.length - 1] !== quote) {
    return tokenValue;
  }
  const raw = tokenValue.slice(1, -1);
  if (!raw.includes('\\')) return tokenValue;

  let out = '';
  let changed = false;
  let k = 0;
  const len = raw.length;

  while (k < len) {
    if (raw[k] !== '\\') {
      out += raw[k];
      k += 1;
      continue;
    }
    if (k + 1 >= len) {
      out += '\\';
      k += 1;
      continue;
    }
    const next = raw[k + 1];

    // 1) Already-escaped backslash `\\`: preserve verbatim so `\\d` / `\\1` / `\\\\` are never double-escaped
    if (next === '\\') {
      out += '\\\\';
      k += 2;
      continue;
    }
    // 2) Quote escapes `\'` / `\"`: preserve as single backslash so JS resolves to `'` / `"`
    if (next === "'" || next === '"') {
      out += '\\' + next;
      k += 2;
      continue;
    }
    // 3) Line continuations
    if (next === '\n') {
      out += '\\\n';
      k += 2;
      continue;
    }
    if (next === '\r') {
      if (raw[k + 2] === '\n') {
        out += '\\\r\n';
        k += 3;
      } else {
        out += '\\\r';
        k += 2;
      }
      continue;
    }
    // 4) Standard JS escapes with identical meaning in RegExp
    if (next === 'n' || next === 'r' || next === 't' || next === 'f' || next === 'v') {
      out += '\\' + next;
      k += 2;
      continue;
    }
    // 5) `\0` (non-octal NUL) vs `\0[0-9]` (legacy octal — strict-mode SyntaxError)
    if (next === '0') {
      if (k + 2 < len && raw[k + 2] >= '0' && raw[k + 2] <= '9') {
        out += '\\\\0';
        changed = true;
      } else {
        out += '\\0';
      }
      k += 2;
      continue;
    }
    // 6) Hex escape `\xHH`
    if (next === 'x' && /^[0-9a-fA-F]{2}/.test(raw.slice(k + 2, k + 4))) {
      out += '\\x';
      k += 2;
      continue;
    }
    // 7) Unicode escape `\uHHHH`
    if (next === 'u' && /^[0-9a-fA-F]{4}/.test(raw.slice(k + 2, k + 6))) {
      out += '\\u';
      k += 2;
      continue;
    }
    // 8) Regex backreferences (`\1`..`\9`), word boundary (`\b`), character classes (`\w`, `\W`, `\d`, `\s`, ...)
    //    and regex metacharacter escapes (`\.`, `\+`, `\*`, `\(`, ...): preserve backslash for RegExp!
    out += '\\\\' + next;
    changed = true;
    k += 2;
  }

  return changed ? `${quote}${out}${quote}` : tokenValue;
}

function nextSigIndex(tokens, from) {
  for (let idx = from; idx < tokens.length; idx += 1) {
    if (!isWxsTrivia(tokens[idx])) return idx;
  }
  return -1;
}

function prevSigIndex(tokens, from) {
  for (let idx = from; idx >= 0; idx -= 1) {
    if (!isWxsTrivia(tokens[idx])) return idx;
  }
  return -1;
}

function findMatchingOpenDelim(tokens, closeIdx) {
  const closeVal = tokens[closeIdx].value;
  const openVal = closeVal === ')' ? '(' : closeVal === ']' ? '[' : '{';
  let depth = 0;
  for (let idx = closeIdx; idx >= 0; idx -= 1) {
    const t = tokens[idx];
    if (t.type !== 'punct') continue;
    if (t.value === closeVal) depth += 1;
    else if (t.value === openVal) {
      depth -= 1;
      if (depth === 0) return idx;
    }
  }
  return -1;
}

function isControlHeaderParen(tokens, closeParenIdx) {
  const openIdx = findMatchingOpenDelim(tokens, closeParenIdx);
  if (openIdx === -1) return false;
  const beforeIdx = prevSigIndex(tokens, openIdx - 1);
  if (beforeIdx === -1) return false;
  const beforeTok = tokens[beforeIdx];
  return beforeTok.type === 'ident' && WXS_CONTROL_PAREN_KEYWORDS.has(beforeTok.value);
}

const WXS_EXPR_PREFIX_KEYWORDS = new Set([
  'return',
  'typeof',
  'void',
  'delete',
  'throw',
  'in',
  'instanceof',
  'case',
  'new',
  'yield',
  'await'
]);

const WXS_EXPR_PREFIX_PUNCTS = new Set([
  '=',
  '(',
  '[',
  ',',
  ':',
  '?',
  '&&',
  '||',
  '!',
  '~',
  '+',
  '-',
  '*',
  '/',
  '%',
  '==',
  '===',
  '!=',
  '!==',
  '<',
  '<=',
  '>',
  '>=',
  '&',
  '|',
  '^',
  '+=',
  '-=',
  '*=',
  '/=',
  '%=',
  '&=',
  '|=',
  '^='
]);

function isObjectLiteralBrace(tokens, openBraceIdx) {
  const beforeIdx = prevSigIndex(tokens, openBraceIdx - 1);
  if (beforeIdx === -1) return false;
  const before = tokens[beforeIdx];
  if (before.type === 'punct') return WXS_EXPR_PREFIX_PUNCTS.has(before.value);
  if (before.type === 'ident') return WXS_EXPR_PREFIX_KEYWORDS.has(before.value);
  return false;
}

function findPrecedingMemberExprStart(outTokens) {
  let pos = prevSigIndex(outTokens, outTokens.length - 1);
  let exprStart = -1;

  while (pos >= 0) {
    const tok = outTokens[pos];

    if (tok.type === 'ident') {
      const before = prevSigIndex(outTokens, pos - 1);
      const isPropertyAfterDot =
        before !== -1 &&
        outTokens[before].type === 'punct' &&
        (outTokens[before].value === '.' || outTokens[before].value === '?.');
      if (!isPropertyAfterDot && WXS_NON_VALUE_KEYWORDS.has(tok.value)) return exprStart;
      exprStart = pos;
      if (isPropertyAfterDot) {
        const lhs = prevSigIndex(outTokens, before - 1);
        if (lhs !== -1) {
          pos = lhs;
          continue;
        }
      }
      if (before !== -1 && outTokens[before].type === 'ident' && outTokens[before].value === 'new') {
        exprStart = before;
      }
      return exprStart;
    }

    if (tok.type === 'string' || tok.type === 'number' || tok.type === 'regex') {
      return pos;
    }

    if (tok.type === 'punct' && (tok.value === ')' || tok.value === ']' || tok.value === '}')) {
      if (tok.value === ')' && isControlHeaderParen(outTokens, pos)) {
        return exprStart;
      }
      const openPos = findMatchingOpenDelim(outTokens, pos);
      if (openPos === -1) return exprStart;

      // Object literal `{...}` only valid in expression position (never a block/function body)
      if (tok.value === '}') {
        return isObjectLiteralBrace(outTokens, openPos) ? openPos : exprStart;
      }

      exprStart = openPos;

      // Check if `(...)` or `[...]` is a postfix call / computed property on a preceding expression
      const before = prevSigIndex(outTokens, openPos - 1);
      if (before !== -1) {
        const bTok = outTokens[before];
        if (bTok.type === 'punct' && bTok.value === '?.') {
          const beforeOpt = prevSigIndex(outTokens, before - 1);
          if (beforeOpt !== -1) {
            pos = beforeOpt;
            continue;
          }
        }
        const canChain =
          (bTok.type === 'ident' && !WXS_NON_VALUE_KEYWORDS.has(bTok.value)) ||
          (bTok.type === 'punct' && (bTok.value === ']' || (bTok.value === ')' && !isControlHeaderParen(outTokens, before)))) ||
          bTok.type === 'string' ||
          bTok.type === 'number';
        if (canChain) {
          pos = before;
          continue;
        }
        if (bTok.type === 'ident' && bTok.value === 'new') {
          exprStart = before;
        }
      }
      return exprStart;
    }

    return exprStart;
  }

  return exprStart;
}

const WXS_COMPARISON_PUNCTS = new Set(['==', '===', '!=', '!==', '<', '<=', '>', '>=']);

function collectRegExpPatternStringIndices(tokens, rawStart, rawEnd, outIndices) {
  let start = rawStart;
  while (start < rawEnd && isWxsTrivia(tokens[start])) start += 1;
  let end = rawEnd;
  while (end > start && isWxsTrivia(tokens[end - 1])) end -= 1;
  if (start >= end) return;

  // Unwrap balanced outer grouping parens `(...)`
  if (
    tokens[start].type === 'punct' &&
    tokens[start].value === '(' &&
    tokens[end - 1].type === 'punct' &&
    tokens[end - 1].value === ')'
  ) {
    let depth = 0;
    let wrapsAll = true;
    for (let k = start; k < end; k += 1) {
      const t = tokens[k];
      if (t.type === 'punct') {
        if (t.value === '(') depth += 1;
        else if (t.value === ')') {
          depth -= 1;
          if (depth === 0 && k < end - 1) {
            wrapsAll = false;
            break;
          }
        }
      }
    }
    if (wrapsAll) {
      collectRegExpPatternStringIndices(tokens, start + 1, end - 1, outIndices);
      return;
    }
  }

  // Scan top-level operators to distinguish result branches from condition/comparison operands
  let parenDepth = 0;
  let bracketDepth = 0;
  let braceDepth = 0;
  let ternaryQ = -1;
  let ternaryNest = 0;
  let ternaryColon = -1;
  const orSplits = [];
  let lastAndIdx = -1;
  const plusSplits = [];
  let hasComparison = false;

  for (let k = start; k < end; k += 1) {
    const t = tokens[k];
    if (t.type === 'punct') {
      if (t.value === '(') {
        parenDepth += 1;
        continue;
      }
      if (t.value === ')') {
        parenDepth = Math.max(0, parenDepth - 1);
        continue;
      }
      if (t.value === '[') {
        bracketDepth += 1;
        continue;
      }
      if (t.value === ']') {
        bracketDepth = Math.max(0, bracketDepth - 1);
        continue;
      }
      if (t.value === '{') {
        braceDepth += 1;
        continue;
      }
      if (t.value === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        continue;
      }
      if (parenDepth !== 0 || bracketDepth !== 0 || braceDepth !== 0) continue;

      if (t.value === '?') {
        if (ternaryQ === -1) ternaryQ = k;
        else ternaryNest += 1;
      } else if (t.value === ':' && ternaryQ !== -1) {
        if (ternaryNest === 0 && ternaryColon === -1) {
          ternaryColon = k;
        } else if (ternaryNest > 0) {
          ternaryNest -= 1;
        }
      } else if (ternaryQ === -1) {
        if (t.value === '||' || t.value === '??') orSplits.push(k);
        else if (t.value === '&&') lastAndIdx = k;
        else if (t.value === '+') plusSplits.push(k);
        else if (WXS_COMPARISON_PUNCTS.has(t.value)) hasComparison = true;
      }
    } else if (
      parenDepth === 0 &&
      bracketDepth === 0 &&
      braceDepth === 0 &&
      ternaryQ === -1 &&
      t.type === 'ident' &&
      (t.value === 'in' || t.value === 'instanceof')
    ) {
      hasComparison = true;
    }
  }

  // Ternary: ONLY inspect consequent & alternate (never the test condition before `?`)
  if (ternaryQ !== -1 && ternaryColon !== -1) {
    collectRegExpPatternStringIndices(tokens, ternaryQ + 1, ternaryColon, outIndices);
    collectRegExpPatternStringIndices(tokens, ternaryColon + 1, end, outIndices);
    return;
  }

  // Logical fallback (`a || '\\d+'`, `a ?? '\\d+'`)
  if (orSplits.length > 0) {
    let segStart = start;
    for (const sp of orSplits) {
      collectRegExpPatternStringIndices(tokens, segStart, sp, outIndices);
      segStart = sp + 1;
    }
    collectRegExpPatternStringIndices(tokens, segStart, end, outIndices);
    return;
  }

  // Logical guard (`cond && '\\d+'`): only the RHS yields the pattern value
  if (lastAndIdx !== -1) {
    collectRegExpPatternStringIndices(tokens, lastAndIdx + 1, end, outIndices);
    return;
  }

  // String concatenation (`'^' + '\\d+' + '$'`), excluding comparison expressions
  if (plusSplits.length > 0 && !hasComparison) {
    let segStart = start;
    for (const sp of plusSplits) {
      collectRegExpPatternStringIndices(tokens, segStart, sp, outIndices);
      segStart = sp + 1;
    }
    collectRegExpPatternStringIndices(tokens, segStart, end, outIndices);
    return;
  }

  // Single string literal operand
  if (start === end - 1 && tokens[start].type === 'string') {
    outIndices.push(start);
  }
}

function isPrecededByDeleteOrUpdate(outTokens, exprStart) {
  const prevIdx = prevSigIndex(outTokens, exprStart - 1);
  if (prevIdx === -1) return false;
  const prev = outTokens[prevIdx];
  if (prev.type === 'ident' && prev.value === 'delete') return true;
  if (prev.type === 'punct' && (prev.value === '++' || prev.value === '--')) return true;
  return false;
}

/**
 * Aligns WXS source semantics with real WeChat Mini Program WXS runtime without patching
 * `node_modules/@mpcore/simulator`:
 *  1) `expr.constructor` / `expr['constructor']` returns WeChat WXS constructor name strings
 *     (`"Object"`, `"Array"`, `"String"`, `"Number"`, `"Boolean"`, `"Date"`, `"RegExp"`, `"Function"`)
 *     including cross-realm `getDate()` / `getRegExp()` values inside Node `vm.Script`.
 *  2) `getRegExp(pattern[, flags])` preserves WXS single-backslash regex escapes (`\1`..`\9`, `\w`,
 *     `\W`, `\d`, `\s`, `\b`, `\.`, ...) while keeping already double-escaped JS patterns intact.
 */
export function transformWxsSemantics(source) {
  if (typeof source !== 'string' || source.length === 0) return source;
  if (!source.includes('constructor') && !source.includes('getRegExp')) return source;

  const tokens = tokenizeWxs(source);
  let changed = false;

  // Pass 1: Normalize first-argument string literals inside `getRegExp(pattern[, flags])`
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type !== 'ident' || tok.value !== 'getRegExp') continue;
    const prevIdx = prevSigIndex(tokens, i - 1);
    if (prevIdx !== -1) {
      const prev = tokens[prevIdx];
      if ((prev.type === 'punct' && prev.value === '.') || (prev.type === 'ident' && prev.value === 'function')) {
        continue;
      }
    }
    const openIdx = nextSigIndex(tokens, i + 1);
    if (openIdx === -1 || tokens[openIdx].type !== 'punct' || tokens[openIdx].value !== '(') continue;

    let parenDepth = 0;
    let bracketDepth = 0;
    let braceDepth = 0;
    let arg1End = tokens.length;
    for (let j = openIdx + 1; j < tokens.length; j += 1) {
      const t = tokens[j];
      if (t.type === 'punct') {
        if (t.value === '(') parenDepth += 1;
        else if (t.value === ')') {
          if (parenDepth === 0) {
            arg1End = j;
            break;
          }
          parenDepth -= 1;
        } else if (t.value === '[') bracketDepth += 1;
        else if (t.value === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        else if (t.value === '{') braceDepth += 1;
        else if (t.value === '}') braceDepth = Math.max(0, braceDepth - 1);
        else if (t.value === ',' && parenDepth === 0 && bracketDepth === 0 && braceDepth === 0) {
          arg1End = j;
          break;
        }
      }
    }
    const patternStrIndices = [];
    collectRegExpPatternStringIndices(tokens, openIdx + 1, arg1End, patternStrIndices);
    for (const strIdx of patternStrIndices) {
      const normalized = normalizeWxsRegExpStringLiteral(tokens[strIdx].value);
      if (normalized !== tokens[strIdx].value) {
        tokens[strIdx] = { type: 'string', value: normalized };
        changed = true;
      }
    }
  }

  // Pass 2: Rewrite `expr.constructor`, `expr?.constructor`, and `expr['constructor']` reads to `__mpcoreWxsCtorName(expr)`
  const outTokens = [];
  let usedCtorHelper = false;

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];

    // Match `.constructor` or `?.constructor`
    if (tok.type === 'punct' && (tok.value === '.' || tok.value === '?.')) {
      const isOptional = tok.value === '?.';
      const nameIdx = nextSigIndex(tokens, i + 1);
      if (nameIdx !== -1 && tokens[nameIdx].type === 'ident' && tokens[nameIdx].value === 'constructor') {
        const afterIdx = nextSigIndex(tokens, nameIdx + 1);
        const isWrite = afterIdx !== -1 && tokens[afterIdx].type === 'punct' && WXS_ASSIGN_OPS.has(tokens[afterIdx].value);
        if (!isWrite) {
          const exprStart = findPrecedingMemberExprStart(outTokens);
          if (exprStart !== -1 && !isPrecededByDeleteOrUpdate(outTokens, exprStart)) {
            outTokens.splice(
              exprStart,
              0,
              { type: 'ident', value: WXS_CTOR_HELPER_NAME },
              { type: 'punct', value: '(' }
            );
            if (isOptional) {
              outTokens.push({ type: 'punct', value: ',' }, { type: 'number', value: '1' });
            }
            outTokens.push({ type: 'punct', value: ')' });
            usedCtorHelper = true;
            changed = true;
            i = nameIdx;
            continue;
          }
        }
      }
    }

    // Match `expr['constructor']` / `expr["constructor"]`
    if (tok.type === 'punct' && tok.value === '[') {
      const keyIdx = nextSigIndex(tokens, i + 1);
      if (
        keyIdx !== -1 &&
        tokens[keyIdx].type === 'string' &&
        (tokens[keyIdx].value === "'constructor'" || tokens[keyIdx].value === '"constructor"')
      ) {
        const closeIdx = nextSigIndex(tokens, keyIdx + 1);
        if (closeIdx !== -1 && tokens[closeIdx].type === 'punct' && tokens[closeIdx].value === ']') {
          const afterIdx = nextSigIndex(tokens, closeIdx + 1);
          const isWrite = afterIdx !== -1 && tokens[afterIdx].type === 'punct' && WXS_ASSIGN_OPS.has(tokens[afterIdx].value);
          if (!isWrite) {
            const exprStart = findPrecedingMemberExprStart(outTokens);
            if (exprStart !== -1 && !isPrecededByDeleteOrUpdate(outTokens, exprStart)) {
              outTokens.splice(
                exprStart,
                0,
                { type: 'ident', value: WXS_CTOR_HELPER_NAME },
                { type: 'punct', value: '(' }
              );
              outTokens.push({ type: 'punct', value: ')' });
              usedCtorHelper = true;
              changed = true;
              i = closeIdx;
              continue;
            }
          }
        }
      }
    }

    outTokens.push(tok);
  }

  if (!changed) return source;
  let result = outTokens.map((t) => t.value).join('');
  if (usedCtorHelper && !result.includes(`function ${WXS_CTOR_HELPER_NAME}(`)) {
    result += WXS_CTOR_HELPER_DECL;
  }
  return result;
}
