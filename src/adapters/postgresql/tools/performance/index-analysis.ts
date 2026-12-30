/**
 * PostgreSQL Performance Tools - Index Analysis
 *
 * Unused indexes and duplicate indexes detection tools.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { ValidationError } from "../../../../types/index.js";
import {
  UnusedIndexesOutputSchema,
  DuplicateIndexesOutputSchema,
  UnusedIndexesSchemaBase,
  UnusedIndexesSchema,
  DuplicateIndexesSchemaBase,
  DuplicateIndexesSchema,
} from "../../schemas/index.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import {
  resolveTotalCount,
  toNum,
  validatePerformanceTableExists,
} from "./helpers.js";

function mapUnusedIndexRow(
  row: Record<string, unknown>,
  nonce: string,
): Record<string, unknown> {
  const { total_count: _tc, ...rest } = row;
  return {
    ...rest,
    ...(typeof row["schemaname"] === "string"
      ? { schemaname: fenceMetadataIdentifier(row["schemaname"], nonce) }
      : {}),
    ...(typeof row["table_name"] === "string"
      ? { table_name: fenceMetadataIdentifier(row["table_name"], nonce) }
      : {}),
    ...(typeof row["index_name"] === "string"
      ? { index_name: fenceMetadataIdentifier(row["index_name"], nonce) }
      : {}),
    scans: toNum(row["scans"]),
    tuples_read: toNum(row["tuples_read"]),
    size_bytes: toNum(row["size_bytes"]),
  };
}

function mapDuplicateIndexRow(
  row: Record<string, unknown>,
  nonce: string,
): Record<string, unknown> {
  const { total_count: _tc, ...rest } = row;
  const fenceArr = (val: unknown): unknown =>
    Array.isArray(val)
      ? val.map((c: unknown) =>
          typeof c === "string" ? fenceMetadataIdentifier(c, nonce) : c,
        )
      : val;
  return {
    ...rest,
    ...(typeof rest["schemaname"] === "string"
      ? { schemaname: fenceMetadataIdentifier(rest["schemaname"], nonce) }
      : {}),
    ...(typeof rest["tablename"] === "string"
      ? { tablename: fenceMetadataIdentifier(rest["tablename"], nonce) }
      : {}),
    ...(typeof rest["index1"] === "string"
      ? { index1: fenceMetadataIdentifier(rest["index1"], nonce) }
      : {}),
    ...(typeof rest["index2"] === "string"
      ? { index2: fenceMetadataIdentifier(rest["index2"], nonce) }
      : {}),
    ...(rest["index1_columns"] !== undefined
      ? { index1_columns: fenceArr(rest["index1_columns"]) }
      : {}),
    ...(rest["index2_columns"] !== undefined
      ? { index2_columns: fenceArr(rest["index2_columns"]) }
      : {}),
  };
}

async function queryUnusedIndexesSummary(
  adapter: PostgresAdapter,
  whereClause: string,
  minSizeFilter: string,
  queryParams: readonly string[],
): Promise<Record<string, unknown>> {
  const summaryResult = await adapter.executeQuery(
    `WITH sized AS (
       SELECT schemaname, sz.size_bytes
       FROM pg_stat_user_indexes
       CROSS JOIN LATERAL (SELECT pg_relation_size(indexrelid) AS size_bytes) sz
       WHERE ${whereClause} ${minSizeFilter}
     )
     SELECT schemaname, COUNT(*) as unused_count,
            pg_size_pretty(SUM(size_bytes)) as total_size,
            SUM(size_bytes) as total_size_bytes
     FROM sized
     GROUP BY schemaname
     ORDER BY total_size_bytes DESC`,
    [...queryParams],
  );
  const nonce = createResponseFenceNonce();
  const bySchema = (summaryResult.rows ?? []).map(
    (row: Record<string, unknown>) => ({
      schema:
        typeof row["schemaname"] === "string"
          ? fenceMetadataIdentifier(row["schemaname"], nonce)
          : row["schemaname"],
      unusedCount: toNum(row["unused_count"]),
      totalSize: row["total_size"],
      totalSizeBytes: toNum(row["total_size_bytes"]),
    }),
  );
  return {
    success: true as const,
    summary: true,
    bySchema,
    totalCount: bySchema.reduce((sum, s) => sum + (s.unusedCount ?? 0), 0),
    totalSizeBytes: bySchema.reduce(
      (sum, s) => sum + (s.totalSizeBytes ?? 0),
      0,
    ),
    hint: "Use summary=false or omit to see individual indexes.",
  };
}

function buildUnusedIndexesFilters(parsed: {
  schema?: string | undefined;
  minSize?: string | undefined;
}): { whereClause: string; minSizeFilter: string; queryParams: string[] } {
  let whereClause =
    "schemaname NOT IN ('pg_catalog', 'information_schema') AND idx_scan = 0";
  const queryParams: string[] = [];
  if (parsed.schema !== undefined) {
    if (parsed.schema.trim() === "") {
      throw new ValidationError("schema must not be blank");
    }
    queryParams.push(parsed.schema);
    whereClause += ` AND schemaname = $${String(queryParams.length)}`;
  }
  let minSizeFilter = "";
  if (parsed.minSize !== undefined) {
    const trimmedMinSize = parsed.minSize.trim();
    if (!/^\d+(?:\.\d+)?\s*(?:bytes|B|kB|MB|GB|TB|PB)?$/i.test(trimmedMinSize)) {
      throw new ValidationError(
        `Invalid minSize "${parsed.minSize}". Expected format like '1MB', '64 kB', or '1048576'.`,
      );
    }
    queryParams.push(trimmedMinSize);
    minSizeFilter = `AND sz.size_bytes >= pg_size_bytes($${String(queryParams.length)})`;
  }
  return { whereClause, minSizeFilter, queryParams };
}

/**
 * [BOUNDARY]: Validates index analysis `limit` as a safe integer in `0..10_000`.
 * `0` is a sentinel mapped to the `10_000` hard cap (not 0 rows or unbounded) to prevent
 * unbounded query allocations.
 */
function resolveIndexLimit(
  rawLimit: number | undefined,
  defaultLimit: number,
): number {
  if (rawLimit === undefined) return defaultLimit;
  if (!Number.isSafeInteger(rawLimit) || rawLimit < 0) {
    throw new ValidationError("limit must be a non-negative integer");
  }
  if (rawLimit > 10_000) {
    throw new ValidationError("limit must not exceed 10000");
  }
  return rawLimit === 0 ? 10_000 : rawLimit;
}

export async function handleUnusedIndexes(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = UnusedIndexesSchema.parse(params);
    const limit = resolveIndexLimit(parsed.limit, 20);

    const { whereClause, minSizeFilter, queryParams } =
      buildUnusedIndexesFilters(parsed);

    if (parsed.summary === true) {
      const summaryResponse = await queryUnusedIndexesSummary(
        adapter,
        whereClause,
        minSizeFilter,
        queryParams,
      );
      if (
        parsed.schema !== undefined &&
        Array.isArray(summaryResponse["bySchema"]) &&
        summaryResponse["bySchema"].length === 0
      ) {
        await validatePerformanceTableExists(adapter, undefined, parsed.schema);
      }
      return summaryResponse;
    }

    const result = await adapter.executeQuery(
      `WITH ranked AS (
         SELECT schemaname, relname as table_name, indexrelname as index_name,
                idx_scan as scans, idx_tup_read as tuples_read,
                sz.size_bytes,
                COUNT(*) OVER() as total_count
         FROM pg_stat_user_indexes
         CROSS JOIN LATERAL (SELECT pg_relation_size(indexrelid) AS size_bytes) sz
         WHERE ${whereClause} ${minSizeFilter}
         ORDER BY sz.size_bytes DESC
         LIMIT ${String(limit)}
       )
       SELECT schemaname, table_name, index_name, scans, tuples_read,
              pg_size_pretty(size_bytes) as size, size_bytes, total_count
       FROM ranked
       ORDER BY size_bytes DESC`,
      queryParams,
    );
    const rowTotal = result.rows?.[0]?.["total_count"];
    const unusedNonce = createResponseFenceNonce();
    const unusedIndexes = (result.rows ?? []).map((row) =>
      mapUnusedIndexRow(row, unusedNonce),
    );
    if (unusedIndexes.length === 0 && parsed.schema !== undefined) {
      await validatePerformanceTableExists(adapter, undefined, parsed.schema);
    }

    const response: Record<string, unknown> = {
      success: true as const,
      unusedIndexes,
      count: unusedIndexes.length,
      hint: "These indexes have never been used. Consider removing them to save disk space and improve write performance.",
    };
    if (unusedIndexes.length === limit) {
      const totalCount = await resolveTotalCount(
        adapter,
        rowTotal,
        `SELECT COUNT(*) as total FROM pg_stat_user_indexes ${minSizeFilter ? "CROSS JOIN LATERAL (SELECT pg_relation_size(indexrelid) AS size_bytes) sz " : ""}WHERE ${whereClause} ${minSizeFilter}`,
        queryParams,
      );
      response["totalCount"] = totalCount;
      response["truncated"] = (totalCount ?? 0) > limit;
    }
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_unused_indexes" });
  }
}

export function createUnusedIndexesTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_unused_indexes",
    description:
      "Find indexes that have never been used (idx_scan = 0). Candidates for removal.",
    group: "performance",
    inputSchema: UnusedIndexesSchemaBase,
    outputSchema: UnusedIndexesOutputSchema,
    annotations: readOnly("Unused Indexes"),
    icons: getToolIcons("performance", readOnly("Unused Indexes")),
    handler: (params: unknown, _context: RequestContext) =>
      handleUnusedIndexes(adapter, params),
  };
}

function buildDuplicateIndexesCte(schemaFilter: string): string {
  // [INVARIANT]: oidvector/int2vector casts are 0-based in PostgreSQL; array slices in buildDuplicateIndexesJoinCond are 1-based.
  return `WITH index_cols AS (
    SELECT n.nspname as schemaname, t.relname as tablename, i.relname as indexname,
           i.oid as index_oid, i.relam as relam,
           array_agg(a.attname ORDER BY k.n) FILTER (WHERE k.n <= idx.indnkeyatts) as columns,
           (idx.indclass::oid[])[0 : idx.indnkeyatts - 1] as indclass_keys,
           (idx.indcollation::oid[])[0 : idx.indnkeyatts - 1] as indcollation_keys,
           (idx.indoption::int2[])[0 : idx.indnkeyatts - 1] as indoption_keys
    FROM pg_class t
    JOIN pg_namespace n ON t.relnamespace = n.oid
    JOIN pg_index idx ON t.oid = idx.indrelid
    JOIN pg_class i ON idx.indexrelid = i.oid
    CROSS JOIN LATERAL unnest(idx.indkey) WITH ORDINALITY AS k(attnum, n)
    JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = k.attnum
    WHERE t.relkind IN ('r', 'p', 'm')
      AND idx.indisvalid = true
      AND idx.indexprs IS NULL
      AND idx.indpred IS NULL ${schemaFilter}
    GROUP BY n.nspname, t.relname, i.relname, i.oid, i.relam, idx.indclass, idx.indcollation, idx.indoption, idx.indnkeyatts
  )`;
}

function buildDuplicateIndexesJoinCond(): string {
  const keysMatch = (lhs: string, rhs: string, prefixLen?: string): string => {
    const slice = (col: string): string =>
      prefixLen !== undefined ? `${col}[1:${prefixLen}]` : col;
    return `(${slice(`${lhs}.columns`)} = ${rhs}.columns AND ${slice(`${lhs}.indclass_keys`)} = ${rhs}.indclass_keys AND ${slice(`${lhs}.indcollation_keys`)} = ${rhs}.indcollation_keys AND ${slice(`${lhs}.indoption_keys`)} = ${rhs}.indoption_keys)`;
  };
  return `FROM index_cols a
      JOIN index_cols b ON a.schemaname = b.schemaname
        AND a.tablename = b.tablename AND a.relam = b.relam
        AND a.indexname < b.indexname
        AND (${keysMatch("a", "b")}
          OR ${keysMatch("a", "b", "array_length(b.columns, 1)")}
          OR ${keysMatch("b", "a", "array_length(a.columns, 1)")})`;
}

export async function handleDuplicateIndexes(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = DuplicateIndexesSchema.parse(params);
    const limit = resolveIndexLimit(parsed.limit, 50);

    const queryParams: string[] = [];
    if (parsed.schema?.trim() === "") {
      throw new ValidationError("schema must not be blank");
    }
    const schemaFilter =
      parsed.schema !== undefined
        ? (queryParams.push(parsed.schema),
          `AND n.nspname = $${String(queryParams.length)}`)
        : "AND n.nspname NOT IN ('pg_catalog', 'information_schema')";
    const cte = buildDuplicateIndexesCte(schemaFilter);
    const joinCond = buildDuplicateIndexesJoinCond();

    const result = await adapter.executeQuery(
      `${cte},
       top_dups AS (
         SELECT a.schemaname, a.tablename,
                a.indexname as index1, a.columns as index1_columns, a.index_oid as index1_oid,
                b.indexname as index2, b.columns as index2_columns, b.index_oid as index2_oid,
                pg_relation_size(a.index_oid) as index1_size_bytes,
                CASE
                  WHEN a.columns = b.columns THEN 'EXACT_DUPLICATE'
                  WHEN a.columns[1:array_length(b.columns, 1)] = b.columns THEN 'OVERLAPPING'
                  ELSE 'SUBSET'
                END as duplicate_type,
                COUNT(*) OVER() as total_count
         ${joinCond}
         ORDER BY a.schemaname, a.tablename, index1_size_bytes DESC
         LIMIT ${String(limit)}
       )
       SELECT schemaname, tablename,
              index1, index1_columns, pg_size_pretty(index1_size_bytes) as index1_size,
              index2, index2_columns, pg_size_pretty(pg_relation_size(index2_oid)) as index2_size,
              duplicate_type, total_count
       FROM top_dups`,
      queryParams,
    );
    const rowTotal = result.rows?.[0]?.["total_count"];
    const dupNonce = createResponseFenceNonce();
    const duplicates = (result.rows ?? []).map((row) =>
      mapDuplicateIndexRow(row, dupNonce),
    );
    if (duplicates.length === 0 && parsed.schema !== undefined) {
      await validatePerformanceTableExists(adapter, undefined, parsed.schema);
    }
    const response: Record<string, unknown> = {
      success: true as const,
      duplicateIndexes: duplicates,
      count: duplicates.length,
      hint: "EXACT_DUPLICATE: Remove one. OVERLAPPING/SUBSET: Smaller index may be redundant.",
    };
    if (duplicates.length === limit) {
      const totalCount = await resolveTotalCount(
        adapter,
        rowTotal,
        `${cte} SELECT COUNT(*) as total ${joinCond}`,
        queryParams,
      );
      response["totalCount"] = totalCount;
      response["truncated"] = (totalCount ?? 0) > limit;
    }
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_duplicate_indexes" });
  }
}

export function createDuplicateIndexesTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_duplicate_indexes",
    description:
      "Find duplicate or overlapping indexes (same leading columns). Candidates for consolidation.",
    group: "performance",
    inputSchema: DuplicateIndexesSchemaBase,
    outputSchema: DuplicateIndexesOutputSchema,
    annotations: readOnly("Duplicate Indexes"),
    icons: getToolIcons("performance", readOnly("Duplicate Indexes")),
    handler: (params: unknown, _context: RequestContext) =>
      handleDuplicateIndexes(adapter, params),
  };
}
