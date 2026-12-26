/**
 * PostgreSQL pg_stat_kcache - Admin & Analysis Tools
 *
 * Extension management, database stats, resource analysis, and reset tools.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
  ExtensionNotAvailableError,
} from "../../../../types/index.js";
import { z } from "zod";
import { adminIdempotent, readOnly, destructive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { asBoolean } from "../../../../utils/type-guards.js";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  KcacheCreateExtensionSchema,
  KcacheDatabaseStatsSchema,
  KcacheResourceAnalysisSchema,
  KcacheResetSchema,
  KcacheCreateExtensionOutputSchema,
  KcacheDatabaseStatsOutputSchema,
  KcacheResourceAnalysisOutputSchema,
  KcacheResetOutputSchema,
} from "../../schemas/index.js";
import {
  compactZeroRows as compactZeroFields,
  fenceKcacheQueryPreviewRows,
  getKcacheColumnNames,
} from "./helpers.js";

/**
 * Enable the pg_stat_kcache extension
 */
export function createKcacheExtensionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_kcache_create_extension",
    description: `Enable the pg_stat_kcache extension for OS-level performance metrics.
Requires pg_stat_statements to be installed first. Both extensions must be in shared_preload_libraries.`,
    group: "kcache",
    inputSchema: KcacheCreateExtensionSchema,
    outputSchema: KcacheCreateExtensionOutputSchema,
    annotations: adminIdempotent("Create Kcache Extension"),
    icons: getToolIcons("kcache", adminIdempotent("Create Kcache Extension")),
    handler: async (_params: unknown, _context: RequestContext) => {
      try {
        const statementsCheck = await adapter.executeQuery(`
                  SELECT EXISTS(
                      SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements'
                  ) as installed
              `);

        const hasStatements = asBoolean(
          statementsCheck.rows?.[0]?.["installed"],
        );
        if (!hasStatements) {
          throw new ExtensionNotAvailableError("pg_stat_statements", {
            reason:
              "pg_stat_statements must be installed before pg_stat_kcache",
          });
        }

        await adapter.executeQuery(
          "CREATE EXTENSION IF NOT EXISTS pg_stat_kcache",
        );
        return {
          success: true,
          message: "pg_stat_kcache extension enabled",
          note: "Ensure pg_stat_kcache is in shared_preload_libraries for full functionality",
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_kcache_create_extension",
        });
      }
    },
  };
}

const KcacheDatabaseStatsInputSchema = z.object({
  database: z.string().optional(),
  compact: z.boolean().optional(),
});

/**
 * Database-level aggregated stats
 */
async function handleKcacheDatabaseStats(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = KcacheDatabaseStatsInputSchema.parse(params ?? {});
    const cols = await getKcacheColumnNames(adapter);
    let sql: string;
    const queryParams: unknown[] = [];

    if (parsed.database !== undefined) {
      const dbExistsResult = await adapter.executeQuery(
        "SELECT EXISTS(SELECT 1 FROM pg_database WHERE datname = $1) as exists",
        [parsed.database],
      );
      if (!asBoolean(dbExistsResult.rows?.[0]?.["exists"])) {
        throw new ValidationError(
          `Database "${parsed.database}" does not exist`,
        );
      }
      sql = `
        SELECT d.datname as database,
               SUM(k.${cols.userTime}) as total_user_time,
               SUM(k.${cols.systemTime}) as total_system_time,
               SUM(k.${cols.userTime} + k.${cols.systemTime}) as total_cpu_time,
               SUM(k.${cols.reads})::float8 as total_read_bytes,
               SUM(k.${cols.writes})::float8 as total_write_bytes,
               pg_size_pretty(SUM(k.${cols.reads})::bigint) as total_reads_pretty,
               pg_size_pretty(SUM(k.${cols.writes})::bigint) as total_writes_pretty,
               SUM(k.${cols.minflts}) as total_minor_faults,
               SUM(k.${cols.majflts}) as total_major_faults,
               COUNT(*) as total_statement_entries
        FROM pg_stat_kcache k
        JOIN pg_database d ON k.datname = d.datname
        WHERE d.datname = $1 GROUP BY d.datname`;
      queryParams.push(parsed.database);
    } else {
      sql = `
        SELECT datname as database,
               SUM(${cols.userTime}) as total_user_time,
               SUM(${cols.systemTime}) as total_system_time,
               SUM(${cols.userTime} + ${cols.systemTime}) as total_cpu_time,
               SUM(${cols.reads})::float8 as total_read_bytes,
               SUM(${cols.writes})::float8 as total_write_bytes,
               pg_size_pretty(SUM(${cols.reads})::bigint) as total_reads_pretty,
               pg_size_pretty(SUM(${cols.writes})::bigint) as total_writes_pretty,
               SUM(${cols.minflts}) as total_minor_faults,
               SUM(${cols.majflts}) as total_major_faults,
               COUNT(*) as total_statement_entries
        FROM pg_stat_kcache GROUP BY datname
        ORDER BY SUM(${cols.userTime} + ${cols.systemTime}) DESC`;
    }

    const result = await adapter.executeQuery(sql, queryParams);
    const nonce = createResponseFenceNonce();
    const fencedRows = (result.rows ?? []).map((row) =>
      typeof row["database"] === "string"
        ? { ...row, database: fenceMetadataIdentifier(row["database"], nonce) }
        : row,
    );
    const rows = compactZeroFields(fencedRows, parsed.compact ?? true);
    return { success: true, stats: rows, count: rows.length };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_kcache_database_stats",
    });
  }
}

export function createKcacheDatabaseStatsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_kcache_database_stats",
    description: `Get aggregated OS-level statistics for a database.
Shows total CPU time, I/O, and page faults across all queries.`,
    group: "kcache",
    inputSchema: KcacheDatabaseStatsSchema,
    outputSchema: KcacheDatabaseStatsOutputSchema,
    annotations: readOnly("Kcache Database Stats"),
    icons: getToolIcons("kcache", readOnly("Kcache Database Stats")),
    handler: (params: unknown, _context: RequestContext) =>
      handleKcacheDatabaseStats(adapter, params),
  };
}

function buildResourceAnalysisSql(
  cols: Awaited<ReturnType<typeof getKcacheColumnNames>>,
  whereClause: string,
  previewLen: number,
  thresholdVal: number,
  effectiveLimit: number,
): string {
  const ratio = String(1 / thresholdVal);
  return `
    WITH query_metrics AS (
      SELECT s.queryid, LEFT(s.query, ${String(Math.min(previewLen + 256, 8193))}) as query_preview,
             s.calls, s.total_exec_time as total_time_ms,
             (k.${cols.userTime} + k.${cols.systemTime}) as cpu_time,
             (k.${cols.reads} + k.${cols.writes}) as io_bytes,
             k.${cols.userTime} as user_time, k.${cols.systemTime} as system_time,
             k.${cols.reads} as reads, k.${cols.writes} as writes
      FROM pg_stat_statements s
      JOIN pg_stat_kcache() k ON s.queryid = k.queryid AND s.userid = k.userid AND s.dbid = k.dbid
      ${whereClause}
    )
    SELECT queryid, query_preview, calls, total_time_ms, cpu_time, io_bytes,
           CASE
             WHEN cpu_time > 0 AND io_bytes > 0 THEN
               CASE
                 WHEN (cpu_time / NULLIF(io_bytes::float / 1000000, 0)) > ${ratio} THEN 'CPU-bound'
                 WHEN (io_bytes::float / 1000000 / NULLIF(cpu_time, 0)) > ${ratio} THEN 'I/O-bound'
                 ELSE 'Balanced'
               END
             WHEN cpu_time > 0 THEN 'CPU-bound'
             WHEN io_bytes > 0 THEN 'I/O-bound'
             ELSE 'Unknown'
           END as resource_classification,
           user_time, system_time, reads::float8 as reads, writes::float8 as writes,
           pg_size_pretty(io_bytes::bigint) as io_pretty,
           COUNT(*) OVER () as _total_count
    FROM query_metrics ORDER BY total_time_ms DESC LIMIT ${String(effectiveLimit)}`;
}

function buildResourceAnalysisSummary(
  rows: readonly Record<string, unknown>[],
  thresholdVal: number,
): { summary: Record<string, number>; recommendations: string[] } {
  const cpuBound = rows.filter((r) => r["resource_classification"] === "CPU-bound").length;
  const ioBound = rows.filter((r) => r["resource_classification"] === "I/O-bound").length;
  const balanced = rows.filter((r) => r["resource_classification"] === "Balanced").length;
  return {
    summary: { cpuBound, ioBound, balanced, threshold: thresholdVal },
    recommendations: [
      cpuBound > ioBound
        ? "Most resource-intensive queries are CPU-bound. Consider query optimization or more CPU resources."
        : ioBound > cpuBound
          ? "Most resource-intensive queries are I/O-bound. Consider more memory, faster storage, or better indexing."
          : "Resource usage is balanced between CPU and I/O.",
    ],
  };
}

const ResourceAnalysisInputSchema = z.object({
  queryId: z.string().optional(),
  threshold: z.preprocess(coerceStrictNumber, z.number().optional()),
  limit: z.preprocess(coerceStrictNumber, z.number().optional()),
  minCalls: z.preprocess(
    coerceStrictNumber,
    z
      .number()
      .int()
      .min(0)
      .refine(Number.isSafeInteger, {
        error: "minCalls must be a non-negative safe integer",
      })
      .optional(),
  ),
  queryPreviewLength: z.preprocess(coerceStrictNumber, z.number().optional()),
  compact: z.boolean().optional(),
});

function parseResourceAnalysisInput(params: unknown): {
  queryId?: string | undefined;
  minCalls?: number | undefined;
  compact?: boolean | undefined;
  thresholdVal: number;
  effectiveLimit: number;
  previewLen: number;
} {
  const parsed = ResourceAnalysisInputSchema.parse(params ?? {});

  if (
    parsed.limit !== undefined &&
    (!Number.isSafeInteger(parsed.limit) || parsed.limit < 1)
  ) {
    throw new ValidationError("limit must be a safe integer greater than or equal to 1");
  }
  const thresholdVal = parsed.threshold ?? 0.5;
  if (
    !Number.isFinite(thresholdVal) ||
    thresholdVal <= 0 ||
    !Number.isFinite(1 / thresholdVal)
  ) {
    throw new ValidationError(
      "threshold must be a positive finite number with a finite reciprocal",
    );
  }
  if (
    parsed.queryPreviewLength !== undefined &&
    (!Number.isSafeInteger(parsed.queryPreviewLength) ||
      parsed.queryPreviewLength < 0)
  ) {
    throw new ValidationError("queryPreviewLength must be a non-negative safe integer");
  }
  return {
    queryId: parsed.queryId,
    minCalls: parsed.minCalls,
    compact: parsed.compact,
    thresholdVal,
    effectiveLimit: Math.min(parsed.limit ?? 5, 100),
    previewLen:
      parsed.queryPreviewLength === 0
        ? 10000
        : Math.min(parsed.queryPreviewLength ?? 100, 500),
  };
}

async function handleKcacheResourceAnalysis(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = parseResourceAnalysisInput(params);
    const { thresholdVal, effectiveLimit, previewLen } = parsed;
    const cols = await getKcacheColumnNames(adapter);
    const conditions: string[] = [];
    const queryParams: unknown[] = [];
    let paramIndex = 1;
    if (parsed.queryId !== undefined) {
      conditions.push(`s.queryid::text = $${String(paramIndex++)}`);
      queryParams.push(parsed.queryId);
    }
    if (parsed.minCalls !== undefined) {
      conditions.push(`s.calls >= $${String(paramIndex)}`);
      queryParams.push(parsed.minCalls);
    }
    conditions.push(`(k.${cols.userTime} + k.${cols.systemTime} + k.${cols.reads} + k.${cols.writes}) > 0`);
    const whereClause = `WHERE ${conditions.join(" AND ")}`;

    const result = await adapter.executeQuery(
      buildResourceAnalysisSql(cols, whereClause, previewLen, thresholdVal, effectiveLimit),
      queryParams,
    );
    const rowsWithTotal = result.rows ?? [];
    const totalCount =
      rowsWithTotal.length > 0
        ? Number(rowsWithTotal[0]?.["_total_count"] ?? rowsWithTotal.length)
        : 0;
    const rawRows = fenceKcacheQueryPreviewRows(
      rowsWithTotal.map(({ _total_count, ...rest }) => rest),
      previewLen,
    );
    const effectiveTotalCount = Math.max(totalCount, rawRows.length);
    const rows = compactZeroFields(rawRows, parsed.compact ?? true);
    const { summary, recommendations } = buildResourceAnalysisSummary(rows, thresholdVal);
    return {
      success: true, queries: rows, count: rows.length, summary, recommendations,
      truncated: rawRows.length < effectiveTotalCount, totalCount: effectiveTotalCount,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_kcache_resource_analysis" });
  }
}

export function createKcacheResourceAnalysisTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_kcache_resource_analysis",
    description: `Analyze queries to classify them as CPU-bound, I/O-bound, or balanced.
Helps identify the root cause of performance issues - is the query computation-heavy or disk-heavy?`,
    group: "kcache",
    inputSchema: KcacheResourceAnalysisSchema,
    outputSchema: KcacheResourceAnalysisOutputSchema,
    annotations: readOnly("Kcache Resource Analysis"),
    icons: getToolIcons("kcache", readOnly("Kcache Resource Analysis")),
    handler: (params: unknown, _context: RequestContext) =>
      handleKcacheResourceAnalysis(adapter, params),
  };
}

/**
 * Reset kcache statistics
 */
export function createKcacheResetTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_kcache_reset",
    description: `Reset pg_stat_kcache statistics. Use this to start fresh measurements.
Note: This also resets pg_stat_statements statistics.`,
    group: "kcache",
    inputSchema: KcacheResetSchema,
    outputSchema: KcacheResetOutputSchema,
    annotations: destructive("Reset Kcache Stats"),
    icons: getToolIcons("kcache", destructive("Reset Kcache Stats")),
    handler: async (_params: unknown, _context: RequestContext) => {
      try {
        await adapter.executeQuery("SELECT pg_stat_kcache_reset()");
        return {
          success: true,
          message: "pg_stat_kcache statistics reset",
          note: "pg_stat_statements statistics were also reset",
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_kcache_reset" });
      }
    },
  };
}
