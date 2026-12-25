/**
 * postgres-mcp — Content-Type-Aware Token Estimation Utility
 *
 * Replaces naive `Buffer.byteLength / 4` with calibrated byte-per-token
 * divisors (`/ 3` JSON, `/ 3.5` SQL, `/ 4` prose) and a bounded, cycle-safe
 * object walker (`estimateJsonTokens`) that avoids extra `JSON.stringify` allocations.
 */

import { isRecord } from "./type-guards.js";

export type TokenContentType = "json" | "sql" | "text";

function isAsciiOnly(str: string): boolean {
  for (let i = 0; i < str.length; i++) {
    if (str.charCodeAt(i) > 0x7f) return false;
  }
  return true;
}

export function utf8ByteLength(str: string): number {
  return isAsciiOnly(str) ? str.length : Buffer.byteLength(str, "utf8");
}

/**
 * Estimate token count for a string according to its content type:
 * - `"json"`: ~3 bytes/token (punctuation-dense JSON payloads)
 * - `"sql"`:  ~3.5 bytes/token (SQL statements and DDL)
 * - `"text"`: ~4 bytes/token (English prose / plain text)
 */
export function estimateTokens(
  text: string,
  contentType: TokenContentType = "text",
): number {
  if (text.length === 0) return 0;
  const bytes = utf8ByteLength(text);
  switch (contentType) {
    case "json":
      return Math.ceil(bytes / 3);
    case "sql":
      return Math.ceil(bytes / 3.5);
    case "text":
      return Math.ceil(bytes / 4);
  }
}

function estimateArrayJsonBytes(
  items: readonly unknown[],
  seen: WeakSet<object>,
  budget: { remaining: number },
  depth: number,
): number {
  if (items.length === 0) return 2;
  if (items.length > 60) {
    let sampleBytes = 0;
    const sampleCount = Math.min(5, items.length);
    for (let i = 0; i < sampleCount; i++) {
      sampleBytes += estimateJsonBytesInner(items[i], seen, budget, depth + 1);
    }
    return (
      2 +
      Math.ceil((sampleBytes / sampleCount) * items.length) +
      (items.length - 1)
    );
  }
  let bytes = 2;
  for (let i = 0; i < items.length; i++) {
    if (i > 0) bytes += 1;
    bytes += estimateJsonBytesInner(items[i], seen, budget, depth + 1);
    if (budget.remaining <= 0) break;
  }
  return bytes;
}

function estimateRecordJsonBytes(
  value: Record<string, unknown>,
  seen: WeakSet<object>,
  budget: { remaining: number },
  depth: number,
): number {
  let bytes = 2;
  let first = true;
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    const child = value[key];
    if (
      child === undefined ||
      typeof child === "function" ||
      typeof child === "symbol"
    ) {
      continue;
    }
    if (!first) bytes += 1;
    first = false;
    bytes +=
      utf8ByteLength(key) +
      3 +
      estimateJsonBytesInner(child, seen, budget, depth + 1);
    if (budget.remaining <= 0) break;
  }
  return bytes;
}

function estimateJsonBytesInner(
  value: unknown,
  seen: WeakSet<object>,
  budget: { remaining: number },
  depth: number,
): number {
  if (depth > 12 || --budget.remaining < 0) return 16;
  if (value === null || value === undefined) return 4;

  switch (typeof value) {
    case "string":
      return utf8ByteLength(value) + 2;
    case "number":
      return Number.isFinite(value) ? String(value).length : 4;
    case "boolean":
      return value ? 4 : 5;
    case "bigint":
      return 12;
    case "function":
    case "symbol":
      return 0;
    case "undefined":
      return 4;
    case "object":
      break;
  }

  if (ArrayBuffer.isView(value)) return value.byteLength;
  if (value instanceof Date) return 26;
  if (seen.has(value)) return 0;

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return estimateArrayJsonBytes(value, seen, budget, depth);
    }
    return isRecord(value)
      ? estimateRecordJsonBytes(value, seen, budget, depth)
      : 2;
  } finally {
    seen.delete(value);
  }
}

/**
 * Estimate compact JSON byte length for an arbitrary object/value without full `JSON.stringify` allocation.
 */
export function estimateJsonBytes(value: unknown, maxNodes = 25_000): number {
  return estimateJsonBytesInner(
    value,
    new WeakSet(),
    { remaining: maxNodes },
    0,
  );
}

/**
 * Estimate JSON token count for an arbitrary object/value without full `JSON.stringify` allocation.
 */
export function estimateJsonTokens(value: unknown, maxNodes = 25_000): number {
  return Math.ceil(estimateJsonBytes(value, maxNodes) / 3);
}

const SQL_PREFIX_RE =
  /^\s*(?:SELECT|INSERT|UPDATE|DELETE|WITH|CREATE|ALTER|DROP|EXPLAIN|VACUUM|ANALYZE|REINDEX|COPY|GRANT|REVOKE)\b/i;

/**
 * Infer content type for arbitrary tool result values and compute calibrated token estimate.
 */
export function estimatePayloadTokens(value: unknown): number {
  if (typeof value === "string") {
    const trimmed = value.trimStart();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      return estimateTokens(value, "json");
    }
    if (SQL_PREFIX_RE.test(trimmed)) {
      return estimateTokens(value, "sql");
    }
    return estimateTokens(value, "text");
  }
  return estimateJsonTokens(value);
}

/**
 * Serialize a JSON object payload with an inline `_meta.tokenEstimate` field.
 */
export function stringifyWithTokenEstimate(payload: object): string {
  // [INVARIANT]: Emit `_meta` last so `lastIndexOf()` splices the outer envelope field in one pass.
  let body: Record<string, unknown>;
  if (Object.hasOwn(payload, "_meta")) {
    const entries = Object.entries(payload).filter(([key]) => key !== "_meta");
    body = { ...Object.fromEntries(entries), _meta: { tokenEstimate: 0 } };
  } else {
    body = { ...payload, _meta: { tokenEstimate: 0 } };
  }
  const initial = JSON.stringify(body, null, 2);
  const tokenEstimate = estimateTokens(initial, "json");
  const needle = '"tokenEstimate": 0';
  const idx = initial.lastIndexOf(needle);
  if (idx === -1) return initial;
  return `${initial.slice(0, idx)}"tokenEstimate": ${String(tokenEstimate)}${initial.slice(idx + needle.length)}`;
}
