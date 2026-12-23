/**
 * pg_stat_kcache Status Resource
 *
 * Provides pg_stat_kcache OS-level performance metrics summary.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type { ResourceDefinition } from "../../../types/index.js";
import { LOW_PRIORITY } from "../../../utils/resource-annotations.js";
import { stringifyWithTokenEstimate } from "../../../utils/tokens.js";
import { toStr } from "../../../utils/query-helpers.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";
import { fenceMetadataComment } from "../metadata-fencing.js";

interface KcacheResourceData {
  extensionInstalled: boolean;
  extensionVersion: string | null;
  pgStatStatementsInstalled: boolean;
  summary: {
    totalQueries: number;
    totalCpuTime: number;
    totalReads: number;
    totalWrites: number;
  };
  topCpuQueries: {
    queryPreview: string;
    calls: number;
    cpuTimeSeconds: number;
    cpuPerCall: number;
  }[];
  topIoQueries: {
    queryPreview: string;
    calls: number;
    readsBytes: number;
    writesBytes: number;
  }[];
  resourceClassification: {
    cpuBound: number;
    ioBound: number;
    balanced: number;
  };
  classificationThresholds?: {
    formula: string;
    cpuBound: string;
    ioBound: string;
    balanced: string;
  };
  untrustedQueryDigest?: string;
  error?: string;
  recommendations: string[];
}

/**
 * Column naming in pg_stat_kcache changed in version 2.2:
 * - Old (< 2.2): user_time, system_time, reads, writes
 * - New (>= 2.2): exec_user_time, exec_system_time, exec_reads, exec_writes
 *
 * The pg_stat_kcache() FUNCTION returns columns like exec_reads (bytes).
 */
interface KcacheColumns {
  userTime: string;
  systemTime: string;
  reads: string;
  writes: string;
}

async function getKcacheColumnNames(
  adapter: PostgresAdapter,
): Promise<KcacheColumns> {
  const result = await adapter.executeQuery(`
        SELECT c.column_name FROM information_schema.columns c
        JOIN pg_catalog.pg_extension e ON e.extname = 'pg_stat_kcache'
        JOIN pg_catalog.pg_namespace n ON n.oid = e.extnamespace
        WHERE c.table_schema = n.nspname
          AND c.table_name = 'pg_stat_kcache'
          AND c.column_name = 'exec_user_time'
    `);
  const isNewVersion = (result.rows?.length ?? 0) > 0;

  if (isNewVersion) {
    return {
      userTime: "exec_user_time",
      systemTime: "exec_system_time",
      reads: "exec_reads",
      writes: "exec_writes",
    };
  }
  return {
    userTime: "user_time",
    systemTime: "system_time",
    reads: "reads",
    writes: "writes",
  };
}

const CLASSIFICATION_THRESHOLDS = {
  formula:
    "Compares (user_time + system_time) vs (reads + writes in MB). cpu_time > io_MB * 2 = CPU-bound; io_MB > cpu_time * 2 = I/O-bound; else balanced.",
  cpuBound:
    "Query spends 2x more time on CPU than on I/O operations. Optimize calculations, use materialized views, or simplify queries.",
  ioBound:
    "Query spends 2x more time on I/O than CPU. Add indexes, increase shared_buffers, or optimize disk access patterns.",
  balanced:
    "Query has relatively equal CPU and I/O usage. Standard optimization techniques apply.",
};

function createEmptyKcacheData(): KcacheResourceData {
  return {
    extensionInstalled: false,
    extensionVersion: null,
    pgStatStatementsInstalled: false,
    summary: { totalQueries: 0, totalCpuTime: 0, totalReads: 0, totalWrites: 0 },
    topCpuQueries: [],
    topIoQueries: [],
    resourceClassification: { cpuBound: 0, ioBound: 0, balanced: 0 },
    recommendations: [],
  };
}

function asRowArray(val: unknown): Record<string, unknown>[] {
  return Array.isArray(val)
    ? val.filter(
        (item): item is Record<string, unknown> =>
          typeof item === "object" && item !== null && !Array.isArray(item),
      )
    : [];
}

function mapKcacheCpuRows(
  rows: Record<string, unknown>[],
  rawUntrusted: string[],
  nonce: string,
): KcacheResourceData["topCpuQueries"] {
  return rows.map((r) => {
    const cleanQuery = sanitizeLogText(
      redactPgSqlLiterals(toStr(r["query"])),
    ).substring(0, 100);
    if (cleanQuery !== "") rawUntrusted.push(cleanQuery);
    return {
      queryPreview:
        cleanQuery === ""
          ? ""
          : fenceUntrustedContent(cleanQuery, undefined, nonce),
      calls: Number(r["calls"] ?? 0),
      cpuTimeSeconds: Number(r["cpu_time"] ?? 0),
      cpuPerCall: Number(r["cpu_per_call"] ?? 0),
    };
  });
}

function mapKcacheIoRows(
  rows: Record<string, unknown>[],
  rawUntrusted: string[],
  nonce: string,
): KcacheResourceData["topIoQueries"] {
  return rows.map((r) => {
    const cleanQuery = sanitizeLogText(
      redactPgSqlLiterals(toStr(r["query"])),
    ).substring(0, 100);
    if (cleanQuery !== "") rawUntrusted.push(cleanQuery);
    return {
      queryPreview:
        cleanQuery === ""
          ? ""
          : fenceUntrustedContent(cleanQuery, undefined, nonce),
      calls: Number(r["calls"] ?? 0),
      readsBytes: Number(r["reads"] ?? 0),
      writesBytes: Number(r["writes"] ?? 0),
    };
  });
}

async function fetchKcacheSnapshot(
  adapter: PostgresAdapter,
  cols: KcacheColumns,
  cpuUntrusted: string[],
  ioUntrusted: string[],
  nonce: string,
): Promise<{
  summary: KcacheResourceData["summary"];
  topCpuQueries: KcacheResourceData["topCpuQueries"];
  topIoQueries: KcacheResourceData["topIoQueries"];
  resourceClassification: KcacheResourceData["resourceClassification"];
}> {
  // [BOUNDARY]: `${cols.*}` identifiers originate strictly from the static allowlist in getKcacheColumnNames.
  const combined = await adapter.executeQuery(
    `WITH kbase AS MATERIALIZED (
       SELECT queryid, dbid, userid, ${cols.userTime} as user_time, ${cols.systemTime} as system_time,
              ${cols.reads} as reads_bytes, ${cols.writes} as writes_bytes
       FROM pg_stat_kcache()
     ),
     kjoined AS MATERIALIZED (
       SELECT k.queryid, k.dbid, k.userid, s.query, s.calls as calls,
              (k.user_time + k.system_time) as raw_cpu, k.reads_bytes, k.writes_bytes
       FROM kbase k JOIN pg_stat_statements s ON k.queryid = s.queryid AND k.dbid = s.dbid AND k.userid = s.userid
       WHERE s.calls > 0
     ),
     top_cpu AS (
       SELECT LEFT(query, 4096) as query, calls, round(raw_cpu::numeric, 3) as cpu_time, round((raw_cpu / NULLIF(calls, 0))::numeric, 6) as cpu_per_call
       FROM kjoined ORDER BY raw_cpu DESC, calls DESC, queryid, dbid, userid LIMIT 5
     ),
     top_io AS (
       SELECT LEFT(query, 4096) as query, calls, reads_bytes::bigint as reads, writes_bytes::bigint as writes
       FROM kjoined ORDER BY reads_bytes DESC, calls DESC, queryid, dbid, userid LIMIT 5
     ),
     cls AS (
       SELECT CASE WHEN (user_time + system_time) > (reads_bytes + writes_bytes) / 1000000.0 * 2 THEN 'cpu_bound'
                   WHEN (reads_bytes + writes_bytes) / 1000000.0 > (user_time + system_time) * 2 THEN 'io_bound'
                   ELSE 'balanced' END as classification, COUNT(*)::int as count
       FROM kbase WHERE (user_time + system_time) > 0 OR (reads_bytes + writes_bytes) > 0 GROUP BY 1
     ),
     totals AS (
       SELECT COUNT(*)::int as total_queries,
              COALESCE(SUM(user_time + system_time), 0)::float as total_cpu,
              COALESCE(SUM(reads_bytes), 0)::bigint as total_reads,
              COALESCE(SUM(writes_bytes), 0)::bigint as total_writes
       FROM kbase
     )
     SELECT t.total_queries, t.total_cpu, t.total_reads, t.total_writes,
            COALESCE((SELECT json_agg(tc) FROM top_cpu tc), '[]'::json) as top_cpu,
            COALESCE((SELECT json_agg(ti) FROM top_io ti), '[]'::json) as top_io,
            COALESCE((SELECT json_agg(c) FROM cls c), '[]'::json) as classification
     FROM totals t`,
  );
  const row = combined.rows?.[0];
  const resourceClassification = { cpuBound: 0, ioBound: 0, balanced: 0 };
  for (const r of asRowArray(row?.["classification"])) {
    const cls = toStr(r["classification"]);
    const count = Number(r["count"] ?? 0);
    if (cls === "cpu_bound") resourceClassification.cpuBound = count;
    else if (cls === "io_bound") resourceClassification.ioBound = count;
    else resourceClassification.balanced = count;
  }
  return {
    summary: {
      totalQueries: Number(row?.["total_queries"] ?? 0),
      totalCpuTime: Number(row?.["total_cpu"] ?? 0),
      totalReads: Number(row?.["total_reads"] ?? 0),
      totalWrites: Number(row?.["total_writes"] ?? 0),
    },
    topCpuQueries: mapKcacheCpuRows(
      asRowArray(row?.["top_cpu"]),
      cpuUntrusted,
      nonce,
    ),
    topIoQueries: mapKcacheIoRows(
      asRowArray(row?.["top_io"]),
      ioUntrusted,
      nonce,
    ),
    resourceClassification,
  };
}

function populateKcacheRecommendations(result: KcacheResourceData): void {
  if (result.summary.totalQueries === 0) {
    result.recommendations.push(
      "No query statistics collected yet. Run some queries and check again.",
    );
  } else if (
    result.summary.totalReads === 0 &&
    result.summary.totalWrites === 0 &&
    result.summary.totalCpuTime === 0
  ) {
    result.recommendations.push(
      "All pg_stat_kcache metrics are zero. Possible causes: (1) No query activity since last reset, (2) pg_stat_kcache not in shared_preload_libraries (requires server restart), (3) Stats recently reset with pg_stat_kcache_reset(). Check postgresql.conf for: shared_preload_libraries = 'pg_stat_statements,pg_stat_kcache'",
    );
  }

  const { cpuBound, ioBound, balanced } = result.resourceClassification;
  const totalClassified = cpuBound + ioBound + balanced;
  const hasSignificantActivity =
    totalClassified >= 5 && result.summary.totalCpuTime >= 0.1;

  if (!hasSignificantActivity && totalClassified > 0) {
    result.recommendations.push(
      "Insufficient query activity for meaningful workload classification. Run more queries to gather accurate metrics.",
    );
  } else if (cpuBound > ioBound * 2) {
    result.recommendations.push(
      "Workload is heavily CPU-bound. Consider optimizing complex calculations or using materialized views.",
    );
  }

  if (hasSignificantActivity && ioBound > cpuBound * 2) {
    result.recommendations.push(
      "Workload is heavily I/O-bound. Review indexes and consider increasing shared_buffers.",
    );
  }

  if (
    result.topCpuQueries[0] !== undefined &&
    result.topCpuQueries[0].cpuTimeSeconds > 100
  ) {
    result.recommendations.push(
      "Some queries have very high CPU time. Use pg_kcache_top_cpu for detailed analysis.",
    );
  }
}

async function populateKcacheData(
  adapter: PostgresAdapter,
  result: KcacheResourceData,
  nonce: string,
): Promise<void> {
  try {
    const cols = await getKcacheColumnNames(adapter);
    const cpuUntrusted: string[] = [];
    const ioUntrusted: string[] = [];
    const { summary, topCpuQueries, topIoQueries, resourceClassification } =
      await fetchKcacheSnapshot(adapter, cols, cpuUntrusted, ioUntrusted, nonce);
    result.summary = summary;
    result.topCpuQueries = topCpuQueries;
    result.topIoQueries = topIoQueries;
    result.resourceClassification = resourceClassification;
    populateKcacheRecommendations(result);
    result.classificationThresholds = CLASSIFICATION_THRESHOLDS;
    const untrustedQueries = [...cpuUntrusted, ...ioUntrusted];
    if (untrustedQueries.length > 0) {
      result.untrustedQueryDigest = fenceUntrustedContent(
        untrustedQueries.join("\n"),
        4096,
        nonce,
      );
    }
  } catch (err: unknown) {
    const rawMessage = (err instanceof Error ? err.message : String(err)).slice(
      0,
      8192,
    );
    result.error = fenceUntrustedContent(
      sanitizeLogText(redactPgSqlLiterals(rawMessage)),
      4096,
      nonce,
    );
    result.recommendations.push(
      "Error querying pg_stat_kcache data. Check permissions on pg_stat_kcache() function.",
    );
  }
}

export function createKcacheResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://kcache",
    name: "pg_stat_kcache Status",
    description:
      "pg_stat_kcache OS-level CPU and I/O performance metrics summary",
    mimeType: "application/json",
    annotations: LOW_PRIORITY,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (): Promise<string> => {
      const result = createEmptyKcacheData();
      const extQuery = await adapter.executeQuery(
        `SELECT extname, extversion FROM pg_extension WHERE extname IN ('pg_stat_statements', 'pg_stat_kcache')`,
      );
      const extRows = extQuery.rows ?? [];
      const kcacheRow = extRows.find((r) => r["extname"] === "pg_stat_kcache");
      result.pgStatStatementsInstalled = extRows.some(
        (r) => r["extname"] === "pg_stat_statements",
      );
      if (!kcacheRow) {
        result.recommendations.push(
          "pg_stat_kcache extension is not installed. Use pg_kcache_create_extension to enable OS-level performance monitoring.",
        );
        if (!result.pgStatStatementsInstalled) {
          result.recommendations.push(
            "pg_stat_statements is also required and not installed.",
          );
        }
        return stringifyWithTokenEstimate(result);
      }

      const nonce = createResponseFenceNonce();
      result.extensionInstalled = true;
      const extVersion = kcacheRow["extversion"];
      result.extensionVersion =
        typeof extVersion === "string"
          ? fenceMetadataComment(extVersion, nonce)
          : null;

      if (!result.pgStatStatementsInstalled) {
        result.recommendations.push(
          "pg_stat_statements is required but not installed. pg_stat_kcache will not function properly.",
        );
        return stringifyWithTokenEstimate(result);
      }

      await populateKcacheData(adapter, result, nonce);

      return stringifyWithTokenEstimate(result);
    },
  };
}
