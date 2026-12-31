/**
 * postgres-mcp — Audit Entry Codec
 *
 * Parses persisted JSONL audit entries and serializes new entries with a
 * strict byte-size ceiling (< TAIL_READ_BYTES 64 KiB).
 */

import {
  asBoolean,
  asNullableString,
  asNumber,
  asOptionalString,
  asString,
  asStringArray,
  isRecord,
} from "../utils/type-guards.js";
import type { AuditEntry } from "./types.js";

const VALID_CATEGORIES = new Set<string>([
  "read",
  "write",
  "admin",
  "auth",
  "error",
]);

function isAuditCategory(val: string): val is AuditEntry["category"] {
  return VALID_CATEGORIES.has(val);
}

export function parseAuditEntry(raw: unknown): AuditEntry | null {
  if (!isRecord(raw) || typeof raw["tool"] !== "string") return null;
  const rawCategory = asString(raw["category"], "write");
  return {
    timestamp: asString(raw["timestamp"]),
    requestId: asString(raw["requestId"]),
    tool: raw["tool"],
    caller: asOptionalString(raw["caller"]),
    category: isAuditCategory(rawCategory) ? rawCategory : "write",
    scope: asString(raw["scope"]),
    user: asNullableString(raw["user"]),
    scopes: asStringArray(raw["scopes"]),
    durationMs: asNumber(raw["durationMs"]),
    success: asBoolean(raw["success"]),
    error: asOptionalString(raw["error"]),
    args: isRecord(raw["args"]) ? raw["args"] : undefined,
    backup: asOptionalString(raw["backup"]),
    tokenEstimate:
      typeof raw["tokenEstimate"] === "number"
        ? raw["tokenEstimate"]
        : undefined,
    inputTokens:
      typeof raw["inputTokens"] === "number" ? raw["inputTokens"] : undefined,
    errorCategory: asOptionalString(raw["errorCategory"]),
  };
}

/** Maximum serialized audit line size (48 KiB < TAIL_READ_BYTES 64 KiB) */
const MAX_AUDIT_LINE_BYTES = 49_152;
const MAX_TRUNCATED_ERROR_CHARS = 2_048;

function buildMinimalAuditLine(entry: AuditEntry): string {
  return JSON.stringify({
    timestamp: entry.timestamp,
    requestId: entry.requestId.slice(0, 128),
    tool: entry.tool.slice(0, 128),
    category: entry.category,
    scope: entry.scope.slice(0, 128),
    user: typeof entry.user === "string" ? entry.user.slice(0, 128) : null,
    scopes: [],
    durationMs: entry.durationMs,
    success: entry.success,
    args: { _truncated: true },
  });
}

/**
 * Serialize an audit entry into a single JSONL line capped at MAX_AUDIT_LINE_BYTES (48 KiB).
 * [INVARIANT]: Non-throwing contract — falls back to `{ _unserializable: true }` / minimal
 * bounded entry when any field fails `JSON.stringify` (e.g., BigInt, circular refs, throwing `toJSON()`).
 */
export function serializeAuditLine(entry: AuditEntry): string {
  const safeFallback: AuditEntry = {
    ...entry,
    args: { _unserializable: true },
  };
  let full: string;
  try {
    full = JSON.stringify(entry);
  } catch {
    try {
      full = JSON.stringify(safeFallback);
    } catch {
      return buildMinimalAuditLine(safeFallback);
    }
  }
  if (
    full.length * 3 <= MAX_AUDIT_LINE_BYTES ||
    Buffer.byteLength(full, "utf-8") <= MAX_AUDIT_LINE_BYTES
  ) {
    return full;
  }
  const compactEntry: AuditEntry = {
    ...entry,
    ...(entry.args !== undefined ? { args: { _truncated: true } } : {}),
  };
  let compactLine: string;
  try {
    compactLine = JSON.stringify(compactEntry);
  } catch {
    return buildMinimalAuditLine(safeFallback);
  }
  if (
    compactLine.length * 3 <= MAX_AUDIT_LINE_BYTES ||
    Buffer.byteLength(compactLine, "utf-8") <= MAX_AUDIT_LINE_BYTES
  ) {
    return compactLine;
  }
  const truncatedError =
    typeof compactEntry.error === "string" &&
    compactEntry.error.length > MAX_TRUNCATED_ERROR_CHARS
      ? `${compactEntry.error.slice(0, MAX_TRUNCATED_ERROR_CHARS)}...[truncated]`
      : compactEntry.error;
  let errorTruncatedLine: string;
  try {
    errorTruncatedLine = JSON.stringify({
      ...compactEntry,
      ...(truncatedError !== undefined ? { error: truncatedError } : {}),
    });
  } catch {
    return buildMinimalAuditLine(compactEntry);
  }
  if (
    errorTruncatedLine.length * 3 <= MAX_AUDIT_LINE_BYTES ||
    Buffer.byteLength(errorTruncatedLine, "utf-8") <= MAX_AUDIT_LINE_BYTES
  ) {
    return errorTruncatedLine;
  }
  return buildMinimalAuditLine(compactEntry);
}
