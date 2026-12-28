/**
 * postgres-mcp - JSONB Schema Utilities
 *
 * Path normalization, preprocessing, and helper functions for JSONB operations.
 *
 * PATH FORMAT NORMALIZATION:
 * Path-normalized tools (pg_jsonb_extract, pg_jsonb_set, pg_jsonb_insert, pg_jsonb_typeof)
 * accept both STRING ('a.b[0]' or 'a.b.0') and ARRAY (['a', 'b', '0']) formats (plus numeric indices);
 * pg_jsonb_delete does not parse [0] bracket notation, and pg_jsonb_path_query/pg_jsonb_validate_path
 * accept SQL/JSONPath strings only.
 */

import { isRecord } from "../../../../utils/type-guards.js";

/**
 * Convert a string path to array format
 * 'a.b[0].c' → ['a', 'b', '0', 'c']
 * 'a.b.0' → ['a', 'b', '0']
 * '[-1]' → ['-1'] (supports negative indices)
 */
export function stringPathToArray(path: string): string[] {
  // Handle JSONPath format ($.a.b) - strip leading $., standalone $, or leading . if present
  let normalized = path.startsWith("$.") ? path.slice(2) : path;
  if (normalized.startsWith("$")) normalized = normalized.slice(1);
  if (normalized.startsWith(".")) normalized = normalized.slice(1);

  // Replace array notation [0] or [-1] with .0 or .-1 (supports negative indices)
  normalized = normalized.replace(/\[(-?\d+)\]/g, ".$1");

  return normalized.split(".").filter((p) => p !== "");
}

/**
 * Convert array path to dot-delimited string format
 * ['a', 'b', '0'] → 'a.b.0'
 */
export function arrayPathToString(path: string[]): string {
  return path.join(".");
}

/**
 * Normalize path to string-array format (for extract/set/delete/typeof handlers)
 * Accepts both string paths and arrays with mixed string/number elements
 */
export function normalizePathToArray(
  path: string | number | (string | number)[],
): string[] {
  if (typeof path === "number") {
    return [String(path)];
  }
  if (typeof path === "string") {
    return stringPathToArray(path);
  }
  return path.map((p) => String(p));
}

/**
 * Normalize path for jsonb_insert - converts numeric path segments to numbers
 * PostgreSQL jsonb_insert requires integer indices for array access
 * 'tags.0' → ['tags', 0] (number, not string)
 * 0 → [0] (bare number wrapped in array)
 */
export function normalizePathForInsert(
  path: string | number | (string | number)[],
): (string | number)[] {
  // [INVARIANT]: Bound numeric segments to signed 32-bit int4 so BIGINT/float values stay object keys in jsonb_insert.
  const toBoundedInt4Segment = (p: number): string | number =>
    Number.isSafeInteger(p) && p >= -2_147_483_648 && p <= 2_147_483_647
      ? p
      : String(p);
  if (typeof path === "number") {
    return [toBoundedInt4Segment(path)];
  }
  const toBoundedSegment = (p: string): string | number => {
    if (!/^-?\d+$/.test(p)) return p;
    const n = Number(p);
    return Number.isSafeInteger(n) && n >= -2_147_483_648 && n <= 2_147_483_647 ? n : p;
  };
  if (typeof path === "string") {
    const segments = stringPathToArray(path);
    return segments.map(toBoundedSegment);
  }
  return path.map((p) =>
    typeof p === "number" ? toBoundedInt4Segment(p) : toBoundedSegment(p),
  );
}

/**
 * Normalize path to dot-delimited string format
 * Accepts both string paths and arrays with mixed string/number elements
 */
export function normalizePathToString(
  path: string | number | (string | number)[],
): string {
  if (typeof path === "number") {
    return String(path);
  }
  if (Array.isArray(path)) {
    return path.map((p) => String(p)).join(".");
  }
  return path;
}

export const MAX_JSONB_STRING_BYTES = 2 * 1024 * 1024;
export const MAX_JSONB_DEPTH = 64;

/**
 * Validate a raw JSON string against byte-size and bracket-nesting caps
 * before invoking `JSON.parse()` or forwarding to PostgreSQL `::jsonb`.
 */
export function assertBoundedRawJson(
  raw: string,
  maxBytes = MAX_JSONB_STRING_BYTES,
  maxDepth = MAX_JSONB_DEPTH,
): void {
  if (Buffer.byteLength(raw, "utf8") > maxBytes) {
    throw new Error(
      `JSONB string value exceeds maximum size of ${String(maxBytes)} bytes`,
    );
  }
  if (exceedsJsonBracketDepth(raw, maxDepth)) {
    throw new Error(
      `JSONB value exceeds maximum nesting depth of ${String(maxDepth)}`,
    );
  }
}

export function exceedsJsonbDepth(value: unknown, maxDepth: number): boolean {
  const vals: unknown[] = [value];
  const depths: number[] = [1];
  while (vals.length > 0) {
    const v = vals.pop();
    const depth = depths.pop() ?? 1;
    if (depth > maxDepth) return true;
    if (v === null || typeof v !== "object") continue;
    const nextDepth = depth + 1;
    if (Array.isArray(v)) {
      for (const el of v) {
        if (el !== null && typeof el === "object") {
          vals.push(el);
          depths.push(nextDepth);
        } else if (nextDepth > maxDepth) {
          return true;
        }
      }
    } else {
      for (const k in v) {
        if (!Object.hasOwn(v, k)) continue;
        const el: unknown = Reflect.get(v, k);
        if (el !== null && typeof el === "object") {
          vals.push(el);
          depths.push(nextDepth);
        } else if (nextDepth > maxDepth) {
          return true;
        }
      }
    }
  }
  return false;
}

export function exceedsJsonBracketDepth(raw: string, maxDepth: number): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw.charCodeAt(i);
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === 92) { // '\\'
        escaped = true;
      } else if (ch === 34) { // '"'
        inString = false;
      }
      continue;
    }
    if (ch === 34) { // '"'
      inString = true;
    } else if (ch === 123 || ch === 91) { // '{' or '['
      depth++;
      if (depth > maxDepth) return true;
    } else if (ch === 125 || ch === 93) { // '}' or ']'
      if (depth > 0) depth--;
    }
  }
  return false;
}

/**
 * Parse JSON string values for JSONB value parameters.
 * MCP clients may send objects as JSON strings.
 * [BOUNDARY]: `exceedsJsonBracketDepth` runs pre-parse to prevent V8 `JSON.parse` stack overflow; `catch` rethrows `RangeError`/size/depth errors and falls back to raw strings on other parse errors.
 */
export function parseJsonbValue(value: unknown): unknown {
  if (typeof value === "string") {
    if (Buffer.byteLength(value, "utf8") > MAX_JSONB_STRING_BYTES) {
      throw new Error(
        `JSONB string value exceeds maximum size of ${String(MAX_JSONB_STRING_BYTES)} bytes`,
      );
    }
    if (exceedsJsonBracketDepth(value, MAX_JSONB_DEPTH)) {
      throw new Error(
        `JSONB value exceeds maximum nesting depth of ${String(MAX_JSONB_DEPTH)}`,
      );
    }
    try {
      const parsed: unknown = JSON.parse(value);
      if (exceedsJsonbDepth(parsed, MAX_JSONB_DEPTH)) {
        throw new Error(
          `JSONB value exceeds maximum nesting depth of ${String(MAX_JSONB_DEPTH)}`,
        );
      }
      return parsed;
    } catch (err: unknown) {
      if (
        err instanceof RangeError ||
        (err instanceof Error &&
          (err.message.includes("maximum nesting depth") ||
            err.message.includes("maximum size")))
      ) {
        throw err;
      }
      return value; // Keep as string if not valid JSON
    }
  }
  if (value !== null && typeof value === "object") {
    if (exceedsJsonbDepth(value, MAX_JSONB_DEPTH)) {
      throw new Error(
        `JSONB value exceeds maximum nesting depth of ${String(MAX_JSONB_DEPTH)}`,
      );
    }
  }
  return value;
}

/**
 * Preprocess JSONB tool parameters to normalize common input patterns.
 * Handles aliases and schema.table format parsing.
 * Exported for `jsonb/{basic,basic-extra,advanced,pretty}.ts` `z.preprocess(...)` wrappers.
 *
 * SPLIT SCHEMA PATTERN:
 * - Schema modules (`jsonb/{basic,basic-extra,advanced,pretty}.ts`) wrap refined handler schemas with `z.preprocess(preprocessJsonbParams, ...)` and export `Jsonb*Schema` for handlers, while plain `z.object()` `*SchemaBase` exports remain un-preprocessed for MCP inputSchema visibility.
 */
export function preprocessJsonbParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }
  const result: Record<string, unknown> = { ...input };

  if (result["tableName"] !== undefined && result["table"] === undefined) {
    result["table"] = result["tableName"];
  }
  // Alias: name → table (for consistency with other tool groups)
  if (result["name"] !== undefined && result["table"] === undefined) {
    result["table"] = result["name"];
  }
  if (result["col"] !== undefined && result["column"] === undefined) {
    result["column"] = result["col"];
  }
  if (result["filter"] !== undefined && result["where"] === undefined) {
    result["where"] = result["filter"];
  }
  // Alias: contains → value (for pg_jsonb_contains)
  if (result["contains"] !== undefined && result["value"] === undefined) {
    result["value"] = result["contains"];
  }

  // Parse schema.table format only when schema is unset (never discard conflicting embedded schema)
  if (typeof result["table"] === "string" && result["table"].includes(".")) {
    const parts = result["table"].split(".");
    if (parts.length === 2 && parts[0] && parts[1] && result["schema"] === undefined) {
      result["schema"] = parts[0];
      result["table"] = parts[1];
    }
  }

  return result;
}
