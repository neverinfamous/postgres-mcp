/**
 * postgres-mcp - Type Guards & Safe Narrowing Helpers
 *
 * Runtime narrowing helpers replacing unsafe `as T` assertions on
 * database rows, parsed JSON, error objects, and untrusted inputs.
 */

/** Check whether an unknown value is a non-null, non-array object record. */
export function isRecord(val: unknown): val is Record<string, unknown> {
  return typeof val === "object" && val !== null && !Array.isArray(val);
}

/** Narrow an unknown value to a string, returning the fallback if not a string. */
export function asString(val: unknown, fallback = ""): string {
  return typeof val === "string" ? val : fallback;
}

/** Narrow an unknown value to a string or null. */
export function asNullableString(val: unknown): string | null {
  return typeof val === "string" ? val : null;
}

/** Convert a valid Date to an ISO string (invalid Date -> null), or pass through an existing string unchanged (otherwise null). */
export function asNullableIsoString(val: unknown): string | null {
  if (val instanceof Date) {
    return Number.isNaN(val.getTime()) ? null : val.toISOString();
  }
  return asNullableString(val);
}

/** Narrow an unknown value to an optional string. */
export function asOptionalString(val: unknown): string | undefined {
  return typeof val === "string" ? val : undefined;
}

/** Coerce an unknown value (finite number or non-empty numeric string) to a finite number, returning the fallback otherwise. */
export function asNumber(val: unknown, fallback = 0): number {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim() !== "") {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

/** Coerce an unknown value (finite number or non-empty numeric string) to a finite number or null. */
export function asNullableNumber(val: unknown): number | null {
  if (val === null || val === undefined) return null;
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string" && val.trim() !== "") {
    const parsed = Number(val);
    if (Number.isFinite(parsed)) return parsed;
  }
  return null;
}

/** Narrow an unknown value to a boolean, returning the fallback otherwise. */
export function asBoolean(val: unknown, fallback = false): boolean {
  return typeof val === "boolean" ? val : fallback;
}

/** Narrow an unknown value to an optional boolean. */
export function asOptionalBoolean(val: unknown): boolean | undefined {
  return typeof val === "boolean" ? val : undefined;
}

/** Narrow an unknown value to a string array, keeping only string elements. */
export function asStringArray(val: unknown): string[] {
  if (!Array.isArray(val)) return [];
  return val.filter((item): item is string => typeof item === "string");
}

/** Narrow an unknown value to an array of records, keeping only record elements. */
export function asRecordArray(val: unknown): Record<string, unknown>[] {
  if (!Array.isArray(val)) return [];
  return val.filter(isRecord);
}

/** Extract a string `code` property from an unknown error object (e.g., errno or PG code). */
export function getErrnoCode(err: unknown): string | undefined {
  if (isRecord(err) && typeof err["code"] === "string") {
    return err["code"];
  }
  return undefined;
}

/** Create a prototype-free record suitable for dynamic string keys. */
export function createNullProtoRecord<V>(): Record<string, V> {
  const record: Record<string, V> = {};
  Object.setPrototypeOf(record, null);
  return record;
}

/**
 * Check whether a raw JSON string exceeds a maximum object/array nesting depth.
 * [BOUNDARY]: Linear `O(N)` pre-`JSON.parse()` scan preventing V8 stack exhaustion on untrusted payloads.
 */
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
