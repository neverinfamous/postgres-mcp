/**
 * PostgreSQL Performance Tools - HypoPG & EXPLAIN Plan Helpers
 *
 * [BOUNDARY]: Leaf helper module for `performance/analysis.ts` encapsulating
 * EXPLAIN plan extraction, read-only query execution, and session-scoped HypoPG evaluation.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import { runSequential } from "../../../../utils/async-helpers.js";
import { logger } from "../../../../utils/logger.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import {
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
} from "../../metadata-fencing.js";
import {
  asOptionalString,
  asRecordArray,
  isRecord,
} from "../../../../utils/type-guards.js";
import { quoteCatalogIdentifier } from "../../../../utils/identifiers.js";

export interface IndexCandidate {
  table: string;
  column: string;
  indexDDL: string;
}

export interface HypoPgRecommendation {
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

export async function checkHypoPG(adapter: PostgresAdapter): Promise<boolean> {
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

export function extractPlanRoot(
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

export function extractCost(
  plan: Record<string, unknown> | undefined,
): number | null {
  if (plan === undefined) return null;
  const totalCost = plan["Total Cost"];
  return typeof totalCost === "number" ? totalCost : null;
}

export function extractSeqScanCandidates(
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
    const colMatch = /\((?:"((?:[^"]|"")+)"|(\w+))\s*[=<>!]/.exec(filter);
    const colName = colMatch?.[1]?.replace(/""/g, '"') ?? colMatch?.[2];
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

export async function runReadOnlyExplain(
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

export async function evaluateHypoPgCandidates(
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
