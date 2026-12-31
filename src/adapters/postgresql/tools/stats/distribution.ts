/**
 * PostgreSQL Statistics Tools - Distribution Analysis
 *
 * Analyze data distribution with histogram buckets, skewness, and kurtosis.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { executeReadOnlyQuery } from "../core/read-only-query.js";
import { ValidationError } from "../../../../types/errors.js";
import { validateIdentifier } from "../../../../utils/identifiers.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import { validateNumericColumn } from "./math-utils.js";
import {
  StatsDistributionSchemaBase,
  StatsDistributionSchema,
  DistributionOutputSchema,
} from "../../schemas/index.js";

interface DistributionQueryContext {
  adapter: PostgresAdapter;
  schemaPrefix: string;
  table: string;
  column: string;
  whereClause: string;
  numBuckets: number;
  queryParams: unknown[] | undefined;
}

interface DistributionMoments {
  minVal: number;
  maxVal: number;
  skewness: number | null;
  kurtosis: number | null;
}

interface HistogramBucket {
  bucket: number;
  frequency: number;
  rangeMin: number;
  rangeMax: number;
}

async function fetchUngroupedDistribution(
  ctx: DistributionQueryContext,
): Promise<{ moments: DistributionMoments; histogram: HistogramBucket[] } | null> {
  const filterClause = ctx.whereClause;
  // [INVARIANT]: Extend WIDTH_BUCKET upper bound past max_val so max-value rows stay in bucket N and constant columns (min=max) do not error.
  const combinedSql = `
    WITH stats AS MATERIALIZED (
      SELECT
        MIN("${ctx.column}") as min_val,
        MAX("${ctx.column}") as max_val,
        AVG("${ctx.column}") as mean,
        STDDEV_POP("${ctx.column}") as stddev,
        COUNT("${ctx.column}") as n
      FROM ${ctx.schemaPrefix}"${ctx.table}"
      ${filterClause}
    ),
    bucketed AS MATERIALIZED (
      SELECT
        WIDTH_BUCKET(t."${ctx.column}", s.min_val, s.max_val + GREATEST(ABS(s.max_val) * 1e-9, 0.0001), ${String(ctx.numBuckets)}) as bucket,
        COUNT(*) as frequency,
        MIN(t."${ctx.column}") as bucket_min,
        MAX(t."${ctx.column}") as bucket_max,
        SUM(CASE WHEN s.stddev > 0 AND s.n > 2 THEN POWER((t."${ctx.column}" - s.mean) / s.stddev, 3) ELSE 0 END) as sum_z3,
        SUM(CASE WHEN s.stddev > 0 AND s.n > 3 THEN POWER((t."${ctx.column}" - s.mean) / s.stddev, 4) ELSE 0 END) as sum_z4
      FROM ${ctx.schemaPrefix}"${ctx.table}" t, stats s
      ${filterClause ? `WHERE (${filterClause.replace(/^WHERE\s+/i, "")}) AND` : "WHERE"} t."${ctx.column}" IS NOT NULL
      GROUP BY WIDTH_BUCKET(t."${ctx.column}", s.min_val, s.max_val + GREATEST(ABS(s.max_val) * 1e-9, 0.0001), ${String(ctx.numBuckets)})
    ),
    moments AS (
      SELECT
        s.min_val, s.max_val,
        CASE WHEN s.stddev > 0 AND s.n > 2 THEN (SUM(b.sum_z3) / s.n)::numeric(10,6) ELSE NULL END as skewness,
        CASE WHEN s.stddev > 0 AND s.n > 3 THEN ((SUM(b.sum_z4) / s.n) - 3)::numeric(10,6) ELSE NULL END as kurtosis
      FROM stats s
      LEFT JOIN bucketed b ON TRUE
      GROUP BY s.min_val, s.max_val, s.stddev, s.n
    )
    SELECT 'moment' as row_kind, m.min_val, m.max_val, m.skewness, m.kurtosis,
           NULL::integer as bucket, NULL::bigint as frequency, NULL::numeric as bucket_min, NULL::numeric as bucket_max
    FROM moments m
    UNION ALL
    SELECT 'hist' as row_kind, NULL::numeric as min_val, NULL::numeric as max_val,
           NULL::numeric as skewness, NULL::numeric as kurtosis,
           h.bucket, h.frequency, h.bucket_min, h.bucket_max
    FROM bucketed h
    ORDER BY row_kind DESC, bucket
  `;
  const boundParams = [...(ctx.queryParams ?? [])];
  const result = await executeReadOnlyQuery(
    ctx.adapter,
    combinedSql,
    ...(boundParams.length > 0 ? [boundParams] : []),
  );
  const rows = result.rows ?? [];
  const momentRow = rows.find((r) => r["row_kind"] === "moment");
  if (momentRow?.["min_val"] == null || momentRow["max_val"] == null) {
    return null;
  }
  const histogram = rows
    .filter((r) => r["row_kind"] === "hist")
    .map((row) => ({
      bucket: Number(row["bucket"]),
      frequency: Number(row["frequency"]),
      rangeMin: Number(row["bucket_min"]),
      rangeMax: Number(row["bucket_max"]),
    }));
  return {
    moments: {
      minVal: Number(momentRow["min_val"]),
      maxVal: Number(momentRow["max_val"]),
      skewness: momentRow["skewness"] != null ? Number(momentRow["skewness"]) : null,
      kurtosis: momentRow["kurtosis"] != null ? Number(momentRow["kurtosis"]) : null,
    },
    histogram,
  };
}

interface GroupedDistributionRow {
  groupKey: unknown;
  totalGroupCount: number;
  minVal: number;
  maxVal: number;
  skewness: number | null;
  kurtosis: number | null;
}

function parseGroupedDistributionRows(rows: Record<string, unknown>[]): {
  moments: GroupedDistributionRow[];
  histograms: Map<string, HistogramBucket[]>;
} {
  const moments: GroupedDistributionRow[] = [];
  const histograms = new Map<string, HistogramBucket[]>();
  for (const row of rows) {
    if (row["row_kind"] === "hist") {
      const keyStr = JSON.stringify(row["group_key"] ?? null);
      let list = histograms.get(keyStr);
      if (list === undefined) {
        list = [];
        histograms.set(keyStr, list);
      }
      list.push({
        bucket: Number(row["bucket"]),
        frequency: Number(row["frequency"]),
        rangeMin: Number(row["bucket_min"]),
        rangeMax: Number(row["bucket_max"]),
      });
    } else if (row["min_val"] != null && row["max_val"] != null) {
      moments.push({
        groupKey: row["group_key"],
        totalGroupCount: Number(row["total_group_count"] ?? 1),
        minVal: Number(row["min_val"]),
        maxVal: Number(row["max_val"]),
        skewness: row["skewness"] != null ? Number(row["skewness"]) : null,
        kurtosis: row["kurtosis"] != null ? Number(row["kurtosis"]) : null,
      });
    }
  }
  return { moments, histograms };
}

async function fetchGroupedDistributionData(
  ctx: DistributionQueryContext,
  groupBy: string,
  effectiveGroupLimit: number,
  paramPrefix: readonly unknown[][],
): Promise<{
  moments: GroupedDistributionRow[];
  histograms: Map<string, HistogramBucket[]>;
}> {
  // [INVARIANT]: Extend WIDTH_BUCKET upper bound past max_val so max-value rows stay in bucket N and constant columns (min=max) do not error.
  const combinedSql = `
    WITH stats AS MATERIALIZED (
      SELECT "${groupBy}" as group_key,
             CASE WHEN "${groupBy}" IS NULL THEN 'N' ELSE 'V:' || "${groupBy}"::text END as group_join_key,
             COUNT(*) OVER () as total_group_count,
             MIN("${ctx.column}") as min_val, MAX("${ctx.column}") as max_val,
             AVG("${ctx.column}") as mean_val, STDDEV_POP("${ctx.column}") as stddev_val,
             COUNT("${ctx.column}") as n
      FROM ${ctx.schemaPrefix}"${ctx.table}" ${ctx.whereClause}
      GROUP BY "${groupBy}" ORDER BY "${groupBy}" LIMIT ${String(effectiveGroupLimit)}
    ),
    bucketed AS MATERIALIZED (
      SELECT s.group_key, s.group_join_key,
        WIDTH_BUCKET(t."${ctx.column}", s.min_val, s.max_val + GREATEST(ABS(s.max_val) * 1e-9, 0.0001), ${String(ctx.numBuckets)}) as bucket,
        COUNT(*) as frequency, MIN(t."${ctx.column}") as bucket_min, MAX(t."${ctx.column}") as bucket_max,
        SUM(CASE WHEN s.stddev_val > 0 AND s.n > 2 THEN POWER((t."${ctx.column}" - s.mean_val) / s.stddev_val, 3) ELSE 0 END) as sum_z3,
        SUM(CASE WHEN s.stddev_val > 0 AND s.n > 3 THEN POWER((t."${ctx.column}" - s.mean_val) / s.stddev_val, 4) ELSE 0 END) as sum_z4
      FROM ${ctx.schemaPrefix}"${ctx.table}" t
      JOIN stats s ON (CASE WHEN t."${groupBy}" IS NULL THEN 'N' ELSE 'V:' || t."${groupBy}"::text END) = s.group_join_key
      ${ctx.whereClause ? `WHERE (${ctx.whereClause.replace(/^WHERE\s+/i, "")}) AND` : "WHERE"} t."${ctx.column}" IS NOT NULL
      GROUP BY s.group_key, s.group_join_key, WIDTH_BUCKET(t."${ctx.column}", s.min_val, s.max_val + GREATEST(ABS(s.max_val) * 1e-9, 0.0001), ${String(ctx.numBuckets)})
    ),
    moments AS (
      SELECT s.group_key, s.total_group_count, s.min_val, s.max_val,
        CASE WHEN s.stddev_val > 0 AND s.n > 2 THEN (SUM(b.sum_z3) / s.n)::numeric(10,6) ELSE NULL END as skewness,
        CASE WHEN s.stddev_val > 0 AND s.n > 3 THEN ((SUM(b.sum_z4) / s.n) - 3)::numeric(10,6) ELSE NULL END as kurtosis
      FROM stats s
      LEFT JOIN bucketed b ON b.group_join_key = s.group_join_key
      GROUP BY s.group_key, s.total_group_count, s.min_val, s.max_val, s.stddev_val, s.n
    )
    SELECT 'moment' as row_kind, m.group_key, m.total_group_count, m.min_val, m.max_val, m.skewness, m.kurtosis,
           NULL::integer as bucket, NULL::bigint as frequency, NULL::numeric as bucket_min, NULL::numeric as bucket_max
    FROM moments m
    UNION ALL
    SELECT 'hist' as row_kind, h.group_key, NULL::bigint as total_group_count, NULL::numeric as min_val, NULL::numeric as max_val,
           NULL::numeric as skewness, NULL::numeric as kurtosis,
           h.bucket, h.frequency, h.bucket_min, h.bucket_max
    FROM bucketed h
    ORDER BY row_kind DESC, group_key, bucket
  `;
  const result = await executeReadOnlyQuery(
    ctx.adapter,
    combinedSql,
    ...paramPrefix,
  );
  return parseGroupedDistributionRows(result.rows ?? []);
}

async function handleGroupedDistribution(
  ctx: DistributionQueryContext,
  schemaName: string,
  groupBy: string,
  groupLimit: number | undefined,
): Promise<Record<string, unknown>> {
  const DEFAULT_GROUP_LIMIT = 20;
  const MAX_GROUP_LIMIT = 1000;

  if (groupLimit !== undefined && (!Number.isSafeInteger(groupLimit) || groupLimit <= 0)) {
    throw new ValidationError("Parameter 'groupLimit' must be a positive integer.");
  }
  const effectiveGroupLimit = Math.min(
    groupLimit ?? DEFAULT_GROUP_LIMIT,
    MAX_GROUP_LIMIT,
  );
  const userProvidedGroupLimit = groupLimit !== undefined;

  const paramPrefix =
    ctx.queryParams !== undefined && ctx.queryParams.length > 0
      ? [ctx.queryParams]
      : [];
  const { moments, histograms } = await fetchGroupedDistributionData(
    ctx,
    groupBy,
    effectiveGroupLimit,
    paramPrefix,
  );
  const totalGroupCount =
    moments.length > 0 ? (moments[0]?.totalGroupCount ?? moments.length) : 0;
  const groups = moments.map((row) => ({
    groupKey: row.groupKey,
    range: { min: row.minVal, max: row.maxVal },
    bucketWidth:
      Math.round(((row.maxVal - row.minVal) / ctx.numBuckets) * 1e6) / 1e6,
    skewness: row.skewness,
    kurtosis: row.kurtosis,
    histogram: histograms.get(JSON.stringify(row.groupKey ?? null)) ?? [],
  }));

  const response: Record<string, unknown> = {
    success: true,
    table: `${schemaName}.${ctx.table}`,
    column: ctx.column,
    groupBy,
    groups,
    count: groups.length,
  };
  const groupsTruncated = totalGroupCount > effectiveGroupLimit;
  if (groupsTruncated || !userProvidedGroupLimit) {
    response["truncated"] = groupsTruncated;
    response["totalGroupCount"] = totalGroupCount;
  }
  return response;
}

async function handleStatsDistribution(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const {
      table,
      column,
      buckets,
      schema,
      where,
      params: queryParams,
      groupBy,
      groupLimit,
    } = StatsDistributionSchema.parse(params);

    const schemaName = schema !== undefined && schema.trim() !== "" ? schema.trim() : "public";
    const schemaPrefix = `"${schemaName}".`;
    const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";
    if (buckets !== undefined && typeof buckets !== "number") {
      throw new ValidationError("buckets must be an integer between 1 and 1000");
    }
    const numBuckets = buckets ?? 10;
    if (!Number.isSafeInteger(numBuckets) || numBuckets < 1 || numBuckets > 1000) {
      throw new ValidationError(
        "buckets must be an integer between 1 and 1000",
      );
    }
    if (groupLimit !== undefined && typeof groupLimit !== "number") {
      throw new ValidationError("groupLimit must be a number");
    }
    const resolvedGroupLimit = groupLimit;

    // [INVARIANT]: validateNumericColumn enforces validateIdentifier on schema/table/column before quoted SQL interpolation.
    await validateNumericColumn(adapter, table, column, schemaName);

    const ctx: DistributionQueryContext = {
      adapter,
      schemaPrefix,
      table,
      column,
      whereClause,
      numBuckets,
      queryParams,
    };

    if (groupBy !== undefined) {
      validateIdentifier(groupBy);
      return await handleGroupedDistribution(
        ctx,
        schemaName,
        groupBy,
        resolvedGroupLimit,
      );
    }

    const ungrouped = await fetchUngroupedDistribution(ctx);
    if (ungrouped === null) {
      throw new ValidationError("No data or all nulls in column");
    }

    const { minVal, maxVal, skewness, kurtosis } = ungrouped.moments;
    const bucketWidth = Math.round(((maxVal - minVal) / numBuckets) * 1e6) / 1e6;
    const histogram = ungrouped.histogram;

    return {
      success: true,
      table: `${schemaName}.${table}`,
      column,
      range: { min: minVal, max: maxVal },
      bucketWidth,
      skewness,
      kurtosis,
      histogram,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_stats_distribution",
    });
  }
}

export function createStatsDistributionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_stats_distribution",
    description:
      "Analyze data distribution with histogram buckets, skewness, and kurtosis. Use groupBy to get distribution per category.",
    group: "stats",
    inputSchema: StatsDistributionSchemaBase.partial(),
    outputSchema: DistributionOutputSchema,
    annotations: readOnly("Distribution Analysis"),
    icons: getToolIcons("stats", readOnly("Distribution Analysis")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleStatsDistribution(adapter, params),
  };
}
