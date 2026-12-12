/**
 * PostgreSQL Statistics Tools - Time Series Analysis
 *
 * Aggregate data into time buckets for time series analysis.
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
import { asString } from "../../../../utils/type-guards.js";
import {
  // Base schemas for MCP visibility
  StatsTimeSeriesSchemaBase,
  // Preprocessed schemas for handler parsing
  StatsTimeSeriesSchema,
  // Output schemas for MCP structured content
  TimeSeriesOutputSchema,
} from "../../schemas/index.js";

const VALID_TIME_TYPES: readonly string[] = [
  "timestamp without time zone",
  "timestamp with time zone",
  "date",
  "time",
  "time without time zone",
  "time with time zone",
];

const TIME_SERIES_NUMERIC_TYPES: readonly string[] = [
  "integer",
  "bigint",
  "smallint",
  "numeric",
  "decimal",
  "real",
  "double precision",
  "money",
];

interface TimeSeriesBucket {
  timeBucket: string;
  value: number;
  count: number;
}

function mapTimeSeriesBucket(row: Record<string, unknown>): TimeSeriesBucket {
  const timeBucketValue = row["time_bucket"];
  let timeBucket = "";
  if (timeBucketValue instanceof Date) {
    timeBucket = timeBucketValue.toISOString();
  } else if (typeof timeBucketValue === "string") {
    timeBucket = timeBucketValue;
  }
  return {
    timeBucket,
    value: Number(row["value"]),
    count: Number(row["count"]),
  };
}

const ALLOWED_TIME_INTERVALS = new Set([
  "second",
  "minute",
  "hour",
  "day",
  "week",
  "month",
  "quarter",
  "year",
]);

const ALLOWED_TIME_AGGS = new Set(["avg", "sum", "min", "max", "count"]);

async function validateTimeSeriesColumns(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
  timeColumn: string,
  valueColumn: string,
): Promise<void> {
  validateIdentifier(schemaName);
  validateIdentifier(table);
  validateIdentifier(timeColumn);
  validateIdentifier(valueColumn);
  const tableCheckResult = await adapter.executeQuery(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
    [schemaName, table],
  );
  if (tableCheckResult.rows?.length === 0) {
    throw new ValidationError(`Table "${schemaName}.${table}" does not exist`);
  }

  const typeCheckQuery = `
    SELECT data_type
    FROM information_schema.columns
    WHERE table_schema = $1 AND table_name = $2 AND column_name = $3
  `;
  const typeResult = await adapter.executeQuery(typeCheckQuery, [
    schemaName,
    table,
    timeColumn,
  ]);
  const typeRow = typeResult.rows?.[0];
  if (!typeRow) {
    throw new ValidationError(`Column "${timeColumn}" does not exist`);
  }
  const timeType = asString(typeRow["data_type"]);
  if (!VALID_TIME_TYPES.includes(timeType)) {
    throw new ValidationError(
      `Column "${timeColumn}" is type "${timeType}" but must be a timestamp or date type for time series analysis`,
    );
  }

  const valueTypeResult = await adapter.executeQuery(typeCheckQuery, [
    schemaName,
    table,
    valueColumn,
  ]);
  const valueTypeRow = valueTypeResult.rows?.[0];
  if (!valueTypeRow) {
    throw new ValidationError(`Column "${valueColumn}" does not exist`);
  }
  const valueType = asString(valueTypeRow["data_type"]);
  if (!TIME_SERIES_NUMERIC_TYPES.includes(valueType)) {
    throw new ValidationError(
      `Column "${valueColumn}" is type "${valueType}" but must be a numeric type for time series aggregation`,
    );
  }
}

interface TimeSeriesQueryCtx {
  adapter: PostgresAdapter;
  schemaName: string;
  schemaPrefix: string;
  table: string;
  valueColumn: string;
  timeColumn: string;
  interval: string;
  agg: string;
  whereClause: string;
  queryParams: unknown[] | undefined;
  effectiveLimit: number;
}

function buildTimeSeriesGroups(
  rows: Record<string, unknown>[],
  effectiveGroupLimit: number,
  effectiveLimit: number,
): { groupKey: unknown; buckets: TimeSeriesBucket[] }[] {
  const groupsMap = new Map<unknown, TimeSeriesBucket[]>();
  for (const row of rows) {
    const key = row["group_key"];
    let bucketList = groupsMap.get(key);
    if (bucketList === undefined) {
      if (groupsMap.size >= effectiveGroupLimit) continue;
      bucketList = [];
      groupsMap.set(key, bucketList);
    }
    if (bucketList.length < effectiveLimit) {
      bucketList.push(mapTimeSeriesBucket(row));
    }
  }
  return Array.from(groupsMap.entries()).map(([key, buckets]) => ({
    groupKey: key,
    buckets,
  }));
}

async function handleGroupedTimeSeries(
  ctx: TimeSeriesQueryCtx,
  groupBy: string,
  groupLimit: number | undefined,
): Promise<Record<string, unknown>> {
  if (groupLimit !== undefined && groupLimit <= 0) {
    throw new ValidationError("Parameter 'groupLimit' must be greater than 0.");
  }
  const effectiveGroupLimit = Math.min(groupLimit ?? 20, 1000);
  const queryArg =
    ctx.queryParams !== undefined && ctx.queryParams.length > 0
      ? [ctx.queryParams]
      : [];
  const groupCountResult = await ctx.adapter.executeQuery(
    `SELECT COUNT(DISTINCT "${groupBy}") + CASE WHEN COUNT(*) > COUNT("${groupBy}") THEN 1 ELSE 0 END as total_groups FROM ${ctx.schemaPrefix}"${ctx.table}" ${ctx.whereClause}`,
    ...queryArg,
  );
  const totalGroupCount = Number(
    groupCountResult.rows?.[0]?.["total_groups"] ?? 0,
  );
  const result = await ctx.adapter.executeQuery(
    `SELECT "${groupBy}" as group_key, DATE_TRUNC('${ctx.interval}', "${ctx.timeColumn}") as time_bucket, ${ctx.agg.toUpperCase()}("${ctx.valueColumn}")::numeric(20,6) as value, COUNT(*) as count FROM ${ctx.schemaPrefix}"${ctx.table}" ${ctx.whereClause} GROUP BY "${groupBy}", DATE_TRUNC('${ctx.interval}', "${ctx.timeColumn}") ORDER BY "${groupBy}", time_bucket DESC`,
    ...queryArg,
  );
  const groups = buildTimeSeriesGroups(
    result.rows ?? [],
    effectiveGroupLimit,
    ctx.effectiveLimit,
  );
  const groupsTruncated = totalGroupCount > effectiveGroupLimit;
  return {
    success: true,
    table: `${ctx.schemaName}.${ctx.table}`,
    valueColumn: ctx.valueColumn,
    timeColumn: ctx.timeColumn,
    interval: ctx.interval,
    aggregation: ctx.agg,
    groupBy,
    groups,
    count: groups.length,
    ...(groupsTruncated || groupLimit === undefined
      ? { truncated: groupsTruncated, totalGroupCount }
      : {}),
  };
}

async function handleUngroupedTimeSeries(
  ctx: TimeSeriesQueryCtx,
  usingDefaultLimit: boolean,
): Promise<Record<string, unknown>> {
  const queryArg =
    ctx.queryParams !== undefined && ctx.queryParams.length > 0
      ? [ctx.queryParams]
      : [];
  let totalCount: number | undefined;
  if (usingDefaultLimit) {
    const countResult = await ctx.adapter.executeQuery(
      `SELECT COUNT(DISTINCT DATE_TRUNC('${ctx.interval}', "${ctx.timeColumn}")) as total_buckets FROM ${ctx.schemaPrefix}"${ctx.table}" ${ctx.whereClause}`,
      ...queryArg,
    );
    const countRow = countResult.rows?.[0];
    totalCount = countRow ? Number(countRow["total_buckets"]) : undefined;
  }
  const result = await ctx.adapter.executeQuery(
    `SELECT DATE_TRUNC('${ctx.interval}', "${ctx.timeColumn}") as time_bucket, ${ctx.agg.toUpperCase()}("${ctx.valueColumn}")::numeric(20,6) as value, COUNT(*) as count FROM ${ctx.schemaPrefix}"${ctx.table}" ${ctx.whereClause} GROUP BY DATE_TRUNC('${ctx.interval}', "${ctx.timeColumn}") ORDER BY time_bucket DESC LIMIT ${String(ctx.effectiveLimit)}`,
    ...queryArg,
  );
  const buckets = (result.rows ?? []).map((row) => mapTimeSeriesBucket(row));
  return {
    success: true,
    table: `${ctx.schemaName}.${ctx.table}`,
    valueColumn: ctx.valueColumn,
    timeColumn: ctx.timeColumn,
    interval: ctx.interval,
    aggregation: ctx.agg,
    buckets,
    ...(usingDefaultLimit && totalCount !== undefined
      ? { truncated: buckets.length < totalCount, totalCount }
      : {}),
  };
}

async function handleStatsTimeSeries(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const {
      table,
      valueColumn,
      timeColumn,
      interval,
      aggregation,
      schema,
      where,
      params: queryParams,
      limit,
      groupBy,
      groupLimit,
    } = StatsTimeSeriesSchema.parse(params);
    const resolvedLimit = typeof limit === "number" ? limit : undefined;
    if (resolvedLimit !== undefined && resolvedLimit <= 0) {
      throw new ValidationError("Parameter 'limit' must be greater than 0.");
    }
    const schemaName = schema ?? "public";
    const effectiveLimit = Math.min(resolvedLimit ?? 100, 10000);
    const resolvedTimeCol = timeColumn ?? "";
    const resolvedValueCol = valueColumn ?? "";
    await validateTimeSeriesColumns(
      adapter,
      schemaName,
      table,
      resolvedTimeCol,
      resolvedValueCol,
    );
    const normalizedInterval = interval.trim().toLowerCase();
    if (!ALLOWED_TIME_INTERVALS.has(normalizedInterval)) {
      throw new ValidationError(`Invalid time interval: '${interval}'`);
    }
    const normalizedAgg = (aggregation ?? "avg").trim().toLowerCase();
    if (!ALLOWED_TIME_AGGS.has(normalizedAgg)) {
      throw new ValidationError(`Invalid aggregation function: '${String(aggregation)}'`);
    }
    if (groupBy !== undefined) {
      validateIdentifier(groupBy);
    }
    const ctx: TimeSeriesQueryCtx = {
      adapter,
      schemaName,
      schemaPrefix: schema ? `"${schema}".` : "",
      table,
      valueColumn: resolvedValueCol,
      timeColumn: resolvedTimeCol,
      interval: normalizedInterval,
      agg: normalizedAgg,
      whereClause: where ? `WHERE ${sanitizeWhereClause(where)}` : "",
      queryParams,
      effectiveLimit,
    };
    const resolvedGroupLimit =
      typeof groupLimit === "number" ? groupLimit : undefined;
    return groupBy !== undefined
      ? await handleGroupedTimeSeries(ctx, groupBy, resolvedGroupLimit)
      : await handleUngroupedTimeSeries(
          ctx,
          resolvedLimit === undefined && effectiveLimit < 10000,
        );
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_stats_time_series",
    });
  }
}

/**
 * Time series analysis
 */
export function createStatsTimeSeriesTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_stats_time_series",
    description:
      "Aggregate data into time buckets for time series analysis. Use groupBy to get separate time series per category.",
    group: "stats",
    inputSchema: StatsTimeSeriesSchemaBase.partial(), // Base schema for MCP visibility
    outputSchema: TimeSeriesOutputSchema,
    annotations: readOnly("Time Series Analysis"),
    icons: getToolIcons("stats", readOnly("Time Series Analysis")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleStatsTimeSeries(adapter, params),
  };
}
