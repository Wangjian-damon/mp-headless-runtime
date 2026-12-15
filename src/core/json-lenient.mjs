/**
 * String-aware lenient JSON parser for real-world WeChat Mini Program config files
 * (`project.config.json`, `app.json`, page/component `.json`) that often contain
 * UTF-8 BOM, `//` or block JSONC comments, or trailing commas.
 *
 * Strictly reserved for Mini Program config artifacts — NEVER use on security
 * envelopes such as `seal.json`, `manifest.json`, or JSON-RPC protocol frames.
 */

export function stripJsonCommentsAndTrailingCommas(raw) {
  if (typeof raw !== 'string') return '';
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;

  let noComments = '';
  let inString = false;
  let escaped = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      noComments += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      noComments += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') {
        i += 1;
      }
      if (i < text.length) noComments += text[i];
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) {
        if (text[i] === '\n') noComments += '\n';
        i += 1;
      }
      if (i < text.length) i += 1;
      continue;
    }
    noComments += ch;
  }

  let cleaned = '';
  inString = false;
  escaped = false;
  for (let i = 0; i < noComments.length; i += 1) {
    const ch = noComments[i];
    if (inString) {
      cleaned += ch;
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      cleaned += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (j < noComments.length && /\s/.test(noComments[j])) {
        j += 1;
      }
      if (j < noComments.length && (noComments[j] === '}' || noComments[j] === ']')) {
        continue;
      }
    }
    cleaned += ch;
  }

  return cleaned;
}

export function parseJsonLenient(raw) {
  if (typeof raw !== 'string') {
    throw new SyntaxError('parseJsonLenient expected a JSON string');
  }
  try {
    return JSON.parse(raw);
  } catch {
    return JSON.parse(stripJsonCommentsAndTrailingCommas(raw));
  }
}
