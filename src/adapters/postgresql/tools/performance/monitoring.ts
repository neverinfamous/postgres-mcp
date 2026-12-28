/**
 * PostgreSQL Performance Tools - Monitoring
 */

import { z } from "zod";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  ValidationError,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";

import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { fenceSqlField } from "./helpers.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import {
  fenceMetadataIdentifier,
  fenceMetadataQualifiedIdentifier,
} from "../../metadata-fencing.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  LocksSchemaBase,
  LocksSchema,
  LocksOutputSchema,
  BloatCheckSchemaBase,
  BloatCheckSchema,
  BloatCheckOutputSchema,
  CacheHitRatioInputSchema,
  CacheHitRatioOutputSchema,
} from "../../schemas/index.js";
import {
  resolveTotalCount,
  toNum,
  validatePerformanceTableExists,
} from "./helpers.js";


function formatLockRow(
  row: Record<string, unknown>,
  nonce: string,
): Record<string, unknown> {
  return {
    ...row,
    ...(typeof row["usename"] === "string"
      ? { usename: fenceMetadataIdentifier(row["usename"], nonce) }
      : {}),
    ...(typeof row["relation"] === "string"
      ? { relation: fenceMetadataQualifiedIdentifier(row["relation"], nonce) }
      : {}),
    ...("query" in row ? { query: fenceSqlField(row["query"], nonce, 500) } : {}),
    ...("blocked_query" in row
      ? { blocked_query: fenceSqlField(row["blocked_query"], nonce, 500) }
      : {}),
    ...("blocking_query" in row
      ? { blocking_query: fenceSqlField(row["blocking_query"], nonce, 500) }
      : {}),
  };
}

export function createLocksTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_locks",
    description: "View current lock information.",
    group: "performance",
    inputSchema: LocksSchemaBase,
    outputSchema: LocksOutputSchema,
    annotations: readOnly("Lock Information"),
    icons: getToolIcons("performance", readOnly("Lock Information")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = LocksSchema.parse(params);

        const showBlocked = parsed.showBlocked === true;
        const rawLimit = parsed.limit;
        // [BOUNDARY]: `limit: 0` is a sentinel capped at 100.
        const userLimit =
          rawLimit === undefined ? 100 : rawLimit === 0 ? null : rawLimit;
        const limit = userLimit === null ? 100 : Math.min(userLimit, 100);

        let sql: string;
        if (showBlocked) {
          // [INVARIANT]: LEFT(..., 756) gives formatLockRow()'s 500-char preview + 256-char lookahead so redactPgSqlLiterals() completes before slicing.
          sql = `SELECT blocked.pid as blocked_pid, LEFT(blocked.query, 756) as blocked_query,
                        blocking.pid as blocking_pid, LEFT(blocking.query, 756) as blocking_query
                        FROM pg_stat_activity blocked
                        CROSS JOIN LATERAL unnest(pg_blocking_pids(blocked.pid)) AS blocker(pid)
                        JOIN pg_stat_activity blocking ON blocking.pid = blocker.pid
                        WHERE blocked.pid != pg_backend_pid()
                        LIMIT ${String(limit + 1)}`;
        } else {
          sql = `SELECT l.locktype,
                        CASE
                          WHEN l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
                          THEN l.relation::regclass
                          ELSE NULL
                        END as relation,
                        l.mode, l.granted,
                        a.pid, a.usename, LEFT(a.query, 756) as query, a.state
                        FROM pg_locks l
                        JOIN pg_stat_activity a ON l.pid = a.pid
                        WHERE l.pid != pg_backend_pid()
                        ORDER BY l.granted, l.pid
                        LIMIT ${String(limit + 1)}`;
        }

        const result = await adapter.executeQuery(sql);
        const allRows = result.rows ?? [];
        const truncated = allRows.length > limit;
        const rawLocks = truncated ? allRows.slice(0, limit) : allRows;
        const nonce = createResponseFenceNonce();
        const locks = rawLocks.map((row) => formatLockRow(row, nonce));
        return {
          success: true as const,
          locks,
          count: locks.length,
          truncated,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_locks" });
      }
    },
  };
}


function parseBloatTarget(
  table: string | undefined,
  schema: string | undefined,
): { tableName: string | undefined; schemaName: string | undefined } {
  if (table?.trim() === "" || schema?.trim() === "") {
    throw new ValidationError("table and schema must not be blank");
  }
  if (!table?.includes(".")) return { tableName: table, schemaName: schema };
  const parts = table.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new ValidationError(`Invalid table identifier "${table}": expected "table" or "schema.table"`);
  }
  if (schema !== undefined && schema !== parts[0]) {
    throw new ValidationError(`Conflicting schema "${schema}" and qualified table "${table}"`);
  }
  return { tableName: parts[1], schemaName: parts[0] };
}

export function createBloatCheckTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_bloat_check",
    description:
      "Check for table bloat. Returns tables with dead tuples.",
    group: "performance",
    inputSchema: BloatCheckSchemaBase,
    outputSchema: BloatCheckOutputSchema,
    annotations: readOnly("Bloat Check"),
    icons: getToolIcons("performance", readOnly("Bloat Check")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = BloatCheckSchema.parse(params);
        const { tableName, schemaName } = parseBloatTarget(parsed.table, parsed.schema);
        let whereClause = "n_dead_tup > 0";
        if (!schemaName && !tableName) {
          whereClause +=
            " AND schemaname NOT IN ('cron', 'topology', 'tiger', 'tiger_data')";
        }
        const queryParams: string[] = [];
        if (schemaName !== undefined) {
          queryParams.push(schemaName);
          whereClause += ` AND schemaname = $${String(queryParams.length)}`;
        }
        if (tableName !== undefined) {
          queryParams.push(tableName);
          whereClause += ` AND relname = $${String(queryParams.length)}`;
        }

        await validatePerformanceTableExists(adapter, tableName, schemaName);

        const rawLimit = parsed.limit;
        const limit = rawLimit === undefined ? 20 : rawLimit === 0 ? 100 : Math.min(rawLimit, 100);

        const sql = `WITH top_bloat AS (
                        SELECT schemaname, relname as table_name,
                               n_live_tup as live_tuples, n_dead_tup as dead_tuples,
                               CASE WHEN n_live_tup > 0 THEN round((100.0 * n_dead_tup / n_live_tup)::numeric, 2) ELSE 0 END as dead_pct,
                               relid, COUNT(*) OVER() as total_count
                        FROM pg_stat_user_tables
                        WHERE ${whereClause}
                        ORDER BY n_dead_tup DESC
                        LIMIT ${String(limit)}
                      )
                      SELECT schemaname, table_name, live_tuples, dead_tuples, dead_pct,
                             pg_size_pretty(pg_table_size(relid)) as table_size, total_count
                      FROM top_bloat`;

        const result = await adapter.executeQuery(sql, queryParams);
        const rowTotal = result.rows?.[0]?.["total_count"];
        const nonce = createResponseFenceNonce();
        const tables = (result.rows ?? []).map(
          ({ total_count: _tc, ...rest }: Record<string, unknown>) => ({
            ...rest,
            ...(typeof rest["schemaname"] === "string"
              ? { schemaname: fenceMetadataIdentifier(rest["schemaname"], nonce) }
              : {}),
            ...(typeof rest["table_name"] === "string"
              ? { table_name: fenceMetadataIdentifier(rest["table_name"], nonce) }
              : {}),
            live_tuples: toNum(rest["live_tuples"]),
            dead_tuples: toNum(rest["dead_tuples"]),
            dead_pct: toNum(rest["dead_pct"]),
          }),
        );
        const response: Record<string, unknown> = {
          success: true as const,
          tables,
          count: tables.length,
        };
        if (tables.length === limit) {
          const totalCount = await resolveTotalCount(adapter, rowTotal, `SELECT COUNT(*) as total FROM pg_stat_user_tables WHERE ${whereClause}`, queryParams);
          response["totalCount"] = totalCount;
          response["truncated"] = (totalCount ?? 0) > limit;
        }
        return response;
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_bloat_check" });
      }
    },
  };
}


export function createCacheHitRatioTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_cache_hit_ratio",
    description: "Get buffer cache hit ratio statistics.",
    group: "performance",
    inputSchema: CacheHitRatioInputSchema,
    outputSchema: CacheHitRatioOutputSchema,
    annotations: readOnly("Cache Hit Ratio"),
    icons: getToolIcons("performance", readOnly("Cache Hit Ratio")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        z.object({}).strict().parse(params ?? {});
        const sql = `SELECT
                        sum(heap_blks_read) as heap_read,
                        sum(heap_blks_hit) as heap_hit,
                        CASE WHEN sum(heap_blks_read) + sum(heap_blks_hit) > 0
                            THEN round(100.0 * sum(heap_blks_hit) / (sum(heap_blks_hit) + sum(heap_blks_read)), 2)
                            ELSE 100 END as cache_hit_ratio
                        FROM pg_statio_user_tables`;

        const result = await adapter.executeQuery(sql);
        const row = result.rows?.[0];
        return {
          success: true as const,
          heap_read: row ? toNum(row["heap_read"]) : null,
          heap_hit: row ? toNum(row["heap_hit"]) : null,
          cache_hit_ratio: row ? toNum(row["cache_hit_ratio"]) : null,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_cache_hit_ratio",
        });
      }
    },
  };
}
