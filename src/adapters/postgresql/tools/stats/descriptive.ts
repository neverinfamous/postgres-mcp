/**
 * PostgreSQL Statistics Tools - Descriptive & Percentiles
 *
 * Descriptive statistics and percentile calculations.
 * 2 tools total.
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
  StatsDescriptiveSchemaBase,
  StatsPercentilesSchemaBase,
  // Preprocessed schemas for handler parsing
  StatsDescriptiveSchema,
  StatsPercentilesSchema,
  // Output schemas for MCP structured content
  DescriptiveOutputSchema,
  PercentilesOutputSchema,
} from "../../schemas/index.js";
import { validateNumericColumn } from "./validators.js";

const DESCRIPTIVE_NUMERIC_TYPES: readonly string[] = [
  "integer",
  "bigint",
  "smallint",
  "numeric",
  "decimal",
  "real",
  "double precision",
  "money",
];

async function assertDescriptiveNumericColumn(
  adapter: PostgresAdapter,
  schema: string | undefined,
  table: string,
  column: string,
): Promise<void> {
  const schemaName = schema ?? "public";
  validateIdentifier(schemaName);
  validateIdentifier(table);
  validateIdentifier(column);
  const typeResult = await adapter.executeQuery(
    `
      SELECT data_type
      FROM information_schema.columns
      WHERE table_schema = $1
      AND table_name = $2
      AND column_name = $3
    `,
    [schemaName, table, column],
  );
  const typeRow = typeResult.rows?.[0];

  if (!typeRow) {
    const tableResult = await adapter.executeQuery(
      `
        SELECT 1 FROM information_schema.tables
        WHERE table_schema = $1 AND table_name = $2
      `,
      [schemaName, table],
    );
    if (tableResult.rows?.length === 0) {
      throw new ValidationError(`Table "${schemaName}.${table}" does not exist`);
    }
    throw new ValidationError(`Column "${column}" does not exist`);
  }

  const dataType = asString(typeRow["data_type"]);
  if (!DESCRIPTIVE_NUMERIC_TYPES.includes(dataType)) {
    throw new ValidationError(
      `Column "${column}" is type "${dataType}" but must be a numeric type for statistical analysis`,
    );
  }
}

function mapDescriptiveStats(row: Record<string, unknown>): {
  count: number;
  min: number | null;
  max: number | null;
  avg: number | null;
  mean: number | null;
  stddev: number | null;
  variance: number | null;
  sum: number | null;
  mode: number | null;
} {
  return {
    count: Number(row["count"]),
    min: row["min"] !== null ? Number(row["min"]) : null,
    max: row["max"] !== null ? Number(row["max"]) : null,
    avg: row["avg"] !== null ? Number(row["avg"]) : null,
    mean: row["avg"] !== null ? Number(row["avg"]) : null,
    stddev: row["stddev"] !== null ? Number(row["stddev"]) : null,
    variance: row["variance"] !== null ? Number(row["variance"]) : null,
    sum: row["sum"] !== null ? Number(row["sum"]) : null,
    mode:
      row["mode"] !== null && row["mode"] !== undefined
        ? Number(row["mode"])
        : null,
  };
}

const DEFAULT_GROUPED_STATS_LIMIT = 100;
const MAX_GROUPED_STATS_LIMIT = 1000;

function resolveGroupedStatsLimit(limit: number | undefined): number {
  return Math.min(limit ?? DEFAULT_GROUPED_STATS_LIMIT, MAX_GROUPED_STATS_LIMIT);
}

async function fetchGroupedDescriptive(
  adapter: PostgresAdapter,
  schemaName: string,
  schemaPrefix: string,
  table: string,
  column: string,
  groupBy: string,
  whereClause: string,
  queryParams: unknown[] | undefined,
  limit: number | undefined,
): Promise<Record<string, unknown>> {
  const effectiveLimit = resolveGroupedStatsLimit(limit);
  const sql = `
    SELECT
      "${groupBy}" as group_key,
      COUNT("${column}") as count,
      MIN("${column}") as min,
      MAX("${column}") as max,
      AVG("${column}")::numeric as avg,
      STDDEV("${column}")::numeric as stddev,
      VARIANCE("${column}")::numeric as variance,
      SUM("${column}")::numeric as sum,
      MODE() WITHIN GROUP (ORDER BY "${column}") as mode
    FROM ${schemaPrefix}"${table}"
    ${whereClause}
    GROUP BY "${groupBy}"
    ORDER BY "${groupBy}"
    LIMIT ${String(effectiveLimit + 1)}
  `;
  const result = await executeReadOnlyQuery(
    adapter,
    sql,
    ...(queryParams !== undefined && queryParams.length > 0
      ? [queryParams]
      : []),
  );
  const rawRows = result.rows ?? [];
  const truncated = rawRows.length > effectiveLimit;
  const groups = (truncated ? rawRows.slice(0, effectiveLimit) : rawRows).map(
    (row) => ({
      groupKey: row["group_key"],
      statistics: mapDescriptiveStats(row),
    }),
  );
  return {
    success: true,
    table: `${schemaName}.${table}`,
    column,
    groupBy,
    groups,
    count: groups.length,
    ...(truncated ? { truncated: true } : {}),
  };
}

async function handleStatsDescriptive(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const {
      table,
      column,
      schema,
      where,
      params: queryParams,
      groupBy,
      limit,
    } = StatsDescriptiveSchema.parse(params);
    const schemaName = schema ?? "public";
    const schemaPrefix = schema ? `"${schema}".` : "";
    const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";

    await assertDescriptiveNumericColumn(adapter, schema, table, column);

    if (groupBy !== undefined) {
      validateIdentifier(groupBy);
      return await fetchGroupedDescriptive(
        adapter,
        schemaName,
        schemaPrefix,
        table,
        column,
        groupBy,
        whereClause,
        queryParams,
        limit,
      );
    }

    const sql = `
      SELECT
        COUNT("${column}") as count,
        MIN("${column}") as min,
        MAX("${column}") as max,
        AVG("${column}")::numeric as avg,
        STDDEV("${column}")::numeric as stddev,
        VARIANCE("${column}")::numeric as variance,
        SUM("${column}")::numeric as sum,
        MODE() WITHIN GROUP (ORDER BY "${column}") as mode
      FROM ${schemaPrefix}"${table}"
      ${whereClause}
    `;
    const result = await executeReadOnlyQuery(
      adapter,
      sql,
      ...(queryParams !== undefined && queryParams.length > 0
        ? [queryParams]
        : []),
    );
    const stats = result.rows?.[0];
    if (!stats) throw new ValidationError("No stats found");

    return {
      success: true,
      table: `${schemaName}.${table}`,
      column,
      statistics: mapDescriptiveStats(stats),
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_stats_descriptive",
    });
  }
}

/**
 * Descriptive statistics: count, min, max, avg, stddev, variance
 */
export function createStatsDescriptiveTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_stats_descriptive",
    description:
      "Calculate descriptive statistics (count, min, max, avg, stddev, variance, sum) for a numeric column. With groupBy, returns statistics per category bounded by limit (default: 100, max: 1000; sets truncated: true when capped).",
    group: "stats",
    inputSchema: StatsDescriptiveSchemaBase.partial(), // Base schema for MCP visibility
    outputSchema: DescriptiveOutputSchema,
    annotations: readOnly("Descriptive Statistics"),
    icons: getToolIcons("stats", readOnly("Descriptive Statistics")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleStatsDescriptive(adapter, params),
  };
}

function mapPercentilesRow(
  row: Record<string, unknown>,
  pctiles: readonly number[],
): Record<string, number | null> {
  const result: Record<string, number | null> = {};
  const pctValues = Array.isArray(row["pct_values"])
    ? (row["pct_values"] as unknown[])
    : null;
  for (let i = 0; i < pctiles.length; i++) {
    const p = pctiles[i];
    if (p === undefined) continue;
    const key = `p${String(Math.round(p * 100))}`;
    const rawVal = pctValues !== null ? pctValues[i] : row[key];
    const val =
      rawVal !== null && rawVal !== undefined ? Number(rawVal) : null;
    result[key] = val !== null ? Math.round(val * 1e6) / 1e6 : null;
  }
  return result;
}

async function fetchGroupedPercentiles(
  adapter: PostgresAdapter,
  schemaName: string,
  schemaPrefix: string,
  table: string,
  column: string,
  groupBy: string,
  whereClause: string,
  percentileSelects: string,
  pctiles: readonly number[],
  queryParams: unknown[] | undefined,
  warning: string | undefined,
  limit: number | undefined,
): Promise<Record<string, unknown>> {
  const effectiveLimit = resolveGroupedStatsLimit(limit);
  const sql = `
    SELECT "${groupBy}" as group_key, ${percentileSelects}
    FROM ${schemaPrefix}"${table}"
    ${whereClause}
    GROUP BY "${groupBy}"
    ORDER BY "${groupBy}"
    LIMIT ${String(effectiveLimit + 1)}
  `;
  const result = await executeReadOnlyQuery(
    adapter,
    sql,
    ...(queryParams !== undefined && queryParams.length > 0
      ? [queryParams]
      : []),
  );
  const rawRows = result.rows ?? [];
  const truncated = rawRows.length > effectiveLimit;
  const groups = (truncated ? rawRows.slice(0, effectiveLimit) : rawRows).map(
    (row) => ({
      groupKey: row["group_key"],
      percentiles: mapPercentilesRow(row, pctiles),
    }),
  );
  return {
    success: true,
    table: `${schemaName}.${table}`,
    column,
    groupBy,
    groups,
    count: groups.length,
    ...(truncated ? { truncated: true } : {}),
    ...(warning ? { warning } : {}),
  };
}

async function handleStatsPercentiles(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const {
      table,
      column,
      percentiles,
      schema,
      where,
      params: queryParams,
      groupBy,
      limit,
      _percentileScaleWarning,
    } = StatsPercentilesSchema.parse(params);
    const schemaName = schema ?? "public";
    await validateNumericColumn(adapter, table, column, schemaName);

    const pctiles = percentiles ?? [0.25, 0.5, 0.75];
    const schemaPrefix = schema ? `"${schema}".` : "";
    const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";
    const percentileSelects = `PERCENTILE_CONT(ARRAY[${pctiles.map((p) => String(p)).join(", ")}]) WITHIN GROUP (ORDER BY "${column}") as pct_values`;

    if (groupBy !== undefined) {
      validateIdentifier(groupBy);
      return await fetchGroupedPercentiles(
        adapter,
        schemaName,
        schemaPrefix,
        table,
        column,
        groupBy,
        whereClause,
        percentileSelects,
        pctiles,
        queryParams,
        _percentileScaleWarning,
        limit,
      );
    }

    const result = await executeReadOnlyQuery(
      adapter,
      `SELECT ${percentileSelects} FROM ${schemaPrefix}"${table}" ${whereClause}`,
      ...(queryParams !== undefined && queryParams.length > 0
        ? [queryParams]
        : []),
    );
    return {
      success: true,
      table: `${schemaName}.${table}`,
      column,
      percentiles: mapPercentilesRow(result.rows?.[0] ?? {}, pctiles),
      ...(_percentileScaleWarning ? { warning: _percentileScaleWarning } : {}),
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_stats_percentiles",
    });
  }
}

/**
 * Calculate percentiles
 */
export function createStatsPercentilesTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_stats_percentiles",
    description:
      "Calculate percentiles (quartiles, custom percentiles) for a numeric column. Use groupBy to get percentiles per category.",
    group: "stats",
    inputSchema: StatsPercentilesSchemaBase.partial(), // Base schema for MCP visibility
    outputSchema: PercentilesOutputSchema,
    annotations: readOnly("Percentiles"),
    icons: getToolIcons("stats", readOnly("Percentiles")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleStatsPercentiles(adapter, params),
  };
}
