/**
 * PostgreSQL Performance Tools - Shared Helpers
 *
 * Common utilities shared across performance stat modules.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import { ValidationError } from "../../../../types/errors.js";

/** Helper to handle undefined params (allows tools to be called without {}) */
export const defaultToEmpty = (val: unknown): unknown => val ?? {};

/** Helper to coerce string numbers to JavaScript numbers (PostgreSQL returns BIGINT as strings) */
export const toNum = (val: unknown): number | null =>
  val === null || val === undefined ? null : Number(val);

/**
 * Coerce string-typed numbers to actual numbers for z.preprocess().
 * Returns undefined for non-numeric strings so .optional() defaults kick in.
 * Prevents NaN leaking into SQL via z.coerce.number().
 */
export const coerceNumber = (val: unknown): unknown =>
  typeof val === "string"
    ? isNaN(Number(val))
      ? undefined
      : Number(val)
    : val;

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

  const targetSchema = schema ?? "public";
  const [schemaResult, tableResult] = await Promise.all([
    schema
      ? adapter.executeQuery(
          `SELECT 1 FROM information_schema.schemata WHERE schema_name = $1`,
          [schema],
        )
      : Promise.resolve(null),
    table
      ? adapter.executeQuery(
          `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
          [targetSchema, table],
        )
      : Promise.resolve(null),
  ]);

  // Check schema existence first for granular error messages
  if (schema !== undefined && schema !== "" && schemaResult && (!schemaResult.rows || schemaResult.rows.length === 0)) {
    throw new ValidationError(`Schema "${schema}" does not exist`);
  }

  // Check table existence within the schema
  if (table !== undefined && table !== "" && tableResult && (!tableResult.rows || tableResult.rows.length === 0)) {
    throw new ValidationError(
      `Table "${targetSchema}.${table}" does not exist`,
    );
  }
}
