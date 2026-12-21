/**
 * postgres-mcp - Per-Response Metadata Fencing Helpers
 *
 * [INVARIANT]: Keep raw metadata in `metadataCache` and apply redaction,
 * control-character stripping, truncation, and 128-bit per-response nonce fencing
 * only on shallow clones at MCP tool/resource egress.
 */

import type { IndexInfo, SchemaInfo, TableInfo } from "../../types/index.js";
import {
  fenceUntrustedContent,
  sanitizeLogText,
} from "../../utils/log-sanitizer.js";
import { redactPgSqlLiterals } from "../../utils/pg-sql-redactor.js";

const MAX_METADATA_SCAN_CHARS = 8192;
const MAX_METADATA_TEXT_CHARS = 1024;
const SIMPLE_IDENTIFIER_RE = /^[a-zA-Z_][a-zA-Z0-9_$]*$/;
const TYPE_BASE_AND_SUFFIX_RE = /^([a-z][a-z0-9_ ]{0,48})(?:\(\d+(?:,\s*\d+)?\))?(?:\[\])*$/;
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
  const m = TYPE_BASE_AND_SUFFIX_RE.exec(raw.trim().toLowerCase());
  return m?.[1] !== undefined && BUILTIN_SQL_TYPES.has(m[1].trim());
}

export function fenceMetadataComment(comment: string): string {
  const bounded =
    comment.length > MAX_METADATA_SCAN_CHARS
      ? comment.slice(0, MAX_METADATA_SCAN_CHARS)
      : comment;
  return fenceUntrustedContent(
    sanitizeLogText(bounded),
    MAX_METADATA_TEXT_CHARS,
  );
}

export function fenceMetadataSqlExpr(sql: string): string {
  const bounded =
    sql.length > MAX_METADATA_SCAN_CHARS
      ? sql.slice(0, MAX_METADATA_SCAN_CHARS)
      : sql;
  return fenceUntrustedContent(
    redactPgSqlLiterals(sanitizeLogText(bounded)),
    MAX_METADATA_TEXT_CHARS,
  );
}

export function fenceMetadataIdentifier(id: string): string {
  return SIMPLE_IDENTIFIER_RE.test(id) ? id : fenceMetadataComment(id);
}

export function fenceIndexColumns<T extends { columns: string[] }>(
  indexes: T[],
): T[] {
  return indexes.map((idx) => {
    const nextIdx = { ...idx };
    const name: unknown = Reflect.get(idx, "name");
    const tableName: unknown = Reflect.get(idx, "tableName");
    const schemaName: unknown = Reflect.get(idx, "schemaName");
    const predicate: unknown = Reflect.get(idx, "predicate");
    if (typeof name === "string") Reflect.set(nextIdx, "name", fenceMetadataIdentifier(name));
    if (typeof tableName === "string") Reflect.set(nextIdx, "tableName", fenceMetadataIdentifier(tableName));
    if (typeof schemaName === "string") Reflect.set(nextIdx, "schemaName", fenceMetadataIdentifier(schemaName));
    if (typeof predicate === "string") Reflect.set(nextIdx, "predicate", fenceMetadataSqlExpr(predicate));
    if (!Array.isArray(idx.columns)) return nextIdx;
    let changed = false;
    const cols = idx.columns.map((col) => {
      if (SIMPLE_IDENTIFIER_RE.test(col)) return col;
      changed = true;
      return fenceMetadataSqlExpr(col);
    });
    return changed ? { ...nextIdx, columns: cols } : nextIdx;
  });
}

export function fenceTableCommentList<
  T extends { comment?: string | undefined },
>(tables: T[]): T[] {
  return tables.map((t) => {
    const next = { ...t };
    const name: unknown = Reflect.get(t, "name");
    const schema: unknown = Reflect.get(t, "schema");
    const owner: unknown = Reflect.get(t, "owner");
    if (typeof name === "string") Reflect.set(next, "name", fenceMetadataIdentifier(name));
    if (typeof schema === "string") Reflect.set(next, "schema", fenceMetadataIdentifier(schema));
    if (typeof owner === "string") Reflect.set(next, "owner", fenceMetadataIdentifier(owner));
    if (t.comment !== undefined) next.comment = fenceMetadataComment(t.comment);
    return next;
  });
}

type ColumnEntry = NonNullable<TableInfo["columns"]>[number];

function fenceColumnInfo(col: ColumnEntry): ColumnEntry {
  let next: ColumnEntry = {
    ...col,
    name: fenceMetadataIdentifier(col.name),
    ...(typeof col.type === "string" && !isSafeBuiltinSqlType(col.type)
      ? { type: fenceMetadataSqlExpr(col.type) }
      : {}),
  };
  if (col.foreignKey !== undefined) {
    next = {
      ...next,
      foreignKey: {
        ...col.foreignKey,
        table: fenceMetadataIdentifier(col.foreignKey.table),
        column: fenceMetadataIdentifier(col.foreignKey.column),
        ...(col.foreignKey.schema !== undefined
          ? { schema: fenceMetadataIdentifier(col.foreignKey.schema) }
          : {}),
      },
    };
  }
  if (col.comment !== undefined) {
    next = { ...next, comment: fenceMetadataComment(col.comment) };
  }
  if (
    typeof col.defaultValue === "string" &&
    !SIMPLE_IDENTIFIER_RE.test(col.defaultValue)
  ) {
    next = { ...next, defaultValue: fenceMetadataSqlExpr(col.defaultValue) };
  }
  if (col.generatedExpression !== undefined) {
    next = {
      ...next,
      generatedExpression: fenceMetadataSqlExpr(col.generatedExpression),
    };
  }
  return next;
}

export function fenceTableInfo(info: TableInfo): TableInfo {
  const columns = info.columns?.map(fenceColumnInfo);

  const indexes = info.indexes
    ? fenceIndexColumns(info.indexes).map((idx) =>
        idx.definition !== undefined
          ? { ...idx, definition: fenceMetadataSqlExpr(idx.definition) }
          : idx,
      )
    : undefined;

  const constraints = info.constraints?.map((c) => {
    const next = {
      ...c,
      name: fenceMetadataIdentifier(c.name),
      ...(c.columns !== undefined
        ? { columns: c.columns.map(fenceMetadataIdentifier) }
        : {}),
    };
    return c.definition !== undefined
      ? { ...next, definition: fenceMetadataSqlExpr(c.definition) }
      : next;
  });

  const foreignKeys = info.foreignKeys?.map((fk) => ({
    ...fk,
    name: fenceMetadataIdentifier(fk.name),
    column: fenceMetadataIdentifier(fk.column),
    referencedTable: fenceMetadataIdentifier(fk.referencedTable),
    referencedColumn: fenceMetadataIdentifier(fk.referencedColumn),
    ...(fk.referencedSchema !== undefined
      ? { referencedSchema: fenceMetadataIdentifier(fk.referencedSchema) }
      : {}),
  }));

  return {
    ...info,
    name: fenceMetadataIdentifier(info.name),
    ...(info.schema !== undefined
      ? { schema: fenceMetadataIdentifier(info.schema) }
      : {}),
    ...(typeof info.owner === "string"
      ? { owner: fenceMetadataIdentifier(info.owner) }
      : {}),
    ...(info.comment !== undefined
      ? { comment: fenceMetadataComment(info.comment) }
      : {}),
    ...(typeof info.partitionKey === "string"
      ? { partitionKey: fenceMetadataSqlExpr(info.partitionKey) }
      : {}),
    ...(Array.isArray(info.primaryKey)
      ? { primaryKey: info.primaryKey.map(fenceMetadataIdentifier) }
      : {}),
    ...(columns !== undefined ? { columns } : {}),
    ...(indexes !== undefined ? { indexes } : {}),
    ...(constraints !== undefined ? { constraints } : {}),
    ...(foreignKeys !== undefined ? { foreignKeys } : {}),
  };
}

export function fenceSchemaInfo(schema: SchemaInfo): SchemaInfo {
  return {
    ...schema,
    tables: (schema.tables ?? []).map(fenceTableInfo),
    ...(schema.views !== undefined
      ? { views: schema.views.map(fenceTableInfo) }
      : {}),
    ...(schema.materializedViews !== undefined
      ? { materializedViews: schema.materializedViews.map(fenceTableInfo) }
      : {}),
    ...(schema.indexes !== undefined
      ? {
          indexes: fenceIndexColumns<IndexInfo>(schema.indexes).map((idx) => {
            const def: unknown = Reflect.get(idx, "definition");
            return typeof def === "string"
              ? { ...idx, definition: fenceMetadataSqlExpr(def) }
              : idx;
          }),
        }
      : {}),
  };
}
