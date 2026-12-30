/**
 * PostgreSQL Statistics Tools - Advanced Analysis
 *
 * Top-N, distinct values, frequency distribution, and multi-column summary.
 * 4 tools total.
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
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import {
  quoteCatalogIdentifier,
  sanitizeIdentifiers,
  sanitizeTableName,
  validateIdentifier,
} from "../../../../utils/identifiers.js";
import { ValidationError } from "../../../../types/errors.js";
import { asString } from "../../../../utils/type-guards.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import {
  StatsTopNSchemaBase,
  StatsTopNSchema,
  StatsDistinctSchemaBase,
  StatsDistinctSchema,
  StatsFrequencySchemaBase,
  StatsFrequencySchema,
  StatsSummarySchemaBase,
  StatsSummarySchema,
  StatsTopNOutputSchema,
  StatsDistinctOutputSchema,
  StatsFrequencyOutputSchema,
  StatsSummaryOutputSchema,
} from "../../schemas/stats/advanced.js";

const LONG_CONTENT_TYPES = new Set([
  "text",
  "character varying",
  "varchar",
  "bytea",
  "json",
  "jsonb",
  "xml",
]);

const NUMERIC_TYPES = new Set([
  "integer",
  "bigint",
  "smallint",
  "numeric",
  "decimal",
  "real",
  "double precision",
]);

async function resolveTopNColumnList(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
  selectColumns: string[] | undefined,
): Promise<{ columnList: string; hint?: string }> {
  if (selectColumns && selectColumns.length > 0) {
    return { columnList: sanitizeIdentifiers(selectColumns).join(", ") };
  }
  const colQuery = `
    SELECT column_name, data_type
    FROM information_schema.columns
    WHERE table_schema = $1 AND table_name = $2
    ORDER BY ordinal_position
  `;
  const colResult = await adapter.executeQuery(colQuery, [schemaName, table]);
  const excluded: string[] = [];
  const included: string[] = [];

  for (const col of colResult.rows ?? []) {
    const colName = asString(col["column_name"]);
    const dataType = asString(col["data_type"]).toLowerCase();
    if (LONG_CONTENT_TYPES.has(dataType)) {
      excluded.push(colName);
    } else {
      included.push(colName);
    }
  }

  const columnList =
    included.length > 0
      ? included.map((c) => quoteCatalogIdentifier(c)).join(", ")
      : "*";
  if (excluded.length > 0 && included.length > 0) {
    const nonce = createResponseFenceNonce();
    return {
      columnList,
      hint: `Auto-excluded long-content columns: ${excluded.map((c) => fenceMetadataIdentifier(c, nonce)).join(", ")}. Use selectColumns to override.`,
    };
  }
  return { columnList };
}

async function handleStatsTopN(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = StatsTopNSchema.parse(params);
    const { table, column, schema, where, selectColumns } = parsed;
    const n = parsed.n ?? 10;
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new ValidationError("Parameter 'n' must be a positive integer.");
    }
    const finalN = Math.min(n, 100);
    const direction = parsed.direction ?? "desc";
    if (direction !== "asc" && direction !== "desc") {
      throw new ValidationError(`Invalid sort direction: '${String(direction)}'`);
    }
    const schemaName = schema !== undefined && schema.trim() !== "" ? schema.trim() : "public";
    validateIdentifier(schemaName);
    validateIdentifier(table);
    validateIdentifier(column);
    const tableRef = sanitizeTableName(table, schemaName);
    const quotedCol = quoteCatalogIdentifier(column);
    const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";

    const { columnList, hint } = await resolveTopNColumnList(
      adapter,
      schemaName,
      table,
      selectColumns,
    );

    const sql = `
      SELECT ${columnList}
      FROM ${tableRef}
      ${whereClause}
      ORDER BY ${quotedCol} ${direction.toUpperCase()}
      LIMIT ${String(finalN)}
    `;
    const result = await executeReadOnlyQuery(adapter, sql);
    const rows = result.rows ?? [];

    const response: Record<string, unknown> = {
      success: true,
      column,
      direction,
      count: rows.length,
    };
    if (rows.length > 0) {
      response["rows"] = rows;
    }
    if (hint !== undefined) {
      response["hint"] = hint;
    }
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_stats_top_n" });
  }
}

export function createStatsTopNTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_stats_top_n",
    description:
      "Get the top N rows ranked by a column (default 10, capped at 100). Auto-excludes long-content columns (text, json, bytea) from output unless selectColumns is specified.",
    group: "stats",
    inputSchema: StatsTopNSchemaBase.partial(),
    outputSchema: StatsTopNOutputSchema,
    annotations: readOnly("Top N Values"),
    icons: getToolIcons("stats", readOnly("Top N Values")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleStatsTopN(adapter, params),
  };
}

export function createStatsDistinctTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_stats_distinct",
    description:
      "Get distinct values from a column with count. Useful for understanding cardinality and unique value distribution.",
    group: "stats",
    inputSchema: StatsDistinctSchemaBase.partial(),
    outputSchema: StatsDistinctOutputSchema,
    annotations: readOnly("Distinct Values"),
    icons: getToolIcons("stats", readOnly("Distinct Values")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = StatsDistinctSchema.parse(params);

        const { table, column, schema, where } = parsed;
        const schemaName = schema !== undefined && schema.trim() !== "" ? schema.trim() : "public";
        validateIdentifier(schemaName);
        validateIdentifier(table);
        validateIdentifier(column);
        const limit = parsed.limit ?? 100;
        if (!Number.isSafeInteger(limit) || limit <= 0) {
          throw new ValidationError(
            "Parameter 'limit' must be a positive integer.",
          );
        }
        const finalLimit = Math.min(limit, 1000);
        const tableRef = sanitizeTableName(table, schemaName);
        const quotedCol = quoteCatalogIdentifier(column);
        const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";

        const sql = `
          SELECT ${quotedCol} AS value,
                 COUNT(*) OVER () AS total_distinct
          FROM ${tableRef}
          ${whereClause}
          GROUP BY ${quotedCol}
          ORDER BY ${quotedCol}
          LIMIT ${String(finalLimit)}
        `;

        const result = await executeReadOnlyQuery(adapter, sql);
        const rows = result.rows ?? [];
        const values = rows.map((row) => row["value"]);
        const distinctCount =
          rows.length > 0 ? Number(rows[0]?.["total_distinct"] ?? rows.length) : 0;

        return {
          success: true,
          column,
          distinctCount,
          values,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_stats_distinct",
        });
      }
    },
  };
}

export function createStatsFrequencyTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_stats_frequency",
    description:
      "Get value frequency distribution (count per unique value) ordered by frequency descending. Shows the most common values first.",
    group: "stats",
    inputSchema: StatsFrequencySchemaBase.partial(),
    outputSchema: StatsFrequencyOutputSchema,
    annotations: readOnly("Frequency Distribution"),
    icons: getToolIcons("stats", readOnly("Frequency Distribution")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = StatsFrequencySchema.parse(params);

        const { table, column, schema, where } = parsed;
        const schemaName = schema !== undefined && schema.trim() !== "" ? schema.trim() : "public";
        validateIdentifier(schemaName);
        validateIdentifier(table);
        validateIdentifier(column);
        const limit = parsed.limit ?? 20;
        if (!Number.isSafeInteger(limit) || limit <= 0) {
          throw new ValidationError(
            "Parameter 'limit' must be a positive integer.",
          );
        }
        const finalLimit = Math.min(limit, 1000);
        const tableRef = sanitizeTableName(table, schemaName);
        const quotedCol = quoteCatalogIdentifier(column);
        const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";

        const sql = `
          SELECT
            ${quotedCol} AS value,
            COUNT(*) AS count,
            ROUND(COUNT(*)::numeric * 100.0 / SUM(COUNT(*)) OVER(), 2) AS percentage,
            COUNT(*) OVER () AS total_distinct
          FROM ${tableRef}
          ${whereClause}
          GROUP BY ${quotedCol}
          ORDER BY COUNT(*) DESC
          LIMIT ${String(finalLimit)}
        `;

        const result = await executeReadOnlyQuery(adapter, sql);
        const rows = result.rows ?? [];
        const distribution = rows.map((row) => ({
          value: row["value"],
          count: Number(row["count"]),
          percentage: Number(row["percentage"]),
        }));

        const distinctValues =
          rows.length > 0 ? Number(rows[0]?.["total_distinct"] ?? rows.length) : 0;

        return {
          success: true,
          column,
          distinctValues,
          distribution,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_stats_frequency",
        });
      }
    },
  };
}

async function resolveSummaryColumns(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
  requestedColumns: string[] | undefined,
): Promise<string[]> {
  if (requestedColumns && requestedColumns.length > 0) {
    const colQuery = `
      SELECT column_name, data_type
      FROM information_schema.columns
      WHERE table_schema = $1
        AND table_name = $2
        AND column_name = ANY($3)
    `;
    const uniqueColumns = [...new Set(requestedColumns)];
    const colResult = await adapter.executeQuery(colQuery, [
      schemaName,
      table,
      uniqueColumns,
    ]);
    const foundCols = (colResult.rows ?? []).map((r) => ({
      columnName: asString(r["column_name"]),
      dataType: asString(r["data_type"]).toLowerCase(),
    }));

    if (foundCols.length !== uniqueColumns.length) {
      const foundNames = new Set(foundCols.map((r) => r.columnName));
      const missing = uniqueColumns.filter((c) => !foundNames.has(c));
      throw new ValidationError(`Columns do not exist: ${missing.join(", ")}`);
    }

    const nonNumeric = foundCols.filter((r) => !NUMERIC_TYPES.has(r.dataType));
    if (nonNumeric.length > 0) {
      const invalidNames = nonNumeric.map((r) => r.columnName);
      throw new ValidationError(
        `Columns must be numeric types for summary statistics: ${invalidNames.join(", ")}`,
      );
    }

    return uniqueColumns;
  }

  const colQuery = `
    SELECT column_name
    FROM information_schema.columns
    WHERE table_schema = $1
      AND table_name = $2
      AND data_type = ANY($3)
    ORDER BY ordinal_position
  `;
  const colResult = await adapter.executeQuery(colQuery, [
    schemaName,
    table,
    [...NUMERIC_TYPES],
  ]);
  return (colResult.rows ?? []).map((row) => asString(row["column_name"]));
}

async function handleStatsSummary(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = StatsSummarySchema.parse(params);
    const { table, schema, where } = parsed;
    const schemaName = schema !== undefined && schema.trim() !== "" ? schema.trim() : "public";
    validateIdentifier(schemaName);
    validateIdentifier(table);
    if (parsed.columns) {
      for (const c of parsed.columns) validateIdentifier(c);
    }
    const tableRef = sanitizeTableName(table, schemaName);
    const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";

    const tableCheck = await adapter.executeQuery(
      `SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 AND c.relkind IN ('r', 'p', 'v', 'm', 'f')`,
      [schemaName, table],
    );
    if (!tableCheck.rows || tableCheck.rows.length === 0) {
      throw new ValidationError(`Table "${schemaName}.${table}" does not exist`);
    }
    const targetColumns = await resolveSummaryColumns(
      adapter,
      schemaName,
      table,
      parsed.columns,
    );

    if (targetColumns.length === 0) {
      return {
        success: true,
        table: `${schemaName}.${table}`,
        summaries: [],
      };
    }

    const selectParts = targetColumns.flatMap((col, idx) => {
      const qCol = quoteCatalogIdentifier(col);
      const p = `c${String(idx)}`;
      return [
        `COUNT(${qCol}) AS ${p}_count`,
        `AVG(${qCol})::float8 AS ${p}_avg`,
        `MIN(${qCol})::float8 AS ${p}_min`,
        `MAX(${qCol})::float8 AS ${p}_max`,
        `STDDEV_SAMP(${qCol})::float8 AS ${p}_stddev`,
      ];
    });

    const sql = `
      SELECT ${selectParts.join(",\n            ")}
      FROM ${tableRef}
      ${whereClause}
    `;
    const result = await executeReadOnlyQuery(adapter, sql);
    const row = result.rows?.[0];

    const summaries = targetColumns.map((col, idx) => {
      if (!row) {
        return { column: col, error: "No data returned" };
      }
      const p = `c${String(idx)}`;
      return {
        column: col,
        count: Number(row[`${p}_count`] ?? 0),
        avg: row[`${p}_avg`] != null ? Number(row[`${p}_avg`]) : null,
        min: row[`${p}_min`] != null ? Number(row[`${p}_min`]) : null,
        max: row[`${p}_max`] != null ? Number(row[`${p}_max`]) : null,
        stddev:
          row[`${p}_stddev`] != null ? Number(row[`${p}_stddev`]) : null,
      };
    });

    return {
      success: true,
      table: `${schemaName}.${table}`,
      summaries,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_stats_summary",
    });
  }
}

export function createStatsSummaryTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_stats_summary",
    description:
      "Get summary statistics (count, avg, min, max, stddev) for multiple numeric columns. Defaults to all numeric columns if none specified.",
    group: "stats",
    inputSchema: StatsSummarySchemaBase.partial(),
    outputSchema: StatsSummaryOutputSchema,
    annotations: readOnly("Summary Statistics"),
    icons: getToolIcons("stats", readOnly("Summary Statistics")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleStatsSummary(adapter, params),
  };
}
