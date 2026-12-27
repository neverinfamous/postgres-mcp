/**
 * PostgreSQL Performance Tools - Analysis
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { classifySqlForWrite } from "../../../../utils/pg-sql-classifier.js";
import { toNum } from "../../../../utils/query-helpers.js";
import { runSequential } from "../../../../utils/async-helpers.js";
import { logger } from "../../../../utils/logger.js";
import { createResponseFenceNonce, sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier, fenceMetadataSqlExpr } from "../../metadata-fencing.js";
import {
  asOptionalString,
  asRecordArray,
  isRecord,
} from "../../../../utils/type-guards.js";
import {
  SeqScanTablesOutputSchema,
  SeqScanTablesSchemaBase,
  SeqScanTablesSchema,
  IndexRecommendationsOutputSchema,
  IndexRecommendationsInputSchemaBase,
  IndexRecommendationsInputSchema,
} from "../../schemas/index.js";
import {
  resolveTotalCount,
  validatePerformanceTableExists,
} from "./helpers.js";
import { quoteCatalogIdentifier } from "../../../../utils/identifiers.js";

export function createSeqScanTablesTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_seq_scan_tables",
    description:
      "Find tables with high sequential scan counts (potential missing indexes). Default minScans=10; use higher values (e.g., 100+) for production databases.",
    group: "performance",
    inputSchema: SeqScanTablesSchemaBase,
    outputSchema: SeqScanTablesOutputSchema,
    annotations: readOnly("Sequential Scan Tables"),
    icons: getToolIcons("performance", readOnly("Sequential Scan Tables")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = SeqScanTablesSchema.parse(params);
        const rawMinScans = parsed.minScans ?? 10;
        const minScans = Math.max(0, rawMinScans);

        const rawLimit = parsed.limit ?? 20;
        // [BOUNDARY]: Non-positive `limit` values cap at 100 rather than returning 0 or unbounded rows.
        const limit = rawLimit <= 0 ? 100 : Math.min(rawLimit, 100);

        let whereClause = `seq_scan > ${String(minScans)}`;
        const queryParams: string[] = [];
        if (parsed.schema !== undefined) {
          queryParams.push(parsed.schema);
          whereClause += ` AND schemaname = $${String(queryParams.length)}`;
        }

        if (parsed.schema !== undefined) {
          await validatePerformanceTableExists(
            adapter,
            undefined,
            parsed.schema,
          );
        }

        const sql = `SELECT schemaname, relname as table_name,
                        seq_scan, seq_tup_read,
                        idx_scan, idx_tup_fetch,
                        CASE WHEN idx_scan > 0 THEN round((100.0 * seq_scan / (seq_scan + idx_scan))::numeric, 2) ELSE 100 END as seq_scan_pct,
                        COUNT(*) OVER() as total_count
                        FROM pg_stat_user_tables
                        WHERE ${whereClause}
                        ORDER BY seq_scan DESC
                        LIMIT ${String(limit)}`;

        const result = await adapter.executeQuery(sql, queryParams);
        const rowTotal = result.rows?.[0]?.["total_count"];
        const nonce = createResponseFenceNonce();
        const tables = (result.rows ?? []).map(({ total_count: _tc, ...rest }: Record<string, unknown>) => ({
          ...rest,
          ...(typeof rest["schemaname"] === "string" ? { schemaname: fenceMetadataIdentifier(rest["schemaname"], nonce) } : {}),
          ...(typeof rest["table_name"] === "string" ? { table_name: fenceMetadataIdentifier(rest["table_name"], nonce) } : {}),
          seq_scan: toNum(rest["seq_scan"]),
          seq_tup_read: toNum(rest["seq_tup_read"]),
          idx_scan: toNum(rest["idx_scan"]),
          idx_tup_fetch: toNum(rest["idx_tup_fetch"]),
          seq_scan_pct: toNum(rest["seq_scan_pct"]),
        }));

        const response: Record<string, unknown> = {
          success: true as const,
          tables,
          count: tables.length,
          minScans,
          hint: "High seq_scan_pct indicates tables that could benefit from indexes.",
        };

        if (tables.length === limit) {
          const totalCount = await resolveTotalCount(
            adapter,
            rowTotal,
            `SELECT COUNT(*) as total FROM pg_stat_user_tables WHERE ${whereClause}`,
            queryParams,
          );
          response["totalCount"] = totalCount;
          response["truncated"] = (totalCount ?? 0) > limit;
        }
        return response;
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_seq_scan_tables",
        });
      }
    },
  };
}

interface IndexCandidate {
  table: string;
  column: string;
  indexDDL: string;
}

interface HypoPgRecommendation {
  table: string;
  column: string;
  suggestedIndex: string;
  baselineCost: number;
  improvedCost: number;
  improvement: string;
}

function logHypoPgDebug(label: string, error: unknown): void {
  logger.debug(label, {
    error: sanitizeLogText(
      error instanceof Error ? error.message : String(error),
    ),
  });
}

async function checkHypoPG(adapter: PostgresAdapter): Promise<boolean> {
  try {
    const result = await adapter.executeQuery(
      "SELECT 1 FROM pg_extension WHERE extname = 'hypopg'",
    );
    return (result.rows?.length ?? 0) > 0;
  } catch (error: unknown) {
    logHypoPgDebug("HypoPG extension check failed; assuming unavailable", error);
    return false;
  }
}

function extractPlanRoot(
  row: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (row === undefined) return undefined;
  const queryPlan = row["QUERY PLAN"];
  if (!Array.isArray(queryPlan) || queryPlan.length === 0) return undefined;
  const first: unknown = queryPlan[0];
  if (!isRecord(first)) return undefined;
  const plan = first["Plan"];
  return isRecord(plan) ? plan : undefined;
}

function extractCost(plan: Record<string, unknown> | undefined): number | null {
  if (plan === undefined) return null;
  const totalCost = plan["Total Cost"];
  return typeof totalCost === "number" ? totalCost : null;
}

function extractSeqScanCandidates(
  node: Record<string, unknown> | undefined,
  depth = 0,
): IndexCandidate[] {
  if (node === undefined || depth > 20) return [];
  const candidates: IndexCandidate[] = [];
  const nodeType = asOptionalString(node["Node Type"]);
  const relationName = asOptionalString(node["Relation Name"]);
  const schemaName = asOptionalString(node["Schema"]);
  const filter = asOptionalString(node["Filter"]);

  if (
    nodeType === "Seq Scan" &&
    relationName !== undefined &&
    filter !== undefined
  ) {
    const colMatch = /\((?:"([^"]+)"|(\w+))\s*[=<>!]/.exec(filter);
    const colName = colMatch?.[1] ?? colMatch?.[2];
    if (colName !== undefined) {
      const targetTable =
        schemaName !== undefined && schemaName !== "public"
          ? `${quoteCatalogIdentifier(schemaName)}.${quoteCatalogIdentifier(relationName)}`
          : quoteCatalogIdentifier(relationName);
      candidates.push({
        table: relationName,
        column: colName,
        indexDDL: `CREATE INDEX ON ${targetTable} (${quoteCatalogIdentifier(colName)})`,
      });
    }
  }

  const plans = asRecordArray(node["Plans"]);
  for (const child of plans) {
    candidates.push(...extractSeqScanCandidates(child, depth + 1));
  }
  return candidates;
}

async function runReadOnlyExplain(
  adapter: PostgresAdapter,
  explainSql: string,
  queryParams: readonly unknown[],
): Promise<Awaited<ReturnType<PostgresAdapter["executeQuery"]>>> {
  return typeof adapter.executeReadOnlyPoolQuery === "function"
    ? adapter.executeReadOnlyPoolQuery(explainSql, [...queryParams])
    : adapter.executeQuery(explainSql, [...queryParams]);
}

// [INVARIANT]: HypoPG indexes are session-scoped; callers must call `hypopg_reset()` and ROLLBACK (or destroy the client) before pool release.
async function cleanupHypoPgClient<
  TClient extends { query: (sql: string) => Promise<unknown> },
>(
  client: TClient,
  pool: { releaseConnection: (client: TClient, destroy?: boolean) => void },
  destroyClient: boolean,
): Promise<void> {
  let shouldDestroy = destroyClient;
  await client.query("SELECT hypopg_reset()").catch(() => {
    shouldDestroy = true;
  });
  await client.query("ROLLBACK").catch(() => {
    shouldDestroy = true;
  });
  pool.releaseConnection(client, shouldDestroy);
}

function buildRecommendation(
  candidate: IndexCandidate,
  baselineCost: number,
  improvedCost: number | null,
  nonce: string,
): HypoPgRecommendation | null {
  if (improvedCost === null || improvedCost >= baselineCost) return null;
  const improvementPct = ((baselineCost - improvedCost) / baselineCost) * 100;
  return {
    table: fenceMetadataIdentifier(candidate.table, nonce),
    column: fenceMetadataIdentifier(candidate.column, nonce),
    suggestedIndex: fenceMetadataSqlExpr(candidate.indexDDL, nonce),
    baselineCost,
    improvedCost,
    improvement: `${improvementPct.toFixed(1)}% cost reduction`,
  };
}

async function testHypoPgCandidateOnClient(
  client: { query: (sql: string, params?: unknown[]) => Promise<{ rows?: unknown[] }> },
  candidate: IndexCandidate,
  sqlStr: string,
  queryParams: readonly unknown[],
  baselineCost: number,
  nonce: string,
): Promise<HypoPgRecommendation | null> {
  await client.query("SELECT hypopg_reset()");
  await client.query("SELECT hypopg_create_index($1)", [candidate.indexDDL]);
  const res = await client.query(`EXPLAIN (FORMAT JSON) ${sqlStr}`, [...queryParams]);
  return buildRecommendation(candidate, baselineCost, extractCost(extractPlanRoot(asRecordArray(res.rows)?.[0])), nonce);
}

async function testHypoPgCandidate(
  adapter: PostgresAdapter,
  candidate: IndexCandidate,
  sqlStr: string,
  queryParams: readonly unknown[],
  baselineCost: number,
  nonce: string,
): Promise<HypoPgRecommendation | null> {
  try {
    await adapter.executeQuery("SELECT hypopg_create_index($1)", [candidate.indexDDL]);
    // Best-effort sequential fallback when pool === null (no dedicated connection).
    const res = await adapter.executeQuery(`EXPLAIN (FORMAT JSON) ${sqlStr}`, [...queryParams]);
    const improvedCost = extractCost(extractPlanRoot(res.rows?.[0]));
    await adapter.executeQuery("SELECT hypopg_reset()");
    return buildRecommendation(candidate, baselineCost, improvedCost, nonce);
  } catch (error: unknown) {
    logHypoPgDebug("HypoPG candidate evaluation failed", error);
    await adapter.executeQuery("SELECT hypopg_reset()").catch(() => undefined);
    return null;
  }
}

async function evaluateHypoPgCandidates(
  adapter: PostgresAdapter,
  candidates: readonly IndexCandidate[],
  sqlStr: string,
  queryParams: readonly unknown[],
  baselineCost: number,
  nonce: string,
): Promise<(HypoPgRecommendation | null)[]> {
  const pool =
    typeof adapter.getPool === "function" ? adapter.getPool() : null;
  if (pool === null) {
    try {
      await adapter.executeQuery("SELECT hypopg_reset()");
      return await runSequential(candidates, (c) =>
        testHypoPgCandidate(adapter, c, sqlStr, queryParams, baselineCost, nonce),
      );
    } finally {
      await adapter.executeQuery("SELECT hypopg_reset()").catch(() => undefined);
    }
  }
  const client = await pool.getConnection();
  let destroyClient = false;
  try {
    await client.query("BEGIN TRANSACTION READ ONLY");
    return await runSequential(candidates, async (c) => {
      if (destroyClient) return null;
      try {
        await client.query("SAVEPOINT sp_hypopg");
        const rec = await testHypoPgCandidateOnClient(client, c, sqlStr, queryParams, baselineCost, nonce);
        await client.query("RELEASE SAVEPOINT sp_hypopg");
        return rec;
      } catch (err: unknown) {
        await client.query("ROLLBACK TO SAVEPOINT sp_hypopg").catch(() => { destroyClient = true; });
        logHypoPgDebug("HypoPG dedicated-client candidate evaluation failed", err);
        return null;
      }
    });
  } catch (err: unknown) {
    destroyClient = true;
    logHypoPgDebug("HypoPG dedicated-client setup failed", err);
    return [];
  } finally {
    await cleanupHypoPgClient(client, pool, destroyClient);
  }
}

async function analyzeQueryIndexRecommendations(
  adapter: PostgresAdapter,
  sqlStr: string,
  queryParams: readonly unknown[],
): Promise<Record<string, unknown>> {
  // Intentionally uses classifySqlForWrite (not classifySqlForRead) so EXPLAIN can analyze DML plans
  // without executing them, while rejecting stacked queries (`; DROP ...`) and `COPY ... PROGRAM`.
  // Execution still runs inside `runReadOnlyExplain` (`executeReadOnlyPoolQuery`).
  classifySqlForWrite(sqlStr);
  const [hypopgAvailable, baselineResult] = await Promise.all([
    checkHypoPG(adapter),
    runReadOnlyExplain(adapter, `EXPLAIN (FORMAT JSON) ${sqlStr}`, queryParams),
  ]);
  const baselinePlan = extractPlanRoot(baselineResult.rows?.[0]);
  const baselineCost = extractCost(baselinePlan);
  const candidates = extractSeqScanCandidates(baselinePlan);

  if (candidates.length === 0 || baselineCost === null) {
    return {
      success: true as const,
      queryAnalysis: true,
      hypopgAvailable,
      baselineCost,
      recommendations: [],
      hint: "Query appears well-indexed. No sequential scans with filterable columns detected.",
    };
  }

  const nonce = createResponseFenceNonce();
  if (!hypopgAvailable) {
    return {
      success: true as const,
      queryAnalysis: true,
      hypopgAvailable: false,
      baselineCost,
      recommendations: candidates.map((c) => ({
        table: fenceMetadataIdentifier(c.table, nonce),
        column: fenceMetadataIdentifier(c.column, nonce),
        suggestedIndex: fenceMetadataSqlExpr(c.indexDDL, nonce),
        recommendation: "Sequential scan detected - consider adding this index",
      })),
      hint: "Install HypoPG extension for precise cost improvement analysis. Basic recommendations provided based on EXPLAIN output.",
    };
  }
  const results = await evaluateHypoPgCandidates(adapter, candidates, sqlStr, queryParams, baselineCost, nonce);

  const recommendations = results
    .filter((r): r is HypoPgRecommendation => r !== null)
    .sort((a, b) => parseFloat(b.improvement) - parseFloat(a.improvement));

  return {
    success: true as const,
    queryAnalysis: true,
    hypopgAvailable: true,
    baselineCost,
    recommendations,
    hint:
      recommendations.length > 0
        ? `Found ${String(recommendations.length)} index(es) that would improve query performance. Review and create indexes as needed.`
        : "No indexes found that would significantly improve this query.",
  };
}

async function handleIndexRecommendations(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = IndexRecommendationsInputSchema.parse(params);
    const schemaName =
      typeof parsed.schema === "string" ? parsed.schema : "public";
    const queryParams = Array.isArray(parsed.params) ? parsed.params : [];

    if (typeof parsed.sql === "string" && parsed.sql.trim() !== "") {
      return await analyzeQueryIndexRecommendations(
        adapter,
        parsed.sql,
        queryParams,
      );
    }

    const statsParams: string[] = [schemaName];
    const schemaClause = `AND schemaname = $${String(statsParams.length)}`;
    let tableClause = "";
    if (typeof parsed.table === "string") {
      statsParams.push(parsed.table);
      tableClause = `AND relname = $${String(statsParams.length)}`;
    }

    await validatePerformanceTableExists(
      adapter,
      typeof parsed.table === "string" ? parsed.table : undefined,
      schemaName,
    );

    const sql = `WITH top_tables AS (
                        SELECT schemaname, relname as table_name,
                               seq_scan, idx_scan,
                               n_live_tup as row_count,
                               relid
                        FROM pg_stat_user_tables
                        WHERE seq_scan > 50 ${schemaClause} ${tableClause}
                        ORDER BY seq_scan DESC
                        LIMIT 20
                      )
                      SELECT schemaname, table_name, seq_scan, idx_scan, row_count,
                             pg_size_pretty(pg_table_size(relid)) as size,
                             CASE
                                 WHEN idx_scan = 0 AND seq_scan > 100 THEN 'HIGH - No index usage, many seq scans'
                                 WHEN idx_scan > 0 AND seq_scan > idx_scan * 10 THEN 'MEDIUM - Seq scans dominate'
                                 ELSE 'LOW - Good index usage'
                             END as recommendation
                      FROM top_tables`;

    const result = await adapter.executeQuery(sql, statsParams);
    const nonce = createResponseFenceNonce();
    const recommendations = (result.rows ?? []).map((row: Record<string, unknown>) => ({
      ...row,
      ...(typeof row["schemaname"] === "string" ? { schemaname: fenceMetadataIdentifier(row["schemaname"], nonce) } : {}),
      ...(typeof row["table_name"] === "string" ? { table_name: fenceMetadataIdentifier(row["table_name"], nonce) } : {}),
      seq_scan: toNum(row["seq_scan"]),
      idx_scan: toNum(row["idx_scan"]),
      row_count: toNum(row["row_count"]),
    }));
    return {
      success: true as const,
      queryAnalysis: false,
      recommendations,
      hint: "Based on table statistics. Provide a SQL query for query-specific recommendations.",
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_index_recommendations",
    });
  }
}

export function createIndexRecommendationsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_index_recommendations",
    description:
      "Suggest missing indexes based on table statistics or query analysis. When sql is provided and HypoPG is installed, creates hypothetical indexes to measure potential performance improvement.",
    group: "performance",
    inputSchema: IndexRecommendationsInputSchemaBase,
    outputSchema: IndexRecommendationsOutputSchema,
    annotations: readOnly("Index Recommendations"),
    icons: getToolIcons("performance", readOnly("Index Recommendations")),
    handler: (params: unknown, _context: RequestContext) =>
      handleIndexRecommendations(adapter, params),
  };
}
