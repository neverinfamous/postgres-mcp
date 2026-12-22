/**
 * Statistics Resource
 *
 * Table statistics, cache hit ratios, and stale statistics detection.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";
import { MEDIUM_PRIORITY } from "../../../utils/resource-annotations.js";
import { toStr } from "../../../utils/query-helpers.js";
import {
  InvalidIdentifierError,
  quoteCatalogIdentifier,
} from "../../../utils/identifiers.js";
import { createResponseFenceNonce } from "../../../utils/log-sanitizer.js";
import {
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
} from "../metadata-fencing.js";

function tryQuoteTableTarget(schema: string, tableName: string): string | null {
  try {
    return `${quoteCatalogIdentifier(schema)}.${quoteCatalogIdentifier(tableName)}`;
  } catch (err: unknown) {
    if (err instanceof InvalidIdentifierError) return null;
    throw err;
  }
}

interface StatsRecommendation {
  priority: "HIGH" | "MEDIUM" | "INFO";
  table?: string;
  percentStale?: number;
  action?: string;
  reason?: string;
  message?: string;
  statsStale?: boolean;
}

interface TableStatsRow {
  schemaname: string;
  table_name: string;
  seq_scan: number;
  idx_scan: number;
  inserts: number;
  updates: number;
  deletes: number;
  live_tuples: number;
  dead_tuples: number;
  n_mod_since_analyze: number;
  percent_modified_since_analyze: number;
  statsStale: boolean;
}

function toNum(value: unknown): number {
  if (typeof value === "number") return value;
  if (typeof value === "string") return Number(value) || 0;
  return 0;
}

function mapTableStatsRow(row: Record<string, unknown>): TableStatsRow {
  return {
    schemaname: toStr(row["schemaname"]),
    table_name: toStr(row["table_name"]),
    seq_scan: toNum(row["seq_scan"]),
    idx_scan: toNum(row["idx_scan"]),
    inserts: toNum(row["inserts"]),
    updates: toNum(row["updates"]),
    deletes: toNum(row["deletes"]),
    live_tuples: toNum(row["live_tuples"]),
    dead_tuples: toNum(row["dead_tuples"]),
    n_mod_since_analyze: toNum(row["n_mod_since_analyze"]),
    percent_modified_since_analyze: toNum(
      row["percent_modified_since_analyze"],
    ),
    statsStale: row["stats_stale"] === true,
  };
}

function buildStatsRecommendations(
  tables: readonly TableStatsRow[],
  truncated: boolean,
): StatsRecommendation[] {
  const recommendations: StatsRecommendation[] = [];

  for (const table of tables) {
    const pctStale = table.percent_modified_since_analyze;
    if (table.live_tuples <= 100) continue;

    if (pctStale > 20) {
      const quoted = tryQuoteTableTarget(table.schemaname, table.table_name);
      recommendations.push({
        priority: "HIGH",
        table: `${table.schemaname}.${table.table_name}`,
        percentStale: pctStale,
        statsStale: true,
        ...(quoted !== null ? { action: `ANALYZE ${quoted};` } : {}),
        reason: "Stale statistics may lead to poor query plans",
      });
    } else if (pctStale > 10) {
      const quoted = tryQuoteTableTarget(table.schemaname, table.table_name);
      recommendations.push({
        priority: "MEDIUM",
        table: `${table.schemaname}.${table.table_name}`,
        percentStale: pctStale,
        statsStale: true,
        ...(quoted !== null ? { action: `ANALYZE ${quoted};` } : {}),
        reason: "Statistics could be fresher for optimal query planning",
      });
    }
  }

  if (truncated) {
    recommendations.push({
      priority: "INFO",
      message:
        "Table statistics analysis stopped at 50 tables (additional tables were not inspected)",
    });
  } else if (recommendations.length === 0) {
    recommendations.push({
      priority: "INFO",
      message: "Table statistics are up to date",
    });
  }

  return recommendations;
}

export function createStatsResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://stats",
    name: "Database Statistics",
    description:
      "Table statistics, cache hit ratios, and stale statistics detection",
    mimeType: "application/json",
    annotations: MEDIUM_PRIORITY,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (_uri: string, _context: RequestContext) => {
      const [tableStats, cacheStats] = await Promise.all([
        adapter.executeQuery(`
                SELECT schemaname, relname as table_name,
                       seq_scan, idx_scan, n_tup_ins as inserts,
                       n_tup_upd as updates, n_tup_del as deletes,
                       n_live_tup as live_tuples, n_dead_tup as dead_tuples,
                       n_mod_since_analyze,
                       CASE
                           WHEN n_live_tup > 0
                           THEN round(100.0 * n_mod_since_analyze / n_live_tup, 2)
                           ELSE 0
                       END as percent_modified_since_analyze,
                       CASE
                           WHEN n_live_tup > 100 AND (100.0 * n_mod_since_analyze / n_live_tup) > 10
                           THEN true
                           ELSE false
                       END as stats_stale
                FROM pg_stat_user_tables
                ORDER BY n_live_tup DESC, schemaname, relname
                LIMIT 51
            `),
        adapter.executeQuery(`
                SELECT 
                    sum(heap_blks_read) as heap_read,
                    sum(heap_blks_hit) as heap_hit,
                    CASE WHEN sum(heap_blks_read) + sum(heap_blks_hit) > 0 
                        THEN round(100.0 * sum(heap_blks_hit) / (sum(heap_blks_hit) + sum(heap_blks_read)), 2)
                        ELSE 100 
                    END as cache_hit_ratio
                FROM pg_statio_user_tables
            `),
      ]);

      const allRows = tableStats.rows ?? [];
      const truncated = allRows.length > 50;
      const tables = allRows.slice(0, 50).map(mapTableStatsRow);
      const recommendations = buildStatsRecommendations(tables, truncated);
      // [INVARIANT]: Fence identifiers and ANALYZE actions only at egress after buildStatsRecommendations quotes raw catalog names.
      const nonce = createResponseFenceNonce();
      const fencedTables = tables.map((t) => ({
        ...t,
        schemaname: fenceMetadataIdentifier(t.schemaname, nonce),
        table_name: fenceMetadataIdentifier(t.table_name, nonce),
      }));
      const fencedRecs = recommendations.map((r) => ({
        ...r,
        ...(r.table !== undefined
          ? { table: fenceMetadataIdentifier(r.table, nonce) }
          : {}),
        ...(r.action !== undefined
          ? { action: fenceMetadataSqlExpr(r.action, nonce) }
          : {}),
      }));

      return {
        tableStats: fencedTables,
        ...(truncated ? { truncated: true } : {}),
        cacheHitRatio: cacheStats.rows?.[0],
        recommendations: fencedRecs,
      };
    },
  };
}
