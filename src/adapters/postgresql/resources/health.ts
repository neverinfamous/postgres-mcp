/**
 * Health Resource
 *
 * Comprehensive database health status.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";
import { HIGH_PRIORITY } from "../../../utils/resource-annotations.js";

interface HealthCheck {
  status: "healthy" | "warning" | "critical";
  message: string;
  details?: Record<string, unknown>;
}

function buildConnectionCheck(
  connRow: Record<string, unknown> | undefined,
): HealthCheck {
  const activeConns = Number(connRow?.["active_connections"] ?? 0);
  const maxConns = Number(connRow?.["max_connections"] ?? 100);
  const connPct = (activeConns / maxConns) * 100;
  return {
    status: connPct > 80 ? "critical" : connPct > 60 ? "warning" : "healthy",
    message: `${activeConns.toString()}/${maxConns.toString()} connections (${connPct.toFixed(1)}%)`,
    details: { active: activeConns, max: maxConns, percentage: connPct },
  };
}

function buildCacheCheck(
  cacheRow: Record<string, unknown> | undefined,
): HealthCheck {
  const cacheRatio = Number(cacheRow?.["cache_hit_ratio"] ?? 100);
  const totalBlocks =
    Number(cacheRow?.["heap_read"] ?? 0) + Number(cacheRow?.["heap_hit"] ?? 0);
  const isColdCache = totalBlocks < 1000;
  const cacheStatus = isColdCache
    ? "healthy"
    : cacheRatio < 90
      ? "critical"
      : cacheRatio < 95
        ? "warning"
        : "healthy";

  const details: Record<string, unknown> = {
    cacheHitRatio: cacheRatio,
    totalBlocks,
  };
  if (isColdCache) {
    details["context"] =
      "Cold cache - insufficient I/O activity for meaningful ratio. Normal for new/test databases.";
  }

  return {
    status: cacheStatus,
    message: isColdCache
      ? `${cacheRatio.toString()}% cache hit ratio (cold cache - limited data)`
      : `${cacheRatio.toString()}% cache hit ratio`,
    details,
  };
}

async function buildVacuumCheck(
  adapter: PostgresAdapter,
  vacuumRow: Record<string, unknown> | undefined,
): Promise<HealthCheck> {
  const deadPct = Number(vacuumRow?.["dead_pct"] ?? 0);
  let tablesNeedingAttention = 0;
  try {
    const perTableResult = await adapter.executeQuery(`
            SELECT COUNT(*) as count
            FROM pg_stat_user_tables
            WHERE n_live_tup > 0 
              AND (100.0 * n_dead_tup / n_live_tup) > 20
        `);
    tablesNeedingAttention = Number(perTableResult.rows?.[0]?.["count"] ?? 0);
  } catch {
    // Query failed, continue with aggregate check only
  }

  const vacuumStatus =
    deadPct > 20 || tablesNeedingAttention > 0
      ? deadPct > 20
        ? "critical"
        : "warning"
      : deadPct > 10
        ? "warning"
        : "healthy";

  return {
    status: vacuumStatus,
    message:
      tablesNeedingAttention > 0
        ? `${deadPct.toString()}% dead tuples overall, ${tablesNeedingAttention.toString()} tables need attention`
        : `${deadPct.toString()}% dead tuples`,
    details: {
      deadTuples: Number(vacuumRow?.["total_dead"] ?? 0),
      liveTuples: Number(vacuumRow?.["total_live"] ?? 0),
      tablesNeedingAttention,
    },
  };
}

function buildWraparoundCheck(
  wraparoundRow: Record<string, unknown> | undefined,
): HealthCheck {
  const wraparoundPct = Number(wraparoundRow?.["percent_toward_wraparound"] ?? 0);
  return {
    status:
      wraparoundPct > 75
        ? "critical"
        : wraparoundPct > 50
          ? "warning"
          : "healthy",
    message: `${wraparoundPct.toString()}% toward transaction ID wraparound`,
    details: {
      xidAge: Number(wraparoundRow?.["xid_age"] ?? 0),
      percentage: wraparoundPct,
    },
  };
}

function buildLongQueryCheck(
  longQueryRow: Record<string, unknown> | undefined,
): HealthCheck {
  const longQueries = Number(longQueryRow?.["count"] ?? 0);
  return {
    status:
      longQueries > 5 ? "critical" : longQueries > 0 ? "warning" : "healthy",
    message: `${longQueries.toString()} queries running > 5 minutes`,
    details: { count: longQueries },
  };
}

async function runHealthQueries(adapter: PostgresAdapter): Promise<{
  connRow: Record<string, unknown> | undefined;
  cacheRow: Record<string, unknown> | undefined;
  vacuumRow: Record<string, unknown> | undefined;
  wraparoundRow: Record<string, unknown> | undefined;
  longQueryRow: Record<string, unknown> | undefined;
}> {
  const [
    connResult,
    cacheResult,
    vacuumResult,
    wraparoundResult,
    longQueryResult,
  ] = await Promise.all([
    adapter.executeQuery(`
      SELECT count(*) as active_connections,
             (SELECT setting::int FROM pg_settings WHERE name = 'max_connections') as max_connections
      FROM pg_stat_activity WHERE state IS NOT NULL
    `),
    adapter.executeQuery(`
      SELECT sum(heap_blks_read) as heap_read, sum(heap_blks_hit) as heap_hit,
             CASE WHEN sum(heap_blks_read) + sum(heap_blks_hit) > 0
               THEN round(100.0 * sum(heap_blks_hit) / (sum(heap_blks_hit) + sum(heap_blks_read)), 2)
               ELSE 100 END as cache_hit_ratio
      FROM pg_statio_user_tables
    `),
    adapter.executeQuery(`
      SELECT SUM(n_dead_tup) as total_dead, SUM(n_live_tup) as total_live,
             CASE WHEN SUM(n_live_tup) > 0
               THEN round(100.0 * SUM(n_dead_tup) / SUM(n_live_tup), 2)
               ELSE 0 END as dead_pct
      FROM pg_stat_user_tables
    `),
    adapter.executeQuery(`
      SELECT age(datfrozenxid) as xid_age,
             round(100.0 * age(datfrozenxid) / 2147483648, 2) as percent_toward_wraparound
      FROM pg_database WHERE datname = current_database()
    `),
    adapter.executeQuery(`
      SELECT COUNT(*) as count FROM pg_stat_activity
      WHERE state = 'active' AND query NOT LIKE '%pg_stat_activity%'
        AND now() - query_start > interval '5 minutes'
    `),
  ]);
  return {
    connRow: connResult.rows?.[0],
    cacheRow: cacheResult.rows?.[0],
    vacuumRow: vacuumResult.rows?.[0],
    wraparoundRow: wraparoundResult.rows?.[0],
    longQueryRow: longQueryResult.rows?.[0],
  };
}

export function createHealthResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://health",
    name: "Database Health",
    description:
      "Comprehensive database health status across multiple dimensions",
    mimeType: "application/json",
    annotations: HIGH_PRIORITY,
    ttlMs: 10_000,
    cacheScope: "private",
    handler: async (_uri: string, _context: RequestContext) => {
      const q = await runHealthQueries(adapter);
      const checks: Record<string, HealthCheck> = {
        connections: buildConnectionCheck(q.connRow),
        cache: buildCacheCheck(q.cacheRow),
        vacuum: await buildVacuumCheck(adapter, q.vacuumRow),
        wraparound: buildWraparoundCheck(q.wraparoundRow),
        longQueries: buildLongQueryCheck(q.longQueryRow),
      };

      const statuses = Object.values(checks).map((c) => c.status);
      const overallStatus = statuses.includes("critical")
        ? "critical"
        : statuses.includes("warning")
          ? "warning"
          : "healthy";

      return {
        overallStatus,
        checks,
        timestamp: new Date().toISOString(),
        nextSteps:
          overallStatus !== "healthy"
            ? "Review warnings and use appropriate tools to address issues"
            : "No immediate action required",
      };
    },
  };
}
