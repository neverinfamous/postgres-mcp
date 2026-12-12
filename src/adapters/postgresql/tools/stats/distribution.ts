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
import { ValidationError } from "../../../../types/errors.js";
import { validateIdentifier } from "../../../../utils/identifiers.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import { runSequential } from "../../../../utils/async-helpers.js";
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

async function computeDistributionMoments(
  ctx: DistributionQueryContext,
  groupFilter?: string,
  extraParams?: readonly unknown[],
): Promise<DistributionMoments | null> {
  const filterClause = groupFilter
    ? ctx.whereClause
      ? `${ctx.whereClause} AND ${groupFilter}`
      : `WHERE ${groupFilter}`
    : ctx.whereClause;

  const statsQuery = `
    WITH stats AS (
      SELECT
        MIN("${ctx.column}") as min_val,
        MAX("${ctx.column}") as max_val,
        AVG("${ctx.column}") as mean,
        STDDEV_POP("${ctx.column}") as stddev,
        COUNT("${ctx.column}") as n
      FROM ${ctx.schemaPrefix}"${ctx.table}"
      ${filterClause}
    ),
    moments AS (
      SELECT
        s.min_val,
        s.max_val,
        s.mean,
        s.stddev,
        s.n,
        CASE WHEN s.stddev > 0 AND s.n > 2 THEN
          (SUM(POWER(("${ctx.column}" - s.mean) / s.stddev, 3)) / s.n)::numeric(10,6)
        ELSE NULL END as skewness,
        CASE WHEN s.stddev > 0 AND s.n > 3 THEN
          ((SUM(POWER(("${ctx.column}" - s.mean) / s.stddev, 4)) / s.n) - 3)::numeric(10,6)
        ELSE NULL END as kurtosis
      FROM ${ctx.schemaPrefix}"${ctx.table}" t, stats s
      ${filterClause}
      GROUP BY s.min_val, s.max_val, s.mean, s.stddev, s.n
    )
    SELECT * FROM moments
  `;

  const boundParams = [...(ctx.queryParams ?? []), ...(extraParams ?? [])];
  const result = await ctx.adapter.executeQuery(
    statsQuery,
    ...(boundParams.length > 0 ? [boundParams] : []),
  );
  const row = result.rows?.[0];
  if (row?.["min_val"] == null || row["max_val"] == null) {
    return null;
  }

  return {
    minVal: Number(row["min_val"]),
    maxVal: Number(row["max_val"]),
    skewness: row["skewness"] !== null ? Number(row["skewness"]) : null,
    kurtosis: row["kurtosis"] !== null ? Number(row["kurtosis"]) : null,
  };
}

async function generateDistributionHistogram(
  ctx: DistributionQueryContext,
  minVal: number,
  maxVal: number,
  groupFilter?: string,
  extraParams?: readonly unknown[],
): Promise<HistogramBucket[]> {
  const filterClause = groupFilter
    ? ctx.whereClause
      ? `${ctx.whereClause} AND ${groupFilter}`
      : `WHERE ${groupFilter}`
    : ctx.whereClause;

  const histogramQuery = `
    SELECT
      WIDTH_BUCKET("${ctx.column}", ${String(minVal)}, ${String(maxVal + 0.0001)}, ${String(ctx.numBuckets)}) as bucket,
      COUNT(*) as frequency,
      MIN("${ctx.column}") as bucket_min,
      MAX("${ctx.column}") as bucket_max
    FROM ${ctx.schemaPrefix}"${ctx.table}"
    ${filterClause}
    GROUP BY WIDTH_BUCKET("${ctx.column}", ${String(minVal)}, ${String(maxVal + 0.0001)}, ${String(ctx.numBuckets)})
    ORDER BY bucket
  `;

  const boundParams = [...(ctx.queryParams ?? []), ...(extraParams ?? [])];
  const result = await ctx.adapter.executeQuery(
    histogramQuery,
    ...(boundParams.length > 0 ? [boundParams] : []),
  );
  return (result.rows ?? []).map((row) => ({
    bucket: Number(row["bucket"]),
    frequency: Number(row["frequency"]),
    rangeMin: Number(row["bucket_min"]),
    rangeMax: Number(row["bucket_max"]),
  }));
}

async function handleGroupedDistribution(
  ctx: DistributionQueryContext,
  schemaName: string,
  groupBy: string,
  groupLimit: number | undefined,
): Promise<Record<string, unknown>> {
  const DEFAULT_GROUP_LIMIT = 20;
  const MAX_GROUP_LIMIT = 1000;

  if (groupLimit !== undefined && groupLimit <= 0) {
    throw new ValidationError("Parameter 'groupLimit' must be greater than 0.");
  }
  const effectiveGroupLimit = Math.min(
    groupLimit ?? DEFAULT_GROUP_LIMIT,
    MAX_GROUP_LIMIT,
  );
  const userProvidedGroupLimit = groupLimit !== undefined;

  const groupsQuery = `
    SELECT DISTINCT "${groupBy}" as group_key
    FROM ${ctx.schemaPrefix}"${ctx.table}"
    ${ctx.whereClause}
    ORDER BY "${groupBy}"
  `;
  const groupsResult = await ctx.adapter.executeQuery(
    groupsQuery,
    ...(ctx.queryParams !== undefined && ctx.queryParams.length > 0
      ? [ctx.queryParams]
      : []),
  );
  const allGroupKeys = (groupsResult.rows ?? []).map((r) => r["group_key"]);
  const totalGroupCount = allGroupKeys.length;
  const groupKeys = allGroupKeys.slice(0, effectiveGroupLimit);

  const groupParamIdx = (ctx.queryParams?.length ?? 0) + 1;
  const groupFilter = `"${groupBy}" IS NOT DISTINCT FROM $${String(groupParamIdx)}`;

  const maybeGroups = await runSequential(groupKeys, async (groupKey) => {
    const moments = await computeDistributionMoments(ctx, groupFilter, [
      groupKey,
    ]);
    if (moments === null) return null;
    const { minVal, maxVal, skewness, kurtosis } = moments;
    const bucketWidth =
      Math.round(((maxVal - minVal) / ctx.numBuckets) * 1e6) / 1e6;
    const histogram = await generateDistributionHistogram(
      ctx,
      minVal,
      maxVal,
      groupFilter,
      [groupKey],
    );
    return {
      groupKey,
      range: { min: minVal, max: maxVal },
      bucketWidth,
      skewness,
      kurtosis,
      histogram,
    };
  });
  const groups = maybeGroups.filter((g) => g !== null);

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

    const schemaName = schema ?? "public";
    const schemaPrefix = schema ? `"${schema}".` : "";
    const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";
    const numBuckets = typeof buckets === "number" ? buckets : 10;
    const resolvedGroupLimit =
      typeof groupLimit === "number" ? groupLimit : undefined;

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

    const moments = await computeDistributionMoments(ctx);
    if (moments === null) {
      throw new ValidationError("No data or all nulls in column");
    }

    const { minVal, maxVal, skewness, kurtosis } = moments;
    const bucketWidth = Math.round(((maxVal - minVal) / numBuckets) * 1e6) / 1e6;
    const histogram = await generateDistributionHistogram(ctx, minVal, maxVal);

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

/**
 * Distribution analysis with histogram
 */
export function createStatsDistributionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_stats_distribution",
    description:
      "Analyze data distribution with histogram buckets, skewness, and kurtosis. Use groupBy to get distribution per category.",
    group: "stats",
    inputSchema: StatsDistributionSchemaBase.partial(), // Base schema for MCP visibility
    outputSchema: DistributionOutputSchema,
    annotations: readOnly("Distribution Analysis"),
    icons: getToolIcons("stats", readOnly("Distribution Analysis")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleStatsDistribution(adapter, params),
  };
}
