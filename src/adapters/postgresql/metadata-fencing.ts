/**
 * postgres-mcp - Per-Response Metadata Fencing Helpers
 *
 * [INVARIANT]: Keep raw metadata in `metadataCache` and apply redaction,
 * control-character stripping, truncation, and 128-bit per-response nonce fencing
 * only on shallow clones at MCP tool/resource egress.
 */

import type { IndexInfo, SchemaInfo, TableInfo } from "../../types/index.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  sanitizeLogText,
} from "../../utils/log-sanitizer.js";
import { redactPgSqlLiterals } from "../../utils/pg-sql-redactor.js";

const MAX_METADATA_SCAN_CHARS = 8192;
const MAX_METADATA_TEXT_CHARS = 1024;
const SIMPLE_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_$]*$/;
const TYPE_BASE_AND_SUFFIX_RE = /^([a-z][a-z0-9_ ]{0,48})(?:\(\d+(?:, ?\d+)?\))?(?:\[\])*$/;
const BUILTIN_SQL_TYPES: ReadonlySet<string> = new Set([
  "smallint", "int2", "integer", "int", "int4", "bigint", "int8",
  "decimal", "numeric", "real", "float4", "double precision", "float8",
  "smallserial", "serial", "bigserial", "boolean", "bool", "bytea",
  "character varying", "varchar", "character", "char", "text", "citext",
  "uuid", "json", "jsonb", "xml", "inet", "cidr", "macaddr", "macaddr8",
  "date", "time", "time without time zone", "time with time zone", "timetz",
  "timestamp", "timestamp without time zone", "timestamp with time zone", "timestamptz",
  "interval", "money", "bit", "bit varying", "varbit", "tsvector", "tsquery",
  "ltree", "vector", "halfvec", "sparsevec", "geometry", "geography",
  "int4range", "int8range", "numrange", "tsrange", "tstzrange", "daterange",
  "oid", "regclass", "regtype", "regproc", "name",
]);

function isSafeBuiltinSqlType(raw: string): boolean {
  const m = TYPE_BASE_AND_SUFFIX_RE.exec(raw.toLowerCase());
  return m?.[1] !== undefined && BUILTIN_SQL_TYPES.has(m[1]);
}

export function fenceMetadataComment(comment: string, nonce?: string): string {
  const bounded =
    comment.length > MAX_METADATA_SCAN_CHARS
      ? comment.slice(0, MAX_METADATA_SCAN_CHARS)
      : comment;
  return fenceUntrustedContent(
    sanitizeLogText(bounded),
    MAX_METADATA_TEXT_CHARS,
    nonce,
  );
}

// [INVARIANT]: Run redactPgSqlLiterals(bounded) before sanitizeLogText(...); MAX_METADATA_SCAN_CHARS (8192) keeps lookahead headroom above MAX_METADATA_TEXT_CHARS (1024).
export function fenceMetadataSqlExpr(sql: string, nonce?: string): string {
  const bounded =
    sql.length > MAX_METADATA_SCAN_CHARS
      ? sql.slice(0, MAX_METADATA_SCAN_CHARS)
      : sql;
  return fenceUntrustedContent(
    sanitizeLogText(redactPgSqlLiterals(bounded)),
    MAX_METADATA_TEXT_CHARS,
    nonce,
  );
}

export function fenceMetadataIdentifier(id: string, nonce?: string): string {
  return SIMPLE_IDENTIFIER_RE.test(id) ? id : fenceMetadataComment(id, nonce);
}

/**
 * [INVARIANT]: Preserves validated built-in PostgreSQL type names unchanged while
 * redacting and nonce-fencing custom or malformed type strings.
 */
export function fenceMetadataType(typeName: string, nonce?: string): string {
  return isSafeBuiltinSqlType(typeName)
    ? typeName
    : fenceMetadataSqlExpr(typeName, nonce);
}

/**
 * [INVARIANT]: Allows bare or single-dot-qualified plain SQL identifiers through
 * unchanged while nonce-fencing any quoted, multi-dot, or control-character identifier.
 */
export function fenceMetadataQualifiedIdentifier(
  id: string,
  nonce?: string,
): string {
  if (SIMPLE_IDENTIFIER_RE.test(id)) return id;
  const parts = id.split(".");
  if (parts.length === 2 && parts.every((p) => SIMPLE_IDENTIFIER_RE.test(p))) {
    return id;
  }
  return fenceMetadataComment(id, nonce);
}

interface FenceableIndexFields {
  name?: string | undefined;
  tableName?: string | undefined;
  schemaName?: string | undefined;
  type?: string | undefined;
  predicate?: string | undefined;
  definition?: string | undefined;
  columns: string[];
}

export function fenceIndexColumns<T extends { columns: string[] }>(
  indexes: T[],
  fenceDefinition = false,
  nonce = createResponseFenceNonce(),
): T[] {
  return indexes.map((idx) => {
    const nextIdx = { ...idx } as T & FenceableIndexFields;
    const typed = idx as T & FenceableIndexFields;
    if (typeof typed.name === "string") nextIdx.name = fenceMetadataIdentifier(typed.name, nonce);
    if (typeof typed.tableName === "string") nextIdx.tableName = fenceMetadataIdentifier(typed.tableName, nonce);
    if (typeof typed.schemaName === "string") nextIdx.schemaName = fenceMetadataIdentifier(typed.schemaName, nonce);
    if (typeof typed.type === "string") nextIdx.type = fenceMetadataIdentifier(typed.type, nonce);
    if (typeof typed.predicate === "string") nextIdx.predicate = fenceMetadataSqlExpr(typed.predicate, nonce);
    if (fenceDefinition && typeof typed.definition === "string") {
      nextIdx.definition = fenceMetadataSqlExpr(typed.definition, nonce);
    }
    if (!Array.isArray(idx.columns)) return nextIdx;
    let changed = false;
    const cols = idx.columns.map((col) => {
      if (SIMPLE_IDENTIFIER_RE.test(col)) return col;
      changed = true;
      return fenceMetadataSqlExpr(col, nonce);
    });
    if (changed) nextIdx.columns = cols;
    return nextIdx;
  });
}

interface FenceableTableCommentFields {
  name?: string | undefined;
  schema?: string | undefined;
  owner?: string | undefined;
  comment?: string | undefined;
}

export function fenceTableCommentList<
  T extends { comment?: string | undefined },
>(tables: T[], nonce = createResponseFenceNonce()): T[] {
  return tables.map((t) => {
    const next = { ...t } as T & FenceableTableCommentFields;
    const typed = t as T & FenceableTableCommentFields;
    if (typeof typed.name === "string") next.name = fenceMetadataIdentifier(typed.name, nonce);
    if (typeof typed.schema === "string") next.schema = fenceMetadataIdentifier(typed.schema, nonce);
    if (typeof typed.owner === "string") next.owner = fenceMetadataIdentifier(typed.owner, nonce);
    if (typed.comment !== undefined) next.comment = fenceMetadataComment(typed.comment, nonce);
    return next;
  });
}

type ColumnEntry = NonNullable<TableInfo["columns"]>[number];

function fenceColumnInfo(col: ColumnEntry, nonce: string): ColumnEntry {
  const next: ColumnEntry = {
    ...col,
    name: fenceMetadataIdentifier(col.name, nonce),
  };
  if (typeof col.type === "string") {
    next.type = fenceMetadataType(col.type, nonce);
  }
  if (col.foreignKey !== undefined) {
    next.foreignKey = {
      ...col.foreignKey,
      table: fenceMetadataIdentifier(col.foreignKey.table, nonce),
      column: fenceMetadataIdentifier(col.foreignKey.column, nonce),
      ...(col.foreignKey.schema !== undefined
        ? { schema: fenceMetadataIdentifier(col.foreignKey.schema, nonce) }
        : {}),
    };
  }
  if (col.comment !== undefined) {
    next.comment = fenceMetadataComment(col.comment, nonce);
  }
  if (
    typeof col.defaultValue === "string" &&
    !SIMPLE_IDENTIFIER_RE.test(col.defaultValue)
  ) {
    next.defaultValue = fenceMetadataSqlExpr(col.defaultValue, nonce);
  }
  if (col.generatedExpression !== undefined) {
    next.generatedExpression = fenceMetadataSqlExpr(col.generatedExpression, nonce);
  }
  return next;
}

export function fenceTableInfo(
  info: TableInfo,
  nonce = createResponseFenceNonce(),
): TableInfo {
  const columns = info.columns?.map((col) => fenceColumnInfo(col, nonce));

  const indexes = info.indexes
    ? fenceIndexColumns(info.indexes, true, nonce)
    : undefined;

  const constraints = info.constraints?.map((c) => {
    const next = {
      ...c,
      name: fenceMetadataIdentifier(c.name, nonce),
      ...(c.columns !== undefined
        ? { columns: c.columns.map((id) => fenceMetadataIdentifier(id, nonce)) }
        : {}),
    };
    return c.definition !== undefined
      ? { ...next, definition: fenceMetadataSqlExpr(c.definition, nonce) }
      : next;
  });

  const foreignKeys = info.foreignKeys?.map((fk) => ({
    ...fk,
    name: fenceMetadataIdentifier(fk.name, nonce),
    column: fenceMetadataIdentifier(fk.column, nonce),
    referencedTable: fenceMetadataIdentifier(fk.referencedTable, nonce),
    referencedColumn: fenceMetadataIdentifier(fk.referencedColumn, nonce),
    ...(fk.referencedSchema !== undefined
      ? { referencedSchema: fenceMetadataIdentifier(fk.referencedSchema, nonce) }
      : {}),
  }));

  return {
    ...info,
    name: fenceMetadataIdentifier(info.name, nonce),
    ...(info.schema !== undefined
      ? { schema: fenceMetadataIdentifier(info.schema, nonce) }
      : {}),
    ...(typeof info.owner === "string"
      ? { owner: fenceMetadataIdentifier(info.owner, nonce) }
      : {}),
    ...(info.comment !== undefined
      ? { comment: fenceMetadataComment(info.comment, nonce) }
      : {}),
    ...(typeof info.partitionKey === "string"
      ? { partitionKey: fenceMetadataSqlExpr(info.partitionKey, nonce) }
      : {}),
    ...(Array.isArray(info.primaryKey)
      ? {
          primaryKey: info.primaryKey.map((id) =>
            fenceMetadataIdentifier(id, nonce),
          ),
        }
      : {}),
    ...(columns !== undefined ? { columns } : {}),
    ...(indexes !== undefined ? { indexes } : {}),
    ...(constraints !== undefined ? { constraints } : {}),
    ...(foreignKeys !== undefined ? { foreignKeys } : {}),
  };
}

export function fenceSchemaInfo(
  schema: SchemaInfo,
  nonce = createResponseFenceNonce(),
): SchemaInfo {
  return {
    ...schema,
    tables: (schema.tables ?? []).map((t) => fenceTableInfo(t, nonce)),
    ...(schema.views !== undefined
      ? { views: schema.views.map((v) => fenceTableInfo(v, nonce)) }
      : {}),
    ...(schema.materializedViews !== undefined
      ? {
          materializedViews: schema.materializedViews.map((m) =>
            fenceTableInfo(m, nonce),
          ),
        }
      : {}),
    ...(schema.indexes !== undefined
      ? { indexes: fenceIndexColumns<IndexInfo>(schema.indexes, true, nonce) }
      : {}),
  };
}
