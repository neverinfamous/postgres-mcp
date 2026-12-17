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
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import {
  quoteCatalogIdentifier,
  sanitizeIdentifiers,
  validateIdentifier,
} from "../../../../utils/identifiers.js";
import { ValidationError } from "../../../../types/errors.js";
import { asString } from "../../../../utils/type-guards.js";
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

/** Column types that typically contain long content (auto-excluded from top_n) */
const LONG_CONTENT_TYPES = new Set([
  "text",
  "character varying",
  "varchar",
  "bytea",
  "json",
  "jsonb",
  "xml",
]);

/** Numeric types for summary detection */
const NUMERIC_TYPES = new Set([
  "integer",
  "bigint",
  "smallint",
  "numeric",
  "decimal",
  "real",
  "double precision",
  "money",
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
  if (excluded.length > 0) {
    return {
      columnList,
      hint: `Auto-excluded long-content columns: ${excluded.join(", ")}. Use selectColumns to override.`,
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
    const nRaw = parsed.n !== undefined ? Number(parsed.n) : 10;
    const n = Number.isNaN(nRaw) ? 10 : nRaw;
    if (n <= 0) {
      throw new ValidationError("Parameter 'n' must be greater than 0.");
    }
    const finalN = Math.min(n, 100);
    const direction = parsed.direction ?? "desc";
    if (direction !== "asc" && direction !== "desc") {
      throw new ValidationError(`Invalid sort direction: '${String(direction)}'`);
    }
    const schemaName = schema ?? "public";
    validateIdentifier(schemaName);
    validateIdentifier(table);
    validateIdentifier(column);
    const schemaPrefix = schema ? `"${schema}".` : "";
    const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";

    const { columnList, hint } = await resolveTopNColumnList(
      adapter,
      schemaName,
      table,
      selectColumns,
    );

    const sql = `
      SELECT ${columnList}
      FROM ${schemaPrefix}"${table}"
      ${whereClause}
      ORDER BY "${column}" ${direction.toUpperCase()}
      LIMIT ${String(finalN)}
    `;
    const result = await adapter.executeQuery(sql);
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
      "Get the top N rows ranked by a column. Auto-excludes long-content columns (text, json, bytea) from output unless selectColumns is specified. Warning: Using a large 'n' (e.g., > 1000) will result in massive JSON payloads.",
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
        validateIdentifier(schema ?? "public");
        validateIdentifier(table);
        validateIdentifier(column);
        const limitRaw =
          parsed.limit !== undefined ? Number(parsed.limit) : 100;
        const limit = Number.isNaN(limitRaw) ? 100 : limitRaw;
        if (limit <= 0) {
          throw new ValidationError(
            "Parameter 'limit' must be greater than 0.",
          );
        }
        const finalLimit = Math.min(limit, 1000);
        const schemaPrefix = schema ? `"${schema}".` : "";
        const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";

        const sql = `
          SELECT DISTINCT "${column}" AS value
          FROM ${schemaPrefix}"${table}"
          ${whereClause}
          ORDER BY "${column}"
          LIMIT ${String(finalLimit)}
        `;

        const result = await adapter.executeQuery(sql);
        const values = (result.rows ?? []).map((row) => row["value"]);

        let distinctCount = values.length;
        if (values.length === finalLimit) {
          const countSql = `
            SELECT COUNT(DISTINCT "${column}") AS cnt
            FROM ${schemaPrefix}"${table}"
            ${whereClause}
          `;
          const countResult = await adapter.executeQuery(countSql);
          distinctCount = Number(countResult.rows?.[0]?.["cnt"] ?? 0);
        }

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
        validateIdentifier(schema ?? "public");
        validateIdentifier(table);
        validateIdentifier(column);
        const limitRaw = parsed.limit !== undefined ? Number(parsed.limit) : 20;
        const limit = Number.isNaN(limitRaw) ? 20 : limitRaw;
        if (limit <= 0) {
          throw new ValidationError(
            "Parameter 'limit' must be greater than 0.",
          );
        }
        const finalLimit = Math.min(limit, 1000);
        const schemaPrefix = schema ? `"${schema}".` : "";
        const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";

        const sql = `
          SELECT
            "${column}" AS value,
            COUNT(*) AS count,
            ROUND(COUNT(*)::numeric * 100.0 / SUM(COUNT(*)) OVER(), 2) AS percentage
          FROM ${schemaPrefix}"${table}"
          ${whereClause}
          GROUP BY "${column}"
          ORDER BY COUNT(*) DESC
          LIMIT ${String(finalLimit)}
        `;

        const result = await adapter.executeQuery(sql);
        const distribution = (result.rows ?? []).map((row) => ({
          value: row["value"],
          count: Number(row["count"]),
          percentage: Number(row["percentage"]),
        }));

        // Get total distinct count
        const countSql = `
          SELECT COUNT(DISTINCT "${column}") AS cnt
          FROM ${schemaPrefix}"${table}"
          ${whereClause}
        `;
        const countResult = await adapter.executeQuery(countSql);
        const distinctValues = Number(countResult.rows?.[0]?.["cnt"] ?? 0);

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
    const colResult = await adapter.executeQuery(colQuery, [
      schemaName,
      table,
      requestedColumns,
    ]);
    const foundCols = (colResult.rows ?? []).map((r) => ({
      columnName: asString(r["column_name"]),
      dataType: asString(r["data_type"]).toLowerCase(),
    }));

    if (foundCols.length !== requestedColumns.length) {
      const foundNames = new Set(foundCols.map((r) => r.columnName));
      const missing = requestedColumns.filter((c) => !foundNames.has(c));
      throw new ValidationError(`Columns do not exist: ${missing.join(", ")}`);
    }

    const nonNumeric = foundCols.filter((r) => !NUMERIC_TYPES.has(r.dataType));
    if (nonNumeric.length > 0) {
      const invalidNames = nonNumeric.map((r) => r.columnName);
      throw new ValidationError(
        `Columns must be numeric types for summary statistics: ${invalidNames.join(", ")}`,
      );
    }

    return requestedColumns;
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
    const schemaName = schema ?? "public";
    validateIdentifier(schemaName);
    validateIdentifier(table);
    if (parsed.columns) {
      for (const c of parsed.columns) validateIdentifier(c);
    }
    const schemaPrefix = schema ? `"${schema}".` : "";
    const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";

    const tableCheck = await adapter.executeQuery(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
      [schemaName, table],
    );
    if (!tableCheck.rows || tableCheck.rows.length === 0) {
      throw new ValidationError(
        `Table "${schemaName}.${table}" does not exist`,
      );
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

    const selectParts = targetColumns.flatMap((col) => {
      const qCol = quoteCatalogIdentifier(col);
      return [
        `COUNT(${qCol}) AS ${quoteCatalogIdentifier(`${col}_count`)}`,
        `AVG(${qCol})::float8 AS ${quoteCatalogIdentifier(`${col}_avg`)}`,
        `MIN(${qCol})::float8 AS ${quoteCatalogIdentifier(`${col}_min`)}`,
        `MAX(${qCol})::float8 AS ${quoteCatalogIdentifier(`${col}_max`)}`,
        `STDDEV_SAMP(${qCol})::float8 AS ${quoteCatalogIdentifier(`${col}_stddev`)}`,
      ];
    });

    const sql = `
      SELECT ${selectParts.join(",\n            ")}
      FROM ${schemaPrefix}"${table}"
      ${whereClause}
    `;
    const result = await adapter.executeQuery(sql);
    const row = result.rows?.[0];

    const summaries = targetColumns.map((col) => {
      if (!row) {
        return { column: col, error: "No data returned" };
      }
      return {
        column: col,
        count: Number(row[`${col}_count`] ?? 0),
        avg: row[`${col}_avg`] !== null ? Number(row[`${col}_avg`]) : null,
        min: row[`${col}_min`] !== null ? Number(row[`${col}_min`]) : null,
        max: row[`${col}_max`] !== null ? Number(row[`${col}_max`]) : null,
        stddev:
          row[`${col}_stddev`] !== null ? Number(row[`${col}_stddev`]) : null,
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
