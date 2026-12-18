/**
 * Fast Cached WXML Expression Compiler, Mustache Scanner & Evaluator
 * (`src/core/shims/fast-wxml-expr.mjs`).
 *
 * Zero-eval recursive-descent WXML expression parser & AST evaluator with LRU AST caching
 * and safe WXS function registry.
 */

export const BLOCKED_MEMBER_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const MAX_EXPR_CACHE_SIZE = 8192;
const exprAstCache = new Map();
const wxsFunctionRegistry = new WeakSet();
const wxsSandboxInvoker = new WeakMap();

export function registerWxsExports(value, visited = new Set(), invoker = null) {
  if (value == null || visited.has(value) || (typeof value !== "object" && typeof value !== "function")) {
    return;
  }
  visited.add(value);
  if (typeof value === "function") {
    wxsFunctionRegistry.add(value);
    if (typeof invoker === "function") {
      wxsSandboxInvoker.set(value, invoker);
    }
  }
  for (const v of Object.values(value)) {
    registerWxsExports(v, visited, invoker);
  }
}
// ============================================================================
// 1. WXML Mustache Span Scanner
// ============================================================================

export function findFirstMustacheEnd(input, openIdx) {
  if (typeof input !== 'string' || openIdx < 0 || input[openIdx] !== '{' || input[openIdx + 1] !== '{') {
    return -1;
  }
  const len = input.length;
  let p = openIdx + 2;
  let quote = '';
  let braceDepth = 0;
  while (p < len) {
    const ch = input[p];
    if (quote) {
      if (ch === '\\' && p + 1 < len) {
        p += 2;
        continue;
      }
      if (ch === quote) quote = '';
      p += 1;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') {
      quote = ch;
      p += 1;
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      p += 1;
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) {
        braceDepth -= 1;
        p += 1;
        continue;
      }
      if (input[p + 1] === '}') {
        return p + 2;
      }
    }
    p += 1;
  }
  return -1;
}

export function findMustacheSpans(input) {
  if (typeof input !== 'string' || !input.includes('{{')) return [];
  const spans = [];
  const len = input.length;
  let i = 0;
  while (i < len) {
    const start = input.indexOf('{{', i);
    if (start === -1) break;
    const end = findFirstMustacheEnd(input, start);
    if (end === -1) break;
    spans.push({
      start,
      end,
      expression: input.slice(start + 2, end - 2)
    });
    i = end;
  }
  return spans;
}

export function isMustacheOnlyValue(value) {
  if (typeof value !== 'string') return false;
  const trimmed = value.trim();
  if (!trimmed.startsWith('{{') || !trimmed.endsWith('}}')) return false;
  const spans = findMustacheSpans(trimmed);
  return spans.length === 1 && spans[0].start === 0 && spans[0].end === trimmed.length;
}

// ============================================================================
// 2. Recursive-Descent WXML Expression Tokenizer, Parser & Evaluator
// ============================================================================

const TK_EOF = 0;
const TK_ID = 1;
const TK_NUM = 2;
const TK_STR = 3;
const TK_OP = 4;
const TK_TPL = 5;

const TWO_CHAR_OPS = new Set(['==', '!=', '<=', '>=', '&&', '||', '??', '**', '<<', '>>', '?.']);
const THREE_CHAR_OPS = new Set(['===', '!==', '>>>', '...']);

function isIdentStart(code) {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code > 127
  );
}

function isIdentPart(code) {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function decodeJsEscape(src, pos) {
  const ch = src[pos];
  if (ch === 'n') return { ch: '\n', next: pos + 1 };
  if (ch === 'r') return { ch: '\r', next: pos + 1 };
  if (ch === 't') return { ch: '\t', next: pos + 1 };
  if (ch === 'b') return { ch: '\b', next: pos + 1 };
  if (ch === 'f') return { ch: '\f', next: pos + 1 };
  if (ch === 'v') return { ch: '\v', next: pos + 1 };
  if (ch === '0') return { ch: '\0', next: pos + 1 };
  if (ch === 'x' && pos + 2 < src.length) {
    const hex = src.slice(pos + 1, pos + 3);
    if (/^[0-9a-fA-F]{2}$/.test(hex)) {
      return { ch: String.fromCharCode(Number.parseInt(hex, 16)), next: pos + 3 };
    }
  }
  if (ch === 'u') {
    if (src[pos + 1] === '{') {
      const close = src.indexOf('}', pos + 2);
      if (close !== -1) {
        const cp = Number.parseInt(src.slice(pos + 2, close), 16);
        if (Number.isFinite(cp)) return { ch: String.fromCodePoint(cp), next: close + 1 };
      }
    } else if (pos + 4 < src.length) {
      const hex = src.slice(pos + 1, pos + 5);
      if (/^[0-9a-fA-F]{4}$/.test(hex)) {
        return { ch: String.fromCharCode(Number.parseInt(hex, 16)), next: pos + 5 };
      }
    }
  }
  return { ch, next: pos + 1 };
}

function tokenizeWxmlExpr(src) {
  const tokens = [];
  const len = src.length;
  let i = 0;

  while (i < len) {
    const code = src.charCodeAt(i);
    if (code <= 32 || code === 160 || code === 65279) {
      i += 1;
      continue;
    }

    // String literal '...' or "..."
    if (code === 39 || code === 34) {
      const quote = src[i];
      i += 1;
      let val = '';
      let closed = false;
      while (i < len) {
        const c = src[i];
        if (c === '\\' && i + 1 < len) {
          const esc = decodeJsEscape(src, i + 1);
          val += esc.ch;
          i = esc.next;
          continue;
        }
        if (c === quote) {
          i += 1;
          closed = true;
          break;
        }
        val += c;
        i += 1;
      }
      if (!closed) return null;
      tokens.push({ type: TK_STR, value: val });
      continue;
    }

    // Template literal `...${expr}...`
    if (code === 96) {
      i += 1;
      const quasis = [];
      const exprs = [];
      let cur = '';
      let closed = false;
      while (i < len) {
        const c = src[i];
        if (c === '\\' && i + 1 < len) {
          const esc = decodeJsEscape(src, i + 1);
          cur += esc.ch;
          i = esc.next;
          continue;
        }
        if (c === '`') {
          quasis.push(cur);
          i += 1;
          closed = true;
          break;
        }
        if (c === '$' && src[i + 1] === '{') {
          quasis.push(cur);
          cur = '';
          i += 2;
          const exprStart = i;
          let depth = 1;
          let q = '';
          while (i < len && depth > 0) {
            const ec = src[i];
            if (q) {
              if (ec === '\\' && i + 1 < len) {
                i += 2;
                continue;
              }
              if (ec === q) q = '';
              i += 1;
              continue;
            }
            if (ec === '"' || ec === "'" || ec === '`') {
              q = ec;
              i += 1;
              continue;
            }
            if (ec === '{') depth += 1;
            else if (ec === '}') depth -= 1;
            i += 1;
          }
          if (depth !== 0) return null;
          exprs.push(src.slice(exprStart, i - 1));
          continue;
        }
        cur += c;
        i += 1;
      }
      if (!closed) return null;
      tokens.push({ type: TK_TPL, quasis, exprs });
      continue;
    }

    // Number literal (note: `.5` when not preceded by member access `.` on an object)
    const prevTok = tokens.length > 0 ? tokens[tokens.length - 1] : null;
    const prevIsDot = prevTok && prevTok.type === TK_OP && (prevTok.value === '.' || prevTok.value === '?.');
    if ((code >= 48 && code <= 57) || (code === 46 && !prevIsDot && i + 1 < len && src.charCodeAt(i + 1) >= 48 && src.charCodeAt(i + 1) <= 57)) {
      const start = i;
      if (code === 48 && i + 1 < len && (src[i + 1] === 'x' || src[i + 1] === 'X' || src[i + 1] === 'b' || src[i + 1] === 'B' || src[i + 1] === 'o' || src[i + 1] === 'O')) {
        i += 2;
        while (i < len && /[0-9a-fA-F_]/.test(src[i])) i += 1;
      } else {
        while (i < len && src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 57) i += 1;
        if (i < len && src[i] === '.' && !prevIsDot) {
          i += 1;
          while (i < len && src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 57) i += 1;
        }
        if (i < len && (src[i] === 'e' || src[i] === 'E')) {
          i += 1;
          if (i < len && (src[i] === '+' || src[i] === '-')) i += 1;
          while (i < len && src.charCodeAt(i) >= 48 && src.charCodeAt(i) <= 57) i += 1;
        }
      }
      const rawNum = src.slice(start, i).replace(/_/g, '');
      const numVal = Number(rawNum);
      if (Number.isNaN(numVal)) return null;
      tokens.push({ type: TK_NUM, value: numVal, raw: rawNum });
      continue;
    }

    // Identifier or keyword
    if (isIdentStart(code)) {
      const start = i;
      i += 1;
      while (i < len && isIdentPart(src.charCodeAt(i))) i += 1;
      tokens.push({ type: TK_ID, value: src.slice(start, i) });
      continue;
    }

    // 3-char, 2-char, 1-char operators
    const three = src.slice(i, i + 3);
    if (THREE_CHAR_OPS.has(three)) {
      tokens.push({ type: TK_OP, value: three });
      i += 3;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (TWO_CHAR_OPS.has(two)) {
      // Disambiguate `a?.5:1` (ternary `?` followed by `.5`) vs optional chain `?.`
      if (two === '?.' && i + 2 < len && src.charCodeAt(i + 2) >= 48 && src.charCodeAt(i + 2) <= 57) {
        tokens.push({ type: TK_OP, value: '?' });
        i += 1;
      } else {
        tokens.push({ type: TK_OP, value: two });
        i += 2;
      }
      continue;
    }

    const one = src[i];
    if ('+-*/%!~&|^<>?:,.()[]{}'.includes(one)) {
      tokens.push({ type: TK_OP, value: one });
      i += 1;
      continue;
    }

    return null;
  }

  tokens.push({ type: TK_EOF, value: '' });
  return tokens;
}

function parseTokens(tokens) {
  let pos = 0;
  const peek = () => tokens[pos];
  const next = () => tokens[pos++];
  const matchOp = (op) => {
    if (tokens[pos].type === TK_OP && tokens[pos].value === op) {
      pos += 1;
      return true;
    }
    return false;
  };
  const expectOp = (op) => {
    if (!matchOp(op)) throw new Error(`Expected "${op}"`);
  };

  function parseExpression() {
    let expr = parseConditional();
    if (peek().type === TK_OP && peek().value === ',') {
      const list = [expr];
      while (matchOp(',')) list.push(parseConditional());
      return { type: 'Seq', expressions: list };
    }
    return expr;
  }

  function parseConditional() {
    const test = parseNullishOr();
    if (matchOp('?')) {
      const consequent = parseConditional();
      expectOp(':');
      const alternate = parseConditional();
      return { type: 'Cond', test, consequent, alternate };
    }
    return test;
  }

  function parseNullishOr() {
    let left = parseLogicalAnd();
    while (peek().type === TK_OP && (peek().value === '||' || peek().value === '??')) {
      const op = next().value;
      left = { type: 'Logic', op, left, right: parseLogicalAnd() };
    }
    return left;
  }

  function parseLogicalAnd() {
    let left = parseBitOr();
    while (matchOp('&&')) {
      left = { type: 'Logic', op: '&&', left, right: parseBitOr() };
    }
    return left;
  }

  function parseBitOr() {
    let left = parseBitXor();
    while (matchOp('|')) left = { type: 'Bin', op: '|', left, right: parseBitXor() };
    return left;
  }

  function parseBitXor() {
    let left = parseBitAnd();
    while (matchOp('^')) left = { type: 'Bin', op: '^', left, right: parseBitAnd() };
    return left;
  }

  function parseBitAnd() {
    let left = parseEquality();
    while (matchOp('&')) left = { type: 'Bin', op: '&', left, right: parseEquality() };
    return left;
  }

  function parseEquality() {
    let left = parseRelational();
    while (peek().type === TK_OP && (peek().value === '===' || peek().value === '!==' || peek().value === '==' || peek().value === '!=')) {
      const op = next().value;
      left = { type: 'Bin', op, left, right: parseRelational() };
    }
    return left;
  }

  function parseRelational() {
    let left = parseShift();
    while (
      (peek().type === TK_OP && (peek().value === '<' || peek().value === '<=' || peek().value === '>' || peek().value === '>=')) ||
      (peek().type === TK_ID && peek().value === 'in')
    ) {
      const op = next().value;
      left = { type: 'Bin', op, left, right: parseShift() };
    }
    return left;
  }

  function parseShift() {
    let left = parseAdditive();
    while (peek().type === TK_OP && (peek().value === '<<' || peek().value === '>>' || peek().value === '>>>')) {
      const op = next().value;
      left = { type: 'Bin', op, left, right: parseAdditive() };
    }
    return left;
  }

  function parseAdditive() {
    let left = parseMultiplicative();
    while (peek().type === TK_OP && (peek().value === '+' || peek().value === '-')) {
      const op = next().value;
      left = { type: 'Bin', op, left, right: parseMultiplicative() };
    }
    return left;
  }

  function parseMultiplicative() {
    let left = parseExponent();
    while (peek().type === TK_OP && (peek().value === '*' || peek().value === '/' || peek().value === '%')) {
      const op = next().value;
      left = { type: 'Bin', op, left, right: parseExponent() };
    }
    return left;
  }

  function parseExponent() {
    const left = parseUnary();
    if (matchOp('**')) {
      return { type: 'Bin', op: '**', left, right: parseExponent() };
    }
    return left;
  }

  function parseUnary() {
    const t = peek();
    if (
      (t.type === TK_OP && (t.value === '!' || t.value === '+' || t.value === '-' || t.value === '~')) ||
      (t.type === TK_ID && (t.value === 'typeof' || t.value === 'void'))
    ) {
      next();
      return { type: 'Unary', op: t.value, arg: parseUnary() };
    }
    return parsePostfix();
  }

  function parsePostfix() {
    let expr = parsePrimary();
    for (;;) {
      const t = peek();
      if (t.type === TK_OP && (t.value === '.' || t.value === '?.')) {
        const optional = t.value === '?.';
        next();
        if (optional && matchOp('[')) {
          const prop = parseExpression();
          expectOp(']');
          expr = { type: 'Member', object: expr, property: prop, computed: true, optional: true };
          continue;
        }
        if (optional && matchOp('(')) {
          const args = parseCallArgs();
          expr = { type: 'Call', callee: expr, args, optional: true };
          continue;
        }
        const propTok = next();
        if (propTok.type === TK_ID) {
          expr = { type: 'Member', object: expr, property: propTok.value, computed: false, optional };
          continue;
        }
        if (propTok.type === TK_NUM) {
          // WXML numeric dot path (`arr.0`)
          expr = { type: 'Member', object: expr, property: propTok.value, computed: false, optional };
          continue;
        }
        throw new Error('Expected property name');
      }
      if (matchOp('[')) {
        const prop = parseExpression();
        expectOp(']');
        expr = { type: 'Member', object: expr, property: prop, computed: true, optional: false };
        continue;
      }
      if (matchOp('(')) {
        const args = parseCallArgs();
        expr = { type: 'Call', callee: expr, args, optional: false };
        continue;
      }
      break;
    }
    return expr;
  }

  function parseCallArgs() {
    const args = [];
    if (!matchOp(')')) {
      for (;;) {
        if (matchOp('...')) {
          args.push({ type: 'Spread', arg: parseConditional() });
        } else {
          args.push(parseConditional());
        }
        if (matchOp(')')) break;
        expectOp(',');
        if (matchOp(')')) break;
      }
    }
    return args;
  }

  function parsePrimary() {
    const t = peek();
    if (t.type === TK_NUM || t.type === TK_STR) {
      next();
      return { type: 'Lit', value: t.value };
    }
    if (t.type === TK_TPL) {
      next();
      const exprAsts = t.exprs.map((raw) => {
        const ast = compileWxmlExpression(raw);
        if (!ast) throw new Error('Invalid template literal expression');
        return ast;
      });
      return { type: 'Tpl', quasis: t.quasis, exprs: exprAsts };
    }
    if (t.type === TK_ID) {
      next();
      if (t.value === 'true') return { type: 'Lit', value: true };
      if (t.value === 'false') return { type: 'Lit', value: false };
      if (t.value === 'null') return { type: 'Lit', value: null };
      if (t.value === 'undefined') return { type: 'Lit', value: undefined };
      if (t.value === 'NaN') return { type: 'Lit', value: NaN };
      if (t.value === 'Infinity') return { type: 'Lit', value: Number.POSITIVE_INFINITY };
      return { type: 'Id', name: t.value };
    }
    if (matchOp('(')) {
      const inner = parseExpression();
      expectOp(')');
      return inner;
    }
    if (matchOp('[')) {
      const elements = [];
      if (!matchOp(']')) {
        for (;;) {
          if (matchOp(']')) break;
          if (matchOp('...')) {
            elements.push({ type: 'Spread', arg: parseConditional() });
          } else {
            elements.push(parseConditional());
          }
          if (matchOp(']')) break;
          expectOp(',');
        }
      }
      return { type: 'Arr', elements };
    }
    if (matchOp('{')) {
      const props = [];
      if (!matchOp('}')) {
        for (;;) {
          if (matchOp('}')) break;
          if (matchOp('...')) {
            props.push({ kind: 'spread', arg: parseConditional() });
          } else if (matchOp('[')) {
            const keyExpr = parseExpression();
            expectOp(']');
            expectOp(':');
            const valExpr = parseConditional();
            props.push({ kind: 'computed', keyExpr, valExpr });
          } else {
            const kt = next();
            let key;
            let isId = false;
            if (kt.type === TK_ID) {
              key = kt.value;
              isId = true;
            } else if (kt.type === TK_STR || kt.type === TK_NUM) {
              key = String(kt.value);
            } else {
              throw new Error('Invalid object property key');
            }
            if (matchOp(':')) {
              const valExpr = parseConditional();
              props.push({ kind: 'prop', key, valExpr });
            } else if (isId) {
              props.push({ kind: 'prop', key, valExpr: { type: 'Id', name: key } });
            } else {
              throw new Error('Expected ":" in object literal');
            }
          }
          if (matchOp('}')) break;
          expectOp(',');
        }
      }
      return { type: 'Obj', props };
    }
    throw new Error(`Unexpected token "${t.value}"`);
  }

  const ast = parseExpression();
  if (peek().type !== TK_EOF) throw new Error('Trailing tokens in expression');
  return ast;
}

export function compileWxmlExpression(rawExpr) {
  if (typeof rawExpr !== 'string') return null;
  const trimmed = rawExpr.trim();
  if (!trimmed) return null;
  const unwrapped =
    trimmed.startsWith('{{') && trimmed.endsWith('}}') && isMustacheOnlyValue(trimmed)
      ? trimmed.slice(2, -2).trim()
      : trimmed;
  if (!unwrapped) return null;

  if (exprAstCache.has(unwrapped)) {
    return exprAstCache.get(unwrapped);
  }
  let ast = null;
  try {
    const tokens = tokenizeWxmlExpr(unwrapped);
    if (tokens) ast = parseTokens(tokens);
  } catch {
    ast = null;
  }
  if (exprAstCache.size >= MAX_EXPR_CACHE_SIZE) {
    exprAstCache.clear();
  }
  exprAstCache.set(unwrapped, ast);
  return ast;
}

function safeCloneWxsArg(val) {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  try {
    return structuredClone(val);
  } catch {
    try {
      return JSON.parse(JSON.stringify(val));
    } catch {
      return val;
    }
  }
}

export function evalWxmlAst(node, source) {
  if (!node) return undefined;
  switch (node.type) {
    case 'Lit':
      return node.value;
    case 'Id':
      return source ? source[node.name] : undefined;
    case 'Member': {
      const obj = evalWxmlAst(node.object, source);
      if (obj == null) return undefined;
      const key = node.computed ? evalWxmlAst(node.property, source) : node.property;
      if ((typeof key !== 'string' && typeof key !== 'number') || BLOCKED_MEMBER_KEYS.has(String(key))) {
        return undefined;
      }
      return obj[key];
    }
    case 'Unary': {
      const v = evalWxmlAst(node.arg, source);
      switch (node.op) {
        case '!': return !v;
        case '+': return Number(v);
        case '-': return -Number(v);
        case '~': return ~Number(v);
        case 'typeof': return typeof v;
        case 'void': return undefined;
        default: return undefined;
      }
    }
    case 'Bin': {
      const l = evalWxmlAst(node.left, source);
      const r = evalWxmlAst(node.right, source);
      switch (node.op) {
        case '===': return l === r;
        case '!==': return l !== r;
        case '==': return l == r;
        case '!=': return l != r;
        case '<': return l < r;
        case '<=': return l <= r;
        case '>': return l > r;
        case '>=': return l >= r;
        case '+': return l + r;
        case '-': return Number(l) - Number(r);
        case '*': return Number(l) * Number(r);
        case '/': return Number(l) / Number(r);
        case '%': return Number(l) % Number(r);
        case '**': return Number(l) ** Number(r);
        case '|': return Number(l) | Number(r);
        case '&': return Number(l) & Number(r);
        case '^': return Number(l) ^ Number(r);
        case '<<': return Number(l) << Number(r);
        case '>>': return Number(l) >> Number(r);
        case '>>>': return Number(l) >>> Number(r);
        case 'in': return r != null && (typeof r === 'object' || typeof r === 'function') ? l in r : false;
        default: return undefined;
      }
    }
    case 'Logic': {
      const l = evalWxmlAst(node.left, source);
      if (node.op === '&&') return l ? evalWxmlAst(node.right, source) : l;
      if (node.op === '||') return l ? l : evalWxmlAst(node.right, source);
      if (node.op === '??') return l == null ? evalWxmlAst(node.right, source) : l;
      return undefined;
    }
    case 'Cond':
      return evalWxmlAst(node.test, source)
        ? evalWxmlAst(node.consequent, source)
        : evalWxmlAst(node.alternate, source);
    case 'Arr': {
      const out = [];
      for (let i = 0; i < node.elements.length; i += 1) {
        const el = node.elements[i];
        if (el.type === 'Spread') {
          const iter = evalWxmlAst(el.arg, source);
          if (iter != null && typeof iter[Symbol.iterator] === 'function') {
            for (const x of iter) out.push(x);
          }
        } else {
          out.push(evalWxmlAst(el, source));
        }
      }
      return out;
    }
    case 'Obj': {
      const out = {};
      for (let i = 0; i < node.props.length; i += 1) {
        const p = node.props[i];
        if (p.kind === 'spread') {
          const val = evalWxmlAst(p.arg, source);
          if (val && typeof val === 'object') {
            for (const [sk, sv] of Object.entries(val)) {
              if (!BLOCKED_MEMBER_KEYS.has(sk)) {
                out[sk] = sv;
              }
            }
          }
        } else if (p.kind === 'computed') {
          const k = evalWxmlAst(p.keyExpr, source);
          if ((typeof k === 'string' || typeof k === 'number') && !BLOCKED_MEMBER_KEYS.has(String(k))) {
            out[k] = evalWxmlAst(p.valExpr, source);
          }
        } else if (!BLOCKED_MEMBER_KEYS.has(p.key)) {
          out[p.key] = evalWxmlAst(p.valExpr, source);
        }
      }
      return out;
    }
    case 'Tpl': {
      let out = node.quasis[0] ?? '';
      for (let i = 0; i < node.exprs.length; i += 1) {
        const v = evalWxmlAst(node.exprs[i], source);
        out += (v === undefined || v === null ? '' : String(v)) + (node.quasis[i + 1] ?? '');
      }
      return out;
    }
    case 'Call': {
      let fn;
      let receiver;
      if (node.callee.type === 'Member') {
        receiver = evalWxmlAst(node.callee.object, source);
        if (receiver == null) return undefined;
        const key = node.callee.computed ? evalWxmlAst(node.callee.property, source) : node.callee.property;
        if ((typeof key !== 'string' && typeof key !== 'number') || BLOCKED_MEMBER_KEYS.has(String(key))) {
          return undefined;
        }
        fn = receiver[key];
      } else {
        fn = evalWxmlAst(node.callee, source);
      }
      if (typeof fn !== 'function' || !wxsFunctionRegistry.has(fn)) return undefined;
      const sandboxInvoke = wxsSandboxInvoker.get(fn);
      const args = [];
      for (let i = 0; i < node.args.length; i += 1) {
        const a = node.args[i];
        if (a.type === 'Spread') {
          const iter = evalWxmlAst(a.arg, source);
          if (iter != null && typeof iter[Symbol.iterator] === 'function') {
            for (const x of iter) args.push(sandboxInvoke ? x : safeCloneWxsArg(x));
          }
        } else {
          const evaluatedArg = evalWxmlAst(a, source);
          args.push(sandboxInvoke ? evaluatedArg : safeCloneWxsArg(evaluatedArg));
        }
      }
      if (sandboxInvoke) {
        return sandboxInvoke(fn, receiver, args);
      }
      return Reflect.apply(fn, receiver, args);
    }
    case 'Seq': {
      let last;
      for (let i = 0; i < node.expressions.length; i += 1) {
        last = evalWxmlAst(node.expressions[i], source);
      }
      return last;
    }
    default:
      return undefined;
  }
}

export function evalWxmlExpression(rawExpr, source) {
  const ast = compileWxmlExpression(rawExpr);
  return ast ? evalWxmlAst(ast, source) : undefined;
}

// ============================================================================
// 3. Pre-compiled Attribute & Text Interpolation Plans
// ============================================================================

export function compileInterpolationPlan(rawValue) {
  if (typeof rawValue !== 'string' || !rawValue.includes('{{')) {
    return { kind: 'static', value: rawValue };
  }
  const trimmed = rawValue.trim();
  const spans = findMustacheSpans(rawValue);
  if (spans.length === 0) {
    return { kind: 'static', value: rawValue };
  }
  if (spans.length === 1 && trimmed.startsWith('{{') && trimmed.endsWith('}}')) {
    const trimmedSpans = findMustacheSpans(trimmed);
    if (trimmedSpans.length === 1 && trimmedSpans[0].start === 0 && trimmedSpans[0].end === trimmed.length) {
      const expr = trimmedSpans[0].expression.trim();
      const ast = compileWxmlExpression(expr);
      return { kind: 'mustache', rawExpr: expr, ast };
    }
  }
  const parts = [];
  let offset = 0;
  for (const sp of spans) {
    if (sp.start > offset) {
      parts.push({ isExpr: false, text: rawValue.slice(offset, sp.start) });
    }
    parts.push({ isExpr: true, rawExpr: sp.expression, ast: compileWxmlExpression(sp.expression) });
    offset = sp.end;
  }
  if (offset < rawValue.length) {
    parts.push({ isExpr: false, text: rawValue.slice(offset) });
  }
  return { kind: 'interp', parts };
}

export function evalAttributePlan(plan, source, emptyNull = true) {
  if (plan.kind === 'static') return plan.value;
  if (plan.kind === 'mustache') {
    return plan.ast ? evalWxmlAst(plan.ast, source) : undefined;
  }
  let out = '';
  for (let i = 0; i < plan.parts.length; i += 1) {
    const p = plan.parts[i];
    if (!p.isExpr) {
      out += p.text;
    } else {
      const v = p.ast ? evalWxmlAst(p.ast, source) : undefined;
      if (v !== undefined && !(emptyNull && v === null)) {
        out += String(v);
      }
    }
  }
  return out;
}

export function evalTemplateDataPlan(rawDataAttr, source) {
  if (typeof rawDataAttr !== 'string') return {};
  const trimmed = rawDataAttr.trim();
  if (!trimmed) return {};
  const inner =
    trimmed.startsWith('{{') && trimmed.endsWith('}}') ? trimmed.slice(2, -2).trim() : trimmed;
  if (!inner) return {};
  const ast = compileWxmlExpression(inner);
  if (ast && ast.type !== 'Seq') {
    const val = evalWxmlAst(ast, source);
    if (val && typeof val === 'object') return val;
  }
  const objAst = compileWxmlExpression(`{${inner}}`);
  if (objAst) {
    const val = evalWxmlAst(objAst, source);
    if (val && typeof val === 'object') return val;
  }
  return {};
}

