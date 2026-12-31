/**
 * PostgreSQL pg_partman Extension Tools - Shared Helpers
 *
 * Common utilities used by partman operation and maintenance tools.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  ValidationError,
  ExtensionNotAvailableError,
} from "../../../../types/index.js";
import { asOptionalString } from "../../../../utils/type-guards.js";
import { logger } from "../../../../utils/logger.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import {
  needsQuoting,
  sanitizeIdentifier,
  validateIdentifier,
} from "../../../../utils/identifiers.js";

/**
 * Default row limit for partman list/analysis tools.
 * Shared across show_partitions, show_config, and analyze_partition_health.
 */
export const DEFAULT_PARTMAN_LIMIT = 50;

/**
 * [INVARIANT]: pg_partman's function-call syntax requires string interpolation for named
 * arguments (`p_parent_table := 'schema.table'`), which cannot use $1 params.
 * `validateIdentifier` enforces strict PostgreSQL identifier rules before interpolation.
 */
export function sanitizePartmanTableName(tableName: string): string {
  const parts = tableName.split(".");
  if (parts.length < 1 || parts.length > 2) {
    throw new ValidationError(
      "Table name contains invalid characters for pg_partman operations",
      { tableName },
    );
  }
  for (const part of parts) {
    try {
      validateIdentifier(part);
    } catch {
      throw new ValidationError(
        "Table name contains invalid characters for pg_partman operations",
        { tableName },
      );
    }
  }
  return tableName;
}

/**
 * Format a schema identifier safely for SQL interpolation (quoting reserved/mixed-case
 * identifiers while keeping simple lowercase schema names unquoted).
 */
export function formatPartmanSchemaIdent(schema: string): string {
  validateIdentifier(schema);
  return needsQuoting(schema) ? sanitizeIdentifier(schema) : schema;
}

/**
 * Validate and return an unquoted string value for caller-quoted `'...'` pg_partman arguments
 * (rejecting control characters, single quotes, semicolons, and backslashes).
 */
export function sanitizePartmanStringArg(value: string, label: string): string {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f || c === 0x27 || c === 0x3b || c === 0x5c) {
      throw new ValidationError(
        `Invalid ${label} for pg_partman operation: contains disallowed characters`,
      );
    }
  }
  return value;
}
/**
 * Detect the schema where pg_partman is installed.
 * Newer versions install to 'public' by default, older versions use 'partman'.
 */
export async function getPartmanSchema(
  adapter: PostgresAdapter,
): Promise<string> {
  const result = await adapter.executeQuery(`
        SELECT n.nspname AS table_schema
        FROM pg_extension e
        JOIN pg_namespace n ON n.oid = e.extnamespace
        WHERE e.extname = 'pg_partman'
        LIMIT 1
    `);

  const schema = asOptionalString(result.rows?.[0]?.["table_schema"]);

  if (!schema) {
    throw new ExtensionNotAvailableError("pg_partman", {
      hint: "Run pg_partman_create_extension() first.",
    });
  }

  return formatPartmanSchemaIdent(schema);
}

/** Unquote a PostgreSQL identifier, unescaping doubled internal `""` quotes. */
export function unquotePgIdentifier(ident: string): string {
  return ident.length >= 2 && ident.startsWith('"') && ident.endsWith('"')
    ? ident.slice(1, -1).replace(/""/g, '"')
    : ident;
}

/**
 * Ensure the 'partman' schema alias exists when pg_partman is installed outside 'partman'.
 *
 * pg_partman's partition_data_time function contains a hardcoded fully-qualified
 * call to 'partman.check_control_type(...)'. When pg_partman is installed in
 * another schema (e.g. 'public'), this fails with 'schema "partman" does not exist'.
 * Since the reference is fully-qualified, SET search_path cannot resolve it.
 *
 * [SIDE-EFFECT]: Executes `CREATE SCHEMA IF NOT EXISTS partman` and
 * `CREATE OR REPLACE FUNCTION partman.check_control_type(...)` delegating to
 * `${partmanSchema}.check_control_type()`; swallows permission errors so the
 * caller's `CALL` surfaces the failure directly.
 */
export async function ensurePartmanSchemaAlias(
  adapter: PostgresAdapter,
  partmanSchema: string,
): Promise<void> {
  try {
    const safeSchema = formatPartmanSchemaIdent(unquotePgIdentifier(partmanSchema));
    await adapter.executeQuery("CREATE SCHEMA IF NOT EXISTS partman");
    await adapter.executeQuery(`
      CREATE OR REPLACE FUNCTION partman.check_control_type(
        p_parent_schema text, p_parent_tablename text, p_control text
      ) RETURNS TABLE(general_type text, exact_type text)
      LANGUAGE sql STABLE AS $$
        SELECT * FROM ${safeSchema}.check_control_type(p_parent_schema, p_parent_tablename, p_control)
      $$
    `);
  } catch (error: unknown) {
    // Schema creation may fail due to permissions — proceed anyway,
    // the actual CALL will produce its own clear error
    logger.debug("Failed to create partman schema alias; proceeding", {
      error: sanitizeLogText(
        error instanceof Error ? error.message : String(error),
      ),
    });
  }
}

/**
 * Execute a pg_partman PROCEDURE, ensuring schema aliases are in place.
 */
export async function callPartmanProcedure(
  adapter: PostgresAdapter,
  partmanSchema: string,
  sql: string,
): Promise<void> {
  if (partmanSchema !== "partman") {
    await ensurePartmanSchemaAlias(adapter, partmanSchema);
  }
  await adapter.executeQuery(sql);
}

/**
 * Check if a table exists in information_schema.tables so callers can throw table-not-found ValidationError responses.
 */
export async function checkTableExists(
  adapter: PostgresAdapter,
  tableWithSchema: string,
): Promise<boolean> {
  let schema = "public";
  let tableName = tableWithSchema;
  if (tableWithSchema.includes(".")) {
    const parts = tableWithSchema.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return false;
    }
    schema = parts[0];
    tableName = parts[1];
  }

  const result = await adapter.executeQuery(
    `
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = $1 AND table_name = $2
    `,
    [schema, tableName],
  );

  return (result.rows?.length ?? 0) > 0;
}
