/**
 * PostgreSQL Core Tools - Health Analysis
 *
 * Database health analysis and index recommendation tools.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { executeReadOnlyQuery } from "./read-only-query.js";
import { formatHandlerErrorResponse } from "./error-helpers.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { logger } from "../../../../utils/logger.js";
import { classifySqlForRead } from "../../../../utils/pg-sql-classifier.js";
import { createResponseFenceNonce, sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import {
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
} from "../../metadata-fencing.js";
import {
  asBoolean,
  asNullableNumber,
  asNumber,
  asRecordArray,
  asString,
  isRecord,
} from "../../../../utils/type-guards.js";
import {
  AnalyzeDbHealthSchemaBase,
  AnalyzeDbHealthSchema,
  AnalyzeQueryIndexesSchema,
  AnalyzeQueryIndexesSchemaBase,
  HealthAnalysisOutputSchema,
  QueryIndexAnalysisOutputSchema,
} from "./schemas/index.js";

interface DbHealthReport {
  cacheHitRatio?: {
    ratio: number | null;
    heap: number | null;
    index: number | null;
    status: string;
  };
  databaseSize?: string;
  tableStats?: Record<string, unknown>;
  unusedIndexes?: number;
  tablesNeedingVacuum?: number;
  connections?: Record<string, unknown>;
  isReplica?: boolean;
  overallScore?: number;
  overallStatus?: string;
  bloat?: {
    tableBloatBytes: number;
    indexBloatBytes: number;
    totalBloatBytes: number;
    tablesWithBloat: number;
  };
}

interface UserTablesSummary {
  tableStats?: Record<string, unknown>;
  tablesNeedingVacuum?: number;
  bloat?: DbHealthReport["bloat"];
}

async function fetchUserTablesSummary(
  adapter: PostgresAdapter,
  includeVacuum: boolean,
): Promise<UserTablesSummary> {
  const summaryQuery = `
    SELECT
        COUNT(*) as table_count,
        SUM(s.n_live_tup) as total_rows,
        COUNT(*) FILTER (WHERE s.n_dead_tup > s.n_live_tup * 0.1 AND s.n_dead_tup > 1000) as tables_needing_vacuum,
        COALESCE(SUM(pg_relation_size(c.oid) * GREATEST(0, 1 - s.n_live_tup::float / NULLIF(c.reltuples, 0))), 0)::bigint as table_bloat_bytes,
        COALESCE(SUM(pg_indexes_size(c.oid) * GREATEST(0, 1 - s.n_live_tup::float / NULLIF(c.reltuples, 0))), 0)::bigint as index_bloat_bytes,
        COUNT(*) FILTER (WHERE s.n_dead_tup > 1000) as tables_with_bloat
    FROM pg_stat_user_tables s
    JOIN pg_class c ON c.oid = s.relid
  `;
  try {
    const res = await adapter.executeQuery(summaryQuery);
    const row = res.rows?.[0];
    if (!isRecord(row)) return {};
    const tableBloat = asNumber(row["table_bloat_bytes"], 0);
    const indexBloat = asNumber(row["index_bloat_bytes"], 0);
    return {
      tableStats: {
        table_count: row["table_count"],
        total_rows: row["total_rows"],
      },
      ...(includeVacuum
        ? { tablesNeedingVacuum: asNumber(row["tables_needing_vacuum"], 0) }
        : {}),
      bloat: {
        tableBloatBytes: tableBloat,
        indexBloatBytes: indexBloat,
        totalBloatBytes: tableBloat + indexBloat,
        tablesWithBloat: asNumber(row["tables_with_bloat"], 0),
      },
    };
  } catch (error: unknown) {
    logger.warn("User table health summary unavailable; falling back", {
      error: sanitizeLogText(error instanceof Error ? error.message : String(error)),
    });
    const statsResult = await adapter.executeQuery(`
      SELECT COUNT(*) as table_count, SUM(n_live_tup) as total_rows
      FROM pg_stat_user_tables
    `);
    const statsRow = statsResult.rows?.[0];
    return isRecord(statsRow) ? { tableStats: statsRow } : {};
  }
}

async function fetchCacheHitRatio(
  adapter: PostgresAdapter,
): Promise<DbHealthReport["cacheHitRatio"] | undefined> {
  const cacheResult = await adapter.executeQuery(`
    SELECT
        sum(heap_blks_hit) / NULLIF(sum(heap_blks_hit) + sum(heap_blks_read), 0) as heap_hit_ratio,
        sum(idx_blks_hit) / NULLIF(sum(idx_blks_hit) + sum(idx_blks_read), 0) as index_hit_ratio
    FROM pg_statio_user_tables
  `);
  const cacheRow = cacheResult.rows?.[0];
  if (!isRecord(cacheRow)) return undefined;

  const rawHeap = asNullableNumber(cacheRow["heap_hit_ratio"]);
  const rawIndex = asNullableNumber(cacheRow["index_hit_ratio"]);
  const heapRatio = rawHeap !== null ? Number((rawHeap * 100).toFixed(2)) : null;
  const status =
    rawHeap === null ? "unknown" : rawHeap > 0.95 ? "good" : rawHeap > 0.8 ? "fair" : "poor";
  return {
    ratio: heapRatio,
    heap: heapRatio,
    index: rawIndex !== null ? Number((rawIndex * 100).toFixed(2)) : null,
    status,
  };
}

async function handleAnalyzeDbHealth(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<DbHealthReport> {
  const { includeIndexes, includeVacuum, includeConnections } =
    AnalyzeDbHealthSchema.parse(params);
  const health: DbHealthReport = {};

  const [
    cacheHitRatio,
    dbMetaResult,
    userTablesSummary,
    unusedResult,
    connResult,
  ] = await Promise.all([
    fetchCacheHitRatio(adapter),
    adapter.executeQuery(
      `SELECT pg_size_pretty(pg_database_size(current_database())) as size, pg_is_in_recovery() as is_replica`,
    ),
    fetchUserTablesSummary(adapter, includeVacuum !== false),
    includeIndexes !== false
      ? adapter.executeQuery(`
          SELECT COUNT(*) as unused_count FROM pg_stat_user_indexes
          WHERE idx_scan = 0 AND idx_tup_read = 0
        `)
      : Promise.resolve(null),
    includeConnections !== false
      ? adapter.executeQuery(`
          SELECT
              COUNT(*) as total,
              COUNT(*) FILTER (WHERE state = 'active') as active,
              COUNT(*) FILTER (WHERE state = 'idle') as idle,
              COUNT(*) FILTER (WHERE state = 'idle in transaction') as idle_in_transaction,
              current_setting('max_connections')::int as max_connections
          FROM pg_stat_activity WHERE backend_type = 'client backend' AND datname = current_database()
        `)
      : Promise.resolve(null),
  ]);

  if (cacheHitRatio !== undefined) health.cacheHitRatio = cacheHitRatio;
  const metaRow = dbMetaResult.rows?.[0];
  if (metaRow) {
    health.databaseSize = asString(metaRow["size"]);
    health.isReplica = asBoolean(metaRow["is_replica"]);
  }
  if (userTablesSummary.tableStats !== undefined) {
    health.tableStats = userTablesSummary.tableStats;
  }
  if (userTablesSummary.tablesNeedingVacuum !== undefined) {
    health.tablesNeedingVacuum = userTablesSummary.tablesNeedingVacuum;
  }
  if (userTablesSummary.bloat !== undefined) {
    health.bloat = userTablesSummary.bloat;
  }
  if (unusedResult?.rows && unusedResult.rows.length > 0) {
    health.unusedIndexes = asNumber(unusedResult.rows[0]?.["unused_count"]);
  }
  const connRow = connResult?.rows?.[0];
  if (connRow) {
    health.connections = connRow;
  }

  let score = 100;
  if (
    health.cacheHitRatio?.heap !== null &&
    health.cacheHitRatio?.heap !== undefined &&
    health.cacheHitRatio.heap < 95
  ) {
    score -= 20;
  }
  if ((health.unusedIndexes ?? 0) > 10) score -= 10;
  if ((health.tablesNeedingVacuum ?? 0) > 5) score -= 15;

  health.overallScore = Math.max(0, score);
  health.overallStatus =
    score >= 80 ? "healthy" : score >= 60 ? "needs_attention" : "critical";
  return health;
}

/**
 * Analyze database health
 */
export function createAnalyzeDbHealthTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_analyze_db_health",
    description:
      "Comprehensive database health analysis including cache hit ratio, bloat, replication, and connection stats.",
    group: "core",
    inputSchema: AnalyzeDbHealthSchemaBase,
    outputSchema: HealthAnalysisOutputSchema,
    annotations: readOnly("Analyze Database Health"),
    icons: getToolIcons("core", readOnly("Analyze Database Health")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleAnalyzeDbHealth(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_analyze_db_health",
        });
      }
    },
  };
}

function analyzePlanNode(
  node: Record<string, unknown>,
  issues: string[],
  recommendations: string[],
  nonce: string,
): void {
  const nodeType = asString(node["Node Type"]);
  const actualRows = asNumber(node["Actual Rows"]);
  const plannedRows = asNumber(node["Plan Rows"]);

  if (nodeType === "Seq Scan") {
    const rawTableName = asString(node["Relation Name"]);
    const rawFilter = asString(node["Filter"]);
    if (actualRows > 1000 && rawFilter !== "") {
      const tableName = fenceMetadataIdentifier(rawTableName, nonce);
      const filter = fenceMetadataSqlExpr(rawFilter, nonce);
      issues.push(`Sequential scan on ${tableName} with filter: ${filter}`);
      recommendations.push(
        `Consider creating an index on ${tableName} for the filtered columns`,
      );
    }
  }

  if (plannedRows > 0 && actualRows > 0) {
    const ratio = actualRows / plannedRows;
    if (ratio > 10 || ratio < 0.1) {
      issues.push(`Row estimation off by ${ratio.toFixed(1)}x at ${nodeType}`);
      recommendations.push(
        "Run ANALYZE on affected tables to update statistics",
      );
    }
  }

  if (nodeType === "Sort" && node["Sort Method"] === "external sort") {
    issues.push("External sort detected (spilling to disk)");
    recommendations.push(
      "Consider increasing work_mem or adding index for ORDER BY columns",
    );
  }

  for (const childPlan of asRecordArray(node["Plans"])) {
    analyzePlanNode(childPlan, issues, recommendations, nonce);
  }
}

function fencePlanNodeStrings(
  node: Record<string, unknown>,
  nonce: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...node };
  for (const key of [
    "Relation Name",
    "Index Name",
    "Alias",
    "Schema",
    "Function Name",
    "Subplan Name",
    "CTE Name",
  ] as const) {
    if (typeof out[key] === "string") {
      out[key] = fenceMetadataIdentifier(out[key], nonce);
    }
  }
  for (const key of [
    "Filter",
    "Index Cond",
    "Hash Cond",
    "Merge Cond",
    "Join Filter",
    "Recheck Cond",
    "One-Time Filter",
  ] as const) {
    if (typeof out[key] === "string") {
      out[key] = fenceMetadataSqlExpr(out[key], nonce);
    }
  }
  for (const key of ["Sort Key", "Group Key"] as const) {
    const val = out[key];
    if (Array.isArray(val)) {
      out[key] = val.map((item: unknown) =>
        typeof item === "string" ? fenceMetadataSqlExpr(item, nonce) : item,
      );
    } else if (typeof val === "string") {
      out[key] = fenceMetadataSqlExpr(val, nonce);
    }
  }
  const childPlans = asRecordArray(node["Plans"]);
  if (childPlans.length > 0) {
    out["Plans"] = childPlans.map((c) => fencePlanNodeStrings(c, nonce));
  }
  return out;
}

function createSummaryPlan(
  node: Record<string, unknown>,
  nonce: string,
): Record<string, unknown> {
  const summary: Record<string, unknown> = {
    "Node Type": node["Node Type"],
    "Actual Rows": node["Actual Rows"],
    "Actual Total Time": node["Actual Total Time"],
  };
  if (node["Relation Name"] !== undefined)
    summary["Relation Name"] = fenceMetadataIdentifier(
      asString(node["Relation Name"]),
      nonce,
    );
  if (node["Index Name"] !== undefined)
    summary["Index Name"] = fenceMetadataIdentifier(
      asString(node["Index Name"]),
      nonce,
    );
  if (node["Filter"] !== undefined)
    summary["Filter"] = fenceMetadataSqlExpr(asString(node["Filter"]), nonce);
  if (node["Index Cond"] !== undefined)
    summary["Index Cond"] = fenceMetadataSqlExpr(
      asString(node["Index Cond"]),
      nonce,
    );
  if (node["Join Type"] !== undefined) summary["Join Type"] = node["Join Type"];

  const childPlans = asRecordArray(node["Plans"]);
  if (childPlans.length > 0) {
    summary["Plans"] = childPlans.map((c) => createSummaryPlan(c, nonce));
  }
  return summary;
}

function buildNoQueryPlanError(sql: string): Record<string, unknown> {
  return {
    success: false,
    sql,
    error: "No query plan returned",
    code: "QUERY_ERROR",
    category: "query",
    recoverable: false,
  };
}

async function handleAnalyzeQueryIndexes(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  const {
    sql,
    params: queryParams,
    verbosity,
  } = AnalyzeQueryIndexesSchema.parse(params);

  const validVerbosity: readonly string[] = ["summary", "full"];
  if (!validVerbosity.includes(verbosity)) {
    return {
      success: false,
      error: `Validation error: Invalid verbosity "${verbosity}". Valid options: ${validVerbosity.join(", ")}`,
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion: "Check the input parameters match the expected schema.",
      recoverable: false,
    };
  }

  try {
    classifySqlForRead(sql);
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith("Read-only mode:")) {
      return {
        success: false,
        sql,
        error: "Write queries not allowed - EXPLAIN ANALYZE executes the query",
        code: "VALIDATION_ERROR",
        category: "validation",
        suggestion: "Use pg_explain for write queries (no ANALYZE option) or wrap in a transaction and rollback.",
        recoverable: false,
      };
    }
    return formatHandlerErrorResponse(err, {
      tool: "pg_analyze_query_indexes",
      sql,
    });
  }

  let result;
  try {
    const explainSql = `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${sql}`;
    // [BOUNDARY]: EXPLAIN ANALYZE executes the query, so pair classifySqlForRead with executeReadOnlyQuery (BEGIN TRANSACTION READ ONLY + ROLLBACK).
    result = await executeReadOnlyQuery(adapter, explainSql, queryParams);
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_analyze_query_indexes",
      sql,
    });
  }

  const firstRow = result.rows?.[0];
  const queryPlan = isRecord(firstRow) ? firstRow["QUERY PLAN"] : undefined;
  const plan = Array.isArray(queryPlan) && isRecord(queryPlan[0]) ? queryPlan[0] : undefined;
  const rootPlan = plan !== undefined && isRecord(plan["Plan"]) ? plan["Plan"] : undefined;
  if (plan === undefined || rootPlan === undefined) {
    return buildNoQueryPlanError(sql);
  }

  const recommendations: string[] = [];
  const nonce = createResponseFenceNonce();
  const issues: string[] = [];
  analyzePlanNode(rootPlan, issues, recommendations, nonce);

  const baseResult = {
    sql,
    executionTime: asNumber(plan["Execution Time"]),
    planningTime: asNumber(plan["Planning Time"]),
    issues,
    recommendations,
  };

  if (verbosity === "full") {
    return { ...baseResult, plan: fencePlanNodeStrings(rootPlan, nonce) };
  }
  return { ...baseResult, plan: createSummaryPlan(rootPlan, nonce), verbosity: "summary", hint: "Use verbosity: 'full' to include complete plan with all metrics" };
}

/**
 * Analyze specific query for index recommendations
 */
export function createAnalyzeQueryIndexesTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_analyze_query_indexes",
    description:
      "Analyze a specific query for index recommendations using EXPLAIN ANALYZE.",
    group: "core",
    inputSchema: AnalyzeQueryIndexesSchemaBase,
    outputSchema: QueryIndexAnalysisOutputSchema,
    annotations: readOnly("Analyze Query Indexes"),
    icons: getToolIcons("core", readOnly("Analyze Query Indexes")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleAnalyzeQueryIndexes(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_analyze_query_indexes",
        });
      }
    },
  };
}
