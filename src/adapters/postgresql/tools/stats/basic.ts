/**
 * PostgreSQL Statistics Tools - Correlation & Regression
 *
 * Two-column statistical analysis tools.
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
import {
  // Base schemas for MCP visibility
  StatsCorrelationSchemaBase,
  StatsRegressionSchemaBase,
  // Preprocessed schemas for handler parsing
  StatsCorrelationSchema,
  StatsRegressionSchema,
  // Output schemas for MCP structured content
  CorrelationOutputSchema,
  RegressionOutputSchema,
} from "../../schemas/index.js";
import { validateNumericColumn } from "./validators.js";

function interpretCorrelation(corr: number | null): string {
  if (corr === null) return "N/A";
  const absCorr = Math.abs(corr);
  let interpretation: string;
  if (absCorr >= 0.9) interpretation = "Very strong";
  else if (absCorr >= 0.7) interpretation = "Strong";
  else if (absCorr >= 0.5) interpretation = "Moderate";
  else if (absCorr >= 0.3) interpretation = "Weak";
  else interpretation = "Very weak or no correlation";
  interpretation += corr < 0 ? " (negative)" : " (positive)";
  return interpretation;
}

function mapCorrelationRow(row: Record<string, unknown>): {
  correlation: number | null;
  interpretation: string;
  covariancePopulation: number | null;
  covarianceSample: number | null;
  sampleSize: number;
} {
  const corr = row["correlation"] !== null ? Number(row["correlation"]) : null;
  return {
    correlation: corr,
    interpretation: interpretCorrelation(corr),
    covariancePopulation:
      row["covariance_pop"] !== null ? Number(row["covariance_pop"]) : null,
    covarianceSample:
      row["covariance_sample"] !== null
        ? Number(row["covariance_sample"])
        : null,
    sampleSize: Number(row["sample_size"]),
  };
}

const DEFAULT_GROUPED_STATS_LIMIT = 100;
const MAX_GROUPED_STATS_LIMIT = 1000;

function resolveGroupedStatsLimit(limit: number | undefined): number {
  return Math.min(limit ?? DEFAULT_GROUPED_STATS_LIMIT, MAX_GROUPED_STATS_LIMIT);
}

async function fetchGroupedCorrelation(
  adapter: PostgresAdapter,
  schemaName: string,
  schemaPrefix: string,
  table: string,
  column1: string,
  column2: string,
  groupBy: string,
  whereClause: string,
  queryParams: unknown[] | undefined,
  limit: number | undefined,
): Promise<Record<string, unknown>> {
  const effectiveLimit = resolveGroupedStatsLimit(limit);
  const sql = `
    SELECT
      "${groupBy}" as group_key,
      CORR("${column1}", "${column2}")::numeric(10,6) as correlation,
      COVAR_POP("${column1}", "${column2}")::numeric(20,6) as covariance_pop,
      COVAR_SAMP("${column1}", "${column2}")::numeric(20,6) as covariance_sample,
      COUNT(*) as sample_size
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
      ...mapCorrelationRow(row),
    }),
  );
  return {
    success: true,
    table: `${schemaName}.${table}`,
    columns: [column1, column2],
    groupBy,
    groups,
    count: groups.length,
    ...(truncated ? { truncated: true } : {}),
  };
}

async function handleStatsCorrelation(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const {
      table,
      column1,
      column2,
      schema,
      where,
      params: queryParams,
      groupBy,
      limit,
    } = StatsCorrelationSchema.parse(params);
    const schemaName = schema ?? "public";
    const schemaPrefix = schema ? `"${schema}".` : "";
    const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";

    const col1 = column1 ?? "";
    const col2 = column2 ?? "";
    await Promise.all([
      validateNumericColumn(adapter, table, col1, schemaName),
      validateNumericColumn(adapter, table, col2, schemaName),
    ]);

    if (groupBy !== undefined) {
      validateIdentifier(groupBy);
      return await fetchGroupedCorrelation(
        adapter, schemaName, schemaPrefix, table, col1, col2, groupBy, whereClause, queryParams, limit,
      );
    }

    const sql = `
      SELECT
        CORR("${col1}", "${col2}")::numeric(10,6) as correlation,
        COVAR_POP("${col1}", "${col2}")::numeric(20,6) as covariance_pop,
        COVAR_SAMP("${col1}", "${col2}")::numeric(20,6) as covariance_sample,
        COUNT(*) as sample_size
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
    const row = result.rows?.[0];
    if (!row) throw new ValidationError("No correlation data found");

    const response: Record<string, unknown> = {
      success: true,
      table: `${schemaName}.${table}`,
      columns: [column1, column2],
      ...mapCorrelationRow(row),
    };
    if (column1 === column2) {
      response["note"] = "Self-correlation always equals 1.0";
    }
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_stats_correlation",
    });
  }
}

/**
 * Correlation analysis
 */
export function createStatsCorrelationTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_stats_correlation",
    description:
      "Calculate Pearson correlation coefficient between two numeric columns. Use groupBy to get correlation per category.",
    group: "stats",
    inputSchema: StatsCorrelationSchemaBase.partial(), // Base schema for MCP visibility
    outputSchema: CorrelationOutputSchema,
    annotations: readOnly("Correlation Analysis"),
    icons: getToolIcons("stats", readOnly("Correlation Analysis")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleStatsCorrelation(adapter, params),
  };
}

function mapRegressionRow(row: Record<string, unknown>): {
  slope: number | null;
  intercept: number | null;
  rSquared: number | null;
  equation: string;
  avgX: number | null;
  avgY: number | null;
  sampleSize: number;
} {
  const slope = row["slope"] !== null ? Number(row["slope"]) : null;
  const intercept = row["intercept"] !== null ? Number(row["intercept"]) : null;
  const rSquared = row["r_squared"] !== null ? Number(row["r_squared"]) : null;

  let equation = "N/A";
  if (slope !== null && intercept !== null) {
    const sign = intercept >= 0 ? "+" : "-";
    equation = `y = ${slope.toFixed(4)}x ${sign} ${Math.abs(intercept).toFixed(4)}`;
  }

  return {
    slope,
    intercept,
    rSquared,
    equation,
    avgX: row["avg_x"] !== null ? Number(row["avg_x"]) : null,
    avgY: row["avg_y"] !== null ? Number(row["avg_y"]) : null,
    sampleSize: Number(row["sample_size"]),
  };
}

async function fetchGroupedRegression(
  adapter: PostgresAdapter,
  schemaName: string,
  schemaPrefix: string,
  table: string,
  xColumn: string,
  yColumn: string,
  groupBy: string,
  whereClause: string,
  queryParams: unknown[] | undefined,
  limit: number | undefined,
): Promise<Record<string, unknown>> {
  const effectiveLimit = resolveGroupedStatsLimit(limit);
  const sql = `
    SELECT
      "${groupBy}" as group_key,
      REGR_SLOPE("${yColumn}", "${xColumn}")::numeric(20,6) as slope,
      REGR_INTERCEPT("${yColumn}", "${xColumn}")::numeric(20,6) as intercept,
      REGR_R2("${yColumn}", "${xColumn}")::numeric(10,6) as r_squared,
      REGR_AVGX("${yColumn}", "${xColumn}")::numeric(20,6) as avg_x,
      REGR_AVGY("${yColumn}", "${xColumn}")::numeric(20,6) as avg_y,
      REGR_COUNT("${yColumn}", "${xColumn}") as sample_size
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
      regression: mapRegressionRow(row),
    }),
  );
  return {
    success: true,
    table: `${schemaName}.${table}`,
    xColumn,
    yColumn,
    groupBy,
    groups,
    count: groups.length,
    ...(truncated ? { truncated: true } : {}),
  };
}

async function handleStatsRegression(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const {
      table,
      xColumn,
      yColumn,
      schema,
      where,
      params: queryParams,
      groupBy,
      limit,
    } = StatsRegressionSchema.parse(params);
    const schemaName = schema ?? "public";
    const schemaPrefix = schema ? `"${schema}".` : "";
    const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";

    const xCol = xColumn ?? "";
    const yCol = yColumn ?? "";
    await Promise.all([
      validateNumericColumn(adapter, table, xCol, schemaName),
      validateNumericColumn(adapter, table, yCol, schemaName),
    ]);

    if (groupBy !== undefined) {
      validateIdentifier(groupBy);
      return await fetchGroupedRegression(
        adapter, schemaName, schemaPrefix, table, xCol, yCol, groupBy, whereClause, queryParams, limit,
      );
    }

    const sql = `
      SELECT
        REGR_SLOPE("${yCol}", "${xCol}")::numeric(20,6) as slope,
        REGR_INTERCEPT("${yCol}", "${xCol}")::numeric(20,6) as intercept,
        REGR_R2("${yCol}", "${xCol}")::numeric(10,6) as r_squared,
        REGR_AVGX("${yCol}", "${xCol}")::numeric(20,6) as avg_x,
        REGR_AVGY("${yCol}", "${xCol}")::numeric(20,6) as avg_y,
        REGR_COUNT("${yCol}", "${xCol}") as sample_size,
        REGR_SXX("${yCol}", "${xCol}")::numeric(20,6) as sum_squares_x,
        REGR_SYY("${yCol}", "${xCol}")::numeric(20,6) as sum_squares_y,
        REGR_SXY("${yCol}", "${xCol}")::numeric(20,6) as sum_products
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
    const row = result.rows?.[0];
    if (!row) throw new ValidationError("No regression data found");

    const response: Record<string, unknown> = {
      success: true,
      table: `${schemaName}.${table}`,
      xColumn,
      yColumn,
      regression: mapRegressionRow(row),
    };
    if (xColumn === yColumn) {
      response["note"] = "Self-regression always returns slope=1, r²=1";
    }
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_stats_regression",
    });
  }
}

/**
 * Linear regression
 */
export function createStatsRegressionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_stats_regression",
    description:
      "Perform linear regression analysis (y = mx + b) between two columns. Use groupBy to get regression per category.",
    group: "stats",
    inputSchema: StatsRegressionSchemaBase.partial(), // Base schema for MCP visibility
    outputSchema: RegressionOutputSchema,
    annotations: readOnly("Linear Regression"),
    icons: getToolIcons("stats", readOnly("Linear Regression")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleStatsRegression(adapter, params),
  };
}
