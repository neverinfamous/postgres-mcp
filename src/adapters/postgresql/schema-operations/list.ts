/**
 * postgres-mcp — Schema Operations: List
 *
 * Schema query functions for listing tables, indexes, schemas,
 * and checking extension availability.
 */

import type { SchemaInfo, TableInfo, IndexInfo } from "../../../types/index.js";
import { asBoolean, asString, isRecord } from "../../../utils/type-guards.js";
import type { QueryExecutor, CacheHelpers } from "./describe.js";
import { parseColumnsArray, extractIndexColumns } from "./describe.js";
import { isTableInfo, toTableType } from "./describe-helpers.js";

const INDEX_TYPES = new Set<string>([
  "btree",
  "hash",
  "gist",
  "gin",
  "spgist",
  "brin",
]);

function isIndexType(val: unknown): val is IndexInfo["type"] {
  return typeof val === "string" && INDEX_TYPES.has(val);
}

function toIndexType(val: unknown): IndexInfo["type"] {
  return isIndexType(val) ? val : "btree";
}

function isIndexInfo(val: unknown): val is IndexInfo {
  return (
    isRecord(val) &&
    typeof val["name"] === "string" &&
    typeof val["tableName"] === "string" &&
    Array.isArray(val["columns"]) &&
    typeof val["unique"] === "boolean" &&
    isIndexType(val["type"])
  );
}

function isIndexInfoArray(val: unknown): val is IndexInfo[] {
  return Array.isArray(val) && val.every(isIndexInfo);
}

function isTableInfoArray(val: unknown): val is TableInfo[] {
  return Array.isArray(val) && val.every(isTableInfo);
}

// ---------------------------------------------------------------------------
// Schema query functions
// ---------------------------------------------------------------------------

/**
 * Get full schema info: tables, views, materialized views, and indexes.
 */
export async function getSchemaInfo(
  executeQuery: QueryExecutor,
  cache: CacheHelpers,
): Promise<SchemaInfo> {
  // Performance optimization: fetch tables and all indexes concurrently in two queries instead of N+1
  const [tables, indexes] = await Promise.all([
    queryListTables(executeQuery, cache),
    queryAllIndexes(executeQuery, cache),
  ]);
  const views = tables.filter((t) => t.type === "view");
  const materializedViews = tables.filter(
    (t) => t.type === "materialized_view",
  );
  const realTables = tables.filter(
    (t) => t.type === "table" || t.type === "partitioned_table",
  );

  return {
    tables: realTables,
    views,
    materializedViews,
    indexes,
  };
}

/**
 * Get all indexes across all user tables in a single query.
 * Performance optimization: eliminates N+1 query pattern.
 */
export async function queryAllIndexes(
  executeQuery: QueryExecutor,
  cache: CacheHelpers,
  schema?: string,
): Promise<IndexInfo[]> {
  // Check cache first
  const cacheKey = schema !== undefined ? `all_indexes:${schema}` : "all_indexes";
  const cached = cache.getCached(cacheKey);
  if (isIndexInfoArray(cached)) return cached;

  const startEpoch = cache.getInvalidationEpoch?.() ?? 0;
  const queryParams = schema !== undefined ? [schema] : undefined;
  const schemaFilter = schema !== undefined ? `AND n.nspname = $1` : "";
  const sql = `
            SELECT
                i.relname as name,
                t.relname as table_name,
                n.nspname as schema_name,
                am.amname as type,
                ix.indisunique as is_unique,
                pg_get_indexdef(ix.indexrelid) as definition,
                array_agg(a.attname ORDER BY x.ordinality) as columns,
                pg_relation_size(i.oid) as size_bytes,
                COALESCE(pg_stat_get_numscans(i.oid), 0) as num_scans,
                COALESCE(pg_stat_get_tuples_returned(i.oid), 0) as tuples_read,
                COALESCE(pg_stat_get_tuples_fetched(i.oid), 0) as tuples_fetched
            FROM pg_index ix
            JOIN pg_class t ON t.oid = ix.indrelid
            JOIN pg_class i ON i.oid = ix.indexrelid
            JOIN pg_namespace n ON n.oid = t.relnamespace
            JOIN pg_am am ON am.oid = i.relam
            CROSS JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS x(attnum, ordinality)
            LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = x.attnum
            WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
              AND n.nspname !~ '^pg_toast'
              ${schemaFilter}
            GROUP BY i.relname, t.relname, n.nspname, am.amname, ix.indisunique, ix.indexrelid, i.oid
            ORDER BY n.nspname, t.relname, i.relname
        `;
  const result = queryParams !== undefined ? await executeQuery(sql, queryParams) : await executeQuery(sql);

  const indexes = (result.rows ?? []).map((row) => {
    const rawColumns = parseColumnsArray(row["columns"]);
    const definition = asString(row["definition"]);
    const indexType = toIndexType(row["type"]);
    return {
      name: asString(row["name"]),
      tableName: asString(row["table_name"]),
      schemaName: asString(row["schema_name"]),
      columns: extractIndexColumns(rawColumns, definition),
      unique: asBoolean(row["is_unique"]),
      type: indexType,
      sizeBytes: Number(row["size_bytes"]) || undefined,
      numberOfScans: Number(row["num_scans"]) || undefined,
      tuplesRead: Number(row["tuples_read"]) || undefined,
      tuplesFetched: Number(row["tuples_fetched"]) || undefined,
    };
  });

  if ((cache.getInvalidationEpoch?.() ?? 0) === startEpoch) {
    cache.setCache(cacheKey, indexes);
  }
  return indexes;
}

/**
 * Get a bounded page of indexes across user tables, deferring pg_get_indexdef(),
 * pg_relation_size(), pg_stat_get_*(), and pg_attribute lookups until post-LIMIT.
 */
export async function queryIndexesPage(
  executeQuery: QueryExecutor,
  cache: CacheHelpers,
  schema: string | undefined,
  limit: number,
): Promise<{ indexes: IndexInfo[]; totalCount: number }> {
  const cacheKey = schema !== undefined ? `all_indexes:${schema}` : "all_indexes";
  const cached = cache.getCached(cacheKey);
  if (isIndexInfoArray(cached)) {
    return { indexes: cached.slice(0, limit), totalCount: cached.length };
  }
  const params: unknown[] = schema !== undefined ? [schema, limit] : [limit];
  const schemaFilter = schema !== undefined ? `AND n.nspname = $1` : "";
  const limitParam = `$${String(params.length)}`;
  const result = await executeQuery(
    `WITH page AS (
       SELECT ix.indexrelid, i.oid, i.relname as name, t.relname as table_name,
              n.nspname as schema_name, am.amname as type, ix.indisunique as is_unique,
              ix.indkey, t.oid as table_oid, COUNT(*) OVER()::int as total_count
       FROM pg_index ix
       JOIN pg_class t ON t.oid = ix.indrelid
       JOIN pg_class i ON i.oid = ix.indexrelid
       JOIN pg_namespace n ON n.oid = t.relnamespace
       JOIN pg_am am ON am.oid = i.relam
       WHERE n.nspname NOT IN ('pg_catalog', 'information_schema')
         AND n.nspname !~ '^pg_toast' ${schemaFilter}
       ORDER BY n.nspname, t.relname, i.relname
       LIMIT ${limitParam}
     )
     SELECT name, table_name, schema_name, type, is_unique,
            pg_get_indexdef(indexrelid) as definition,
            (SELECT array_agg(a.attname ORDER BY x.ordinality)
             FROM unnest(page.indkey) WITH ORDINALITY AS x(attnum, ordinality)
             LEFT JOIN pg_attribute a ON a.attrelid = page.table_oid AND a.attnum = x.attnum) as columns,
            pg_relation_size(oid) as size_bytes,
            COALESCE(pg_stat_get_numscans(oid), 0) as num_scans,
            COALESCE(pg_stat_get_tuples_returned(oid), 0) as tuples_read,
            COALESCE(pg_stat_get_tuples_fetched(oid), 0) as tuples_fetched,
            total_count
     FROM page ORDER BY schema_name, table_name, name`,
    params,
  );
  const rows = result.rows ?? [];
  const rawTotal = rows[0]?.["total_count"];
  const indexes = rows.map((row) => ({
    name: asString(row["name"]),
    tableName: asString(row["table_name"]),
    schemaName: asString(row["schema_name"]),
    columns: extractIndexColumns(parseColumnsArray(row["columns"]), asString(row["definition"])),
    unique: asBoolean(row["is_unique"]),
    type: toIndexType(row["type"]),
    sizeBytes: Number(row["size_bytes"]) || undefined,
    numberOfScans: Number(row["num_scans"]) || undefined,
    tuplesRead: Number(row["tuples_read"]) || undefined,
    tuplesFetched: Number(row["tuples_fetched"]) || undefined,
  }));
  const totalCount = typeof rawTotal === "number" ? rawTotal : Number(rawTotal ?? indexes.length);
  return { indexes, totalCount };
}

/**
 * List all user tables, views, and materialized views.
 */
export async function queryListTables(
  executeQuery: QueryExecutor,
  cache: CacheHelpers,
): Promise<TableInfo[]> {
  // Performance optimization: return cached result if within TTL
  const cached = cache.getCached("list_tables");
  if (isTableInfoArray(cached)) return cached;

  const startEpoch = cache.getInvalidationEpoch?.() ?? 0;
  const result = await executeQuery(`
            SELECT
                c.relname as name,
                n.nspname as schema,
                CASE c.relkind
                    WHEN 'r' THEN 'table'
                    WHEN 'v' THEN 'view'
                    WHEN 'm' THEN 'materialized_view'
                    WHEN 'f' THEN 'foreign_table'
                    WHEN 'p' THEN 'partitioned_table'
                END as type,
                pg_catalog.pg_get_userbyid(c.relowner) as owner,
                CASE WHEN c.reltuples = -1 THEN NULL ELSE c.reltuples END::bigint as row_count,
                COALESCE(s.n_live_tup, 0)::bigint as live_row_estimate,
                (c.reltuples = -1) as stats_stale,
                pg_catalog.pg_table_size(c.oid) as size_bytes,
                pg_catalog.pg_total_relation_size(c.oid) as total_size_bytes,
                obj_description(c.oid, 'pg_class') as comment
            FROM pg_catalog.pg_class c
            LEFT JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
            LEFT JOIN pg_stat_user_tables s ON s.relid = c.oid
            WHERE c.relkind IN ('r', 'v', 'm', 'f', 'p')
              AND n.nspname NOT IN ('pg_catalog', 'information_schema')
              AND n.nspname !~ '^pg_toast'
            ORDER BY n.nspname, c.relname
        `);

  const tables = (result.rows ?? []).map((row) => {
    const rowCount = row["row_count"];
    const liveRowEstimate = Number(row["live_row_estimate"]) || 0;
    const statsStale = row["stats_stale"] === true;

    // Use live_row_estimate as fallback when stats are stale
    const effectiveRowCount =
      rowCount !== null && rowCount !== undefined
        ? Number.isFinite(Number(rowCount))
          ? Number(rowCount)
          : liveRowEstimate
        : liveRowEstimate;

    return {
      name: asString(row["name"]),
      schema: asString(row["schema"]),
      type: toTableType(row["type"]),
      owner: asString(row["owner"]),
      rowCount: effectiveRowCount,
      // Omit zero/null/false defaults to reduce payload
      ...(Number(row["size_bytes"]) > 0
        ? { sizeBytes: Number(row["size_bytes"]) }
        : {}),
      ...(Number(row["total_size_bytes"]) > 0
        ? { totalSizeBytes: Number(row["total_size_bytes"]) }
        : {}),
      ...(row["comment"] != null ? { comment: asString(row["comment"]) } : {}),
      ...(statsStale ? { statsStale: true as const } : {}),
    };
  });

  if ((cache.getInvalidationEpoch?.() ?? 0) === startEpoch) {
    cache.setCache("list_tables", tables);
  }
  return tables;
}

/**
 * List all user schemas.
 */
export async function queryListSchemas(
  executeQuery: QueryExecutor,
): Promise<string[]> {
  const result = await executeQuery(`
            SELECT nspname
            FROM pg_catalog.pg_namespace
            WHERE nspname NOT IN ('pg_catalog', 'information_schema')
              AND nspname !~ '^pg_toast'
              AND nspname !~ '^pg_temp'
            ORDER BY nspname
        `);
  return (result.rows ?? []).map((row) => asString(row["nspname"]));
}

/**
 * Get indexes for a specific table.
 */
export async function queryTableIndexes(
  executeQuery: QueryExecutor,
  tableName: string,
  schemaName = "public",
): Promise<IndexInfo[]> {
  const result = await executeQuery(
    `
            SELECT
                i.relname as name,
                am.amname as type,
                ix.indisunique as is_unique,
                pg_get_indexdef(ix.indexrelid) as definition,
                array_agg(a.attname ORDER BY x.ordinality) as columns,
                pg_relation_size(i.oid) as size_bytes,
                COALESCE(pg_stat_get_numscans(i.oid), 0) as num_scans,
                COALESCE(pg_stat_get_tuples_returned(i.oid), 0) as tuples_read,
                COALESCE(pg_stat_get_tuples_fetched(i.oid), 0) as tuples_fetched
            FROM pg_index ix
            JOIN pg_class t ON t.oid = ix.indrelid
            JOIN pg_class i ON i.oid = ix.indexrelid
            JOIN pg_namespace n ON n.oid = t.relnamespace
            JOIN pg_am am ON am.oid = i.relam
            CROSS JOIN LATERAL unnest(ix.indkey) WITH ORDINALITY AS x(attnum, ordinality)
            LEFT JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = x.attnum
            WHERE t.relname = $1
              AND n.nspname = $2
            GROUP BY i.relname, am.amname, ix.indisunique, ix.indexrelid, i.oid
            ORDER BY i.relname
        `,
    [tableName, schemaName],
  );

  return (result.rows ?? []).map((row) => {
    const rawColumns = parseColumnsArray(row["columns"]);
    const definition = asString(row["definition"]);
    const indexType = toIndexType(row["type"]);
    return {
      name: asString(row["name"]),
      tableName,
      schemaName,
      columns: extractIndexColumns(rawColumns, definition),
      unique: asBoolean(row["is_unique"]),
      type: indexType,
      sizeBytes: Number(row["size_bytes"]) || undefined,
      numberOfScans: Number(row["num_scans"]) || undefined,
      tuplesRead: Number(row["tuples_read"]) || undefined,
      tuplesFetched: Number(row["tuples_fetched"]) || undefined,
    };
  });
}

/**
 * Check if a PostgreSQL extension is installed.
 */
export async function queryIsExtensionAvailable(
  executeQuery: QueryExecutor,
  extensionName: string,
): Promise<boolean> {
  const result = await executeQuery(
    `
            SELECT EXISTS(
                SELECT 1 FROM pg_extension WHERE extname = $1
            ) as available
        `,
    [extensionName],
  );
  return asBoolean(result.rows?.[0]?.["available"], false);
}
