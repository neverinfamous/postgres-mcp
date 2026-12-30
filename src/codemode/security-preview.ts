/**
 * postgres-mcp - Code Mode Preview Serialization & Secret Redaction Helpers
 *
 * [BOUNDARY]: Bounded result preview serialization and secret redaction for
 * plain and JSON-escaped key-value strings.
 */

import {
  isSensitiveKey,
  redactInlineSecrets,
  stripUnsafeControlChars,
} from "../utils/log-sanitizer.js";

const JSON_KV_STR_RE = /"([^"\\]{1,128})"\s*:\s*"/g;
const JSON_ESC_KV_STR_RE = /\\"([^"\\]{1,128})\\"\s*:\s*\\"/g;
const KV_ESC_PREFIX_RE =
  /\b([a-z0-9_-]{0,32}(?:password|passwd|pwd|passphrase|secrets?|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token))\s*([=:])\s*\\"/gi;
const CLI_FLAG_ESC_PREFIX_RE =
  /(^|[\s(,;])(--?[a-z0-9_-]{0,32}(?:password|passwd|pwd|passphrase|secrets?|api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|auth[_-]?token|token))(\s+)\\"/gi;

function scanEscapedQuoteEnd(
  s: string,
  start: number,
): { end: number; closed: boolean } {
  let i = start;
  const len = s.length;
  while (i < len) {
    if (s.charCodeAt(i) === 92) {
      let j = i;
      while (j < len && s.charCodeAt(j) === 92) j++;
      if (j < len && s.charCodeAt(j) === 34) {
        // [INVARIANT]: `& 3 === 1` matches JSON-escaped closing quotes (1, 5, 9... backslashes), matching sandbox-ivm-redact.ts.
        if (((j - i) & 3) === 1) return { end: j + 1, closed: true };
        i = j + 1;
        continue;
      }
      i = j;
      continue;
    }
    i++;
  }
  return { end: len, closed: false };
}

function redactEscapedJsonKvSecrets(text: string): string {
  if (!text.includes('\\"') || !text.includes(":")) return text;
  let out = "";
  let last = 0;
  JSON_ESC_KV_STR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JSON_ESC_KV_STR_RE.exec(text)) !== null) {
    if (match.index < last) continue;
    const key = match[1] ?? "";
    if (!isSensitiveKey(key)) continue;
    const valStart = match.index + match[0].length;
    const { end, closed } = scanEscapedQuoteEnd(text, valStart);
    out += text.slice(last, valStart) + "[REDACTED]" + (closed ? '\\"' : "");
    last = end;
    JSON_ESC_KV_STR_RE.lastIndex = last;
  }
  return last === 0 ? text : out + text.slice(last);
}

function redactEscapedByPrefix(
  text: string,
  re: RegExp,
  applyInline: (chunk: string) => string,
): string {
  if (!text.includes('\\"')) return applyInline(text);
  let out = "";
  let last = 0;
  re.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text)) !== null) {
    if (match.index < last) continue;
    const prefixEnd = match.index + match[0].length;
    const { end, closed } = scanEscapedQuoteEnd(text, prefixEnd);
    out +=
      applyInline(text.slice(last, match.index)) +
      match[0] +
      "[REDACTED]" +
      (closed ? '\\"' : "");
    last = end;
    re.lastIndex = last;
  }
  return last === 0 ? applyInline(text) : out + applyInline(text.slice(last));
}

export function redactPreviewSecrets(text: string): string {
  // [INVARIANT]: Run escaped-quote KV/CLI-flag redaction before redactInlineSecrets and the ':' early return so colon-less \"...\" secrets are masked and not partially matched.
  const inline = redactEscapedByPrefix(text, KV_ESC_PREFIX_RE, (chunk) =>
    redactEscapedByPrefix(chunk, CLI_FLAG_ESC_PREFIX_RE, redactInlineSecrets),
  );
  if (!inline.includes('"') || !inline.includes(":")) {
    return inline;
  }
  let out = "";
  let last = 0;
  JSON_KV_STR_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = JSON_KV_STR_RE.exec(inline)) !== null) {
    if (match.index < last) continue;
    const key = match[1] ?? "";
    if (!isSensitiveKey(key)) continue;
    const valStart = match.index + match[0].length;
    let i = valStart;
    while (i < inline.length) {
      const ch = inline.charCodeAt(i);
      if (ch === 92) {
        i += 2;
        continue;
      }
      if (ch === 34) break;
      i++;
    }
    const closed = i < inline.length && inline.charCodeAt(i) === 34;
    out += inline.slice(last, valStart) + "[REDACTED]" + (closed ? '"' : "");
    last = closed ? i + 1 : inline.length;
    JSON_KV_STR_RE.lastIndex = last;
  }
  const plainRedacted = last === 0 ? inline : out + inline.slice(last);
  return redactEscapedJsonKvSecrets(plainRedacted);
}

export function sanitizeStringResult(
  result: string,
  maxResSize: number,
  previewLen: number,
  knownBytes?: number,
): unknown {
  const byteSize =
    knownBytes ??
    (result.length * 3 <= maxResSize
      ? result.length * 3
      : Buffer.byteLength(result, "utf8"));
  if (result.length > maxResSize || byteSize > maxResSize) {
    const exactBytes =
      knownBytes ??
      (result.length * 3 <= maxResSize
        ? Buffer.byteLength(result, "utf8")
        : byteSize);
    return {
      truncated: true,
      originalSize: exactBytes,
      maxSize: maxResSize,
      preview:
        stripUnsafeControlChars(
          redactPreviewSecrets(result.slice(0, previewLen + 256)),
          false,
        ).slice(0, previewLen) + "...",
    };
  }
  return result;
}

export function serializePreviewBounded(
  value: unknown,
  maxChars: number,
): string {
  const seen = new WeakSet();
  let out = "";
  const append = (chunk: string): boolean => {
    out += chunk;
    return out.length >= maxChars;
  };
  const visit = (v: unknown, depth: number): boolean => {
    if (out.length >= maxChars) return true;
    if (v === null || v === undefined) return append("null");
    if (typeof v === "string") {
      const remaining = Math.max(0, maxChars - out.length + 2);
      return append(JSON.stringify(v.slice(0, remaining)));
    }
    if (typeof v === "number" || typeof v === "boolean") {
      return append(JSON.stringify(v));
    }
    if (typeof v === "bigint" || typeof v === "symbol") {
      return append(JSON.stringify(v.toString()));
    }
    if (typeof v !== "object") return append("null");
    if (depth > 8 || seen.has(v)) return append('"[...]"');
    seen.add(v);
    try {
      if (v instanceof Date) {
        return append(JSON.stringify(v));
      }
      if (Array.isArray(v)) {
        if (append("[")) return true;
        const limit = Math.min(v.length, 500);
        for (let i = 0; i < limit; i++) {
          if (i > 0 && append(",")) return true;
          if (visit(v[i], depth + 1)) return true;
        }
        return append("]");
      }
      if (append("{")) return true;
      let first = true;
      for (const k in v) {
        if (!Object.hasOwn(v, k)) continue;
        if (!first && append(",")) return true;
        first = false;
        if (append(`${JSON.stringify(k)}:`)) return true;
        const val: unknown = Reflect.get(v, k);
        if (visit(val === undefined ? null : val, depth + 1)) return true;
      }
      return append("}");
    } finally {
      seen.delete(v);
    }
  };
  visit(value, 0);
  return out.length > maxChars ? out.slice(0, maxChars) : out;
}
