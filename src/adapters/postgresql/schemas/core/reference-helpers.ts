/**
 * postgres-mcp - Core Column Reference & Default Helpers
 */

import {
  asOptionalString,
  isRecord,
} from "../../../../utils/type-guards.js";

export interface ColumnReference {
  table: string;
  column: string;
  onDelete?: string;
  onUpdate?: string;
}

const FUNCTION_CONVERSIONS = new Map<string, string>([
  ["now()", "CURRENT_TIMESTAMP"],
  ["current_date()", "CURRENT_DATE"],
  ["current_time()", "CURRENT_TIME"],
  ["current_timestamp()", "CURRENT_TIMESTAMP"],
]);

const STRING_REFERENCE_RE =
  /^([a-zA-Z_][a-zA-Z0-9_.]*)\(([a-zA-Z_][a-zA-Z0-9_]*)\)$/;

/**
 * Parse string foreign key reference syntax: "table(column)" or "schema.table(column)"
 */
export function parseStringReference(
  ref: string,
): { table: string; column: string } | undefined {
  const match = STRING_REFERENCE_RE.exec(ref);
  if (match?.[1] !== undefined && match[2] !== undefined) {
    return { table: match[1], column: match[2] };
  }
  return undefined;
}

/**
 * Parse and validate a column's `references` input (string or `{ table, column }` object).
 * Returns either `{ ok: true, value }` or `{ ok: false, message }`.
 */
export function parseColumnReference(
  rawRef: unknown,
): { ok: true; value: ColumnReference | undefined } | { ok: false; message: string } {
  if (rawRef === undefined) {
    return { ok: true, value: undefined };
  }
  if (typeof rawRef === "string") {
    const parsed = parseStringReference(rawRef);
    if (!parsed) {
      return {
        ok: false,
        message:
          `Invalid references format: '${rawRef}'. ` +
          `Use object syntax {table: 'name', column: 'col'} or string syntax 'table(column)'.`,
      };
    }
    return { ok: true, value: parsed };
  }
  if (
    isRecord(rawRef) &&
    typeof rawRef["table"] === "string" &&
    rawRef["table"].trim() !== "" &&
    typeof rawRef["column"] === "string" &&
    rawRef["column"].trim() !== ""
  ) {
    const onDelete = asOptionalString(rawRef["onDelete"]);
    const onUpdate = asOptionalString(rawRef["onUpdate"]);
    return {
      ok: true,
      value: {
        table: rawRef["table"],
        column: rawRef["column"],
        ...(onDelete !== undefined ? { onDelete } : {}),
        ...(onUpdate !== undefined ? { onUpdate } : {}),
      },
    };
  }
  return {
    ok: false,
    message:
      "Invalid references value. Use object syntax {table: 'name', column: 'col'} with non-empty strings or string syntax 'table(column)'.",
  };
}

const NUMERIC_DEFAULT_RE = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const SQL_KEYWORD_DEFAULT_RE =
  /^(NULL|TRUE|FALSE|CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME|CURRENT_USER|SESSION_USER|LOCALTIME|LOCALTIMESTAMP)$/i;
const NEXTVAL_DEFAULT_RE = /^nextval\s*\(/i;
const UUID_FUNC_DEFAULT_RE = /^(gen_random_uuid|uuid_generate_v[1-4])\s*\(/i;

/**
 * Normalize a column default value (handling SQL functions vs string literals).
 */
export function resolveColumnDefault(
  rawDefault: string | number | boolean | null | undefined,
): string | undefined {
  if (rawDefault === undefined || rawDefault === null) return undefined;
  const defaultValue = String(rawDefault);
  const trimmed = defaultValue.trim();
  const converted = FUNCTION_CONVERSIONS.get(trimmed.toLowerCase());
  if (converted !== undefined) return converted;
  if (typeof rawDefault !== "string") return defaultValue;
  const isAlreadyQuoted =
    trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'");
  const lp = trimmed.indexOf("(");
  const hasParenPair = lp !== -1 && trimmed.includes(")", lp + 1);
  const isSqlExpression =
    NUMERIC_DEFAULT_RE.test(trimmed) ||
    hasParenPair ||
    trimmed.includes("::") ||
    SQL_KEYWORD_DEFAULT_RE.test(trimmed) ||
    NEXTVAL_DEFAULT_RE.test(trimmed) ||
    UUID_FUNC_DEFAULT_RE.test(trimmed);
  return !isAlreadyQuoted && !isSqlExpression
    ? `'${trimmed.replace(/'/g, "''")}'`
    : defaultValue;
}
