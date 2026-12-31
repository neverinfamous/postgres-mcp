/**
 * PostgreSQL Schema Tools - Catalog Listing Helpers
 *
 * Shared limit bounds, SQL/identifier fencing, and filter helpers for schema catalog tools.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import { ValidationError } from "../../../../types/errors.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";

export const MAX_CATALOG_LIMIT = 10_000;
export const MAX_CATALOG_SQL_CHARS = 4_096;

export function sanitizeAndFenceSqlField(raw: unknown, nonce?: string): unknown {
  if (typeof raw !== "string") return raw;
  if (raw === "") return "";
  // [BOUNDARY]: 2x pre-redaction slice leaves margin for redactPgSqlLiterals before final MAX_CATALOG_SQL_CHARS truncation.
  const bounded =
    raw.length > MAX_CATALOG_SQL_CHARS * 2
      ? raw.slice(0, MAX_CATALOG_SQL_CHARS * 2)
      : raw;
  return fenceUntrustedContent(
    sanitizeLogText(redactPgSqlLiterals(bounded)),
    MAX_CATALOG_SQL_CHARS,
    nonce,
  );
}

export function sanitizeCatalogRow(
  row: Record<string, unknown>,
  identKeys: readonly string[],
  sqlKeys: readonly string[],
  nonce = createResponseFenceNonce(),
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...row };
  for (const k of identKeys) {
    if (typeof next[k] === "string") next[k] = fenceMetadataIdentifier(next[k], nonce);
  }
  for (const k of sqlKeys) { if (typeof next[k] === "string") next[k] = sanitizeAndFenceSqlField(next[k], nonce); }
  return next;
}

export function resolveCatalogLimit(raw: number | undefined): number {
  if (raw === undefined) return 50;
  if (!Number.isSafeInteger(raw) || raw < 0 || raw > MAX_CATALOG_LIMIT) {
    throw new ValidationError(
      `limit must be a non-negative safe integer up to ${String(MAX_CATALOG_LIMIT)}`,
    );
  }
  // [BOUNDARY]: limit: 0 ("unlimited") is fail-closed capped to MAX_CATALOG_LIMIT rather than returning 0 rows.
  return raw === 0 ? MAX_CATALOG_LIMIT : raw;
}

/**
 * Well-known aliases for PostgreSQL extension names.
 */
export const EXTENSION_ALIASES: ReadonlyMap<string, string> = new Map<
  string,
  string
>([
  ["pgvector", "vector"],
  ["partman", "pg_partman"],
  ["fuzzymatch", "fuzzystrmatch"],
  ["fuzzy", "fuzzystrmatch"],
]);

export const CONSTRAINT_TYPE_MAP: Readonly<Record<string, string>> =
  Object.freeze({
    primary_key: "p",
    foreign_key: "f",
    unique: "u",
    check: "c",
    exclusion: "x",
  });

export const VALID_CONSTRAINT_TYPES = new Set<string>([
  "primary_key",
  "foreign_key",
  "unique",
  "check",
  "exclusion",
]);

export async function assertSchemaExists(
  adapter: PostgresAdapter,
  schema: string,
): Promise<void> {
  const schemaCheck = await adapter.executeQuery(
    `SELECT 1 FROM pg_namespace WHERE nspname = $1`,
    [schema],
  );
  if ((schemaCheck.rows?.length ?? 0) === 0) {
    throw new ValidationError(
      `Schema '${sanitizeLogText(schema)}' does not exist. Use pg_list_schemas to see available schemas.`,
    );
  }
}

export async function assertSchemaAndTableExist(
  adapter: PostgresAdapter,
  schema: string | undefined,
  resolvedSchema: string,
  table: string | undefined,
): Promise<void> {
  const hasSchema = schema !== undefined && schema !== "";
  const hasTable = table !== undefined && table !== "";
  if (hasSchema && hasTable) {
    const res = await adapter.executeQuery(
      `SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1) AS schema_exists,
              EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2) AS table_exists`,
      [schema, table],
    );
    const row = res.rows?.[0];
    if (row?.["schema_exists"] !== true) {
      throw new ValidationError(
        `Schema '${sanitizeLogText(schema)}' does not exist. Use pg_list_schemas to see available schemas.`,
      );
    }
    if (row["table_exists"] !== true) {
      throw new ValidationError(
        `Table '${sanitizeLogText(resolvedSchema)}.${sanitizeLogText(table)}' not found. Use pg_list_tables to see available tables.`,
      );
    }
    return;
  }
  if (hasSchema) {
    await assertSchemaExists(adapter, schema);
  } else if (hasTable) {
    const tableCheck = await adapter.executeQuery(
      `SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
      [resolvedSchema, table],
    );
    if ((tableCheck.rows?.length ?? 0) === 0) {
      throw new ValidationError(
        `Table '${sanitizeLogText(resolvedSchema)}.${sanitizeLogText(table)}' not found. Use pg_list_tables to see available tables.`,
      );
    }
  }
}

export function splitSchemaTable(
  table: string | undefined,
  schema: string | undefined,
): { table: string | undefined; schema: string | undefined } {
  if (typeof table !== "string" || !table.includes(".")) {
    return { schema, table };
  }
  const parts = table.split(".");
  const s = parts[0];
  const t = parts[1];
  if (
    parts.length !== 2 ||
    s === undefined ||
    s.trim() === "" ||
    t === undefined ||
    t.trim() === ""
  ) {
    throw new ValidationError(
      `Invalid qualified table name '${sanitizeLogText(table)}'. Expected 'table' or 'schema.table'.`,
    );
  }
  if (schema !== undefined && schema.trim() !== "" && schema !== s) {
    throw new ValidationError(
      `Conflicting schema '${sanitizeLogText(schema)}' and qualified table name '${sanitizeLogText(table)}'.`,
    );
  }
  return { schema: s, table: t };
}

// [INVARIANT]: Caller query must alias pg_namespace as 'n' and pg_proc as 'p'.
export function appendExcludeConditions(
  exclude: readonly string[],
  queryParams: unknown[],
  conditions: string[],
): void {
  const normalizedExclude = exclude.flatMap((s) => {
    const alias = EXTENSION_ALIASES.get(s);
    return alias !== undefined && alias !== s ? [s, alias] : [s];
  });
  const uniqueExclude = [...new Set(normalizedExclude)];
  queryParams.push(uniqueExclude);
  const param = `$${String(queryParams.length)}`;
  conditions.push(`NOT (n.nspname = ANY(${param}::text[]))`);
  conditions.push(`NOT EXISTS (
                      SELECT 1 FROM pg_depend d
                      JOIN pg_extension e ON d.refobjid = e.oid
                      WHERE d.objid = p.oid
                      AND d.classid = 'pg_proc'::regclass
                      AND d.refclassid = 'pg_extension'::regclass
                      AND d.deptype = 'e'
                      AND e.extname = ANY(${param}::text[])
                  )`);
}
