/**
 * Performance Resource
 *
 * Query performance metrics from pg_stat_statements.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type {
  ResourceDefinition,
  RequestContext,
  QueryResult,
} from "../../../types/index.js";
import { MEDIUM_PRIORITY } from "../../../utils/resource-annotations.js";
import { logger } from "../../../utils/logger.js";
import { asRecordArray, isRecord } from "../../../utils/type-guards.js";
import {
  MAX_ERROR_SCAN_CHARS,
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";

const SLOW_QUERY_THRESHOLD_MS = 1000;
const HIGH_COST_THRESHOLD_MS = 5000;

async function buildNoQueryData(
  adapter: PostgresAdapter,
  hasData: boolean,
): Promise<{ reason: string; suggestions: string[] } | undefined> {
  if (hasData) return undefined;

  let anyStatsExist = false;
  let checkFailed = false;
  try {
    const anyStatsResult = await adapter.executeQuery(`
            SELECT EXISTS(SELECT 1 FROM pg_stat_statements WHERE calls > 0 LIMIT 1) as has_any
        `);
    anyStatsExist = Boolean(anyStatsResult.rows?.[0]?.["has_any"]);
  } catch (err: unknown) {
    const rawMsg = (err instanceof Error ? err.message : String(err)).slice(
      0,
      MAX_ERROR_SCAN_CHARS,
    );
    logger.warn("Unable to check pg_stat_statements visibility across users", {
      error: sanitizeLogText(redactPgSqlLiterals(rawMsg)).slice(0, 1024),
    });
    checkFailed = true;
  }

  if (checkFailed) {
    return {
      reason:
        "Unable to verify whether query statistics exist for other users (insufficient privileges or query error)",
      suggestions: [
        "Verify current role has access to pg_stat_statements",
        "Check with superuser privileges or pg_read_all_stats role",
      ],
    };
  }

  return {
    reason: anyStatsExist
      ? "Query statistics exist but no queries found for current user"
      : "No query statistics with calls > 0 found",
    suggestions: anyStatsExist
      ? [
          "Other users may have query data - check with superuser privileges",
          "Run some queries as the current user and check again",
        ]
      : [
          "Statistics may have been recently reset",
          "Run some queries and check again",
          "Use SELECT pg_stat_statements_reset() to clear stale data if needed",
        ],
  };
}

function sanitizeQueryPreviewRows(
  rows: Record<string, unknown>[] | undefined,
  digestCollector: string[],
  nonce: string,
): Record<string, unknown>[] {
  return (rows ?? []).map((row) => {
    const raw = row["query_preview"];
    if (typeof raw !== "string") return { ...row };
    const cleaned = sanitizeLogText(
      redactPgSqlLiterals(raw.slice(0, 8192)),
    ).slice(0, 200);
    if (cleaned !== "") digestCollector.push(cleaned);
    return {
      ...row,
      query_preview:
        cleaned === "" ? "" : fenceUntrustedContent(cleaned, 4096, nonce),
    };
  });
}

function buildPerformanceRecommendations(
  slowCount: number,
  highCostCount: number,
  slowTruncated: boolean,
  highCostTruncated: boolean,
): string[] {
  const recommendations = [
    "Use pg_explain_analyze for detailed query analysis",
    "Consider pg_query_plan_compare for optimization testing",
  ];
  if (slowCount > 0) {
    const suffix = slowTruncated ? "+" : "";
    recommendations.unshift(
      `${String(slowCount)}${suffix} queries with mean time > ${String(SLOW_QUERY_THRESHOLD_MS)}ms detected. Consider adding indexes or query optimization.`,
    );
  }
  if (highCostCount > 0) {
    const suffix = highCostTruncated ? "+" : "";
    recommendations.unshift(
      `${String(highCostCount)}${suffix} high-cost queries detected (total time > ${String(HIGH_COST_THRESHOLD_MS)}ms).`,
    );
  }
  return recommendations;
}

// [INVARIANT]: Scope pg_stat_statements to current_user and bound SQL text to 8193 chars before client-side 8192-char literal redaction and per-response nonce fencing.
async function queryPerformanceStats(adapter: PostgresAdapter): Promise<{
  topQueries: QueryResult;
  slowQueries: QueryResult;
  highCostQueries: QueryResult;
  summary: QueryResult;
}> {
  const combined = await adapter.executeQuery(`
    WITH base AS MATERIALIZED (
      SELECT queryid, dbid, LEFT(query, 8193) as query, calls,
             total_exec_time, mean_exec_time, stddev_exec_time, rows,
             shared_blks_hit, shared_blks_read
      FROM pg_stat_statements
      WHERE userid = (SELECT oid FROM pg_roles WHERE rolname = current_user)
        AND calls > 0
    ),
    top_q AS (
      SELECT query_preview, calls, total_time_ms, mean_time_ms, stddev_time_ms, rows, cache_hit_pct,
             ROW_NUMBER() OVER (ORDER BY _sort_total DESC, calls DESC, queryid, dbid) as rn
      FROM (
        SELECT query as query_preview, calls, total_exec_time as _sort_total, queryid, dbid,
               round(total_exec_time::numeric, 2) as total_time_ms,
               round(mean_exec_time::numeric, 2) as mean_time_ms,
               round(stddev_exec_time::numeric, 2) as stddev_time_ms,
               rows,
               round(100.0 * shared_blks_hit / NULLIF(shared_blks_hit + shared_blks_read, 0), 2) as cache_hit_pct
        FROM base ORDER BY total_exec_time DESC, calls DESC, queryid, dbid LIMIT 21
      ) sub
    ),
    slow_q AS (
      SELECT query_preview, calls, mean_time_ms, total_time_ms,
             ROW_NUMBER() OVER (ORDER BY _sort_mean DESC, calls DESC, queryid, dbid) as rn
      FROM (
        SELECT query as query_preview, calls, mean_exec_time as _sort_mean, queryid, dbid,
               round(mean_exec_time::numeric, 2) as mean_time_ms,
               round(total_exec_time::numeric, 2) as total_time_ms
        FROM base WHERE mean_exec_time > ${String(SLOW_QUERY_THRESHOLD_MS)}
        ORDER BY mean_exec_time DESC, calls DESC, queryid, dbid LIMIT 11
      ) sub
    ),
    high_q AS (
      SELECT query_preview, calls, total_time_ms, mean_time_ms,
             ROW_NUMBER() OVER (ORDER BY _sort_total DESC, calls DESC, queryid, dbid) as rn
      FROM (
        SELECT query as query_preview, calls, total_exec_time as _sort_total, queryid, dbid,
               round(total_exec_time::numeric, 2) as total_time_ms,
               round(mean_exec_time::numeric, 2) as mean_time_ms
        FROM base WHERE total_exec_time > ${String(HIGH_COST_THRESHOLD_MS)}
        ORDER BY total_exec_time DESC, calls DESC, queryid, dbid LIMIT 11
      ) sub
    ),
    sum_q AS (
      SELECT COUNT(*) as total_queries, SUM(calls) as total_calls,
             round(SUM(total_exec_time)::numeric, 2) as total_time_ms,
             round(AVG(mean_exec_time)::numeric, 2) as avg_time_ms
      FROM base
    )
    SELECT
      COALESCE((SELECT json_agg(json_build_object('query_preview', t.query_preview, 'calls', t.calls, 'total_time_ms', t.total_time_ms, 'mean_time_ms', t.mean_time_ms, 'stddev_time_ms', t.stddev_time_ms, 'rows', t.rows, 'cache_hit_pct', t.cache_hit_pct) ORDER BY t.rn) FROM top_q t), '[]'::json) as top_queries,
      COALESCE((SELECT json_agg(json_build_object('query_preview', t.query_preview, 'calls', t.calls, 'mean_time_ms', t.mean_time_ms, 'total_time_ms', t.total_time_ms) ORDER BY t.rn) FROM slow_q t), '[]'::json) as slow_queries,
      COALESCE((SELECT json_agg(json_build_object('query_preview', t.query_preview, 'calls', t.calls, 'total_time_ms', t.total_time_ms, 'mean_time_ms', t.mean_time_ms) ORDER BY t.rn) FROM high_q t), '[]'::json) as high_cost_queries,
      (SELECT row_to_json(s) FROM sum_q s) as summary
  `);
  const row = combined.rows?.[0];
  const rawSummary = row?.["summary"];
  const summaryRow = isRecord(rawSummary) ? [rawSummary] : [];
  return {
    topQueries: { rows: asRecordArray(row?.["top_queries"]) },
    slowQueries: { rows: asRecordArray(row?.["slow_queries"]) },
    highCostQueries: { rows: asRecordArray(row?.["high_cost_queries"]) },
    summary: { rows: summaryRow },
  };
}

async function fetchPerformanceMetrics(
  adapter: PostgresAdapter,
): Promise<Record<string, unknown>> {
  const { topQueries, slowQueries, highCostQueries, summary } =
    await queryPerformanceStats(adapter);

  const topTruncated = (topQueries.rows?.length ?? 0) > 20;
  const slowTruncated = (slowQueries.rows?.length ?? 0) > 10;
  const highCostTruncated = (highCostQueries.rows?.length ?? 0) > 10;
  const boundedTopRows = topTruncated
    ? topQueries.rows?.slice(0, 20)
    : topQueries.rows;
  const boundedSlowRows = slowTruncated
    ? slowQueries.rows?.slice(0, 10)
    : slowQueries.rows;
  const boundedHighCostRows = highCostTruncated
    ? highCostQueries.rows?.slice(0, 10)
    : highCostQueries.rows;

  const nonce = createResponseFenceNonce();
  const untrustedQueries: string[] = [];
  const sanitizedTop = sanitizeQueryPreviewRows(boundedTopRows, untrustedQueries, nonce);
  const sanitizedSlow = sanitizeQueryPreviewRows(boundedSlowRows, untrustedQueries, nonce);
  const sanitizedHighCost = sanitizeQueryPreviewRows(boundedHighCostRows, untrustedQueries, nonce);

  const recommendations = buildPerformanceRecommendations(
    sanitizedSlow.length,
    sanitizedHighCost.length,
    slowTruncated,
    highCostTruncated,
  );
  const noQueryData = await buildNoQueryData(adapter, sanitizedTop.length > 0);

  return {
    extensionStatus: "installed",
    summary: summary.rows?.[0] ?? {},
    topQueries: sanitizedTop,
    topTruncated,
    slowQueries: sanitizedSlow,
    slowTruncated,
    highCostQueries: sanitizedHighCost,
    highCostTruncated,
    ...(untrustedQueries.length > 0
      ? {
          untrustedQueryDigest: fenceUntrustedContent(
            untrustedQueries.join("\n"),
            4096,
            nonce,
          ),
        }
      : {}),
    thresholds: {
      slowQueryMs: SLOW_QUERY_THRESHOLD_MS,
      highCostMs: HIGH_COST_THRESHOLD_MS,
    },
    recommendations,
    noQueryData,
  };
}

export function createPerformanceResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://performance",
    name: "Query Performance",
    description: "Query performance metrics from pg_stat_statements",
    mimeType: "application/json",
    annotations: MEDIUM_PRIORITY,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (_uri: string, _context: RequestContext) => {
      const extResult = await adapter.executeQuery(`
                SELECT COUNT(*) as count 
                FROM pg_extension 
                WHERE extname = 'pg_stat_statements'
            `);
      const hasPgStat = Number(extResult.rows?.[0]?.["count"] ?? 0) > 0;

      if (!hasPgStat) {
        return {
          extensionStatus: "not_installed",
          error: "pg_stat_statements extension not installed",
          recommendation: "Run: CREATE EXTENSION pg_stat_statements;",
          benefits: [
            "Track query performance and identify slow queries",
            "Optimize workload based on actual usage patterns",
            "Enable all performance intelligence tools",
            "Critical for production database monitoring",
          ],
        };
      }

      try {
        return await fetchPerformanceMetrics(adapter);
      } catch (err: unknown) {
        const message = (err instanceof Error ? err.message : String(err)).slice(
          0,
          MAX_ERROR_SCAN_CHARS,
        );
        const sanitized = sanitizeLogText(redactPgSqlLiterals(message));
        logger.warn("Performance resource query failed", {
          error: sanitized.slice(0, 1024),
        });
        return {
          extensionStatus: "installed",
          error:
            "Error querying pg_stat_statements data. Check permissions or ensure pg_stat_statements is in shared_preload_libraries.",
          summary: {},
          topQueries: [],
          topTruncated: false,
          slowQueries: [],
          slowTruncated: false,
          highCostQueries: [],
          highCostTruncated: false,
          recommendations: [
            "Grant SELECT on pg_stat_statements to current user",
            "Verify pg_stat_statements is in shared_preload_libraries",
          ],
        };
      }
    },
  };
}
