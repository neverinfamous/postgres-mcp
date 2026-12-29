/**
 * PostgreSQL Performance Tools - Shared Helpers
 *
 * Common utilities shared across performance stat modules.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import { ValidationError } from "../../../../types/errors.js";
import {
  fenceUntrustedContent,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { redactPgSqlLiterals } from "../../../../utils/pg-sql-redactor.js";
import { asNullableIsoString, isRecord } from "../../../../utils/type-guards.js";

/** Redact SQL literals, strip control/BiDi chars, optionally slice post-redaction, and nonce-fence untrusted query text. */
export const fenceSqlField = (
  val: unknown,
  nonce?: string,
  maxPreviewLen?: number,
): unknown => {
  if (typeof val !== "string" || val === "") return val;
  const sanitized = sanitizeLogText(redactPgSqlLiterals(val));
  const preview =
    maxPreviewLen !== undefined && sanitized.length > maxPreviewLen
      ? sanitized.slice(0, maxPreviewLen)
      : sanitized;
  return fenceUntrustedContent(preview, 8192, nonce);
};

const MAX_PLAN_FENCE_DEPTH = 32;
const FORBIDDEN_PLAN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Recursively redact, sanitize, and nonce-fence string leaves inside EXPLAIN plan
 * payloads while enforcing a recursion depth cap and stripping prototype keys.
 */
export function fenceJsonPlanValue(
  val: unknown,
  nonce: string,
  depth = 0,
): unknown {
  if (depth > MAX_PLAN_FENCE_DEPTH) return "[MAX_DEPTH]";
  if (typeof val === "string") {
    // [INVARIANT]: Keep +256 lookahead before redacting so literals/comments crossing 8192 chars redact cleanly before slicing.
    const bounded = val.length > 8448 ? val.slice(0, 8448) : val;
    const redacted = sanitizeLogText(redactPgSqlLiterals(bounded));
    const capped = redacted.length > 8192 ? redacted.slice(0, 8192) : redacted;
    return fenceUntrustedContent(capped, 8192, nonce);
  }
  if (Array.isArray(val)) {
    return val.map((item) => fenceJsonPlanValue(item, nonce, depth + 1));
  }
  if (val instanceof Date) return asNullableIsoString(val);
  if (isRecord(val)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(val)) {
      if (FORBIDDEN_PLAN_KEYS.has(k)) continue;
      out[k] = fenceJsonPlanValue(v, nonce, depth + 1);
    }
    return out;
  }
  return val;
}

/** Helper to handle undefined params (allows tools to be called without {}) */
export const defaultToEmpty = (val: unknown): unknown => val ?? {};

/** Helper to coerce string numbers to JavaScript numbers (PostgreSQL returns BIGINT as strings) */
export const toNum = (val: unknown): number | null =>
  val === null || val === undefined ? null : Number(val);

/**
 * Validate that a table/schema exists before executing performance queries.
 * Throws a ValidationError so the handler's catch block routes through
 * formatHandlerErrorResponse(), ensuring code/category/recoverable fields
 * are included in the structured error response.
 *
 * Call inside the handler's try/catch BEFORE executing the main query.
 */
export async function validatePerformanceTableExists(
  adapter: PostgresAdapter,
  table?: string,
  schema?: string,
): Promise<void> {
  if (schema?.trim() === "") {
    throw new ValidationError("Schema name must not be blank");
  }
  if (!table && !schema) return;

  const targetSchema = schema !== undefined && schema !== "" ? schema : "public";
  const hasSchema = schema !== undefined && schema !== "";
  const hasTable = table !== undefined && table !== "";

  if (hasSchema && hasTable) {
    const existsRes = await adapter.executeQuery(
      `SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1) AS schema_exists, EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2) AS table_exists`,
      [schema, table],
    );
    const row = existsRes.rows?.[0];
    if (!row || row["schema_exists"] === false) {
      throw new ValidationError(`Schema "${sanitizeLogText(schema)}" does not exist`);
    }
    if (row["table_exists"] === false) {
      throw new ValidationError(
        `Table "${sanitizeLogText(targetSchema)}.${sanitizeLogText(table)}" does not exist`,
      );
    }
    return;
  }

  if (hasSchema) {
    const schemaResult = await adapter.executeQuery(
      `SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1`,
      [schema],
    );
    if (!schemaResult.rows || schemaResult.rows.length === 0) {
      throw new ValidationError(`Schema "${sanitizeLogText(schema)}" does not exist`);
    }
    return;
  }

  if (hasTable) {
    const tableResult = await adapter.executeQuery(
      `SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
      [targetSchema, table],
    );
    if (!tableResult.rows || tableResult.rows.length === 0) {
      throw new ValidationError(
        `Table "${sanitizeLogText(targetSchema)}.${sanitizeLogText(table)}" does not exist`,
      );
    }
  }
}

/** Resolve totalCount from primary COUNT(*) OVER() row or fallback COUNT(*) query. */
export async function resolveTotalCount(
  adapter: PostgresAdapter,
  rowTotal: unknown,
  countSql: string,
  queryParams: readonly unknown[] = [],
): Promise<number | undefined> {
  if (rowTotal !== undefined && rowTotal !== null) {
    return toNum(rowTotal) ?? undefined;
  }
  const countResult = await adapter.executeQuery(countSql, [...queryParams]);
  return toNum(countResult.rows?.[0]?.["total"]) ?? undefined;
}
