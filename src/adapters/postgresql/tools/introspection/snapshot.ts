/**
 * PostgreSQL Introspection Tools - Schema Snapshot
 *
 * Complete schema snapshot in a single agent-optimized JSON structure.
 * 1 tool total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  QueryResult,
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { asNullableIsoString, isRecord } from "../../../../utils/type-guards.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
  fenceMetadataQualifiedIdentifier,
  fenceMetadataSqlExpr,
} from "../../metadata-fencing.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { checkSchemaExists } from "./helpers.js";
import {
  SchemaSnapshotSchemaBase,
  SchemaSnapshotSchema,
  SchemaSnapshotOutputSchema,
} from "../../schemas/index.js";

interface SnapshotQueryContext {
  includeAll: boolean;
  sections: Set<string>;
  includeSystem: boolean;
  compact: boolean;
  schema: string | undefined;
  schemaExclude: string;
  extensionSchemaExclude: string;
  extOwnedClause: (oidExpr: string) => string;
  schemaWhere: string;
  limit: number;
  limitClause: string;
  qp: unknown[] | undefined;
}

function buildSnapshotQueryContext(parsed: {
  sections?: string[] | undefined;
  includeSystem?: boolean | undefined;
  excludeExtensionSchemas?: boolean | undefined;
  compact?: boolean | undefined;
  schema?: string | undefined;
  limit?: number | undefined;
}): SnapshotQueryContext {
  const includeSystem = Boolean(parsed.includeSystem);
  const compact = Boolean(parsed.compact);
  const extOwnedActive =
    !includeSystem && parsed.excludeExtensionSchemas !== false;
  const schemaParams: unknown[] = [];
  let schemaWhere = "";
  if (parsed.schema) {
    schemaParams.push(parsed.schema);
    schemaWhere = `AND n.nspname = $${String(schemaParams.length)}`;
  }
  const limit = Math.min(Math.max(parsed.limit ?? 100, 1), 500);

  return {
    includeAll: !parsed.sections || parsed.sections.length === 0,
    sections: new Set(parsed.sections ?? []),
    includeSystem,
    compact,
    schema: parsed.schema,
    schemaExclude: includeSystem
      ? ""
      : "AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'",
    extensionSchemaExclude:
      !parsed.schema && extOwnedActive
        ? "AND n.nspname NOT IN ('cron', 'topology', 'tiger', 'tiger_data')"
        : "",
    extOwnedClause: (oidExpr: string): string =>
      extOwnedActive
        ? `AND NOT EXISTS (SELECT 1 FROM pg_depend dep WHERE dep.objid = ${oidExpr} AND dep.deptype = 'e')`
        : "",
    schemaWhere,
    limit,
    limitClause: `LIMIT ${String(limit + 1)}`,
    qp: schemaParams.length > 0 ? schemaParams : undefined,
  };
}

function cleanSnapshotValue(obj: unknown): unknown {
  if (obj instanceof Date) return asNullableIsoString(obj);
  if (Array.isArray(obj)) {
    const mapped = obj
      .map(cleanSnapshotValue)
      .filter((v) => v != null && v !== "");
    return mapped.length > 0 ? mapped : undefined;
  }
  if (isRecord(obj)) {
    const res: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(obj)) {
      if (v == null || v === "") continue;
      const cleaned = cleanSnapshotValue(v);
      if (Array.isArray(cleaned) && cleaned.length === 0) continue;
      if (isRecord(cleaned) && Object.keys(cleaned).length === 0) continue;
      res[k] = cleaned;
    }
    return res;
  }
  return obj;
}

function stripNulls(rows: Record<string, unknown>[]): Record<string, unknown>[] {
  return rows.map((r) => {
    const cleaned = cleanSnapshotValue(r);
    return isRecord(cleaned) ? cleaned : {};
  });
}

function buildColumnsSubquery(compact: boolean): string {
  if (compact) return "";
  return `, (SELECT json_agg(json_strip_nulls(json_build_object(
    'name', a.attname, 'type', pg_catalog.format_type(a.atttypid, a.atttypmod),
    'nullable', CASE WHEN NOT a.attnotnull THEN true ELSE null END,
    'default', pg_get_expr(d.adbin, d.adrelid),
    'primaryKey', CASE WHEN COALESCE((SELECT true FROM pg_constraint pk
      WHERE pk.conrelid = a.attrelid AND a.attnum = ANY(pk.conkey)
      AND pk.contype = 'p'), false) THEN true ELSE null END
  )) ORDER BY a.attnum) FROM pg_attribute a
  LEFT JOIN pg_attrdef d ON (a.attrelid, a.attnum) = (d.adrelid, d.adnum)
  WHERE a.attrelid = c.oid AND a.attnum > 0 AND NOT a.attisdropped) AS columns`;
}

function fetchSnapshotCoreObjects(
  adapter: PostgresAdapter,
  ctx: SnapshotQueryContext,
): Promise<[QueryResult | null, QueryResult | null, QueryResult | null, QueryResult | null]> {
  const columnsSubquery = buildColumnsSubquery(ctx.compact);
  const rowSizeFields = ctx.compact
    ? ""
    : `, CASE WHEN c.reltuples = -1 THEN COALESCE(s.n_live_tup, 0) ELSE c.reltuples END::bigint AS row_count, pg_table_size(c.oid) AS size_bytes`;
  const sysFilter = ctx.includeSystem
    ? "true"
    : "n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname !~ '^pg_toast'";
  const partFilter = ctx.compact ? "AND t.relispartition = false" : "";
  const query = (section: string, sql: string): Promise<QueryResult> | null =>
    ctx.includeAll || ctx.sections.has(section) ? adapter.executeQuery(sql, ctx.qp) : null;

  return Promise.all([
    query("tables", `WITH top_tables AS (
      SELECT c.oid, n.nspname AS schema, c.relname AS name, c.relkind, c.reltuples
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('r', 'p') ${ctx.compact ? "AND c.relispartition = false" : ""}
        ${ctx.schemaExclude} ${ctx.extensionSchemaExclude} ${ctx.extOwnedClause("c.oid")} ${ctx.schemaWhere}
      ORDER BY n.nspname, c.relname ${ctx.limitClause}
    )
    SELECT c.schema, c.name,
      CASE c.relkind WHEN 'r' THEN 'table' WHEN 'p' THEN 'partitioned_table' END AS type,
      obj_description(c.oid, 'pg_class') AS comment${rowSizeFields}${columnsSubquery}
    FROM top_tables c
    ${ctx.compact ? "" : "LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid"}`),
    query("views", `WITH top_views AS (
      SELECT c.oid, n.nspname AS schema, c.relname AS name, c.relkind
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind IN ('v', 'm')
        ${ctx.schemaExclude} ${ctx.extensionSchemaExclude} ${ctx.extOwnedClause("c.oid")} ${ctx.schemaWhere}
      ORDER BY n.nspname, c.relname ${ctx.limitClause}
    )
    SELECT schema, name,
      CASE relkind WHEN 'v' THEN 'view' WHEN 'm' THEN 'materialized_view' END AS type,
      ${ctx.compact ? "NULL::text" : "pg_get_viewdef(oid, true)"} AS definition
    FROM top_views
    ORDER BY schema, name`),
    query("indexes", `WITH top_indexes AS (
      SELECT i.oid AS index_oid, ix.indexrelid, i.relname AS name, t.relname AS table_name,
        n.nspname AS schema, am.amname AS type, ix.indisunique AS is_unique
      FROM pg_index ix JOIN pg_class t ON t.oid = ix.indrelid
      JOIN pg_class i ON i.oid = ix.indexrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      JOIN pg_am am ON am.oid = i.relam
      WHERE ${sysFilter} ${partFilter}
        ${ctx.extensionSchemaExclude} ${ctx.extOwnedClause("t.oid")} ${ctx.schemaWhere}
      ORDER BY n.nspname, t.relname, i.relname ${ctx.limitClause}
    )
    SELECT name, table_name, schema, type, is_unique,
      ${ctx.compact ? "NULL::text" : "pg_get_indexdef(indexrelid)"} AS definition,
      pg_relation_size(index_oid) AS size_bytes
    FROM top_indexes`),
    query("constraints", `WITH top_constraints AS (
      SELECT c.oid, c.conname AS name, t.relname AS table_name, n.nspname AS schema, c.contype
      FROM pg_constraint c JOIN pg_class t ON t.oid = c.conrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE ${ctx.includeSystem ? "true" : "n.nspname NOT IN ('pg_catalog', 'information_schema')"}
        AND c.contype IN ('p', 'f', 'u', 'c', 'x')
        ${partFilter} ${ctx.extensionSchemaExclude} ${ctx.extOwnedClause("t.oid")} ${ctx.schemaWhere}
      ORDER BY n.nspname, t.relname, c.conname ${ctx.limitClause}
    )
    SELECT name, table_name, schema,
      CASE contype WHEN 'p' THEN 'primary_key' WHEN 'f' THEN 'foreign_key'
        WHEN 'u' THEN 'unique' WHEN 'c' THEN 'check' WHEN 'x' THEN 'exclusion' END AS type,
      ${ctx.compact ? "NULL::text" : "pg_get_constraintdef(oid)"} AS definition
    FROM top_constraints
    ORDER BY schema, table_name, name`),
  ]);
}

function fetchSnapshotSecondaryObjects(
  adapter: PostgresAdapter,
  ctx: SnapshotQueryContext,
): Promise<[QueryResult | null, QueryResult | null, QueryResult | null, QueryResult | null, QueryResult | null]> {
  const query = (section: string, sql: string): Promise<QueryResult> | null =>
    ctx.includeAll || ctx.sections.has(section) ? adapter.executeQuery(sql, ctx.qp) : null;

  return Promise.all([
    query("functions", `WITH top_functions AS (
      SELECT p.oid, n.nspname AS schema, p.proname AS name, l.lanname AS language, p.provolatile AS volatility
      FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
      JOIN pg_language l ON l.oid = p.prolang
      WHERE ${ctx.includeSystem ? "true" : "n.nspname NOT IN ('pg_catalog', 'information_schema')"}
        ${ctx.extensionSchemaExclude} ${ctx.extOwnedClause("p.oid")} ${ctx.schemaWhere}
      ORDER BY n.nspname, p.proname ${ctx.limitClause}
    )
    SELECT schema, name,
      ${ctx.compact ? "NULL::text" : "pg_get_function_arguments(oid)"} AS arguments,
      pg_get_function_result(oid) AS return_type, language, volatility
    FROM top_functions
    ORDER BY schema, name`),
    query("triggers", `SELECT t.tgname AS name, c.relname AS table_name, n.nspname AS schema,
      CASE WHEN t.tgtype & 2 = 2 THEN 'BEFORE' WHEN t.tgtype & 64 = 64 THEN 'INSTEAD OF' ELSE 'AFTER' END AS timing,
      array_remove(ARRAY[CASE WHEN t.tgtype & 4 = 4 THEN 'INSERT' END, CASE WHEN t.tgtype & 8 = 8 THEN 'DELETE' END,
        CASE WHEN t.tgtype & 16 = 16 THEN 'UPDATE' END, CASE WHEN t.tgtype & 32 = 32 THEN 'TRUNCATE' END], NULL) AS events,
      p.proname AS function_name
     FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid
     JOIN pg_namespace n ON n.oid = c.relnamespace JOIN pg_proc p ON p.oid = t.tgfoid
     WHERE NOT t.tgisinternal ${ctx.compact ? "AND c.relispartition = false" : ""}
       ${ctx.schemaExclude} ${ctx.extensionSchemaExclude} ${ctx.extOwnedClause("c.oid")} ${ctx.schemaWhere}
     ORDER BY n.nspname, c.relname, t.tgname ${ctx.limitClause}`),
    query("sequences", `WITH top_sequences AS (
      SELECT c.oid, n.nspname AS schema, c.relname AS name
      FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relkind = 'S' ${ctx.schemaExclude} ${ctx.extensionSchemaExclude} ${ctx.extOwnedClause("c.oid")} ${ctx.schemaWhere}
      ORDER BY n.nspname, c.relname ${ctx.limitClause}
    )
    SELECT schema, name,
      (SELECT tc.relname || '.' || a.attname FROM pg_depend d JOIN pg_class tc ON tc.oid = d.refobjid
       JOIN pg_attribute a ON a.attrelid = tc.oid AND a.attnum = d.refobjsubid
       WHERE d.objid = top_sequences.oid AND d.classid = 'pg_class'::regclass AND d.deptype = 'a' LIMIT 1) AS owned_by
    FROM top_sequences
    ORDER BY schema, name`),
    query("types", `WITH top_types AS (
      SELECT t.oid, n.nspname AS schema, t.typname AS name, t.typtype
      FROM pg_type t JOIN pg_namespace n ON n.oid = t.typnamespace
      WHERE t.typtype IN ('e', 'c', 'd', 'r') AND n.nspname NOT IN ('pg_catalog', 'information_schema')
        ${ctx.extensionSchemaExclude} ${ctx.extOwnedClause("t.oid")} ${ctx.schemaWhere}
      ORDER BY n.nspname, t.typname ${ctx.limitClause}
    )
    SELECT schema, name,
      CASE typtype WHEN 'e' THEN 'enum' WHEN 'c' THEN 'composite' WHEN 'd' THEN 'domain' WHEN 'r' THEN 'range' END AS type,
      CASE WHEN typtype = 'e' THEN (SELECT json_agg(e.enumlabel ORDER BY e.enumsortorder) FROM pg_enum e WHERE e.enumtypid = top_types.oid) END AS values
    FROM top_types
    ORDER BY schema, name`),
    // [INVARIANT]: Extensions are intentionally omitted whenever a schema filter is supplied (even if listed in `sections`).
    (ctx.includeAll || ctx.sections.has("extensions")) && !ctx.schema
      ? adapter.executeQuery(`SELECT extname AS name, extversion AS version, n.nspname AS schema
          FROM pg_extension e JOIN pg_namespace n ON n.oid = e.extnamespace ORDER BY e.extname ${ctx.limitClause}`)
      : null,
  ]);
}

function fenceSnapshotField(
  obj: Record<string, unknown>,
  key: string,
  fn: (val: string, nonce: string) => string,
  nonce: string,
): void {
  const val = obj[key];
  if (typeof val === "string") {
    obj[key] = fn(val, nonce);
  }
}

function fenceSnapshotRow(
  snapshotKey: string,
  rawRow: Record<string, unknown>,
  nonce: string,
): Record<string, unknown> {
  const row = { ...rawRow };
  if (snapshotKey === "tables") {
    fenceSnapshotField(row, "schema", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "name", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "comment", fenceMetadataComment, nonce);
    if (Array.isArray(row["columns"])) {
      row["columns"] = row["columns"].map((col: unknown): unknown => {
        if (!isRecord(col)) return col;
        const c = { ...col };
        fenceSnapshotField(c, "name", fenceMetadataIdentifier, nonce);
        fenceSnapshotField(c, "type", fenceMetadataSqlExpr, nonce);
        fenceSnapshotField(c, "default", fenceMetadataSqlExpr, nonce);
        return c;
      });
    }
  } else if (snapshotKey === "views") {
    fenceSnapshotField(row, "schema", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "name", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "definition", fenceMetadataSqlExpr, nonce);
  } else if (snapshotKey === "indexes") {
    fenceSnapshotField(row, "schema", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "name", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "table_name", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "type", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "definition", fenceMetadataSqlExpr, nonce);
  } else if (snapshotKey === "constraints") {
    fenceSnapshotField(row, "schema", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "name", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "table_name", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "definition", fenceMetadataSqlExpr, nonce);
  } else if (snapshotKey === "functions") {
    fenceSnapshotField(row, "schema", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "name", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "arguments", fenceMetadataSqlExpr, nonce);
    fenceSnapshotField(row, "return_type", fenceMetadataSqlExpr, nonce);
    fenceSnapshotField(row, "language", fenceMetadataIdentifier, nonce);
  } else if (snapshotKey === "triggers") {
    fenceSnapshotField(row, "schema", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "name", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "table_name", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "function_name", fenceMetadataIdentifier, nonce);
  } else if (snapshotKey === "sequences") {
    fenceSnapshotField(row, "schema", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "name", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "owned_by", fenceMetadataQualifiedIdentifier, nonce);
  } else if (snapshotKey === "types") {
    fenceSnapshotField(row, "schema", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "name", fenceMetadataIdentifier, nonce);
    if (Array.isArray(row["values"])) {
      row["values"] = row["values"].map((v: unknown): unknown =>
        typeof v === "string" ? fenceMetadataComment(v, nonce) : v,
      );
    }
  } else if (snapshotKey === "extensions") {
    fenceSnapshotField(row, "schema", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "name", fenceMetadataIdentifier, nonce);
    fenceSnapshotField(row, "version", fenceMetadataComment, nonce);
  }
  return row;
}

function recordSection(
  snapshot: Record<string, unknown>,
  stats: Record<string, number>,
  snapshotKey: string,
  statKey: string,
  result: QueryResult | null,
  limit: number,
  nonce: string,
): boolean {
  if (result === null) return false;
  const allRows = result.rows ?? [];
  const truncated = allRows.length > limit;
  const rows = truncated ? allRows.slice(0, limit) : allRows;
  if (rows.length > 0) {
    snapshot[snapshotKey] = stripNulls(
      rows.map((r) => fenceSnapshotRow(snapshotKey, r, nonce)),
    );
    stats[statKey] = rows.length;
  }
  return truncated;
}

async function handleSchemaSnapshot(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = SchemaSnapshotSchema.parse(params);
    await checkSchemaExists(adapter, parsed.schema);

    const ctx = buildSnapshotQueryContext(parsed);
    const [core, secondary] = await Promise.all([
      fetchSnapshotCoreObjects(adapter, ctx),
      fetchSnapshotSecondaryObjects(adapter, ctx),
    ]);

    const nonce = createResponseFenceNonce();
    const snapshot: Record<string, unknown> = {};
    const finalStats: Record<string, number> = {};
    const sectionTruncated = [
      recordSection(snapshot, finalStats, "tables", "tables", core[0], ctx.limit, nonce),
      recordSection(snapshot, finalStats, "views", "views", core[1], ctx.limit, nonce),
      recordSection(snapshot, finalStats, "indexes", "indexes", core[2], ctx.limit, nonce),
      recordSection(snapshot, finalStats, "constraints", "constraints", core[3], ctx.limit, nonce),
      recordSection(snapshot, finalStats, "functions", "functions", secondary[0], ctx.limit, nonce),
      recordSection(snapshot, finalStats, "triggers", "triggers", secondary[1], ctx.limit, nonce),
      recordSection(snapshot, finalStats, "sequences", "sequences", secondary[2], ctx.limit, nonce),
      recordSection(snapshot, finalStats, "types", "customTypes", secondary[3], ctx.limit, nonce),
      recordSection(snapshot, finalStats, "extensions", "extensions", secondary[4], ctx.limit, nonce),
    ];

    const truncated = sectionTruncated.some(Boolean);

    return {
      success: true,
      ...(Object.keys(snapshot).length > 0 ? { snapshot } : {}),
      ...(Object.keys(finalStats).length > 0 ? { stats: finalStats } : {}),
      hint: truncated
        ? `Result truncated to ${String(ctx.limit)} objects per section. Use more specific schema filters or request fewer sections.`
        : undefined,
      generatedAt: new Date().toISOString(),
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_schema_snapshot" });
  }
}

export function createSchemaSnapshotTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_schema_snapshot",
    description:
      "Get a complete schema snapshot in a single agent-optimized JSON structure. Includes tables, columns, types, constraints, indexes, triggers, sequences, and extensions.",
    group: "introspection",
    inputSchema: SchemaSnapshotSchemaBase,
    outputSchema: SchemaSnapshotOutputSchema,
    annotations: readOnly("Schema Snapshot"),
    icons: getToolIcons("introspection", readOnly("Schema Snapshot")),
    handler: (params: unknown, _context: RequestContext) =>
      handleSchemaSnapshot(adapter, params),
  };
}
