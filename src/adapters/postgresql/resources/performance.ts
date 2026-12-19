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
import {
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
  } catch {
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
): Record<string, unknown>[] {
  return (rows ?? []).map((row) => {
    const raw = row["query_preview"];
    if (typeof raw !== "string") return { ...row };
    const cleaned = sanitizeLogText(redactPgSqlLiterals(raw));
    if (cleaned !== "") digestCollector.push(cleaned);
    return {
      ...row,
      query_preview: cleaned === "" ? "" : fenceUntrustedContent(cleaned),
    };
  });
}

function buildPerformanceRecommendations(
  slowCount: number,
  highCostCount: number,
): string[] {
  const recommendations = [
    "Use pg_explain_analyze for detailed query analysis",
    "Consider pg_query_plan_compare for optimization testing",
  ];
  if (slowCount > 0) {
    recommendations.unshift(
      `${String(slowCount)} queries with mean time > ${String(SLOW_QUERY_THRESHOLD_MS)}ms detected. Consider adding indexes or query optimization.`,
    );
  }
  if (highCostCount > 0) {
    recommendations.unshift(
      `${String(highCostCount)} high-cost queries detected (total time > ${String(HIGH_COST_THRESHOLD_MS)}ms).`,
    );
  }
  return recommendations;
}

async function queryPerformanceStats(adapter: PostgresAdapter): Promise<{
  topQueries: QueryResult;
  slowQueries: QueryResult;
  highCostQueries: QueryResult;
  summary: QueryResult;
}> {
  const [topQueries, slowQueries, highCostQueries, summary] = await Promise.all(
    [
      adapter.executeQuery(`
        SELECT LEFT(query, 200) as query_preview, calls,
               round(total_exec_time::numeric, 2) as total_time_ms,
               round(mean_exec_time::numeric, 2) as mean_time_ms,
               round(stddev_exec_time::numeric, 2) as stddev_time_ms,
               rows,
               round(100.0 * shared_blks_hit / NULLIF(shared_blks_hit + shared_blks_read, 0), 2) as cache_hit_pct
        FROM pg_stat_statements
        WHERE userid = (SELECT oid FROM pg_roles WHERE rolname = current_user)
          AND calls > 0
        ORDER BY total_exec_time DESC
        LIMIT 20
      `),
      adapter.executeQuery(`
        SELECT LEFT(query, 200) as query_preview, calls,
               round(mean_exec_time::numeric, 2) as mean_time_ms,
               round(total_exec_time::numeric, 2) as total_time_ms
        FROM pg_stat_statements
        WHERE userid = (SELECT oid FROM pg_roles WHERE rolname = current_user)
          AND calls > 0
          AND mean_exec_time > ${String(SLOW_QUERY_THRESHOLD_MS)}
        ORDER BY mean_exec_time DESC
        LIMIT 10
      `),
      adapter.executeQuery(`
        SELECT LEFT(query, 200) as query_preview, calls,
               round(total_exec_time::numeric, 2) as total_time_ms,
               round(mean_exec_time::numeric, 2) as mean_time_ms
        FROM pg_stat_statements
        WHERE userid = (SELECT oid FROM pg_roles WHERE rolname = current_user)
          AND calls > 0
          AND total_exec_time > ${String(HIGH_COST_THRESHOLD_MS)}
        ORDER BY total_exec_time DESC
        LIMIT 10
      `),
      adapter.executeQuery(`
        SELECT COUNT(*) as total_queries, SUM(calls) as total_calls,
               round(SUM(total_exec_time)::numeric, 2) as total_time_ms,
               round(AVG(mean_exec_time)::numeric, 2) as avg_time_ms
        FROM pg_stat_statements
        WHERE userid = (SELECT oid FROM pg_roles WHERE rolname = current_user)
          AND calls > 0
      `),
    ],
  );
  return { topQueries, slowQueries, highCostQueries, summary };
}

async function fetchPerformanceMetrics(
  adapter: PostgresAdapter,
): Promise<Record<string, unknown>> {
  const { topQueries, slowQueries, highCostQueries, summary } =
    await queryPerformanceStats(adapter);

  const untrustedQueries: string[] = [];
  const sanitizedTop = sanitizeQueryPreviewRows(topQueries.rows, untrustedQueries);
  const sanitizedSlow = sanitizeQueryPreviewRows(slowQueries.rows, untrustedQueries);
  const sanitizedHighCost = sanitizeQueryPreviewRows(highCostQueries.rows, untrustedQueries);

  const recommendations = buildPerformanceRecommendations(
    sanitizedSlow.length,
    sanitizedHighCost.length,
  );
  const noQueryData = await buildNoQueryData(adapter, sanitizedTop.length > 0);

  return {
    extensionStatus: "installed",
    summary: summary.rows?.[0] ?? {},
    topQueries: sanitizedTop,
    slowQueries: sanitizedSlow,
    highCostQueries: sanitizedHighCost,
    ...(untrustedQueries.length > 0
      ? {
          untrustedQueryDigest: fenceUntrustedContent(
            untrustedQueries.join("\n"),
            4096,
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
    ttlMs: 60_000,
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
      } catch {
        return {
          extensionStatus: "installed",
          error:
            "Error querying pg_stat_statements data. Check permissions or ensure pg_stat_statements is in shared_preload_libraries.",
          summary: {},
          topQueries: [],
          slowQueries: [],
          highCostQueries: [],
          recommendations: [
            "Grant SELECT on pg_stat_statements to current user",
            "Verify pg_stat_statements is in shared_preload_libraries",
          ],
        };
      }
    },
  };
}
