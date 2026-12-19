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

/** Redact SQL literals, strip control/BiDi chars, and nonce-fence untrusted query text. */
export const fenceSqlField = (val: unknown): unknown =>
  typeof val === "string" && val !== ""
    ? fenceUntrustedContent(sanitizeLogText(redactPgSqlLiterals(val)))
    : val;

/** Helper to handle undefined params (allows tools to be called without {}) */
export const defaultToEmpty = (val: unknown): unknown => val ?? {};

/** Helper to coerce string numbers to JavaScript numbers (PostgreSQL returns BIGINT as strings) */
export const toNum = (val: unknown): number | null =>
  val === null || val === undefined ? null : Number(val);

export { coerceNumber } from "../../../../utils/query-helpers.js";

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
  // Only validate when a specific table or schema is requested
  if (!table && !schema) return;

  const targetSchema = schema !== undefined && schema !== "" ? schema : "public";
  const [schemaResult, tableResult] = await Promise.all([
    schema
      ? adapter.executeQuery(
          `SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1`,
          [schema],
        )
      : Promise.resolve(null),
    table
      ? adapter.executeQuery(
          `SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
          [targetSchema, table],
        )
      : Promise.resolve(null),
  ]);

  // Check schema existence first for granular error messages
  if (schema !== undefined && schema !== "" && schemaResult && (!schemaResult.rows || schemaResult.rows.length === 0)) {
    throw new ValidationError(`Schema "${sanitizeLogText(schema)}" does not exist`);
  }

  // Check table existence within the schema
  if (table !== undefined && table !== "" && tableResult && (!tableResult.rows || tableResult.rows.length === 0)) {
    throw new ValidationError(
      `Table "${sanitizeLogText(targetSchema)}.${sanitizeLogText(table)}" does not exist`,
    );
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
