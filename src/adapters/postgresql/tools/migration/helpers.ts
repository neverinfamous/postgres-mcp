/**
 * PostgreSQL Migration Tools — Shared Helpers
 *
 * Constants, SQL builders, and utilities used by migration tool factories.
 */

import { createHash } from "node:crypto";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import { ValidationError } from "../../../../types/index.js";
import { sanitizeIdentifier } from "../../../../utils/identifiers.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { redactPgSqlLiterals } from "../../../../utils/pg-sql-redactor.js";
import {
  asNullableIsoString,
  asNullableString,
  asNumber,
  asOptionalString,
  asString,
} from "../../../../utils/type-guards.js";

export const TRACKING_TABLE = "_mcp_schema_versions";

/**
 * Normalize omitted or whitespace-only schema parameters to "public" per AGENTS.md §3.
 */
export function resolveMigrationSchema(schema?: string): string {
  return schema !== undefined && schema.trim() !== "" ? schema : "public";
}

/**
 * Verify a non-public target schema exists in pg_namespace.
 * Throws ValidationError so formatHandlerErrorResponse maps it to SCHEMA_NOT_FOUND.
 */
export async function assertMigrationSchemaExists(
  adapter: PostgresAdapter,
  targetSchema: string,
): Promise<void> {
  if (targetSchema === "public") return;
  const schemaCheck = await adapter.executeQuery(
    `SELECT EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = $1) AS "schema_exists"`,
    [targetSchema],
  );
  if (schemaCheck.rows && schemaCheck.rows[0]?.["schema_exists"] === false) {
    throw new ValidationError(`schema "${targetSchema}" does not exist`);
  }
}

/**
 * Build the CREATE TABLE DDL for the tracking table.
 * Accepts a pre-computed qualified table name (e.g. `_mcp_schema_versions`
 * or `"custom_schema"."_mcp_schema_versions"`) so the caller controls
 * schema qualification without fragile string replacement.
 */
export function buildCreateTrackingTableSql(qualifiedTable: string): string {
  return `
CREATE TABLE IF NOT EXISTS ${qualifiedTable} (
  id SERIAL PRIMARY KEY,
  version VARCHAR(50) NOT NULL,
  description TEXT,
  applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  applied_by VARCHAR(255),
  migration_hash VARCHAR(64) NOT NULL,
  migration_sql TEXT NOT NULL,
  source_system VARCHAR(50),
  rollback_sql TEXT,
  status VARCHAR(20) NOT NULL DEFAULT 'applied',
  error_information TEXT,
  CONSTRAINT valid_status CHECK (status IN ('applied', 'recorded', 'rolled_back', 'failed'))
)`;
}

/**
 * Ensure the _mcp_schema_versions table exists in the target schema (defaults to "public").
 * Returns true if the table was newly created, false if it already existed.
 * Throws ValidationError if _mcp_schema_versions already exists in targetSchema with a non-table pg_class.relkind (not 'r' or 'p').
 */
export async function ensureTrackingTable(
  adapter: PostgresAdapter,
  targetSchema = "public",
): Promise<boolean> {
  // [INVARIANT]: Check pg_class.relkind so a conflicting view/matview/sequence/index fails closed instead of silently no-oping CREATE TABLE IF NOT EXISTS.
  const check = await adapter.executeQuery(
    `SELECT c.relkind
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relname = $2`,
    [targetSchema, TRACKING_TABLE],
  );
  const existingRow = (check.rows ?? [])[0];
  if (existingRow !== undefined) {
    const relkind = asOptionalString(existingRow["relkind"]);
    if (relkind !== "r" && relkind !== "p") {
      throw new ValidationError(
        `Cannot initialize migration tracking table '${sanitizeLogText(targetSchema)}.${TRACKING_TABLE}': relation already exists with incompatible type (relkind='${sanitizeLogText(relkind ?? "unknown")}').`,
      );
    }
    return false;
  }

  const sanitizedSchema = sanitizeIdentifier(targetSchema);
  const qualifiedTable = `${sanitizedSchema}."${TRACKING_TABLE}"`;
  await adapter.executeQuery(buildCreateTrackingTableSql(qualifiedTable));
  return true;
}

export function hashMigrationSql(sql: string): string {
  return createHash("sha256").update(sql).digest("hex");
}

/**
 * Check for an already-applied or recorded migration with the same SQL hash.
 * Returns { migrationHash, duplicateError } where duplicateError is an error result object if duplicate found, or null if clear.
 */
export async function checkDuplicateHash(
  adapter: PostgresAdapter,
  migrationSql: string,
  qualifiedTable = TRACKING_TABLE,
): Promise<{
  migrationHash: string;
  duplicateError: null | {
    success: false;
    error: string;
    code: string;
    category: string;
    recoverable: boolean;
  };
}> {
  const migrationHash = hashMigrationSql(migrationSql);
  const dupCheck = await adapter.executeQuery(
    `SELECT id, version, status FROM ${qualifiedTable}
     WHERE migration_hash = $1 AND status IN ('applied', 'recorded')`,
    [migrationHash],
  );
  const dupRows = dupCheck.rows ?? [];
  if (dupRows.length > 0) {
    const dup = dupRows[0] ?? {};
    const dupId = asNumber(dup["id"]);
    const dupVersion = fenceUntrustedContent(
      sanitizeLogText(asString(dup["version"])),
      undefined,
      createResponseFenceNonce(),
    );
    return {
      migrationHash,
      duplicateError: {
        success: false,
        error:
          `Duplicate migration detected: version "${dupVersion}" (id: ${String(dupId)}) has the same SQL hash. ` +
          `Use a different migration SQL (or roll back the existing migration first if its status is 'applied').`,
        code: "DUPLICATE_MIGRATION",
        category: "validation",
        recoverable: true,
      },
    };
  }
  return { migrationHash, duplicateError: null };
}

export interface FormattedRecord {
  id: number;
  version: string;
  description: string | null;
  appliedAt: string;
  appliedBy: string | null;
  migrationHash: string;
  sourceSystem: string | null;
  status: string;
  hasRollback?: boolean;
  errorInformation?: string | null;
}

export function fenceMigrationField(
  value: string,
  maxLen: number,
  nonce: string,
): string {
  return fenceUntrustedContent(sanitizeLogText(value), maxLen, nonce);
}

// [INVARIANT]: Slice with +512 lookahead before redactPgSqlLiterals, then sanitizeLogText/fenceUntrustedContent.
export function fenceRollbackSql(sql: string, nonce: string): string {
  return fenceMigrationField(
    redactPgSqlLiterals(sql.slice(0, 16_384 + 512)),
    8192,
    nonce,
  );
}

export function formatRecord(
  row: Record<string, unknown>,
  nonce: string = createResponseFenceNonce(),
): FormattedRecord {
  const appliedAt = row["applied_at"];
  const appliedAtStr = asNullableIsoString(appliedAt) ?? "";
  const description = asNullableString(row["description"]);
  const appliedBy = asNullableString(row["applied_by"]);
  const sourceSystem = asNullableString(row["source_system"]);
  const errorInformation = asNullableString(row["error_information"]);
  return {
    id: asNumber(row["id"]),
    version: fenceMigrationField(asString(row["version"]), 128, nonce),
    description:
      description !== null ? fenceMigrationField(description, 2048, nonce) : null,
    appliedAt: appliedAtStr,
    appliedBy:
      appliedBy !== null ? fenceMigrationField(appliedBy, 256, nonce) : null,
    migrationHash: asString(row["migration_hash"]),
    sourceSystem:
      sourceSystem !== null ? fenceMigrationField(sourceSystem, 128, nonce) : null,
    status: asString(row["status"]),
    ...(row["has_rollback"] !== undefined
      ? { hasRollback: Boolean(row["has_rollback"]) }
      : {}),
    ...(row["error_information"] !== undefined
      ? {
          errorInformation:
            errorInformation !== null
              ? fenceMigrationField(errorInformation, 4096, nonce)
              : null,
        }
      : {}),
  };
}
