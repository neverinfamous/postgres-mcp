/**
 * PostgreSQL pgvector - Search & Analysis
 *
 * High-level search and analysis: hybridSearch (re-exports performance tool).
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { ValidationError } from "../../../../types/index.js";
import {
  quoteCatalogIdentifier,
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { asOptionalString, asString } from "../../../../utils/type-guards.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { checkTableAndColumn } from "./data.js";
import { parseSchemaAndTable } from "./data-insert-helpers.js";
import {
  HybridSearchOutputSchema,
  HybridSearchSchemaBase,
  HybridSearchSchema,
} from "../../schemas/index.js";

export { createVectorPerformanceTool } from "./performance.js";

interface HybridSearchParsed {
  table: string;
  vectorColumn: string;
  textColumn?: string | undefined;
  vector?: number[] | undefined;
  textQuery?: string | undefined;
  vectorWeight?: number | undefined;
  limit?: number | undefined;
  select?: string[] | undefined;
}

function validateHybridSearchInput(
  parsed: HybridSearchParsed,
): Record<string, unknown> | null {
  const requiredParams = [
    "table",
    "vectorColumn",
    "textColumn",
    "vector",
    "textQuery",
  ];
  if (parsed.table === "") {
    return {
      success: false,
      error: "table (or tableName) parameter is required",
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion: "Check the input parameters match the expected schema.",
      recoverable: false,
      requiredParams,
    };
  }
  if (parsed.vectorColumn === "") {
    return {
      success: false,
      error: "vectorColumn (or vectorCol) parameter is required",
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion: "Check the input parameters match the expected schema.",
      recoverable: false,
      requiredParams,
    };
  }
  if (!parsed.textColumn) {
    return {
      success: false,
      error: "Validation error: textColumn is required",
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion: "Check the input parameters match the expected schema.",
      recoverable: false,
    };
  }
  if (!parsed.vector || !Array.isArray(parsed.vector)) {
    return {
      success: false,
      error: "Validation error: vector is required",
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion: "Check the input parameters match the expected schema.",
      recoverable: false,
    };
  }
  if (!parsed.textQuery) {
    return {
      success: false,
      error: "Validation error: textQuery is required",
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion: "Check the input parameters match the expected schema.",
      recoverable: false,
    };
  }
  return null;
}

interface TableColumnMeta {
  column_name: string;
  data_type: string;
  udt_name: string;
}

function resolveHybridTextExpressionFromCols(
  columns: readonly TableColumnMeta[],
  vectorColumn: string,
  textColumn: string,
):
  | { ok: true; textExpr: string }
  | { ok: false; error: Record<string, unknown> } {
  const colType = columns.find((c) => c.column_name === vectorColumn);
  const vecUdt = asOptionalString(colType?.udt_name);
  const vecDataType = asOptionalString(colType?.data_type);

  if (vecUdt === "tsvector" || vecDataType === "tsvector") {
    return {
      ok: false,
      error: {
        success: false,
        error: `Column '${sanitizeLogText(vectorColumn)}' is tsvector, not vector. For hybrid search, vectorColumn must be a pgvector column (type 'vector'). Use textColumn for text search.`,
        code: "INVALID_COLUMN_TYPE",
        category: "validation",
        suggestion:
          "Specify a different vector column, or check your table structure with pg_describe_table",
        recoverable: false,
      },
    };
  }

  if (vecUdt !== "vector" && colType !== undefined) {
    const actualType = vecUdt ?? vecDataType ?? "unknown";
    return {
      ok: false,
      error: {
        success: false,
        error: `Column '${sanitizeLogText(vectorColumn)}' has type '${sanitizeLogText(actualType)}', not 'vector'. Hybrid search requires a pgvector column.`,
        code: "INVALID_COLUMN_TYPE",
        category: "validation",
        columnType: actualType,
        recoverable: false,
      },
    };
  }

  const textColType = columns.find((c) => c.column_name === textColumn);
  const isTsvector =
    asOptionalString(textColType?.udt_name) === "tsvector" ||
    asOptionalString(textColType?.data_type) === "tsvector";

  const quotedTextCol = sanitizeIdentifier(textColumn);
  return {
    ok: true,
    textExpr: isTsvector
      ? quotedTextCol
      : `to_tsvector('english', ${quotedTextCol})`,
  };
}

function mapHybridQueryError(
  error: unknown,
  resolvedTable: string,
  schemaName: string,
  vectorColumn: string,
  textColumn: string,
  providedDim: number,
): Record<string, unknown> {
  if (!(error instanceof Error)) {
    return formatHandlerErrorResponse(error, { tool: "pg_hybrid_search" });
  }
  const colMatch = /column "([^"]+)" does not exist/.exec(error.message);
  if (colMatch) {
    const missingCol = colMatch[1] ?? "";
    const paramName =
      missingCol === textColumn
        ? "textColumn"
        : missingCol === vectorColumn
          ? "vectorColumn"
          : "column";
    return {
      success: false,
      error: `Column '${sanitizeLogText(missingCol)}' does not exist in table '${sanitizeLogText(resolvedTable)}'`,
      code: "COLUMN_NOT_FOUND",
      category: "validation",
      parameterWithIssue: paramName,
      suggestion: "Use pg_describe_table to find available columns",
      recoverable: false,
    };
  }
  const dimMatch = /different vector dimensions (\d+) and (\d+)/.exec(
    error.message,
  );
  if (dimMatch) {
    const dim1 = parseInt(dimMatch[1] ?? "0", 10);
    const dim2 = parseInt(dimMatch[2] ?? "0", 10);
    const expectedDim = dim1 === providedDim ? dim2 : dim1;
    return {
      success: false,
      error: `Vector dimension mismatch: column expects ${String(expectedDim)} dimensions, but you provided ${String(providedDim)} dimensions.`,
      code: "DIMENSION_MISMATCH",
      category: "query",
      expectedDimensions: expectedDim,
      providedDimensions: providedDim,
      suggestion:
        "Ensure your query vector has the same dimensions as the column.",
      recoverable: false,
    };
  }
  const relationMatch = /relation "([^"]+)" does not exist/.exec(error.message);
  if (relationMatch) {
    return {
      success: false,
      error: `Table "${sanitizeLogText(relationMatch[1] ?? "")}" does not exist in schema "${sanitizeLogText(schemaName)}". Use pg_list_tables to see available tables.`,
      code: "TABLE_NOT_FOUND",
      category: "resource",
      suggestion: "Use pg_list_tables to find available tables",
      recoverable: false,
    };
  }
  return formatHandlerErrorResponse(error, { tool: "pg_hybrid_search" });
}

function resolveHybridSelectColsFromCols(
  columns: readonly TableColumnMeta[],
  select: string[] | undefined,
): string {
  if (select !== undefined && select.length > 0) {
    return select.map((c) => `t.${sanitizeIdentifier(c)}`).join(", ");
  }
  const cols = columns
    .filter((c) => c.udt_name !== "vector")
    .map((c) => c.column_name);
  return cols.length > 0
    ? cols.map((c) => `t.${quoteCatalogIdentifier(c)}`).join(", ")
    : "t.*";
}

// [INVARIANT]: Joins on system column ctid within a single statement snapshot and over-fetches limitVal * 3 per branch before weighted FULL OUTER JOIN fusion.
function buildHybridSearchSql(
  tableName: string,
  vectorColumn: string,
  textExpr: string,
  selectCols: string,
  vectorWeight: number,
  textWeight: number,
  limitVal: number,
): string {
  const quotedVecCol = sanitizeIdentifier(vectorColumn);
  return `
    WITH vector_scores AS (
      SELECT ctid, 1 - (${quotedVecCol} <=> $2::vector) as vector_score
      FROM ${tableName}
      WHERE ${quotedVecCol} IS NOT NULL
      ORDER BY ${quotedVecCol} <=> $2::vector
      LIMIT ${String(limitVal * 3)}
    ),
    text_scores AS (
      SELECT ctid, ts_rank(${textExpr}, plainto_tsquery($1)) as text_score
      FROM ${tableName}
      WHERE ${textExpr} @@ plainto_tsquery($1)
      ORDER BY text_score DESC
      LIMIT ${String(limitVal * 3)}
    ),
    top_ctids AS (
      SELECT
        COALESCE(v.ctid, ts.ctid) as ctid,
        COALESCE(v.vector_score, 0) * ${String(vectorWeight)} +
        COALESCE(ts.text_score, 0) * ${String(textWeight)} as combined_score,
        COALESCE(v.vector_score, 0) as vector_score,
        COALESCE(ts.text_score, 0) as text_score
      FROM vector_scores v
      FULL OUTER JOIN text_scores ts ON v.ctid = ts.ctid
      ORDER BY combined_score DESC
      LIMIT ${String(limitVal)}
    )
    SELECT
      ${selectCols},
      c.combined_score,
      c.vector_score,
      c.text_score
    FROM top_ctids c
    JOIN ${tableName} t ON t.ctid = c.ctid
    ORDER BY c.combined_score DESC
  `;
}

function parseHybridNumericOptions(
  vector: number[],
  rawWeight: number | undefined,
  rawLimit: number | undefined,
): { vectorWeight: number; textWeight: number; limitVal: number } {
  if (!vector.every((n) => typeof n === "number" && Number.isFinite(n))) {
    throw new ValidationError("vector must contain only finite numbers");
  }
  const vectorWeight = rawWeight ?? 0.5;
  if (!Number.isFinite(vectorWeight) || vectorWeight < 0 || vectorWeight > 1) {
    throw new ValidationError("vectorWeight must be between 0 and 1");
  }
  const limitVal = rawLimit ?? 10;
  if (!Number.isSafeInteger(limitVal) || limitVal < 1 || limitVal > 1000) {
    throw new ValidationError("limit must be an integer between 1 and 1000");
  }
  const textWeight = Math.round((1 - vectorWeight) * 1000) / 1000;
  return { vectorWeight, textWeight, limitVal };
}

async function handleHybridSearch(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = HybridSearchSchema.parse(params);
    const inputErr = validateHybridSearchInput(parsed);
    if (inputErr !== null) return inputErr;

    const textColumn = parsed.textColumn ?? "";
    const vector = parsed.vector ?? [];
    const textQuery = parsed.textQuery ?? "";

    const { resolvedTable, resolvedSchema } = parseSchemaAndTable(
      parsed.table,
      parsed.schema,
    );
    const schemaName =
      resolvedSchema !== undefined && resolvedSchema.trim() !== ""
        ? resolvedSchema.trim()
        : "public";
    const tableName = sanitizeTableName(resolvedTable, schemaName);

    const allColsResult = await adapter.executeQuery(
      `SELECT column_name, data_type, udt_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 ORDER BY ordinal_position`,
      [schemaName, resolvedTable],
    );
    const tableColumns: TableColumnMeta[] = (allColsResult.rows ?? []).map((r) => ({
      column_name: asString(r["column_name"]),
      data_type: asString(r["data_type"]),
      udt_name: asString(r["udt_name"]),
    }));
    if (!tableColumns.some((c) => c.column_name === parsed.vectorColumn)) {
      const existenceError = await checkTableAndColumn(adapter, resolvedTable, parsed.vectorColumn, schemaName);
      if (existenceError !== null) return { success: false, ...existenceError };
    }

    const typeCheck = resolveHybridTextExpressionFromCols(tableColumns, parsed.vectorColumn, textColumn);
    if (!typeCheck.ok) return typeCheck.error;

    const { vectorWeight, textWeight, limitVal } = parseHybridNumericOptions(vector, parsed.vectorWeight, parsed.limit);
    const selectCols = resolveHybridSelectColsFromCols(tableColumns, parsed.select);
    const sql = buildHybridSearchSql(tableName, parsed.vectorColumn, typeCheck.textExpr, selectCols, vectorWeight, textWeight, limitVal);

    try {
      const result = await adapter.executeQuery(sql, [
        textQuery,
        `[${vector.join(",")}]`,
      ]);
      return {
        success: true,
        rows: result.rows,
        count: result.rows?.length ?? 0,
        vectorWeight,
        textWeight,
      };
    } catch (error: unknown) {
      return mapHybridQueryError(
        error,
        resolvedTable,
        schemaName,
        parsed.vectorColumn,
        textColumn,
        vector.length,
      );
    }
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_hybrid_search" });
  }
}

export function createHybridSearchTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_hybrid_search",
    description:
      "Combined vector similarity and full-text search with weighted scoring.",
    group: "vector",
    inputSchema: HybridSearchSchemaBase,
    outputSchema: HybridSearchOutputSchema,
    annotations: readOnly("Hybrid Search"),
    icons: getToolIcons("vector", readOnly("Hybrid Search")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleHybridSearch(adapter, params),
  };
}
