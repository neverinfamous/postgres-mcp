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
import { executeReadOnlyQuery } from "../core/read-only-query.js";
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
  value: number | null;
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
  const rawValue = row["value"];
  return {
    timeBucket,
    value: rawValue === null || rawValue === undefined ? null : Number(rawValue),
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
  "year",
]);

const ALLOWED_TIME_AGGS = new Set(["avg", "sum", "min", "max", "count"]);

async function validateTimeSeriesColumns(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
  timeColumn: string,
  valueColumn: string,
  aggregation: string,
): Promise<void> {
  validateIdentifier(schemaName);
  validateIdentifier(table);
  validateIdentifier(timeColumn);
  validateIdentifier(valueColumn);
  const [tableCheckResult, colTypesResult] = await Promise.all([
    adapter.executeQuery(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
      [schemaName, table],
    ),
    adapter.executeQuery(
      `SELECT column_name, data_type
       FROM information_schema.columns
       WHERE table_schema = $1 AND table_name = $2 AND column_name = ANY($3)`,
      [schemaName, table, [timeColumn, valueColumn]],
    ),
  ]);
  if (tableCheckResult.rows?.length === 0) {
    throw new ValidationError(`Table "${schemaName}.${table}" does not exist`);
  }

  const colTypeMap = new Map<string, string>();
  for (const row of colTypesResult.rows ?? []) {
    colTypeMap.set(asString(row["column_name"]), asString(row["data_type"]));
  }

  const timeType = colTypeMap.get(timeColumn);
  if (timeType === undefined) {
    throw new ValidationError(`Column "${timeColumn}" does not exist`);
  }
  if (!VALID_TIME_TYPES.includes(timeType)) {
    throw new ValidationError(
      `Column "${timeColumn}" is type "${timeType}" but must be a timestamp or date type for time series analysis`,
    );
  }

  const valueType = colTypeMap.get(valueColumn);
  if (valueType === undefined) {
    throw new ValidationError(`Column "${valueColumn}" does not exist`);
  }
  if (!TIME_SERIES_NUMERIC_TYPES.includes(valueType)) {
    throw new ValidationError(
      `Column "${valueColumn}" is type "${valueType}" but must be a numeric type for time series aggregation`,
    );
  }
  if (valueType === "money" && aggregation === "avg") {
    throw new ValidationError(
      `Column "${valueColumn}" is type "money", which does not support "avg" aggregation in PostgreSQL (use sum, min, max, or count)`,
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
  const groupsMap = new Map<
    string,
    { groupKey: unknown; buckets: TimeSeriesBucket[] }
  >();
  for (const row of rows) {
    const key = row["group_key"];
    const mapKey = JSON.stringify(key ?? null);
    let entry = groupsMap.get(mapKey);
    if (entry === undefined) {
      if (groupsMap.size >= effectiveGroupLimit) continue;
      entry = { groupKey: key, buckets: [] };
      groupsMap.set(mapKey, entry);
    }
    if (entry.buckets.length < effectiveLimit) {
      entry.buckets.push(mapTimeSeriesBucket(row));
    }
  }
  return Array.from(groupsMap.values());
}

async function handleGroupedTimeSeries(
  ctx: TimeSeriesQueryCtx,
  groupBy: string,
  groupLimit: number | undefined,
): Promise<Record<string, unknown>> {
  if (groupLimit !== undefined) {
    if (!Number.isSafeInteger(groupLimit)) {
      throw new ValidationError("Parameter 'groupLimit' must be a positive integer.");
    }
    if (groupLimit <= 0) {
      throw new ValidationError("Parameter 'groupLimit' must be greater than 0.");
    }
  }
  const effectiveGroupLimit = Math.min(groupLimit ?? 20, 1000);
  const queryArg =
    ctx.queryParams !== undefined && ctx.queryParams.length > 0
      ? [ctx.queryParams]
      : [];
  const result = await executeReadOnlyQuery(
    ctx.adapter,
    `WITH top_groups AS MATERIALIZED (
      SELECT "${groupBy}" as _tg_key,
             COUNT(*) OVER () as _tg_total
      FROM ${ctx.schemaPrefix}"${ctx.table}" ${ctx.whereClause}
      GROUP BY "${groupBy}"
      ORDER BY "${groupBy}"
      LIMIT ${String(effectiveGroupLimit)}
    ),
    bucketed AS (
      SELECT t."${groupBy}" as group_key,
             DATE_TRUNC('${ctx.interval}', t."${ctx.timeColumn}") as time_bucket,
             ${ctx.agg.toUpperCase()}(t."${ctx.valueColumn}")::numeric(20,6) as value,
             COUNT(*) as count,
             tg._tg_total as total_groups
      FROM ${ctx.schemaPrefix}"${ctx.table}" t
      JOIN top_groups tg ON (CASE WHEN t."${groupBy}" IS NULL THEN 'N' ELSE 'V:' || t."${groupBy}"::text END) = (CASE WHEN tg._tg_key IS NULL THEN 'N' ELSE 'V:' || tg._tg_key::text END)
      ${ctx.whereClause}
      GROUP BY t."${groupBy}", DATE_TRUNC('${ctx.interval}', t."${ctx.timeColumn}"), tg._tg_total
    ),
    ranked AS (
      SELECT group_key, time_bucket, value, count, total_groups,
             ROW_NUMBER() OVER (PARTITION BY group_key ORDER BY time_bucket DESC) AS _brank
      FROM bucketed
    )
    SELECT group_key, time_bucket, value, count, total_groups
    FROM ranked
    WHERE _brank <= ${String(ctx.effectiveLimit)}
    ORDER BY group_key, time_bucket DESC`,
    ...queryArg,
  );
  const rows = result.rows ?? [];
  const groups = buildTimeSeriesGroups(
    rows,
    effectiveGroupLimit,
    ctx.effectiveLimit,
  );
  const totalGroupCount =
    rows.length > 0 ? Number(rows[0]?.["total_groups"] ?? groups.length) : 0;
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
  const countSelect = usingDefaultLimit ? ", COUNT(*) OVER () as total_buckets" : "";
  const result = await executeReadOnlyQuery(
    ctx.adapter,
    `SELECT DATE_TRUNC('${ctx.interval}', "${ctx.timeColumn}") as time_bucket, ${ctx.agg.toUpperCase()}("${ctx.valueColumn}")::numeric(20,6) as value, COUNT(*) as count${countSelect} FROM ${ctx.schemaPrefix}"${ctx.table}" ${ctx.whereClause} GROUP BY DATE_TRUNC('${ctx.interval}', "${ctx.timeColumn}") ORDER BY time_bucket DESC LIMIT ${String(ctx.effectiveLimit)}`,
    ...queryArg,
  );
  const rows = result.rows ?? [];
  const totalCount =
    usingDefaultLimit && rows.length > 0 && rows[0]?.["total_buckets"] !== undefined
      ? Number(rows[0]["total_buckets"])
      : undefined;
  const buckets = rows.map((row) => mapTimeSeriesBucket(row));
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

function assertPositiveSafeIntParam(name: string, val: unknown): number | undefined {
  if (val === undefined) return undefined;
  if (typeof val !== "number" || !Number.isSafeInteger(val) || val <= 0) {
    throw new ValidationError(
      typeof val === "number" && val <= 0
        ? `Parameter '${name}' must be greater than 0.`
        : `Parameter '${name}' must be a positive integer.`,
    );
  }
  return val;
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
    const resolvedLimit = assertPositiveSafeIntParam("limit", limit);
    const schemaName = schema ?? "public";
    const effectiveLimit = Math.min(resolvedLimit ?? 100, 10000);
    const resolvedTimeCol = timeColumn ?? "";
    const resolvedValueCol = valueColumn ?? "";
    const normalizedInterval = interval.trim().toLowerCase();
    if (!ALLOWED_TIME_INTERVALS.has(normalizedInterval)) {
      throw new ValidationError(`Invalid time interval: '${interval}'`);
    }
    const normalizedAgg = (aggregation ?? "avg").trim().toLowerCase();
    if (!ALLOWED_TIME_AGGS.has(normalizedAgg)) {
      throw new ValidationError(`Invalid aggregation function: '${String(aggregation)}'`);
    }
    await validateTimeSeriesColumns(
      adapter,
      schemaName,
      table,
      resolvedTimeCol,
      resolvedValueCol,
      normalizedAgg,
    );
    if (groupBy !== undefined) {
      validateIdentifier(groupBy);
    }
    const ctx: TimeSeriesQueryCtx = {
      adapter,
      schemaName,
      schemaPrefix: `"${schemaName}".`,
      table,
      valueColumn: resolvedValueCol,
      timeColumn: resolvedTimeCol,
      interval: normalizedInterval,
      agg: normalizedAgg,
      whereClause: where ? `WHERE ${sanitizeWhereClause(where)}` : "",
      queryParams,
      effectiveLimit,
    };
    const resolvedGroupLimit = assertPositiveSafeIntParam(
      "groupLimit",
      groupLimit,
    );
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
