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
  'appsecret',
  'clientsecret',
  'apisecret',
  'jwtsecret',
  'signingsecret',
  'webhooksecret',
  'secretkey',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'authtoken',
  'csrftoken',
  'xcsrftoken',
  'bearertoken',
  'sessiontoken',
  'sessionid',
  'sessionkey',
  'userphone',
  'phonenumber',
  'phoneno',
  'mobileno',
  'mobilephone',
  'telno',
  'passcode',
  'passphrase',
  'setcookie',
  'xapikey',
  'xauthtoken',
  'xaccesstoken',
  'phone',
  'mobile',
  'cellphone',
  'telephone',
  'tel',
  'auth'
]);

const NON_SENSITIVE_COMPOUND_WORDS = new Set([
  'microphone',
  'headphone',
  'earphone',
  'megaphone',
  'saxophone',
  'symphony',
  'speakerphone',
  'gramophone',
  'xylophone'
]);

const SENSITIVE_COMPOUND_SUFFIXES = [
  'secret',
  'token',
  'passwd',
  'password',
  'apikey',
  'accesskey',
  'privatekey',
  'sessionid',
  'sessionkey',
  'openid',
  'unionid',
  'idcard',
  'bankcard',
  'phone'
];

const STRUCTURAL_EVIDENCE_KEYS = new Set([
  'caseId',
  'case_id',
  'ac',
  'ac_id',
  'status',
  'provider',
  'providerUsed',
  'evidenceLevel',
  'runId',
  'run_id',
  'assertion_id',
  'evidenceId',
  'evidence_id',
  'evidence_path',
  'evidencePath',
  'tracePath',
  'op',
  'kind',
  'runtime_identity',
  'schemaVersion'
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
const ESCAPED_KV_STR_RE = /\\"([A-Za-z_][A-Za-z0-9_-]{1,40})\\"\s*:\s*\\"([^"\\\r\n]+)\\"/g;
const ESCAPED_KV_NUM_RE = /\\"([A-Za-z_][A-Za-z0-9_-]{1,40})\\"\s*:\s*(-?\d{3,32})\b/g;
const COLON_KV_STR_RE = /(^|[^A-Za-z0-9_$-])(["']?)([A-Za-z_][A-Za-z0-9_-]{1,40})\2(\s*:\s*)(["'])([^"'\\\r\n]+)\5/g;
const COLON_KV_NUM_RE = /(^|[^A-Za-z0-9_$-])(["']?)([A-Za-z_][A-Za-z0-9_-]{1,40})\2(\s*:\s*)(-?\d{3,32})\b/g;
const UNQUOTED_HEADER_KV_RE = /(^|[\r\n])([ \t]*)([A-Za-z][A-Za-z0-9_-]{1,40})([ \t]*:[ \t]*)([^"'{\[\r\n][^\r\n]*)/g;
const ATTR_KV_RE = /(^|[\s<;,])([A-Za-z_][A-Za-z0-9_.-]{1,40})=(["'])([^"'<>\r\n]+)\3/g;
const QUERY_KV_RE = /(^|[?&#\s;,])([A-Za-z0-9_.-]{1,40})=([^&#\s"',;<>]+)/g;
const URL_USERINFO_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^/@?#\s]*):([^/@?#\s]+)@/;

const NON_SECRET_META_PREFIXES = new Set([
  'is',
  'has',
  'can',
  'allow',
  'enable',
  'enabled',
  'show',
  'hide',
  'need',
  'use',
  'check',
  'support',
  'require',
  'required'
]);

const NON_SECRET_META_SUFFIXES = new Set([
  'type',
  'mode',
  'flag',
  'status',
  'state',
  'count',
  'counter',
  'config',
  'cfg',
  'configs',
  'setting',
  'settings',
  'option',
  'options',
  'regex',
  'regexp',
  'regexps',
  'pattern',
  'patterns',
  'rule',
  'rules',
  'switch',
  'desc',
  'description',
  'remark',
  'remarks',
  'label',
  'labels',
  'title',
  'tip',
  'tips',
  'hint',
  'placeholder',
  'len',
  'length',
  'limit',
  'max',
  'min',
  'size',
  'format',
  'style',
  'class',
  'enabled',
  'allowed',
  'required',
  'disabled',
  'readonly',
  'visible',
  'hidden',
  'modify',
  'editable',
  'timeout',
  'interval',
  'version',
  'url',
  'path',
  'icon',
  'img',
  'image'
]);

const HIGH_RISK_SHORT_NUMBER_SEGMENTS = new Set(['cvv', 'cvv2', 'pin', 'passcode']);
const REDACTED_PLACEHOLDER_RE = /^\[REDACTED(?::[a-z0-9_-]+)?\]$|^\[REDACTED_JWT\]$/;
const PRE_MASKED_VALUE_RE = /\*{3,}/;
const REGEX_LITERAL_RE = /^\/(?:\\.|[^/\\\r\n])+\/[gimsuydv]*$/;
const REGEX_ANCHORED_META_RE = /[\[\]\\(){}|+*?$]/;

export function isAlreadyRedactedOrMasked(str) {
  if (typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (!trimmed) return false;
  if (REDACTED_PLACEHOLDER_RE.test(trimmed)) return true;
  if (
    PRE_MASKED_VALUE_RE.test(trimmed) &&
    !BEARER_RE.test(trimmed) &&
    !JWT_RE.test(trimmed)
  ) {
    BEARER_RE.lastIndex = 0;
    JWT_RE.lastIndex = 0;
    return true;
  }
  BEARER_RE.lastIndex = 0;
  JWT_RE.lastIndex = 0;
  return false;
}

export function isRegexPatternString(str) {
  if (typeof str !== 'string') return false;
  const trimmed = str.trim();
  if (trimmed.length < 3 || trimmed.length > 512) return false;
  if (trimmed.startsWith('^') && REGEX_ANCHORED_META_RE.test(trimmed.slice(1))) {
    return true;
  }
  if (REGEX_LITERAL_RE.test(trimmed)) {
    return true;
  }
  return false;
}

function isNonSecretMetaKey(key) {
  const segs = splitKeySegments(key);
  if (segs.length < 2) return false;
  return NON_SECRET_META_PREFIXES.has(segs[0]) || NON_SECRET_META_SUFFIXES.has(segs[segs.length - 1]);
}

function isHighRiskShortNumberKey(key) {
  const segs = splitKeySegments(key);
  return segs.some((seg) => HIGH_RISK_SHORT_NUMBER_SEGMENTS.has(seg));
}

function looksLikeConcreteSecretString(str) {
  const trimmed = str.trim();
  if (trimmed.length < 8) return false;
  if (/^\+?\d{11,19}$/.test(trimmed)) return true;
  if (/^\d{15,17}[\dxX]$/.test(trimmed)) return true;
  if (/\b(?:Bearer|Basic)\s+[A-Za-z0-9\-._~+/]+=*/i.test(trimmed)) return true;
  if (/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/.test(trimmed)) return true;
  return false;
}

export function getRedactionCategory(key) {
  const segs = splitKeySegments(key);
  const joined = segs.join('_');
  if (
    segs.some((s) =>
      ['phone', 'mobile', 'cellphone', 'telephone', 'tel', 'userphone', 'phonenumber', 'phoneno', 'mobileno', 'mobilephone', 'telno'].includes(s)
    ) ||
    segs.some((s) => s.length >= 8 && !NON_SENSITIVE_COMPOUND_WORDS.has(s) && s.endsWith('phone'))
  ) {
    return 'phone';
  }
  if (
    segs.some((s) => ['idcard', 'idcardno', 'idno', 'idnum', 'idnumber', 'certno', 'certid', 'certnum', 'ssn', 'passport'].includes(s)) ||
    joined.includes('id_card') ||
    joined.includes('id_no') ||
    joined.includes('cert_no')
  ) {
    return 'idcard';
  }
  if (
    segs.some((s) => ['bankcard', 'bankcardno', 'cardno', 'cvv', 'cvv2'].includes(s)) ||
    joined.includes('bank_card') ||
    joined.includes('card_no') ||
    joined.includes('card_number')
  ) {
    return 'card';
  }
  if (
    segs.some((s) =>
      ['token', 'accesstoken', 'refreshtoken', 'idtoken', 'authtoken', 'csrftoken', 'xcsrftoken', 'bearertoken', 'sessiontoken', 'xauthtoken', 'xaccesstoken', 'authorization', 'cookie', 'setcookie'].includes(s)
    ) ||
    segs.some((s) => s.length >= 8 && s.endsWith('token'))
  ) {
    return 'token';
  }
  if (
    segs.some((s) =>
      ['acctno', 'acctid', 'accountno', 'accountid', 'bankacct', 'bankaccount', 'custno', 'custid', 'customerno', 'customerid', 'cifno', 'cifid', 'ecifno', 'ecifid', 'operno', 'operid', 'operatorno', 'operatorid', 'staffno', 'staffid', 'empno', 'empid', 'employeeno', 'employeeid', 'tellerno', 'tellerid', 'clerkno', 'clerkid'].includes(s)
    ) ||
    /(?:acct|account|cust|customer|cif|ecif|oper|operator|staff|emp|employee|teller|clerk)_(?:no|id)/.test(joined)
  ) {
    return 'account';
  }
  if (
    segs.some((s) => ['openid', 'unionid', 'uin', 'wxid', 'wechatid', 'wxopenid', 'session', 'sessionid', 'sessionkey', 'realname'].includes(s)) ||
    joined.includes('open_id') ||
    joined.includes('union_id') ||
    joined.includes('session_id') ||
    joined.includes('session_key')
  ) {
    return 'identity';
  }
  return 'secret';
}

export function getRedactionPlaceholder(key, { typedPlaceholders = false } = {}) {
  if (!typedPlaceholders) return '[REDACTED]';
  return `[REDACTED:${getRedactionCategory(key)}]`;
}

function compileAllowlistMatcher(allowlist) {
  if (!allowlist) return null;
  if (typeof allowlist === 'function') return allowlist;
  const items = Array.isArray(allowlist) ? allowlist : [...allowlist];
  if (items.length === 0) return null;
  const exactKeys = new Set();
  const pathRegexes = [];
  for (const raw of items) {
    if (typeof raw !== 'string') continue;
    const item = raw.trim();
    if (!item) continue;
    if (!item.includes('.') && !item.includes('*')) {
      exactKeys.add(item);
      exactKeys.add(item.toLowerCase());
    } else {
      const escaped = item
        .replace(/[.+?^${}()|[\]\\]/g, '\\$&')
        .replace(/\\\.\\\*|\*/g, (m) => (m === '*' ? '[^.]*' : '.*'));
      pathRegexes.push(new RegExp(`^${escaped}$`, 'i'));
    }
  }
  return (key, fullPath) => {
    if (exactKeys.has(key) || exactKeys.has(String(key).toLowerCase())) return true;
    if (fullPath) {
      const normalized = fullPath.replace(/\[\d+\]/g, '');
      for (const re of pathRegexes) {
        if (re.test(fullPath) || re.test(normalized)) return true;
      }
    }
    return false;
  };
}

function recordRedaction(stats, fieldPath) {
  if (!stats || typeof stats !== 'object') return;
  stats.count = (stats.count || 0) + 1;
  if (fieldPath) {
    if (!stats._pathSet) {
      stats._pathSet = new Set(Array.isArray(stats.paths) ? stats.paths : []);
    }
    if (!Array.isArray(stats.paths)) {
      stats.paths = [];
    }
    if (!stats._pathSet.has(fieldPath)) {
      stats._pathSet.add(fieldPath);
      stats.paths.push(fieldPath);
    }
  }
}

function redactSensitiveScalarValue(key, value, { typedPlaceholders = false, stats = null, fieldPath = '', stringOpts = null } = {}) {
  if (value === null || value === undefined || typeof value === 'boolean') {
    return value;
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return value;
    const digitLen = String(Math.abs(Math.trunc(value))).length;
    if (isHighRiskShortNumberKey(key) || (digitLen >= 6 && !isNonSecretMetaKey(key))) {
      recordRedaction(stats, fieldPath);
      return getRedactionPlaceholder(key, { typedPlaceholders });
    }
    return value;
  }
  if (typeof value === 'string') {
    if (!value) return value;
    if (isAlreadyRedactedOrMasked(value) || isRegexPatternString(value)) {
      return value;
    }
    if (isNonSecretMetaKey(key) && !looksLikeConcreteSecretString(value)) {
      return redactStringValue(value, stringOpts || {});
    }
    recordRedaction(stats, fieldPath);
    return getRedactionPlaceholder(key, { typedPlaceholders });
  }
  return value;
}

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
    const seg = segs[i];
    if (SENSITIVE_SINGLE_SEGMENTS.has(seg)) {
      sensitive = true;
      break;
    }
    if (
      seg.length >= 8 &&
      !NON_SENSITIVE_COMPOUND_WORDS.has(seg) &&
      SENSITIVE_COMPOUND_SUFFIXES.some((suf) => seg.endsWith(suf))
    ) {
      sensitive = true;
      break;
    }
    if (i + 1 < segs.length && SENSITIVE_ADJACENT_PAIRS.has(`${seg}_${segs[i + 1]}`)) {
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

function redactParamPairs(paramStr) {
  if (!paramStr || !paramStr.includes('=')) return { value: paramStr, changed: false };
  let changed = false;
  const nextPairs = paramStr.split('&').map((pair) => {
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
  return { value: changed ? nextPairs.join('&') : paramStr, changed };
}

export function redactUrl(urlStr) {
  if (typeof urlStr !== 'string' || !urlStr) return urlStr;
  let redacted = urlStr;
  if (redacted.includes('@') && redacted.includes('://')) {
    redacted = redacted.replace(URL_USERINFO_RE, '$1$2:[REDACTED]@');
  }
  if (redacted.length >= 7 && (redacted.includes(' ') || redacted.includes('\t')) && (redacted.includes('b') || redacted.includes('B'))) {
    redacted = redacted.replace(BEARER_RE, '$1 [REDACTED]');
  }
  if (redacted.length >= 29 && redacted.includes('eyJ')) {
    redacted = redacted.replace(JWT_RE, '[REDACTED_JWT]');
  }
  const hashIdx = redacted.indexOf('#');
  const beforeHash = hashIdx === -1 ? redacted : redacted.slice(0, hashIdx);
  let hashPart = hashIdx === -1 ? '' : redacted.slice(hashIdx + 1);

  let nextBeforeHash = beforeHash;
  const qIdx = beforeHash.indexOf('?');
  if (qIdx !== -1) {
    const base = beforeHash.slice(0, qIdx);
    const qRes = redactParamPairs(beforeHash.slice(qIdx + 1));
    if (qRes.changed) {
      nextBeforeHash = `${base}?${qRes.value}`;
    }
  }

  let nextHashSuffix = '';
  if (hashIdx !== -1) {
    const hqIdx = hashPart.indexOf('?');
    if (hqIdx !== -1) {
      const hBase = hashPart.slice(0, hqIdx);
      const hqRes = redactParamPairs(hashPart.slice(hqIdx + 1));
      hashPart = hqRes.changed ? `${hBase}?${hqRes.value}` : hashPart;
    } else if (hashPart.includes('=')) {
      const hRes = redactParamPairs(hashPart);
      hashPart = hRes.value;
    }
    nextHashSuffix = `#${hashPart}`;
  }

  return `${nextBeforeHash}${nextHashSuffix}`;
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
    val = val.replace(UNQUOTED_HEADER_KV_RE, (m, nl, indent, k, sep, rawVal) => {
      if (!isSensitiveKey(k) || rawVal.trim() === '[REDACTED]') return m;
      return `${nl}${indent}${k}${sep}[REDACTED]`;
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

function maybeCollectSecretScalar(val, outSet, maxValues, key = '') {
  if (outSet.size >= maxValues) return;
  if (typeof val === 'number' && Number.isFinite(val)) {
    if (isNonSecretMetaKey(key)) return;
    const s = String(val);
    if (s.length >= 6) outSet.add(s);
    return;
  }
  if (typeof val !== 'string') return;
  const trimmed = val.trim();
  if (trimmed.length < 6 || trimmed.length > 256) return;
  if (isAlreadyRedactedOrMasked(trimmed) || isRegexPatternString(trimmed)) return;
  if (isNonSecretMetaKey(key) && !looksLikeConcreteSecretString(trimmed)) return;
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
export function collectSensitiveValues(
  value,
  outSet = new Set(),
  { maxDepth = 12, maxValues = 200, depth = 0, jsonDepth = 0, allowlist = null, currentPath = '', seen = new WeakSet() } = {}
) {
  if (value === null || value === undefined || outSet.size >= maxValues) return outSet;
  const allowMatcher = compileAllowlistMatcher(allowlist);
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
          if (isSensitiveKey(k) && !(allowMatcher && allowMatcher(k, currentPath ? `${currentPath}.${k}` : k))) {
            maybeCollectSecretScalar(v, outSet, maxValues, k);
          }
        }
      }
    }
    if (jsonDepth < 3) {
      const trimmed = value.trim();
      if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
        try {
          const parsed = JSON.parse(trimmed);
          collectSensitiveValues(parsed, outSet, { maxDepth, maxValues, depth: 0, jsonDepth: jsonDepth + 1, allowlist: allowMatcher, currentPath });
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
        const itemPath = currentPath ? `${currentPath}[${i}]` : `[${i}]`;
        collectSensitiveValues(value[i], outSet, { maxDepth, maxValues, depth: depth + 1, jsonDepth, allowlist: allowMatcher, currentPath: itemPath, seen });
      }
      return outSet;
    }
    for (const [k, v] of Object.entries(value)) {
      if (outSet.size >= maxValues) break;
      const fieldPath = currentPath ? `${currentPath}.${k}` : k;
      const isAllowed = allowMatcher ? allowMatcher(k, fieldPath) : false;
      if (!isAllowed && isSensitiveKey(k)) {
        if (typeof v === 'string' || typeof v === 'number') {
          maybeCollectSecretScalar(v, outSet, maxValues, k);
        } else if (v && typeof v === 'object') {
          collectSensitiveValues(v, outSet, { maxDepth, maxValues, depth: depth + 1, jsonDepth, allowlist: allowMatcher, currentPath: fieldPath, seen });
        }
      } else {
        collectSensitiveValues(v, outSet, { maxDepth, maxValues, depth: depth + 1, jsonDepth, allowlist: allowMatcher, currentPath: fieldPath, seen });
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
    allowlist = null,
    typedPlaceholders = false,
    stats = null,
    currentPath = '',
    seen = new WeakSet()
  } = {}
) {
  if (value === null || value === undefined) return value;
  const allowMatcher = compileAllowlistMatcher(allowlist);
  if (typeof value === 'string') {
    const cleaned = redactStringValue(value, { maxStringLength, redactEmbeddedJson, jsonDepth, maxDepth, secretValuesRe });
    if (stats && cleaned !== value) {
      recordRedaction(stats, currentPath);
    }
    return cleaned;
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return String(value);
  if (depth >= maxDepth) {
    return Array.isArray(value) ? `[Array(${value.length})]` : '[Object]';
  }
  if (seen.has(value)) return '[Circular]';
  seen.add(value);

  try {
    const baseOpts = {
      maxDepth,
      maxStringLength,
      maxArrayLength,
      maxObjectKeys,
      redactEmbeddedJson,
      jsonDepth,
      secretValuesRe,
      allowlist: allowMatcher,
      typedPlaceholders,
      stats,
      seen
    };
    if (Array.isArray(value)) {
      const limit = maxArrayLength > 0 ? Math.min(value.length, maxArrayLength) : value.length;
      const out = [];
      for (let i = 0; i < limit; i += 1) {
        const itemPath = currentPath ? `${currentPath}[${i}]` : `[${i}]`;
        out.push(redactSensitiveData(value[i], depth + 1, { ...baseOpts, currentPath: itemPath }));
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
      const fieldPath = currentPath ? `${currentPath}.${k}` : k;
      const isAllowed = allowMatcher ? allowMatcher(k, fieldPath) : false;
      if (!isAllowed && isSensitiveKey(k)) {
        if (v === null || v === undefined || typeof v === 'boolean' || typeof v === 'number' || typeof v === 'string') {
          out[k] = redactSensitiveScalarValue(k, v, {
            typedPlaceholders,
            stats,
            fieldPath,
            stringOpts: { maxStringLength, redactEmbeddedJson, jsonDepth, maxDepth, secretValuesRe }
          });
        } else if (Array.isArray(v)) {
          const arrLimit = maxArrayLength > 0 ? Math.min(v.length, maxArrayLength) : v.length;
          const redactedArr = [];
          for (let j = 0; j < arrLimit; j += 1) {
            const elem = v[j];
            const elemPath = `${fieldPath}[${j}]`;
            if (elem !== null && typeof elem === 'object') {
              redactedArr.push(redactSensitiveData(elem, depth + 1, { ...baseOpts, currentPath: elemPath }));
            } else {
              redactedArr.push(
                redactSensitiveScalarValue(k, elem, {
                  typedPlaceholders,
                  stats,
                  fieldPath: elemPath,
                  stringOpts: { maxStringLength, redactEmbeddedJson, jsonDepth, maxDepth, secretValuesRe }
                })
              );
            }
          }
          if (maxArrayLength > 0 && v.length > maxArrayLength) {
            redactedArr.push(`...(${v.length - maxArrayLength} more items)`);
          }
          out[k] = redactedArr;
        } else {
          // Preserve config/container object shape and recursively redact sensitive leaves inside
          out[k] = redactSensitiveData(v, depth + 1, { ...baseOpts, currentPath: fieldPath });
        }
      } else if (STRUCTURAL_EVIDENCE_KEYS.has(k) && typeof v === 'string') {
        out[k] = v;
      } else if (isAllowed && (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean' || v === null || v === undefined)) {
        out[k] = v;
      } else {
        out[k] = redactSensitiveData(v, depth + 1, { ...baseOpts, currentPath: fieldPath });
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
export function redactForEvidence(
  value,
  { extraSecretValues = null, allowlist = null, typedPlaceholders = false, stats = null, currentPath = '' } = {}
) {
  const secretValuesRe = extraSecretValues instanceof RegExp ? extraSecretValues : buildSecretValuesRegex(extraSecretValues);
  return redactSensitiveData(value, 0, {
    maxDepth: 16,
    maxStringLength: 0,
    maxArrayLength: 0,
    maxObjectKeys: 0,
    redactEmbeddedJson: true,
    secretValuesRe,
    allowlist,
    typedPlaceholders,
    stats,
    currentPath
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
      out[k] =
        v !== null && typeof v === 'object'
          ? redactSensitiveData(v, 0, { maxDepth: 10, maxStringLength: 2000 })
          : redactSensitiveScalarValue(k, v);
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

const CONTRACT_STRUCTURAL_STEP_KEYS = new Set([
  'op',
  'id',
  'selector',
  'className',
  'role',
  'name',
  'placeholder',
  'dataKey',
  'nth',
  'within',
  'timeoutMs',
  'ms',
  'delta',
  'min',
  'max',
  'check',
  'event',
  'key',
  'from',
  'as',
  'urlRegex',
  'method',
  'statusCode',
  'threshold',
  'baseline',
  'maxDiffRatio',
  'minCount',
  'expectedDepth',
  'expectedRoute',
  'fullPage',
  'force',
  'scrollTop',
  'reachBottom',
  'pullDownRefresh',
  'scrollToLower',
  'maxErrors',
  'minScore',
  'failOnPerfWarnings'
]);

function redactRouteString(route, secretValuesRe) {
  if (typeof route !== 'string' || !route) return route;
  const urlRedacted = redactUrl(route);
  if (!secretValuesRe) return urlRedacted;
  const qIdx = urlRedacted.indexOf('?');
  if (qIdx === -1) return urlRedacted;
  const pathPart = urlRedacted.slice(0, qIdx);
  const suffixPart = urlRedacted.slice(qIdx).replace(secretValuesRe, '[REDACTED]');
  return `${pathPart}${suffixPart}`;
}

function redactContractStep(step, secretValuesRe, { allowlist = null, typedPlaceholders = false, stats = null, currentPath = '' } = {}) {
  if (!step || typeof step !== 'object') return step;
  const allowMatcher = compileAllowlistMatcher(allowlist);
  const out = {};
  const isSensitiveStorageAssert =
    step.op === 'storageAssert' &&
    typeof step.key === 'string' &&
    isSensitiveKey(step.key) &&
    !(allowMatcher && allowMatcher(step.key, `${currentPath}.storage.${step.key}`));
  for (const [k, v] of Object.entries(step)) {
    const fieldPath = currentPath ? `${currentPath}.${k}` : k;
    const isAllowed = allowMatcher ? allowMatcher(k, fieldPath) : false;
    if (CONTRACT_STRUCTURAL_STEP_KEYS.has(k)) {
      out[k] = v;
    } else if (k === 'route' && typeof v === 'string') {
      const nextRoute = redactRouteString(v, secretValuesRe);
      if (stats && nextRoute !== v) recordRedaction(stats, fieldPath);
      out[k] = nextRoute;
    } else if (k === 'urlIncludes' && typeof v === 'string') {
      const nextUrl = redactRouteString(v, secretValuesRe);
      if (stats && nextUrl !== v) recordRedaction(stats, fieldPath);
      out[k] = nextUrl;
    } else if (isSensitiveStorageAssert && (k === 'expected' || k === 'expectedValue')) {
      out[k] = redactSensitiveScalarValue(step.key, v, { typedPlaceholders, stats, fieldPath });
    } else if (k === 'expected' && typeof v === 'number') {
      out[k] = v;
    } else if (!isAllowed && isSensitiveKey(k)) {
      if (v !== null && typeof v === 'object') {
        out[k] = redactForEvidence(v, { extraSecretValues: secretValuesRe, allowlist: allowMatcher, typedPlaceholders, stats, currentPath: fieldPath });
      } else {
        out[k] = redactSensitiveScalarValue(k, v, { typedPlaceholders, stats, fieldPath });
      }
    } else if (isAllowed && (v === null || typeof v !== 'object')) {
      out[k] = v;
    } else {
      out[k] = redactForEvidence(v, { extraSecretValues: secretValuesRe, allowlist: allowMatcher, typedPlaceholders, stats, currentPath: fieldPath });
    }
  }
  return out;
}

/**
 * Redacts sensitive secrets from a contract before sealing it into `contract.json`
 * while preserving all structural fields required by `validateContract()` and `evaluateGate()`.
 */
export function redactContractForEvidence(
  contract,
  { extraSecretValues = null, allowlist = null, typedPlaceholders = undefined, stats = null } = {}
) {
  if (!contract || typeof contract !== 'object') return contract;
  const contractRedactionCfg = contract.redaction && typeof contract.redaction === 'object' ? contract.redaction : null;
  const effectiveAllowlist = [
    ...(Array.isArray(contractRedactionCfg?.allowlist) ? contractRedactionCfg.allowlist : []),
    ...(Array.isArray(allowlist) ? allowlist : [])
  ];
  const allowMatcher = compileAllowlistMatcher(
    typeof allowlist === 'function' ? allowlist : effectiveAllowlist.length > 0 ? effectiveAllowlist : null
  );
  const effectiveTyped =
    typedPlaceholders !== undefined ? Boolean(typedPlaceholders) : Boolean(contractRedactionCfg?.typedPlaceholders);

  const combinedSecrets = new Set();
  if (extraSecretValues && !(extraSecretValues instanceof RegExp)) {
    for (const s of extraSecretValues) combinedSecrets.add(s);
  }
  const collectOpts = allowMatcher ? { allowlist: allowMatcher } : {};
  collectSensitiveValues(contract.storage, combinedSecrets, { ...collectOpts, currentPath: 'storage' });
  collectSensitiveValues(contract.sharedStorage, combinedSecrets, { ...collectOpts, currentPath: 'sharedStorage' });
  collectSensitiveValues(contract.mocks, combinedSecrets, { ...collectOpts, currentPath: 'mocks' });
  collectSensitiveValues(contract.sharedMocks, combinedSecrets, { ...collectOpts, currentPath: 'sharedMocks' });
  collectSensitiveValues(contract.presets, combinedSecrets, { ...collectOpts, currentPath: 'presets' });
  collectSensitiveValues(contract.systemInfo, combinedSecrets, { ...collectOpts, currentPath: 'systemInfo' });
  for (const [cIdx, tc] of (contract.cases || []).entries()) {
    if (!tc || typeof tc !== 'object') continue;
    collectSensitiveValues(tc.route, combinedSecrets, { ...collectOpts, currentPath: `cases[${cIdx}].route` });
    collectSensitiveValues(tc.storage, combinedSecrets, { ...collectOpts, currentPath: `cases[${cIdx}].storage` });
    collectSensitiveValues(tc.mocks, combinedSecrets, { ...collectOpts, currentPath: `cases[${cIdx}].mocks` });
    collectSensitiveValues(tc.systemInfo, combinedSecrets, { ...collectOpts, currentPath: `cases[${cIdx}].systemInfo` });
  }
  const secretValuesRe =
    extraSecretValues instanceof RegExp ? extraSecretValues : buildSecretValuesRegex(combinedSecrets);

  const commonOpts = {
    extraSecretValues: secretValuesRe,
    allowlist: allowMatcher,
    typedPlaceholders: effectiveTyped,
    stats
  };

  const out = { ...contract };
  for (const field of ['storage', 'sharedStorage', 'mocks', 'sharedMocks', 'presets', 'systemInfo']) {
    if (out[field] !== undefined) {
      out[field] = redactForEvidence(out[field], { ...commonOpts, currentPath: field });
    }
  }
  for (const stepListField of ['beforeSteps', 'afterSteps']) {
    if (Array.isArray(out[stepListField])) {
      out[stepListField] = out[stepListField].map((st, idx) =>
        redactContractStep(st, secretValuesRe, { ...commonOpts, currentPath: `${stepListField}[${idx}]` })
      );
    }
  }
  if (Array.isArray(contract.cases)) {
    out.cases = contract.cases.map((tc, cIdx) => {
      if (!tc || typeof tc !== 'object') return tc;
      const casePrefix = `cases[${cIdx}]`;
      const safeTc = { ...tc };
      if (typeof safeTc.route === 'string') {
        const nextRoute = redactRouteString(safeTc.route, secretValuesRe);
        if (stats && nextRoute !== safeTc.route) recordRedaction(stats, `${casePrefix}.route`);
        safeTc.route = nextRoute;
      }
      if (typeof safeTc.title === 'string') {
        const nextTitle = redactStringValue(safeTc.title, { maxStringLength: 0, redactEmbeddedJson: true, jsonDepth: 0, maxDepth: 12, secretValuesRe });
        if (stats && nextTitle !== safeTc.title) recordRedaction(stats, `${casePrefix}.title`);
        safeTc.title = nextTitle;
      }
      if (typeof safeTc.summary === 'string') {
        const nextSummary = redactStringValue(safeTc.summary, { maxStringLength: 0, redactEmbeddedJson: true, jsonDepth: 0, maxDepth: 12, secretValuesRe });
        if (stats && nextSummary !== safeTc.summary) recordRedaction(stats, `${casePrefix}.summary`);
        safeTc.summary = nextSummary;
      }
      for (const field of ['storage', 'mocks', 'systemInfo']) {
        if (safeTc[field] !== undefined) {
          safeTc[field] = redactForEvidence(safeTc[field], { ...commonOpts, currentPath: `${casePrefix}.${field}` });
        }
      }
      if (Array.isArray(safeTc.steps)) {
        safeTc.steps = safeTc.steps.map((st, sIdx) =>
          redactContractStep(st, secretValuesRe, { ...commonOpts, currentPath: `${casePrefix}.steps[${sIdx}]` })
        );
      }
      return safeTc;
    });
  }
  return out;
}
