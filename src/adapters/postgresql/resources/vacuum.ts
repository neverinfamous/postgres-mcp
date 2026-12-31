/**
 * Vacuum Resource
 *
 * Vacuum statistics, dead tuples, and transaction ID wraparound warnings.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type {
  ResourceDefinition,
  RequestContext,
} from "../../../types/index.js";
import { MEDIUM_PRIORITY } from "../../../utils/resource-annotations.js";
import {
  DEFAULT_VACUUM_THRESHOLDS,
  generateVacuumSuggestions,
  tryQuoteCatalogTarget,
} from "../../../utils/resource-suggestions.js";
import {
  asNullableIsoString,
  asNumber,
  asString,
} from "../../../utils/type-guards.js";
import { createResponseFenceNonce } from "../../../utils/log-sanitizer.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
  fenceMetadataQualifiedIdentifier,
  fenceMetadataSqlExpr,
} from "../metadata-fencing.js";
interface VacuumWarning {
  severity: "CRITICAL" | "HIGH" | "MEDIUM" | "INFO";
  message: string;
  table?: string;
  recommendation?: string;
}

interface VacuumRow {
  schemaname: string;
  relname: string;
  last_vacuum: string | null;
  last_autovacuum: string | null;
  last_analyze: string | null;
  last_autoanalyze: string | null;
  vacuum_count: number;
  autovacuum_count: number;
  analyze_count: number;
  autoanalyze_count: number;
  n_dead_tup: number;
  n_live_tup: number;
  dead_tuple_percent: number;
}

interface WraparoundInfo {
  datname: string;
  xid_age: number;
  xids_until_wraparound: number;
  percent_toward_wraparound: number;
}

const WRAPAROUND_EXPLANATION = {
  limit:
    "PostgreSQL uses 32-bit transaction IDs with a 2 billion XID horizon. Approaching this limit requires aggressive vacuuming.",
  critical75:
    ">75%: CRITICAL - Database will shut down to prevent corruption if wraparound occurs. Run VACUUM FREEZE immediately.",
  warning50:
    ">50%: HIGH - Schedule VACUUM FREEZE during maintenance window. Still safe but needs attention.",
  healthy: "<50%: Normal operation. Autovacuum should handle routine cleanup.",
};

function mapVacuumRow(row: Record<string, unknown>): VacuumRow {
  return {
    schemaname: asString(row["schemaname"]),
    relname: asString(row["relname"]),
    last_vacuum: asNullableIsoString(row["last_vacuum"]),
    last_autovacuum: asNullableIsoString(row["last_autovacuum"]),
    last_analyze: asNullableIsoString(row["last_analyze"]),
    last_autoanalyze: asNullableIsoString(row["last_autoanalyze"]),
    vacuum_count: asNumber(row["vacuum_count"]),
    autovacuum_count: asNumber(row["autovacuum_count"]),
    analyze_count: asNumber(row["analyze_count"]),
    autoanalyze_count: asNumber(row["autoanalyze_count"]),
    n_dead_tup: asNumber(row["n_dead_tup"]),
    n_live_tup: asNumber(row["n_live_tup"]),
    dead_tuple_percent: asNumber(row["dead_tuple_percent"]),
  };
}

function mapWraparoundRow(row: Record<string, unknown>): WraparoundInfo {
  return {
    datname: asString(row["datname"]),
    xid_age: asNumber(row["xid_age"]),
    xids_until_wraparound: asNumber(row["xids_until_wraparound"]),
    percent_toward_wraparound: asNumber(row["percent_toward_wraparound"]),
  };
}

function buildVacuumWarnings(
  vacuumStats: readonly VacuumRow[],
  pctWraparound: number,
  truncated: boolean,
): VacuumWarning[] {
  const warnings: VacuumWarning[] = [];

  if (pctWraparound > DEFAULT_VACUUM_THRESHOLDS.wraparoundCriticalPct) {
    warnings.push({
      severity: "CRITICAL",
      message: `Transaction ID wraparound at ${pctWraparound.toString()}%`,
      recommendation:
        "Run VACUUM FREEZE immediately to prevent database shutdown",
    });
  } else if (pctWraparound > DEFAULT_VACUUM_THRESHOLDS.wraparoundWarningPct) {
    warnings.push({
      severity: "HIGH",
      message: `Transaction ID wraparound at ${pctWraparound.toString()}%`,
      recommendation: "Schedule VACUUM FREEZE during maintenance window",
    });
  }

  for (const table of vacuumStats) {
    if (table.n_live_tup === 0 && table.n_dead_tup === 0) continue;
    const deadRatio =
      table.n_live_tup > 0
        ? table.n_dead_tup / table.n_live_tup
        : table.n_dead_tup > 0
          ? 1
          : 0;
    const deadPct = table.dead_tuple_percent;
    if (deadRatio >= DEFAULT_VACUUM_THRESHOLDS.deadTupleRatioWarning) {
      const quoted = tryQuoteCatalogTarget(table.schemaname, table.relname);
      warnings.push({
        severity: "MEDIUM",
        table: `${table.schemaname}.${table.relname}`,
        message: `${deadPct.toString()}% dead tuples`,
        recommendation:
          quoted !== null
            ? `Run VACUUM ANALYZE ${quoted};`
            : "Review table vacuum status manually (identifier could not be safely quoted)",
      });
    }
  }

  if (truncated) {
    warnings.push({
      severity: "INFO",
      message: `Vacuum analysis stopped at ${String(vacuumStats.length)} tables by dead tuples (additional tables were not inspected)`,
    });
  } else if (warnings.length === 0) {
    warnings.push({
      severity: "INFO",
      message: "Vacuum status looks healthy",
    });
  }

  return warnings;
}

// [INVARIANT]: Fence identifiers, recommendations, and suggestions only at egress after raw quoting and suggestion generation finish.
function fenceVacuumOutput(
  vacuumStats: readonly VacuumRow[],
  wraparoundInfo: WraparoundInfo,
  warnings: readonly VacuumWarning[],
  suggestions: ReturnType<typeof generateVacuumSuggestions>,
): {
  vacuumStatistics: VacuumRow[];
  wraparoundInfo: WraparoundInfo;
  warnings: VacuumWarning[];
  suggestions: ReturnType<typeof generateVacuumSuggestions>;
} {
  const nonce = createResponseFenceNonce();
  return {
    vacuumStatistics: vacuumStats.map((row) => ({
      ...row,
      schemaname: fenceMetadataIdentifier(row.schemaname, nonce),
      relname: fenceMetadataIdentifier(row.relname, nonce),
    })),
    wraparoundInfo: {
      ...wraparoundInfo,
      datname:
        wraparoundInfo.datname === ""
          ? ""
          : fenceMetadataIdentifier(wraparoundInfo.datname, nonce),
    },
    warnings: warnings.map((w) => ({
      ...w,
      ...(w.table !== undefined
        ? { table: fenceMetadataQualifiedIdentifier(w.table, nonce) }
        : {}),
      ...(w.recommendation !== undefined
        ? {
            recommendation: w.recommendation.startsWith("Run VACUUM ANALYZE ")
              ? fenceMetadataSqlExpr(w.recommendation, nonce)
              : fenceMetadataComment(w.recommendation, nonce),
          }
        : {}),
    })),
    suggestions: suggestions.map((s) => ({
      ...s,
      message: fenceMetadataComment(s.message, nonce),
      ...(s.action !== undefined
        ? { action: fenceMetadataSqlExpr(s.action, nonce) }
        : {}),
    })),
  };
}

const VACUUM_STATS_QUERY = `
                SELECT
                    schemaname, relname, last_vacuum, last_autovacuum,
                    last_analyze, last_autoanalyze, vacuum_count,
                    autovacuum_count, analyze_count, autoanalyze_count,
                    n_dead_tup, n_live_tup,
                    CASE
                        WHEN n_live_tup > 0
                        THEN round(100.0 * n_dead_tup / n_live_tup, 2)
                        WHEN n_dead_tup > 0 THEN 100
                        ELSE 0
                    END as dead_tuple_percent
                FROM pg_stat_user_tables
                WHERE schemaname NOT IN ('pg_catalog', 'information_schema')
                ORDER BY n_dead_tup DESC, schemaname, relname
                LIMIT 21
            `;

const WRAPAROUND_QUERY = `
                SELECT
                    datname,
                    age(datfrozenxid) as xid_age,
                    2147483648 - age(datfrozenxid) as xids_until_wraparound,
                    round(100.0 * age(datfrozenxid) / 2147483648, 2) as percent_toward_wraparound
                FROM pg_database
                WHERE datname = current_database()
            `;

export function createVacuumResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://vacuum",
    name: "Vacuum Status",
    description:
      "Vacuum statistics, dead tuples, and transaction ID wraparound warnings",
    mimeType: "application/json",
    annotations: MEDIUM_PRIORITY,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (_uri: string, _context: RequestContext) => {
      const [vacuumResult, wraparoundResult] = await Promise.all([
        adapter.executeQuery(VACUUM_STATS_QUERY),
        adapter.executeQuery(WRAPAROUND_QUERY),
      ]);
      const rawVacuumRows = vacuumResult.rows ?? [];
      const truncated = rawVacuumRows.length > 20;
      const vacuumStats = rawVacuumRows.slice(0, 20).map(mapVacuumRow);
      const rawWraparound = wraparoundResult.rows?.[0];
      const wraparoundRow = rawWraparound
        ? mapWraparoundRow(rawWraparound)
        : null;
      const wraparoundInfo = wraparoundRow ?? {
        datname: "",
        xid_age: 0,
        xids_until_wraparound: 0,
        percent_toward_wraparound: 0,
      };

      const warnings = buildVacuumWarnings(
        vacuumStats,
        wraparoundInfo.percent_toward_wraparound,
        truncated,
      );
      const suggestions = generateVacuumSuggestions(vacuumStats, wraparoundRow, undefined, truncated);
      const fenced = fenceVacuumOutput(
        vacuumStats,
        wraparoundInfo,
        warnings,
        suggestions,
      );

      return {
        vacuumStatistics: fenced.vacuumStatistics,
        truncated,
        transactionIdWraparound: {
          ...fenced.wraparoundInfo,
          thresholdExplanation: WRAPAROUND_EXPLANATION,
        },
        warnings: fenced.warnings,
        suggestions: fenced.suggestions,
      };
    },
  };
}
