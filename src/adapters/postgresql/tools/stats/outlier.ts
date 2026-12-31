/**
 * PostgreSQL Statistics Tools - Outlier Detection
 *
 * Detect statistical outliers using IQR or Z-score methods.
 * 1 tool total.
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
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import { validateNumericColumn } from "./validators.js";
import { ValidationError } from "../../../../types/errors.js";
import { asString } from "../../../../utils/type-guards.js";
import {
  StatsOutliersSchemaBase,
  StatsOutliersSchema,
  StatsOutliersOutputSchema,
} from "../../schemas/stats/advanced.js";

export function createStatsOutliersTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_stats_outliers",
    description:
      "Detect statistical outliers in a numeric column using IQR (interquartile range) or Z-score method. IQR is robust against non-normal distributions.",
    group: "stats",
    inputSchema: StatsOutliersSchemaBase.partial(),
    outputSchema: StatsOutliersOutputSchema,
    annotations: readOnly("Outlier Detection"),
    icons: getToolIcons("stats", readOnly("Outlier Detection")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = StatsOutliersSchema.parse(params);

        const { table, column, schema, where } = parsed;
        const method = parsed.method ?? "iqr";
        const maxOutliers =
          typeof parsed.maxOutliers === "number" &&
          Number.isFinite(parsed.maxOutliers)
            ? Math.trunc(parsed.maxOutliers)
            : 50;
        if (maxOutliers <= 0 || maxOutliers > 1000) {
          throw new ValidationError(
            "Parameter 'maxOutliers' must be between 1 and 1000.",
          );
        }
        const limit =
          typeof parsed.limit === "number" &&
          Number.isFinite(parsed.limit) &&
          parsed.limit > 0
            ? Math.min(Math.trunc(parsed.limit), 10000)
            : 10000;
        if (
          parsed.threshold !== undefined &&
          (typeof parsed.threshold !== "number" ||
            !Number.isFinite(parsed.threshold) ||
            parsed.threshold <= 0)
        ) {
          throw new ValidationError(
            "Parameter 'threshold' must be a positive finite number.",
          );
        }

        const schemaName =
          schema !== undefined && schema.trim() !== "" ? schema : "public";
        const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";

        await validateNumericColumn(adapter, table, column, schemaName);

        const qualifiedTable = sanitizeTableName(table, schemaName);
        const quotedColumn = sanitizeIdentifier(column);

        if (method === "zscore") {
          return await detectZScoreOutliers(
            adapter,
            { qualifiedTable, quotedColumn, whereClause },
            typeof parsed.threshold === "number" ? parsed.threshold : 3,
            limit,
            maxOutliers,
          );
        }

        return await detectIqrOutliers(
          adapter,
          { qualifiedTable, quotedColumn, whereClause },
          typeof parsed.threshold === "number" ? parsed.threshold : 1.5,
          limit,
          maxOutliers,
        );
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_stats_outliers",
        });
      }
    },
  };
}


interface QueryParts {
  qualifiedTable: string;
  quotedColumn: string;
  whereClause: string;
}

async function detectZScoreOutliers(
  adapter: PostgresAdapter,
  parts: QueryParts,
  threshold: number,
  limit: number,
  maxOutliers: number,
): Promise<Record<string, unknown>> {
  const effectiveMax = Math.min(limit, maxOutliers);
  const { qualifiedTable, quotedColumn, whereClause } = parts;

  const statsSql = `
    SELECT
      AVG(${quotedColumn})::float8 AS mean,
      STDDEV_SAMP(${quotedColumn})::float8 AS stddev,
      COUNT(${quotedColumn}) AS total_count
    FROM ${qualifiedTable}
    ${whereClause}
  `;
  const statsResult = await executeReadOnlyQuery(adapter, statsSql);
  const statsRow = statsResult.rows?.[0];

  if (statsRow?.["mean"] == null || statsRow["stddev"] == null) {
    return {
      success: true, method: "zscore", outlierCount: 0,
      totalRows: Number(statsRow?.["total_count"] ?? 0),
      stats: { mean: statsRow?.["mean"] != null ? Number(statsRow["mean"]) : 0, stdDev: 0, lowerBound: 0, upperBound: 0 },
    };
  }

  const mean = Number(statsRow["mean"]);
  const stdDev = Number(statsRow["stddev"]);
  const totalRows = Number(statsRow?.["total_count"] ?? 0);

  if (stdDev === 0) {
    return {
      success: true,
      method: "zscore",
      stats: { mean, stdDev: 0, lowerBound: mean, upperBound: mean },
      outlierCount: 0,
      totalRows,
    };
  }

  const lowerBound = mean - threshold * stdDev;
  const upperBound = mean + threshold * stdDev;
  if (!Number.isFinite(lowerBound) || !Number.isFinite(upperBound)) {
    throw new ValidationError(
      "Computed outlier bounds overflowed finite numeric range; reduce 'threshold'.",
    );
  }

  // Find outliers — SARGable range predicate outside [lowerBound, upperBound]
  const outlierSql = `
    SELECT ${quotedColumn} AS value, ctid::text, COUNT(*) OVER () AS total_outliers
    FROM ${qualifiedTable}
    ${whereClause ? `WHERE (${whereClause.replace(/^WHERE\s+/i, "")}) AND` : "WHERE"}
      (${quotedColumn} < ${String(lowerBound)} OR ${quotedColumn} > ${String(upperBound)})
    ORDER BY ABS(${quotedColumn} - ${String(mean)}) DESC
    LIMIT ${String(effectiveMax)}
  `;

  const outlierResult = await executeReadOnlyQuery(adapter, outlierSql);
  const rawRows = outlierResult.rows ?? [];
  const totalOutliers =
    rawRows.length > 0 ? Number(rawRows[0]?.["total_outliers"] ?? rawRows.length) : 0;
  const outliers = rawRows.map((row) => ({
    value: Number(row["value"]),
    ctid: asString(row["ctid"]),
  }));

  const truncated = totalOutliers > effectiveMax;

  const response: Record<string, unknown> = {
    success: true,
    method: "zscore",
    stats: { mean, stdDev, lowerBound, upperBound },
    outlierCount: outliers.length,
    totalRows,
    outliers,
  };

  if (truncated) {
    response["truncated"] = true;
    response["totalOutliers"] = totalOutliers;
  }

  return response;
}


async function detectIqrOutliers(
  adapter: PostgresAdapter,
  parts: QueryParts,
  multiplier: number,
  limit: number,
  maxOutliers: number,
): Promise<Record<string, unknown>> {
  const effectiveMax = Math.min(limit, maxOutliers);
  const { qualifiedTable, quotedColumn, whereClause } = parts;

  // Get Q1, Q3, and count in a single ordered-set sort
  const statsSql = `
    SELECT
      PERCENTILE_CONT(ARRAY[0.25, 0.75]) WITHIN GROUP (ORDER BY ${quotedColumn}) AS quartiles,
      COUNT(${quotedColumn}) AS total_count
    FROM ${qualifiedTable}
    ${whereClause}
  `;
  const statsResult = await executeReadOnlyQuery(adapter, statsSql);
  const statsRow = statsResult.rows?.[0];
  const quartiles = Array.isArray(statsRow?.["quartiles"])
    ? (statsRow["quartiles"] as unknown[])
    : null;
  const rawQ1 = quartiles !== null ? quartiles[0] : statsRow?.["q1"];
  const rawQ3 = quartiles !== null ? quartiles[1] : statsRow?.["q3"];

  if (rawQ1 == null || rawQ3 == null) {
    return {
      success: true,
      method: "iqr",
      outlierCount: 0,
      totalRows: 0,
      stats: { q1: 0, q3: 0, iqr: 0, lowerBound: 0, upperBound: 0 },
    };
  }

  const q1 = Number(rawQ1);
  const q3 = Number(rawQ3);
  const iqr = q3 - q1;
  const totalRows = Number(statsRow?.["total_count"] ?? 0);

  const lowerBound = q1 - multiplier * iqr;
  const upperBound = q3 + multiplier * iqr;
  if (!Number.isFinite(lowerBound) || !Number.isFinite(upperBound)) {
    throw new ValidationError(
      "Computed outlier bounds overflowed finite numeric range; reduce 'threshold'.",
    );
  }

  const outlierSql = `
    SELECT ${quotedColumn} AS value, ctid::text, COUNT(*) OVER () AS total_outliers
    FROM ${qualifiedTable}
    ${whereClause ? `WHERE (${whereClause.replace(/^WHERE\s+/i, "")}) AND` : "WHERE"}
      (${quotedColumn} < ${String(lowerBound)} OR ${quotedColumn} > ${String(upperBound)})
    ORDER BY ABS(${quotedColumn} - ${String((q1 + q3) / 2)}) DESC
    LIMIT ${String(effectiveMax)}
  `;

  const outlierResult = await executeReadOnlyQuery(adapter, outlierSql);
  const rawRows = outlierResult.rows ?? [];
  const totalOutliers =
    rawRows.length > 0 ? Number(rawRows[0]?.["total_outliers"] ?? rawRows.length) : 0;
  const outliers = rawRows.map((row) => ({
    value: Number(row["value"]),
    ctid: asString(row["ctid"]),
  }));

  const truncated = totalOutliers > effectiveMax;

  const response: Record<string, unknown> = {
    success: true,
    method: "iqr",
    stats: { q1, q3, iqr, lowerBound, upperBound },
    outlierCount: outliers.length,
    totalRows,
    outliers,
  };

  if (truncated) {
    response["truncated"] = true;
    response["totalOutliers"] = totalOutliers;
  }

  return response;
}
