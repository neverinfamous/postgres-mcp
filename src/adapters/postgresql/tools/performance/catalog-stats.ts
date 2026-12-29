/**
 * PostgreSQL Performance Tools - Catalog Statistics
 *
 * Index stats, table stats, and vacuum stats tools.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { ValidationError } from "../../../../types/errors.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  createResponseFenceNonce,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import {
  IndexStatsSchema,
  IndexStatsSchemaBase,
  TableStatsSchema,
  TableStatsSchemaBase,
  VacuumStatsSchema,
  VacuumStatsSchemaBase,
  IndexStatsOutputSchema,
  TableStatsOutputSchema,
  VacuumStatsOutputSchema,
} from "../../schemas/index.js";
import { toNum, validatePerformanceTableExists } from "./helpers.js";

function parseStatsTarget(parsed: {
  table?: string | undefined;
  schema?: string | undefined;
  limit?: number | undefined;
}): {
  table: string | undefined;
  schema: string | undefined;
  limit: number;
  whereClause: string;
  queryParams: string[];
} {
  let table = parsed.table;
  let schema = parsed.schema;
  if (schema?.trim() === "") {
    throw new ValidationError("Schema name must not be blank");
  }
  if (table?.includes(".")) {
    const parts = table.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new ValidationError(
        `Invalid table identifier '${sanitizeLogText(table)}': expected 'table' or 'schema.table'`,
      );
    }
    if (schema !== undefined && schema.trim() !== "" && schema.trim() !== parts[0]) {
      throw new ValidationError(
        `Conflicting schema '${sanitizeLogText(schema)}' and embedded schema '${sanitizeLogText(parts[0])}' in '${sanitizeLogText(table)}'`,
      );
    }
    schema = parts[0];
    table = parts[1];
  }
  // [BOUNDARY]: `limit: 0` is a sentinel capped at 100 (unlike resolveIndexLimit, which caps at 10_000).
  const rawLimit = Number(parsed.limit);
  const userLimit =
    parsed.limit === undefined || Number.isNaN(rawLimit)
      ? 10
      : rawLimit === 0
        ? null
        : rawLimit;
  const limit = userLimit === null ? 100 : Math.min(userLimit, 100);
  let whereClause = "schemaname NOT IN ('pg_catalog', 'information_schema')";
  const queryParams: string[] = [];
  if (schema !== undefined && schema !== "") {
    queryParams.push(schema);
    whereClause += ` AND schemaname = $${String(queryParams.length)}`;
  }
  if (table !== undefined && table !== "") {
    queryParams.push(table);
    whereClause += ` AND relname = $${String(queryParams.length)}`;
  }
  return { table, schema, limit, whereClause, queryParams };
}

async function handleIndexStats(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = IndexStatsSchema.parse(params);
    const { table, schema, limit, whereClause, queryParams } =
      parseStatsTarget(parsed);
    await validatePerformanceTableExists(adapter, table, schema);

    const result = await adapter.executeQuery(
      `WITH top_indexes AS (
        SELECT schemaname, relname as table_name, indexrelname as index_name,
               idx_scan as scans, idx_tup_read as tuples_read, idx_tup_fetch as tuples_fetched,
               indexrelid
        FROM pg_stat_user_indexes
        WHERE ${whereClause}
        ORDER BY idx_scan DESC LIMIT ${String(limit)}
      )
      SELECT schemaname, table_name, index_name, scans, tuples_read, tuples_fetched,
             pg_size_pretty(pg_relation_size(indexrelid)) as size
      FROM top_indexes`,
      queryParams,
    );
    const nonce = createResponseFenceNonce();
    const indexes = (result.rows ?? []).map((row: Record<string, unknown>) => ({
      ...row,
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
      tuples_fetched: toNum(row["tuples_fetched"]),
    }));

    const response: Record<string, unknown> = {
      success: true as const,
      indexes,
      count: indexes.length,
    };
    if (indexes.length >= limit) {
      const countResult = await adapter.executeQuery(
        `SELECT COUNT(*) as total FROM pg_stat_user_indexes WHERE ${whereClause}`,
        queryParams,
      );
      const totalCount = toNum(countResult.rows?.[0]?.["total"]) ?? 0;
      response["totalCount"] = totalCount;
      response["truncated"] = totalCount > limit;
    } else {
      response["truncated"] = false;
      response["totalCount"] = indexes.length;
    }
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_index_stats" });
  }
}

export function createIndexStatsTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_index_stats",
    description: "Get index usage statistics.",
    group: "performance",
    inputSchema: IndexStatsSchemaBase,
    outputSchema: IndexStatsOutputSchema,
    annotations: readOnly("Index Stats"),
    icons: getToolIcons("performance", readOnly("Index Stats")),
    handler: (params: unknown, _context: RequestContext) =>
      handleIndexStats(adapter, params),
  };
}

async function handleTableStats(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = TableStatsSchema.parse(params);
    const { table, schema, limit, whereClause, queryParams } =
      parseStatsTarget(parsed);
    await validatePerformanceTableExists(adapter, table, schema);

    const result = await adapter.executeQuery(
      `SELECT schemaname, relname as table_name,
              seq_scan, seq_tup_read, idx_scan, idx_tup_fetch,
              n_tup_ins as inserts, n_tup_upd as updates, n_tup_del as deletes,
              n_live_tup as live_tuples, n_dead_tup as dead_tuples,
              last_vacuum, last_autovacuum, last_analyze, last_autoanalyze
       FROM pg_stat_user_tables
       WHERE ${whereClause}
       ORDER BY seq_scan DESC LIMIT ${String(limit)}`,
      queryParams,
    );
    const nonce = createResponseFenceNonce();
    const tables = (result.rows ?? []).map((row: Record<string, unknown>) => {
      const mapped: Record<string, unknown> = {
        ...row,
        ...(typeof row["schemaname"] === "string"
          ? { schemaname: fenceMetadataIdentifier(row["schemaname"], nonce) }
          : {}),
        ...(typeof row["table_name"] === "string"
          ? { table_name: fenceMetadataIdentifier(row["table_name"], nonce) }
          : {}),
        seq_scan: toNum(row["seq_scan"]),
        seq_tup_read: toNum(row["seq_tup_read"]),
        idx_scan: toNum(row["idx_scan"]),
        idx_tup_fetch: toNum(row["idx_tup_fetch"]),
        inserts: toNum(row["inserts"]),
        updates: toNum(row["updates"]),
        deletes: toNum(row["deletes"]),
        live_tuples: toNum(row["live_tuples"]),
        dead_tuples: toNum(row["dead_tuples"]),
      };
      if (mapped["last_vacuum"] === null) delete mapped["last_vacuum"];
      if (mapped["last_autovacuum"] === null) delete mapped["last_autovacuum"];
      if (mapped["last_analyze"] === null) delete mapped["last_analyze"];
      if (mapped["last_autoanalyze"] === null) delete mapped["last_autoanalyze"];
      return mapped;
    });

    const response: Record<string, unknown> = {
      success: true as const,
      tables,
      count: tables.length,
    };
    if (tables.length >= limit) {
      const countResult = await adapter.executeQuery(
        `SELECT COUNT(*) as total FROM pg_stat_user_tables WHERE ${whereClause}`,
        queryParams,
      );
      const totalCount = toNum(countResult.rows?.[0]?.["total"]) ?? 0;
      response["totalCount"] = totalCount;
      response["truncated"] = totalCount > limit;
    } else {
      response["truncated"] = false;
      response["totalCount"] = tables.length;
    }
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_table_stats" });
  }
}

export function createTableStatsTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_table_stats",
    description: "Get table access statistics.",
    group: "performance",
    inputSchema: TableStatsSchemaBase,
    outputSchema: TableStatsOutputSchema,
    annotations: readOnly("Table Stats"),
    icons: getToolIcons("performance", readOnly("Table Stats")),
    handler: (params: unknown, _context: RequestContext) =>
      handleTableStats(adapter, params),
  };
}

async function handleVacuumStats(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = VacuumStatsSchema.parse(params);
    const { table, schema, limit, whereClause, queryParams } =
      parseStatsTarget(parsed);
    await validatePerformanceTableExists(adapter, table, schema);

    const result = await adapter.executeQuery(
      `SELECT s.schemaname, s.relname as table_name,
              s.n_live_tup as live_tuples, s.n_dead_tup as dead_tuples,
              CASE WHEN s.n_live_tup > 0 THEN round((100.0 * s.n_dead_tup / s.n_live_tup)::numeric, 2) ELSE 0 END as dead_pct,
              s.last_vacuum, s.last_autovacuum,
              s.vacuum_count, s.autovacuum_count,
              s.last_analyze, s.last_autoanalyze,
              s.analyze_count, s.autoanalyze_count,
              CASE
                WHEN c.relkind = 'p' OR c.relfrozenxid = '0'::xid THEN NULL
                ELSE age(c.relfrozenxid)
              END as xid_age,
              CASE
                WHEN c.relkind = 'p' OR c.relfrozenxid = '0'::xid THEN 'OK'
                WHEN age(c.relfrozenxid) > 1000000000 THEN 'CRITICAL'
                WHEN age(c.relfrozenxid) > 500000000 THEN 'WARNING'
                ELSE 'OK'
              END as wraparound_risk
       FROM pg_stat_user_tables s
       JOIN pg_class c ON c.relname = s.relname
         AND c.relnamespace = (SELECT oid FROM pg_namespace WHERE nspname = s.schemaname)
       WHERE ${whereClause.replace(/schemaname/g, "s.schemaname").replace(/relname/g, "s.relname")}
       ORDER BY s.n_dead_tup DESC LIMIT ${String(limit)}`,
      queryParams,
    );
    const nonce = createResponseFenceNonce();
    const tables = (result.rows ?? []).map((row: Record<string, unknown>) => ({
      ...row,
      ...(typeof row["schemaname"] === "string"
        ? { schemaname: fenceMetadataIdentifier(row["schemaname"], nonce) }
        : {}),
      ...(typeof row["table_name"] === "string"
        ? { table_name: fenceMetadataIdentifier(row["table_name"], nonce) }
        : {}),
      live_tuples: toNum(row["live_tuples"]),
      dead_tuples: toNum(row["dead_tuples"]),
      dead_pct: toNum(row["dead_pct"]),
      vacuum_count: toNum(row["vacuum_count"]),
      autovacuum_count: toNum(row["autovacuum_count"]),
      analyze_count: toNum(row["analyze_count"]),
      autoanalyze_count: toNum(row["autoanalyze_count"]),
    }));

    const response: Record<string, unknown> = {
      success: true as const,
      tables,
      count: tables.length,
    };
    if (tables.length >= limit) {
      const countResult = await adapter.executeQuery(
        `SELECT COUNT(*) as total FROM pg_stat_user_tables WHERE ${whereClause}`,
        queryParams,
      );
      const totalCount = toNum(countResult.rows?.[0]?.["total"]) ?? 0;
      response["totalCount"] = totalCount;
      response["truncated"] = totalCount > limit;
    } else {
      response["truncated"] = false;
      response["totalCount"] = tables.length;
    }
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_vacuum_stats" });
  }
}

export function createVacuumStatsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_vacuum_stats",
    description:
      "Get detailed vacuum statistics including dead tuples, last vacuum times, and wraparound risk.",
    group: "performance",
    inputSchema: VacuumStatsSchemaBase,
    outputSchema: VacuumStatsOutputSchema,
    annotations: readOnly("Vacuum Stats"),
    icons: getToolIcons("performance", readOnly("Vacuum Stats")),
    handler: (params: unknown, _context: RequestContext) =>
      handleVacuumStats(adapter, params),
  };
}
