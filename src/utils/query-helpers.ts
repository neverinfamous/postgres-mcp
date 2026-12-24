/**
 * postgres-mcp - Query Helpers
 *
 * Shared utilities for tool handlers and resource files.
 * Eliminates duplicated limit-coercion, default-limit, and type-coercion logic.
 */

/** Default maximum rows returned when no limit is specified */
export const DEFAULT_QUERY_LIMIT = 100;

/**
 * Safe numeric coercion for z.preprocess() in SchemaBase definitions.
 *
 * z.coerce.number() converts "abc" → NaN, which Zod rejects at the SDK
 * boundary with a raw MCP -32602 error before the handler's try/catch.
 * This helper converts non-numeric values to undefined so the
 * .optional() chain kicks in and the handler receives undefined instead.
 *
 * Usage: `z.preprocess(coerceNumber, z.number().optional())`
 */
export function coerceNumber(val: unknown, _ctx?: unknown): unknown {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "number") return Number.isFinite(val) ? val : undefined;
  if (typeof val === "string") {
    if (val.trim() === "") return undefined;
    const n = Number(val);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

const STRICT_DECIMAL_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)$/;

/**
 * Strict numeric coercion for z.preprocess() in schemas where silent defaulting is not desired.
 * Trims surrounding whitespace; empty/whitespace-only strings return undefined so `.optional()` defaults apply.
 * Accepts finite decimal strings only (rejects hex/binary/exponent notation).
 * Returns the original invalid value so Zod or the handler can yield a type/validation error.
 */
export function coerceStrictNumber(val: unknown, _ctx?: unknown): unknown {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (trimmed === "") return undefined;
    if (!STRICT_DECIMAL_RE.test(trimmed)) return val;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : val;
  }
  return val;
}

/**
 * Coerce a database row value to a JS number.
 * Handles BIGINT strings returned by the pg driver as strings.
 * Returns null for null/undefined inputs.
 */
export const toNum = (val: unknown): number | null => {
  if (val === null || val === undefined) return null;
  if (typeof val === "string" && val.trim() === "") return null;
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
};

/**
 * Row-count threshold below which index recommendations are suppressed.
 * Used by resource handlers (vector, postgis) to skip index suggestions
 * on tables too small to benefit from them.
 */
export const SMALL_TABLE_THRESHOLD = 1000;

/**
 * Safely coerce an unknown database row value to a string.
 * Handles string, number, null/undefined, and object values.
 */
export function toStr(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "";
  if (typeof value === "number") return value.toString();
  if (typeof value === "object") return JSON.stringify(value);
  return "";
}

const STRICT_NON_NEGATIVE_DECIMAL_RE = /^\d+(?:\.\d+)?$/;

/**
 * Coerce a raw limit parameter into a usable value.
 *
 * MCP clients may pass limits as strings, numbers, undefined, or 0.
 * This helper normalizes all cases:
 * - `undefined` → defaultLimit
 * - `NaN` / non-numeric strings → defaultLimit
 * - `0` → `null` (no limit — return all rows)
 * - Positive number `>= 1` → truncated safe integer (`< 1` or non-safe → defaultLimit)
 * - Negative / other → defaultLimit
 *
 * @param raw - Raw limit value from parsed Zod schema (may be any type)
 * @param defaultLimit - Fallback limit (default: DEFAULT_QUERY_LIMIT)
 * @returns The resolved limit, or `null` for unlimited
 */
export function coerceLimit(
  raw: unknown,
  defaultLimit: number = DEFAULT_QUERY_LIMIT,
): number | null {
  if (raw === undefined || raw === null) return defaultLimit;
  if (typeof raw !== "number" && typeof raw !== "string") return defaultLimit;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (trimmed === "" || !STRICT_NON_NEGATIVE_DECIMAL_RE.test(trimmed)) {
      return defaultLimit;
    }
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) return defaultLimit;
    if (num === 0) return null;
    if (num < 1) return defaultLimit;
    const truncated = Math.trunc(num);
    if (!Number.isSafeInteger(truncated)) return defaultLimit;
    return truncated;
  }
  if (!Number.isFinite(raw) || raw < 0) return defaultLimit;
  if (raw === 0) return null;
  if (raw < 1) return defaultLimit;
  const truncated = Math.trunc(raw);
  if (!Number.isSafeInteger(truncated)) return defaultLimit;
  return truncated;
}

/**
 * Build a SQL LIMIT clause from a coerced limit value.
 *
 * @param limitVal - Resolved limit from coerceLimit(), or null for unlimited
 * @returns ` LIMIT N` string, or empty string for unlimited
 */
export function buildLimitClause(limitVal: number | null): string {
  return limitVal !== null ? ` LIMIT ${String(limitVal)}` : "";
}
