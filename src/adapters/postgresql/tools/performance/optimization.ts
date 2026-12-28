/**
 * PostgreSQL Performance Tools - Optimization
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { toNum } from "../../../../utils/query-helpers.js";
import { asNumber, asString } from "../../../../utils/type-guards.js";
import { validatePerformanceTableExists } from "./helpers.js";
import { sanitizeTableName } from "../../../../utils/identifiers.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";

import {
  PerformanceBaselineOutputSchema,
  PerformanceBaselineSchemaBase,
  PerformanceBaselineSchema,
  ConnectionPoolOptimizeOutputSchema,
  ConnectionPoolOptimizeInputSchemaBase,
  ConnectionPoolOptimizeInputSchema,
  PartitionStrategySuggestOutputSchema,
  PartitionStrategySchemaBase,
  PartitionStrategySchema,
} from "../../schemas/index.js";

function coerceNumericRow(
  row: Record<string, unknown> | undefined,
): Record<string, unknown> | null {
  if (!row) return null;
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    result[key] = toNum(value) ?? value;
  }
  return result;
}

async function handlePerformanceBaseline(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = PerformanceBaselineSchema.parse(params);
    const baselineName =
      typeof parsed.name === "string"
        ? parsed.name
        : `baseline_${new Date().toISOString()}`;

    const [cacheHit, tableStats, indexStats, connections, dbSize] =
      await Promise.all([
        adapter.executeQuery(`
          SELECT sum(heap_blks_hit) as heap_hits, sum(heap_blks_read) as heap_reads,
                 round(100.0 * sum(heap_blks_hit) / NULLIF(sum(heap_blks_hit) + sum(heap_blks_read), 0), 2) as cache_hit_ratio
          FROM pg_statio_user_tables`),
        adapter.executeQuery(`
          SELECT sum(seq_scan) as total_seq_scans, sum(idx_scan) as total_idx_scans,
                 sum(n_tup_ins) as total_inserts, sum(n_tup_upd) as total_updates,
                 sum(n_tup_del) as total_deletes, sum(n_live_tup) as total_live_tuples,
                 sum(n_dead_tup) as total_dead_tuples
          FROM pg_stat_user_tables`),
        adapter.executeQuery(`
          SELECT count(*) as total_indexes, sum(idx_scan) as total_index_scans
          FROM pg_stat_user_indexes`),
        adapter.executeQuery(`
          SELECT count(*) as total_connections,
                 count(*) FILTER (WHERE state = 'active') as active_connections,
                 count(*) FILTER (WHERE state = 'idle') as idle_connections
          FROM pg_stat_activity WHERE backend_type = 'client backend' AND datname = current_database()`),
        adapter.executeQuery(
          `SELECT pg_database_size(current_database()) as size_bytes`,
        ),
      ]);

    return {
      success: true as const,
      name: baselineName,
      timestamp: new Date().toISOString(),
      metrics: {
        cache: coerceNumericRow(cacheHit.rows?.[0]),
        tables: coerceNumericRow(tableStats.rows?.[0]),
        indexes: coerceNumericRow(indexStats.rows?.[0]),
        connections: coerceNumericRow(connections.rows?.[0]),
        databaseSize: coerceNumericRow(dbSize.rows?.[0]),
      },
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_performance_baseline",
    });
  }
}

export function createPerformanceBaselineTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_performance_baseline",
    description:
      "Capture current database performance metrics as a baseline for comparison.",
    group: "performance",
    inputSchema: PerformanceBaselineSchemaBase,
    outputSchema: PerformanceBaselineOutputSchema,
    annotations: readOnly("Performance Baseline"),
    icons: getToolIcons("performance", readOnly("Performance Baseline")),
    handler: (params: unknown, _context: RequestContext) =>
      handlePerformanceBaseline(adapter, params),
  };
}

function buildPoolRecommendations(
  conn: Record<string, unknown> | undefined,
  config: Record<string, unknown> | undefined,
): string[] {
  if (!conn || !config) return [];
  const recommendations: string[] = [];
  const totalConnections = Number(conn["total_connections"] ?? 0);
  const maxConnections = Number(config["max_connections"] ?? 1);
  const idleInTransaction = Number(conn["idle_in_transaction"] ?? 0);
  const active = Number(conn["active"] ?? 0);
  const idle = Number(conn["idle"] ?? 0);
  const maxConnectionAge = Number(conn["max_connection_age_seconds"] ?? 0);

  if ((totalConnections / maxConnections) * 100 > 80) {
    recommendations.push(
      "Connection utilization is high (>80%). Consider increasing max_connections or using a connection pooler like PgBouncer.",
    );
  }
  if (idleInTransaction > active) {
    recommendations.push(
      "Many idle-in-transaction connections. Check for uncommitted transactions or application issues.",
    );
  }
  if (idle > active * 3) {
    recommendations.push(
      "High ratio of idle to active connections. Consider reducing pool size or idle timeout.",
    );
  }
  if (maxConnectionAge > 3600) {
    recommendations.push(
      "Long-lived connections detected. Consider connection recycling.",
    );
  }
  return recommendations;
}

async function handleConnectionPoolOptimize(
  adapter: PostgresAdapter,
): Promise<Record<string, unknown>> {
  try {
    const [connStats, settings, waitEvents] = await Promise.all([
      adapter.executeQuery(`
        SELECT count(*) as total_connections,
               count(*) FILTER (WHERE state = 'active') as active,
               count(*) FILTER (WHERE state = 'idle') as idle,
               count(*) FILTER (WHERE state = 'idle in transaction') as idle_in_transaction,
               count(*) FILTER (WHERE wait_event_type IS NOT NULL) as waiting,
               max(EXTRACT(EPOCH FROM (now() - backend_start))) as max_connection_age_seconds,
               avg(EXTRACT(EPOCH FROM (now() - backend_start))) as avg_connection_age_seconds
        FROM pg_stat_activity WHERE backend_type = 'client backend'`),
      adapter.executeQuery(`
        SELECT current_setting('max_connections')::int as max_connections,
               current_setting('superuser_reserved_connections')::int as reserved_connections`),
      adapter.executeQuery(`
        SELECT wait_event_type, wait_event, count(*) as count
        FROM pg_stat_activity
        WHERE wait_event IS NOT NULL AND backend_type = 'client backend' AND datname = current_database()
        GROUP BY wait_event_type, wait_event ORDER BY count DESC LIMIT 10`),
    ]);

    const conn = connStats.rows?.[0];
    const config = settings.rows?.[0];
    const recommendations = buildPoolRecommendations(conn, config);

    return {
      success: true as const,
      current: conn
        ? {
            total_connections: toNum(conn["total_connections"]),
            active: toNum(conn["active"]),
            idle: toNum(conn["idle"]),
            idle_in_transaction: toNum(conn["idle_in_transaction"]),
            waiting: toNum(conn["waiting"]),
            max_connection_age_seconds: toNum(
              conn["max_connection_age_seconds"],
            ),
            avg_connection_age_seconds: toNum(
              conn["avg_connection_age_seconds"],
            ),
          }
        : null,
      config,
      waitEvents: (waitEvents.rows ?? []).map((row: Record<string, unknown>) => ({
        ...row,
        count: toNum(row["count"]),
      })),
      recommendations:
        recommendations.length > 0
          ? recommendations
          : ["Connection pool appears healthy"],
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_connection_pool_optimize",
    });
  }
}

export function createConnectionPoolOptimizeTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_connection_pool_optimize",
    description:
      "Analyze connection usage and provide pool optimization recommendations.",
    group: "performance",
    inputSchema: ConnectionPoolOptimizeInputSchemaBase,
    outputSchema: ConnectionPoolOptimizeOutputSchema,
    annotations: readOnly("Connection Pool Optimize"),
    icons: getToolIcons("performance", readOnly("Connection Pool Optimize")),
    handler: (params: unknown, _context: RequestContext) => {
      try {
        ConnectionPoolOptimizeInputSchema.parse(params ?? {});
      } catch (err: unknown) {
        return Promise.resolve(
          formatHandlerErrorResponse(err, {
            tool: "pg_connection_pool_optimize",
          }),
        );
      }
      return handleConnectionPoolOptimize(adapter);
    },
  };
}

function suggestPartitionColumns(
  columns: readonly Record<string, unknown>[] | undefined,
): { strategy: string; column: string; reason: string }[] {
  if (!columns) return [];
  const suggestions: { strategy: string; column: string; reason: string }[] = [];
  for (const col of columns) {
    const colName = asString(col["column_name"]);
    const dataType = asString(col["data_type"]);
    const nDistinct = asNumber(col["n_distinct"]);

    if (["date", "timestamp", "timestamptz"].includes(dataType)) {
      suggestions.push({
        strategy: "RANGE",
        column: colName,
        reason: `${dataType} column ideal for time-based range partitioning (monthly/yearly)`,
      });
    }
    if (nDistinct > 0 && nDistinct < 20) {
      suggestions.push({
        strategy: "LIST",
        column: colName,
        reason: `Low cardinality (${String(nDistinct)} distinct values) - good for list partitioning`,
      });
    }
    if (
      ["int4", "int8", "integer", "bigint"].includes(dataType) &&
      (nDistinct < 0 || nDistinct > 100)
    ) {
      suggestions.push({
        strategy: "HASH",
        column: colName,
        reason:
          "High cardinality integer - suitable for hash partitioning to distribute load",
      });
    }
  }
  return suggestions;
}

function resolvePartitionTarget(
  table: string,
  schema: string | undefined,
): { schemaName: string; tableName: string } | { error: string } {
  if (schema?.trim() === "") {
    return { error: "Validation error: schema must not be blank" };
  }
  if (!table.includes(".")) {
    return { schemaName: schema ?? "public", tableName: table };
  }
  const parts = table.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { error: `Validation error: Invalid table identifier '${table}'` };
  }
  if (schema !== undefined && schema !== parts[0]) {
    return {
      error: `Validation error: Conflicting schema '${schema}' and embedded schema '${parts[0]}'`,
    };
  }
  return { schemaName: parts[0], tableName: parts[1] };
}

async function handlePartitionStrategySuggest(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = PartitionStrategySchema.parse(params);
    if (typeof parsed.table !== "string" || parsed.table.trim() === "") {
      return {
        success: false as const,
        error: "Validation error: table is required",
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
      };
    }

    const target = resolvePartitionTarget(
      parsed.table,
      typeof parsed.schema === "string" ? parsed.schema : undefined,
    );
    if ("error" in target) {
      return {
        success: false as const,
        error: target.error,
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
      };
    }
    const { schemaName, tableName } = target;

    await validatePerformanceTableExists(adapter, tableName, schemaName);
    const qualifiedTable = sanitizeTableName(tableName, schemaName);

    const [tableInfo, columnInfo, tableSize] = await Promise.all([
      adapter.executeQuery(`SELECT relname, n_live_tup, n_dead_tup, seq_scan, idx_scan FROM pg_stat_user_tables WHERE relname = $1 AND schemaname = $2`, [tableName, schemaName]),
      adapter.executeQuery(`SELECT a.attname as column_name, t.typname as data_type, s.n_distinct, s.null_frac FROM pg_attribute a JOIN pg_class c ON a.attrelid = c.oid JOIN pg_namespace n ON c.relnamespace = n.oid JOIN pg_type t ON a.atttypid = t.oid LEFT JOIN pg_stats s ON s.tablename = c.relname AND s.attname = a.attname AND s.schemaname = n.nspname WHERE c.relname = $1 AND n.nspname = $2 AND c.relkind IN ('r', 'p', 'm') AND a.attnum > 0 AND NOT a.attisdropped ORDER BY a.attnum`, [tableName, schemaName]),
      adapter.executeQuery(`SELECT pg_size_pretty(pg_table_size($1::regclass)) as table_size, pg_table_size($1::regclass) as size_bytes`, [qualifiedTable]),
    ]);

    const table = tableInfo.rows?.[0];
    const size = tableSize.rows?.[0];
    const suggestions = suggestPartitionColumns(columnInfo.rows);
    const rowCount = Number(table?.["n_live_tup"] ?? 0);
    const sizeBytes = Number(size?.["size_bytes"] ?? 0);

    let partitioningRecommended = false;
    let reason = "";
    if (rowCount > 10_000_000) {
      partitioningRecommended = true;
      reason = `Table has ${String(rowCount)} rows - partitioning recommended for manageability`;
    } else if (sizeBytes > 1_000_000_000) {
      partitioningRecommended = true;
      reason =
        "Table is over 1GB - partitioning can improve query performance and maintenance";
    }

    const nonce = createResponseFenceNonce();
    const fencedSuggestions = suggestions.slice(0, 5).map((s) => ({ ...s, column: fenceMetadataIdentifier(s.column, nonce) }));
    const fencedRelname = typeof table?.["relname"] === "string" ? { relname: fenceMetadataIdentifier(table["relname"], nonce) } : {};
    return {
      success: true as const,
      table: `${fenceMetadataIdentifier(schemaName, nonce)}.${fenceMetadataIdentifier(tableName, nonce)}`,
      tableStats: table ? { ...table, ...fencedRelname, n_live_tup: toNum(table["n_live_tup"]), n_dead_tup: toNum(table["n_dead_tup"]), seq_scan: toNum(table["seq_scan"]), idx_scan: toNum(table["idx_scan"]) } : null,
      tableSize: size ? { ...size, size_bytes: toNum(size["size_bytes"]) } : null,
      partitioningRecommended,
      reason,
      suggestions: fencedSuggestions,
      note: "Consider your query patterns when choosing partition key. Range partitioning on date columns is most common.",
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_partition_strategy_suggest",
    });
  }
}

export function createPartitionStrategySuggestTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_partition_strategy_suggest",
    description: "Analyze a table and suggest optimal partitioning strategy.",
    group: "performance",
    inputSchema: PartitionStrategySchemaBase,
    outputSchema: PartitionStrategySuggestOutputSchema,
    annotations: readOnly("Partition Strategy Suggest"),
    icons: getToolIcons("performance", readOnly("Partition Strategy Suggest")),
    handler: (params: unknown, _context: RequestContext) =>
      handlePartitionStrategySuggest(adapter, params),
  };
}
