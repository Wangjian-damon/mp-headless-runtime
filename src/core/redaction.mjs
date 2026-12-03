const SENSITIVE_SINGLE_SEGMENTS = new Set([
  'authorization',
  'cookie',
  'token',
  'password',
  'passwd',
  'pwd',
  'secret',
  'session',
  'openid',
  'unionid',
  'uin',
  'idcard',
  'idcardno',
  'idno',
  'idnum',
  'idnumber',
  'bankcard',
  'bankcardno',
  'bankacct',
  'bankaccount',
  'cardno',
  'custno',
  'custid',
  'customerno',
  'customerid',
  'certno',
  'certid',
  'certnum',
  'cifno',
  'cifid',
  'ecifno',
  'ecifid',
  'acctno',
  'acctid',
  'accountno',
  'accountid',
  'operno',
  'operid',
  'operatorno',
  'operatorid',
  'staffno',
  'staffid',
  'empno',
  'empid',
  'employeeno',
  'employeeid',
  'tellerno',
  'tellerid',
  'clerkno',
  'clerkid',
  'wxid',
  'wechatid',
  'wxopenid',
  'ssn',
  'passport',
  'realname',
  'cvv',
  'cvv2',
  'apikey',
  'accesskey',
  'privatekey',
  'phone',
  'mobile',
  'cellphone',
  'telephone',
  'tel',
  'auth'
]);

const SENSITIVE_ADJACENT_PAIRS = new Set([
  'open_id',
  'union_id',
  'wx_id',
  'wechat_id',
  'wx_openid',
  'id_card',
  'id_no',
  'id_num',
  'id_number',
  'cert_no',
  'cert_id',
  'cert_num',
  'cust_no',
  'customer_no',
  'cust_id',
  'customer_id',
  'cif_no',
  'cif_id',
  'ecif_no',
  'ecif_id',
  'acct_no',
  'acct_id',
  'account_no',
  'account_id',
  'oper_no',
  'oper_id',
  'operator_no',
  'operator_id',
  'staff_no',
  'staff_id',
  'emp_no',
  'emp_id',
  'employee_no',
  'employee_id',
  'teller_no',
  'teller_id',
  'clerk_no',
  'clerk_id',
  'identity_no',
  'bank_card',
  'bank_acct',
  'bank_account',
  'card_no',
  'card_number',
  'real_name',
  'api_key',
  'access_key',
  'private_key',
  'client_secret',
  'session_id',
  'session_key',
  'phone_no',
  'phone_number',
  'mobile_no',
  'mobile_phone',
  'tel_no',
  'proxy_authorization',
  'set_cookie'
]);

const BEARER_RE = /\b(Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/gi;
const JWT_RE = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g;
const ESCAPED_KV_STR_RE = /\\"([A-Za-z_][A-Za-z0-9_-]{1,40})\\"\s*:\s*\\"([^"\\\r\n]{1,512})\\"/g;
const ESCAPED_KV_NUM_RE = /\\"([A-Za-z_][A-Za-z0-9_-]{1,40})\\"\s*:\s*(-?\d{3,32})\b/g;
const COLON_KV_STR_RE = /(^|[^A-Za-z0-9_$-])(["']?)([A-Za-z_][A-Za-z0-9_-]{1,40})\2(\s*:\s*)(["'])([^"'\\\r\n]{1,512})\5/g;
const COLON_KV_NUM_RE = /(^|[^A-Za-z0-9_$-])(["']?)([A-Za-z_][A-Za-z0-9_-]{1,40})\2(\s*:\s*)(-?\d{3,32})\b/g;
const ATTR_KV_RE = /(^|[\s<;,])([A-Za-z_][A-Za-z0-9_.-]{1,40})=(["'])([^"'<>\r\n]{1,512})\3/g;
const QUERY_KV_RE = /(^|[?&\s;,])([A-Za-z0-9_.-]{1,40})=([^&\s#"',;<>]+)/g;

const SENSITIVE_KEY_CACHE = new Map();
const MAX_SENSITIVE_KEY_CACHE = 4096;

function splitKeySegments(key) {
  return String(key || '')
    .replace(/([a-z0-9])([A-Z])/g, '$1_$2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/**
 * Segment-aware sensitive key detector covering auth secrets, WeChat identity fields
 * (`openid`/`open_id`, `unionid`/`union_id`, `uin`, `sessionId`/`session_key`),
 * enterprise customer/operator IDs (`custNo`, `operNo`, `cifNo`, `acctNo`, `certNo`, `staffNo`, `empNo`),
 * phone numbers, ID cards, and bank card numbers without false-positive substring hits
 * (e.g. `sid`, `uid`, `genuine`, `hotel`, `detail`, `author`, `acct`, `orderId`).
 */
export function isSensitiveKey(key) {
  if (typeof key !== 'string' || !key) return false;
  const cached = SENSITIVE_KEY_CACHE.get(key);
  if (cached !== undefined) return cached;

  let sensitive = false;
  const segs = splitKeySegments(key);
  for (let i = 0; i < segs.length; i += 1) {
    if (SENSITIVE_SINGLE_SEGMENTS.has(segs[i])) {
      sensitive = true;
      break;
    }
    if (i + 1 < segs.length && SENSITIVE_ADJACENT_PAIRS.has(`${segs[i]}_${segs[i + 1]}`)) {
      sensitive = true;
      break;
    }
  }
  if (key.length <= 128) {
    if (SENSITIVE_KEY_CACHE.size >= MAX_SENSITIVE_KEY_CACHE) {
      SENSITIVE_KEY_CACHE.clear();
    }
    SENSITIVE_KEY_CACHE.set(key, sensitive);
  }
  return sensitive;
}

export function redactUrl(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr) return urlStr;
  let redacted = urlStr;
  if (redacted.length >= 7 && (redacted.includes(' ') || redacted.includes('\t')) && (redacted.includes('b') || redacted.includes('B'))) {
    redacted = redacted.replace(BEARER_RE, '$1 [REDACTED]');
  }
  if (redacted.length >= 29 && redacted.includes('eyJ')) {
    redacted = redacted.replace(JWT_RE, '[REDACTED_JWT]');
  }
  const qIdx = redacted.indexOf('?');
  if (qIdx === -1) return redacted;
  const base = redacted.slice(0, qIdx);
  const hashIdx = redacted.indexOf('#', qIdx);
  const queryPart = hashIdx === -1 ? redacted.slice(qIdx + 1) : redacted.slice(qIdx + 1, hashIdx);
  const hashPart = hashIdx === -1 ? '' : redacted.slice(hashIdx);
  let changed = false;
  const nextPairs = queryPart.split('&').map((pair) => {
    if (!pair) return pair;
    const eqIdx = pair.indexOf('=');
    const rawKey = eqIdx === -1 ? pair : pair.slice(0, eqIdx);
    let decodedKey = rawKey;
    try {
      decodedKey = decodeURIComponent(rawKey);
    } catch {
      // keep raw key
    }
    if (isSensitiveKey(decodedKey)) {
      changed = true;
      return `${rawKey}=[REDACTED]`;
    }
    return pair;
  });
  return changed ? `${base}?${nextPairs.join('&')}${hashPart}` : redacted;
}

/**
 * Scrubs sensitive key-value pairs embedded inside arbitrary text (truncated JSON,
 * console/diagnostic strings, util.inspect output, double-escaped JSON strings,
 * WXML/HTML attributes, and inline query strings) in strictly O(n) time.
 */
function redactInlineSensitivePatterns(str) {
  if (str.length < 5) return str;
  const hasColon = str.includes(':');
  const hasEq = str.includes('=');
  const hasJwt = str.length >= 29 && str.includes('eyJ');
  const hasBearerCandidate =
    str.length >= 7 &&
    (str.includes(' ') || str.includes('\t') || str.includes('\n')) &&
    (str.includes('b') || str.includes('B'));

  if (!hasColon && !hasEq && !hasJwt && !hasBearerCandidate) {
    return str;
  }

  let val = str;
  if (hasBearerCandidate) {
    val = val.replace(BEARER_RE, '$1 [REDACTED]');
  }
  if (hasJwt) {
    val = val.replace(JWT_RE, '[REDACTED_JWT]');
  }

  // 1. Escaped JSON string values: \"open_id\":\"secret\" or \"operNo\":1000000001
  if (hasColon && val.includes('\\"')) {
    val = val.replace(
      ESCAPED_KV_STR_RE,
      (m, k, v) => (isSensitiveKey(k) && v !== '[REDACTED]' ? `\\"${k}\\":\\"[REDACTED]\\"` : m)
    );
    val = val.replace(
      ESCAPED_KV_NUM_RE,
      (m, k) => (isSensitiveKey(k) ? `\\"${k}\\":\\"[REDACTED]\\"` : m)
    );
  }

  // 2. Standard JSON / JS-object / util.inspect key: "value" or key: 'value' or key: 1000000001
  if (hasColon) {
    if (val.includes('"') || val.includes("'")) {
      val = val.replace(COLON_KV_STR_RE, (m, prefix, q1, k, sep, q2, v) => {
        if (!isSensitiveKey(k) || v === '[REDACTED]') return m;
        return `${prefix}${q1}${k}${q1}${sep}${q2}[REDACTED]${q2}`;
      });
    }
    val = val.replace(COLON_KV_NUM_RE, (m, prefix, q1, k, sep) => {
      if (!isSensitiveKey(k)) return m;
      const redactedVal = q1 === '"' ? '"[REDACTED]"' : "'[REDACTED]'";
      return `${prefix}${q1}${k}${q1}${sep}${redactedVal}`;
    });
  }

  // 3. Quoted attributes (open_id="secret") and query-string / form-urlencoded key=val
  if (hasEq) {
    if (val.includes('"') || val.includes("'")) {
      val = val.replace(
        ATTR_KV_RE,
        (m, sep, k, q, v) => (isSensitiveKey(k) && v !== '[REDACTED]' ? `${sep}${k}=${q}[REDACTED]${q}` : m)
      );
    }
    val = val.replace(
      QUERY_KV_RE,
      (m, sep, k, v) => (isSensitiveKey(k) && v !== '[REDACTED]' ? `${sep}${k}=[REDACTED]` : m)
    );
  }

  return val;
}

function maybeCollectSecretScalar(val, outSet, maxValues) {
  if (outSet.size >= maxValues) return;
  if (typeof val === 'number' && Number.isFinite(val)) {
    const s = String(val);
    if (s.length >= 6) outSet.add(s);
    return;
  }
  if (typeof val !== 'string') return;
  const trimmed = val.trim();
  if (trimmed.length < 6 || trimmed.length > 256) return;
  if (trimmed === '[REDACTED]' || trimmed === '[REDACTED_JWT]') return;
  if (/^https?:\/\//i.test(trimmed)) return;
  // Extract token portion from "Bearer <tok>" / "Basic <tok>"
  const bearerMatch = /^(?:Bearer|Basic)\s+([A-Za-z0-9\-._~+/]+=*)$/i.exec(trimmed);
  if (bearerMatch && bearerMatch[1].length >= 6) {
    outSet.add(bearerMatch[1]);
    return;
  }
  // Only taint single-token identifiers / secrets (no whitespace/newlines) to avoid redacting UI prose
  if (/\s/.test(trimmed)) return;
  outSet.add(trimmed);
}

/**
 * Collects concrete secret scalar values (length >= 6, single-token) observed under
 * sensitive keys in raw pre-redacted runtime data (e.g. raw networkLogs / storage / route query)
 * so value-based taint scrubbing catches secrets copied into minified/anonymous keys
 * (such as Taro virtual DOM `cn/v` nodes, `oid`, or console logs).
 */
export function collectSensitiveValues(value, outSet = new Set(), { maxDepth = 12, maxValues = 200, depth = 0, jsonDepth = 0, seen = new WeakSet() } = {}) {
  if (value === null || value === undefined || outSet.size >= maxValues) return outSet;
  if (typeof value === 'string') {
    // Also inspect URL query params and embedded JSON strings for sensitive keys
    if (value.includes('?')) {
      const qIdx = value.indexOf('?');
      const hashIdx = value.indexOf('#', qIdx);
      const queryPart = hashIdx === -1 ? value.slice(qIdx + 1) : value.slice(qIdx + 1, hashIdx);
      for (const pair of queryPart.split('&')) {
        const eqIdx = pair.indexOf('=');
        if (eqIdx > 0) {
          let k = pair.slice(0, eqIdx);
          let v = pair.slice(eqIdx + 1);
          try { k = decodeURIComponent(k); } catch {}
          try { v = decodeURIComponent(v); } catch {}
          if (isSensitiveKey(k)) maybeCollectSecretScalar(v, outSet, maxValues);
        }
      }
    }
    if (jsonDepth < 3) {
      const trimmed = value.trim();
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try {
          const parsed = JSON.parse(trimmed);
          collectSensitiveValues(parsed, outSet, { maxDepth, maxValues, depth: 0, jsonDepth: jsonDepth + 1 });
        } catch {
          // ignore non-JSON
        }
      }
    }
    return outSet;
  }
  if (typeof value !== 'object' || depth >= maxDepth) return outSet;
  if (seen.has(value)) return outSet;
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length && outSet.size < maxValues; i += 1) {
        collectSensitiveValues(value[i], outSet, { maxDepth, maxValues, depth: depth + 1, jsonDepth, seen });
      }
      return outSet;
    }
    for (const [k, v] of Object.entries(value)) {
      if (outSet.size >= maxValues) break;
      if (isSensitiveKey(k)) {
        if (typeof v === 'string' || typeof v === 'number') {
          maybeCollectSecretScalar(v, outSet, maxValues);
        } else if (v && typeof v === 'object') {
          collectSensitiveValues(v, outSet, { maxDepth, maxValues, depth: depth + 1, jsonDepth, seen });
        }
      } else {
        collectSensitiveValues(v, outSet, { maxDepth, maxValues, depth: depth + 1, jsonDepth, seen });
      }
    }
  } finally {
    seen.delete(value);
  }
  return outSet;
}

function buildSecretValuesRegex(secretValues) {
  if (!secretValues) return null;
  const arr = [...secretValues]
    .filter((s) => typeof s === 'string' && s.length >= 6)
    .sort((a, b) => b.length - a.length);
  if (arr.length === 0) return null;
  const escaped = arr.map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(escaped.join('|'), 'g');
}

function redactStringValue(
  str,
  { maxStringLength = 0, redactEmbeddedJson = true, jsonDepth = 0, maxDepth = 12, secretValuesRe = null } = {}
) {
  let val = str;
  if (redactEmbeddedJson && jsonDepth < 3) {
    const trimmed = val.trim();
    if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
      try {
        const parsed = JSON.parse(trimmed);
        const cleaned = redactSensitiveData(parsed, 0, {
          maxDepth: Math.max(maxDepth, 10),
          maxStringLength: 0,
          redactEmbeddedJson: true,
          jsonDepth: jsonDepth + 1,
          secretValuesRe
        });
        val = JSON.stringify(cleaned);
      } catch {
        // Fallback to inline pattern scrubbing below (handles truncated or JS-syntax strings)
      }
    }
  }
  val = redactInlineSensitivePatterns(val);
  if (secretValuesRe) {
    val = val.replace(secretValuesRe, '[REDACTED]');
  }
  if (maxStringLength > 0 && val.length > maxStringLength) {
    return `${val.slice(0, maxStringLength)}…(truncated ${val.length} chars)`;
  }
  return val;
}

export function redactString(str, { maxStringLength = 0 } = {}) {
  if (typeof str !== 'string' || !str) return str;
  return redactStringValue(str, { maxStringLength, redactEmbeddedJson: true, jsonDepth: 0, maxDepth: 12 });
}

export function redactSensitiveData(
  value,
  depth = 0,
  {
    maxDepth = 12,
    maxStringLength = 0,
    maxArrayLength = 0,
    maxObjectKeys = 0,
    redactEmbeddedJson = true,
    jsonDepth = 0,
    secretValuesRe = null,
    seen = new WeakSet()
  } = {}
) {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') {
    return redactStringValue(value, { maxStringLength, redactEmbeddedJson, jsonDepth, maxDepth, secretValuesRe });
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return String(value);
  if (depth >= maxDepth) {
    return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]';
  }
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  try {
    const nextOpts = {
      maxDepth,
      maxStringLength,
      maxArrayLength,
      maxObjectKeys,
      redactEmbeddedJson,
      jsonDepth,
      secretValuesRe,
      seen
    };
    if (Array.isArray(value)) {
      const limit = maxArrayLength > 0 ? Math.min(value.length, maxArrayLength) : value.length;
      const out = [];
      for (let i = 0; i < limit; i += 1) {
        out.push(redactSensitiveData(value[i], depth + 1, nextOpts));
      }
      if (maxArrayLength > 0 && value.length > maxArrayLength) {
        out.push(`...(${value.length - maxArrayLength} more items)`);
      }
      return out;
    }

    const out = {};
    const entries = Object.entries(value);
    const limit = maxObjectKeys > 0 ? Math.min(entries.length, maxObjectKeys) : entries.length;
    for (let i = 0; i < limit; i += 1) {
      const [k, v] = entries[i];
      if (isSensitiveKey(k)) {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactSensitiveData(v, depth + 1, nextOpts);
      }
    }
    if (maxObjectKeys > 0 && entries.length > maxObjectKeys) {
      out.__truncatedKeys = entries.length - maxObjectKeys;
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/**
 * Full-depth, non-truncating defense-in-depth redaction pass applied right before
 * writing sealed evidence files (`results.json`, `traces/*.json`, `events.jsonl`,
 * `assertions.csv`, `manifest.unmatchedRequestsSummary`) and rendering `report.html`.
 */
export function redactForEvidence(value, { extraSecretValues = null } = {}) {
  const secretValuesRe = extraSecretValues instanceof RegExp ? extraSecretValues : buildSecretValuesRegex(extraSecretValues);
  return redactSensitiveData(value, 0, {
    maxDepth: 16,
    maxStringLength: 0,
    maxArrayLength: 0,
    maxObjectKeys: 0,
    redactEmbeddedJson: true,
    secretValuesRe
  });
}

export function sanitizeStateForTrace(value) {
  return redactSensitiveData(value, 0, {
    maxDepth: 6,
    maxStringLength: 600,
    maxArrayLength: 30,
    maxObjectKeys: 60,
    redactEmbeddedJson: true
  });
}

export function redactNetworkLogEntry(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  const out = {};
  for (const [k, v] of Object.entries(entry)) {
    if (k === 'url' && typeof v === 'string') {
      out.url = redactUrl(v);
    } else if (k === 'header' || k === 'responseHeader') {
      out[k] = redactSensitiveData(v, 0, { maxDepth: 8, maxStringLength: 800 });
    } else if (k === 'data' || k === 'responseData') {
      out[k] = redactSensitiveData(v, 0, { maxDepth: 12, maxStringLength: 4000 });
    } else if (k === 'chunks' && Array.isArray(v)) {
      out.chunks = v.map((c) =>
        c && typeof c === 'object'
          ? redactSensitiveData(c, 0, { maxDepth: 8, maxStringLength: 1000 })
          : redactSensitiveData(c, 0, { maxDepth: 8, maxStringLength: 1000 })
      );
    } else if (isSensitiveKey(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = redactSensitiveData(v, 0, { maxDepth: 10, maxStringLength: 2000 });
    }
  }
  return out;
}

export function redactNetworkLogs(logs = []) {
  if (!Array.isArray(logs)) return [];
  return logs.map(redactNetworkLogEntry);
}
