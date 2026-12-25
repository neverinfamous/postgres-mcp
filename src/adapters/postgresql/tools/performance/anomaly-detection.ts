/**
 * PostgreSQL Performance Tools - Anomaly Detection
 *
 * Lightweight anomaly detectors that compare current state against
 * historical baselines using PostgreSQL system views. Returns risk
 * scores, trend analysis, and actionable recommendations.
 *
 * Tools:
 *   - pg_detect_query_anomalies: z-score analysis via pg_stat_statements
 *   - pg_detect_bloat_risk: multi-factor bloat risk scoring
 *
 * Shared helpers (exported for connection-analysis.ts):
 *   - toNum, toStr, riskFromScore, RiskLevel
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  ValidationError,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { redactPgSqlLiterals } from "../../../../utils/pg-sql-redactor.js";
import {
  DetectQueryAnomaliesOutputSchema,
  DetectBloatRiskOutputSchema,
  QueryAnomaliesInputBase,
  QueryAnomaliesInput,
  BloatRiskInputBase,
  BloatRiskInput,
} from "../../schemas/performance.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { validateIdentifier } from "../../../../utils/identifiers.js";
// =============================================================================
// Shared Helpers (exported for connection-analysis.ts)
// =============================================================================

export type RiskLevel = "low" | "moderate" | "high" | "critical";

export const toNum = (val: unknown): number =>
  val === null || val === undefined ? 0 : Number(val);

export const toStr = (val: unknown, fallback = ""): string =>
  typeof val === "string" ? val : fallback;

export function riskFromScore(score: number): RiskLevel {
  if (score >= 80) return "critical";
  if (score >= 60) return "high";
  if (score >= 40) return "moderate";
  return "low";
}

// =============================================================================
// 1. pg_detect_query_anomalies
// =============================================================================

function formatAnomalyRow(
  row: Record<string, unknown>,
  nonce: string,
): {
  queryPreview: string;
  calls: number;
  meanExecTimeMs: number;
  stddevExecTimeMs: number;
  zScore: number;
  totalExecTimeMs: number;
  rows: number;
} {
  const rawPreview = toStr(row["query_preview"]);
  const cleanPreview = sanitizeLogText(redactPgSqlLiterals(rawPreview));
  return {
    queryPreview:
      cleanPreview === ""
        ? ""
        : fenceUntrustedContent(cleanPreview, undefined, nonce),
    calls: toNum(row["calls"]),
    meanExecTimeMs: toNum(row["mean_exec_time_ms"]),
    stddevExecTimeMs: toNum(row["stddev_exec_time_ms"]),
    zScore: toNum(row["z_score"]),
    totalExecTimeMs: toNum(row["total_exec_time_ms"]),
    rows: toNum(row["rows"]),
  };
}

async function handleDetectQueryAnomalies(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = QueryAnomaliesInput.parse(params);

    const threshold = Math.max(0.01, Math.min(100, parsed.threshold ?? 2.0));
    const minCalls = Math.max(1, Math.min(1000000, parsed.minCalls ?? 10));
    const limit =
      parsed.limit === 0 ? 100 : Math.max(1, Math.min(100, parsed.limit ?? 20));

    const extCheck = await adapter.executeQuery(
      `SELECT 1 FROM pg_extension WHERE extname = 'pg_stat_statements'`,
    );
    if (!extCheck.rows || extCheck.rows.length === 0) {
      return {
        success: false,
        error:
          "pg_stat_statements extension is not installed. " +
          "Install with: CREATE EXTENSION pg_stat_statements; " +
          "(requires shared_preload_libraries configuration)",
        code: "EXTENSION_NOT_FOUND",
        category: "resource",
        suggestion:
          "Use pg_diagnose_database_performance for baseline-free health checks",
        recoverable: false,
      };
    }

    const result = await adapter.executeQuery(`
      WITH base AS (
        SELECT LEFT(query, 200) AS query_preview, calls,
               mean_exec_time, stddev_exec_time, total_exec_time, rows
        FROM pg_stat_statements
        WHERE calls >= ${String(minCalls)}
      ),
      counted AS (
        SELECT COUNT(*) AS total_analyzed FROM base
      )
      SELECT b.query_preview, b.calls,
             round(b.mean_exec_time::numeric, 3) AS mean_exec_time_ms,
             round(b.stddev_exec_time::numeric, 3) AS stddev_exec_time_ms,
             round((b.mean_exec_time / NULLIF(b.stddev_exec_time, 0))::numeric, 2) AS z_score,
             round(b.total_exec_time::numeric, 2) AS total_exec_time_ms, b.rows,
             c.total_analyzed
      FROM counted c
      LEFT JOIN LATERAL (
        SELECT * FROM base
        WHERE stddev_exec_time > 0
          AND mean_exec_time > (stddev_exec_time * ${String(threshold)})
        ORDER BY (mean_exec_time / NULLIF(stddev_exec_time, 0)) DESC
        LIMIT ${String(limit + 1)}
      ) b ON TRUE`);

    const allRows = result.rows ?? [];
    const totalAnalyzed = toNum(allRows[0]?.["total_analyzed"]);
    const rawRows = allRows.filter((r) => r["query_preview"] !== null && r["query_preview"] !== undefined);
    const truncated = rawRows.length > limit;
    const nonce = createResponseFenceNonce();
    const anomalies = (truncated ? rawRows.slice(0, limit) : rawRows).map(
      (row) => formatAnomalyRow(row, nonce),
    );
    const anomalyCount = anomalies.length;
    const maxZScore = anomalyCount > 0 ? (anomalies[0]?.zScore ?? 0) : 0;
    const countScore = anomalyCount >= 10 ? 40 : anomalyCount >= 5 ? 25 : anomalyCount >= 1 ? 10 : 0;
    const zScoreVal = maxZScore >= 10 ? 50 : maxZScore >= 5 ? 30 : maxZScore >= 3 ? 15 : 0;
    return {
      success: true as const, anomalies, riskLevel: riskFromScore(countScore + zScoreVal),
      totalAnalyzed, anomalyCount, truncated,
      summary: anomalyCount === 0
        ? `No query anomalies detected (analyzed ${String(totalAnalyzed)} queries with threshold ${String(threshold)}σ)`
        : `${String(anomalyCount)} anomalous queries detected out of ${String(totalAnalyzed)} analyzed (threshold: ${String(threshold)}σ, max z-score: ${String(maxZScore)})`,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_detect_query_anomalies",
    });
  }
}

export function createDetectQueryAnomaliesTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_detect_query_anomalies",
    description:
      "Detects queries deviating from their historical execution time norms " +
      "using z-score analysis. Requires pg_stat_statements extension. " +
      "Returns anomalous queries ranked by deviation severity with risk level.",
    inputSchema: QueryAnomaliesInputBase,
    outputSchema: DetectQueryAnomaliesOutputSchema,
    group: "performance",
    annotations: readOnly("Detect Query Anomalies"),
    icons: getToolIcons("performance", readOnly("Detect Query Anomalies")),
    handler: (params: unknown, _context: RequestContext) =>
      handleDetectQueryAnomalies(adapter, params),
  };
}

// =============================================================================
// 2. pg_detect_bloat_risk
// =============================================================================

function buildBloatRecommendations(
  schema: string,
  tableName: string,
  deadPct: number,
  deadTuples: number,
  neverVacuumed: boolean,
  hoursSinceVacuum: number,
  autovacuumCount: number,
  nonce: string,
): string[] {
  const recommendations: string[] = [];
  if (deadPct >= 10)
    recommendations.push(
      `Run VACUUM ANALYZE on ${fenceUntrustedContent(`${schema}.${tableName}`, undefined, nonce)}`,
    );
  if (neverVacuumed && deadTuples > 0) recommendations.push("Table has never been vacuumed — run VACUUM");
  if (autovacuumCount === 0 && deadTuples > 1000) recommendations.push("Autovacuum has never run — check autovacuum settings");
  if (hoursSinceVacuum >= 72 && deadTuples > 0) recommendations.push(`Last vacuum was ${String(Math.round(hoursSinceVacuum))}h ago — schedule more frequent vacuuming`);
  return recommendations;
}

function scoreBloatRiskRow(row: Record<string, unknown>, nonce: string): {
  schema: string; tableName: string; liveTuples: number; deadTuples: number;
  deadPct: number; totalSize: string; lastVacuum: unknown; lastAutovacuum: unknown;
  hoursSinceVacuum: number; autovacuumCount: number; riskScore: number; riskLevel: RiskLevel;
  factors: { deadTupleRatio: number; vacuumStaleness: number; tableSizeImpact: number; autovacuumEffectiveness: number };
  recommendations: string[];
} {
  // [INTENT]: schema/tableName are control-char-stripped (unfenced) for exact caller/test equality; prose recommendations fence them.
  const schema = sanitizeLogText(toStr(row["schema"]));
  const tableName = sanitizeLogText(toStr(row["table_name"]));
  const liveTuples = toNum(row["live_tuples"]);
  const deadTuples = toNum(row["dead_tuples"]);
  const totalTuples = liveTuples + deadTuples;
  const deadPct = toNum(row["dead_pct"]);
  const sizeMB = toNum(row["total_bytes"]) / (1024 * 1024);
  const secondsSinceVacuum = toNum(row["seconds_since_vacuum"]);
  const neverVacuumed =
    row["last_vacuum"] == null && row["last_autovacuum"] == null;
  const hoursSinceVacuum = secondsSinceVacuum / 3600;
  const autovacuumCount = toNum(row["autovacuum_count"]);
  const autoanalyzeCount = toNum(row["autoanalyze_count"]);

  const ratio = totalTuples > 0 ? deadTuples / totalTuples : 0;
  const deadTupleScore = ratio >= 0.5 ? 100 : ratio >= 0.3 ? 80 : ratio >= 0.1 ? 50 : ratio >= 0.05 ? 25 : 0;
  const vacuumStalenessScore =
    neverVacuumed && deadTuples > 0 ? 80 : hoursSinceVacuum >= 168 ? 100 : hoursSinceVacuum >= 72 ? 70 : hoursSinceVacuum >= 24 ? 40 : 0;
  const sizeScore = sizeMB >= 10000 ? 100 : sizeMB >= 1000 ? 70 : sizeMB >= 100 ? 40 : 0;
  const autovacuumScore = autovacuumCount === 0 && deadTuples > 0 ? 90 : autoanalyzeCount === 0 && liveTuples > 10000 ? 60 : 0;
  const riskScore = Math.round(deadTupleScore * 0.35 + vacuumStalenessScore * 0.25 + sizeScore * 0.15 + autovacuumScore * 0.25);

  return {
    schema, tableName, liveTuples, deadTuples, deadPct,
    totalSize: toStr(row["total_size"], "0 bytes"),
    lastVacuum: row["last_vacuum"], lastAutovacuum: row["last_autovacuum"],
    hoursSinceVacuum: Math.round(hoursSinceVacuum), autovacuumCount,
    riskScore, riskLevel: riskFromScore(riskScore),
    factors: {
      deadTupleRatio: Math.round(deadTupleScore * 0.35),
      vacuumStaleness: Math.round(vacuumStalenessScore * 0.25),
      tableSizeImpact: Math.round(sizeScore * 0.15),
      autovacuumEffectiveness: Math.round(autovacuumScore * 0.25),
    },
    recommendations: buildBloatRecommendations(schema, tableName, deadPct, deadTuples, neverVacuumed, hoursSinceVacuum, autovacuumCount, nonce),
  };
}

async function handleDetectBloatRisk(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = BloatRiskInput.parse(params);

    const minRows = parsed.minRows ?? 1000;
    const schema = parsed.schema;
    if (minRows < 0 || minRows > 1000000) {
      throw new ValidationError("minRows must be between 0 and 1000000");
    }

    let schemaFilter: string;
    let queryParams: unknown[] = [];
    if (schema) {
      validateIdentifier(schema);
      const schemaCheck = await adapter.executeQuery(
        `SELECT 1 FROM pg_namespace WHERE nspname = $1`,
        [schema],
      );
      if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
        return {
          success: false,
          error: `Schema "${schema}" does not exist`,
          code: "SCHEMA_NOT_FOUND",
          category: "schema",
          recoverable: false,
        };
      }
      schemaFilter = `AND schemaname = $1`;
      queryParams = [schema];
    } else {
      schemaFilter = `AND schemaname NOT IN ('pg_catalog', 'information_schema', 'cron', 'topology', 'tiger', 'tiger_data')`;
    }

    const result = await adapter.executeQuery(
      `
      WITH top_bloat AS (
        SELECT relid, schemaname AS schema, relname AS table_name,
               n_live_tup AS live_tuples, n_dead_tup AS dead_tuples,
               CASE WHEN n_live_tup + n_dead_tup > 0
                 THEN round((100.0 * n_dead_tup / (n_live_tup + n_dead_tup))::numeric, 2)
                 ELSE 0 END AS dead_pct,
               last_vacuum, last_autovacuum, last_analyze, last_autoanalyze,
               vacuum_count, autovacuum_count, autoanalyze_count,
               EXTRACT(EPOCH FROM (now() - GREATEST(last_autovacuum, last_vacuum)))::int AS seconds_since_vacuum
        FROM pg_stat_user_tables
        WHERE n_live_tup >= ${String(minRows)} ${schemaFilter}
        ORDER BY n_dead_tup DESC LIMIT 51
      ),
      sized AS (
        SELECT schema, table_name, live_tuples, dead_tuples, dead_pct,
               pg_total_relation_size(relid) AS total_bytes,
               last_vacuum, last_autovacuum, last_analyze, last_autoanalyze,
               vacuum_count, autovacuum_count, autoanalyze_count, seconds_since_vacuum
        FROM top_bloat
      )
      SELECT schema, table_name, live_tuples, dead_tuples, dead_pct,
             total_bytes, pg_size_pretty(total_bytes) AS total_size,
             last_vacuum, last_autovacuum, last_analyze, last_autoanalyze, vacuum_count, autovacuum_count, autoanalyze_count, seconds_since_vacuum
      FROM sized`,
      queryParams,
    );

    const rawBloatRows = result.rows ?? [];
    const truncated = rawBloatRows.length > 50;
    const nonce = createResponseFenceNonce();
    const tables = (truncated ? rawBloatRows.slice(0, 50) : rawBloatRows)
      .map((row) => scoreBloatRiskRow(row, nonce))
      .sort((a, b) => b.riskScore - a.riskScore);
    const highRiskCount = tables.filter((t) => t.riskScore >= 60).length;
    return {
      success: true as const, tables: tables.filter((t, index) => t.riskScore >= 40 || index < 5),
      highRiskCount, totalAnalyzed: tables.length, truncated,
      summary: highRiskCount === 0
        ? `No high-risk bloat detected across ${String(tables.length)} tables`
        : `${String(highRiskCount)} table(s) at high bloat risk out of ${String(tables.length)} analyzed`,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_detect_bloat_risk" });
  }
}

export function createDetectBloatRiskTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_detect_bloat_risk",
    description:
      "Scores tables by bloat risk using multiple factors: dead tuple ratio, " +
      "vacuum staleness, table size, and autovacuum effectiveness. " +
      "Returns per-table risk scores (0-100) with actionable recommendations.",
    inputSchema: BloatRiskInputBase,
    outputSchema: DetectBloatRiskOutputSchema,
    group: "performance",
    annotations: readOnly("Detect Bloat Risk"),
    icons: getToolIcons("performance", readOnly("Detect Bloat Risk")),
    handler: (params: unknown, _context: RequestContext) =>
      handleDetectBloatRisk(adapter, params),
  };
}
