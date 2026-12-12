/**
 * PostgreSQL Text Tools - Core Full-Text Search
 *
 * Core FTS tools: search, rank, headline, and index creation.
 * 4 tools total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";

import { readOnly, write } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { ValidationError } from "../../../../types/errors.js";
import { asOptionalString, isRecord } from "../../../../utils/type-guards.js";
import { runSequential } from "../../../../utils/async-helpers.js";
import {
  sanitizeIdentifier,
  sanitizeIdentifiers,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { checkTableAndColumn } from "../vector/data.js";
import { sanitizeFtsConfig } from "../../../../utils/fts-config.js";
import { buildLimitClause } from "../../../../utils/query-helpers.js";
import {
  TextSearchSchema,
  TextSearchSchemaBase,
  TextRankSchema,
  TextRankSchemaBase,
  HeadlineSchema,
  HeadlineSchemaBase,
  FtsIndexSchema,
  FtsIndexSchemaBase,
  // Output schemas
  TextRowsOutputSchema,
  FtsIndexOutputSchema,
} from "../../schemas/index.js";

function resolveFtsLimit(safeLimit: number | undefined): number {
  if (safeLimit === undefined) return 100;
  if (safeLimit < 0) {
    throw new ValidationError("limit must be non-negative", {
      code: "VALIDATION_ERROR",
    });
  }
  if (safeLimit === 0) {
    throw new ValidationError(
      "limit must be greater than 0 to prevent large payloads. Max limit is 100.",
      { code: "VALIDATION_ERROR" },
    );
  }
  if (safeLimit > 100) {
    throw new ValidationError(
      "limit must not exceed 100 to prevent large payloads",
      { code: "VALIDATION_ERROR" },
    );
  }
  return safeLimit;
}

function getOptionalTxId(params: unknown): string | undefined {
  return isRecord(params)
    ? asOptionalString(params["transactionId"])
    : undefined;
}

function resolveFtsColumns(
  columns: string[] | undefined,
  column: string | undefined,
  errorMessage: string,
): string[] {
  if (columns !== undefined && columns.length > 0) return columns;
  if (column !== undefined) return [column];
  throw new ValidationError(errorMessage);
}

// =============================================================================
// pg_text_search
// =============================================================================

async function handleTextSearch(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = TextSearchSchema.parse(params);
    const cfg = sanitizeFtsConfig(parsed.config ?? "english");
    const cols = resolveFtsColumns(
      parsed.columns,
      parsed.column,
      "Either 'columns' (array) or 'column' (string) is required",
    );
    const resolvedTable = parsed.table ?? parsed.tableName;
    if (!resolvedTable) {
      throw new ValidationError("Either 'table' or 'tableName' is required");
    }
    const tableName = sanitizeTableName(resolvedTable, parsed.schema);
    const insertSchemaName = parsed.schema ?? "public";
    const txId = getOptionalTxId(params);

    const missingResults = await runSequential(cols, async (col) =>
      checkTableAndColumn(adapter, resolvedTable, col, insertSchemaName, txId),
    );
    const missing = missingResults.find((item) => item !== null);
    if (missing !== undefined && missing !== null) {
      return { success: false, ...missing };
    }

    const sanitizedCols = sanitizeIdentifiers(cols);
    const selectCols =
      parsed.select !== undefined && parsed.select.length > 0
        ? sanitizeIdentifiers(parsed.select).join(", ")
        : "*";
    const tsvector = sanitizedCols
      .map((c) => `coalesce(${c}, '')`)
      .join(" || ' ' || ");
    const limitVal = resolveFtsLimit(parsed.limit);
    const limitClause = buildLimitClause(limitVal);

    const sql = `SELECT ${selectCols}, ts_rank_cd(to_tsvector('${cfg}', ${tsvector}), plainto_tsquery('${cfg}', $1)) as rank
                        FROM ${tableName}
                        WHERE to_tsvector('${cfg}', ${tsvector}) @@ plainto_tsquery('${cfg}', $1)
                        ORDER BY rank DESC${limitClause}`;

    const result = await adapter.executeQuery(sql, [parsed.query]);
    const count = result.rows?.length ?? 0;
    const truncated = count === limitVal;
    return {
      success: true,
      rows: result.rows,
      count,
      ...(truncated
        ? {
            truncated: true,
            hint: `Results limited to ${String(limitVal)}. Use a higher limit or refine your query.`,
          }
        : {}),
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_text_search",
    });
  }
}

export function createTextSearchTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_text_search",
    description: "Full-text search using tsvector and tsquery.",
    group: "text",
    inputSchema: TextSearchSchemaBase, // Base schema for MCP visibility
    outputSchema: TextRowsOutputSchema,
    annotations: readOnly("Full-Text Search"),
    icons: getToolIcons("text", readOnly("Full-Text Search")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleTextSearch(adapter, params),
  };
}

// =============================================================================
// pg_text_rank
// =============================================================================

async function handleTextRank(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = TextRankSchema.parse(params);
    const cfg = sanitizeFtsConfig(parsed.config ?? "english");
    const rawNorm =
      parsed.normalization === undefined ? 0 : Number(parsed.normalization);
    if (!Number.isInteger(rawNorm) || rawNorm < 0 || rawNorm > 63) {
      throw new ValidationError(
        "normalization must be an integer bitmask between 0 and 63",
      );
    }
    const norm = rawNorm;
    const cols = resolveFtsColumns(
      parsed.columns,
      parsed.column,
      "Either column or columns parameter is required",
    );
    const resolvedTable = parsed.table ?? parsed.tableName;
    if (!resolvedTable) {
      throw new ValidationError("Either 'table' or 'tableName' is required");
    }
    const tableName = sanitizeTableName(resolvedTable, parsed.schema);
    const sanitizedCols = sanitizeIdentifiers(cols);
    const selectCols =
      parsed.select !== undefined && parsed.select.length > 0
        ? sanitizeIdentifiers(parsed.select).join(", ")
        : "*";
    const tsvector = sanitizedCols
      .map((c) => `coalesce(${c}, '')`)
      .join(" || ' ' || ");
    const limitVal = resolveFtsLimit(parsed.limit);
    const limitClause = buildLimitClause(limitVal);

    const sql = `SELECT ${selectCols}, ts_rank_cd(to_tsvector('${cfg}', ${tsvector}), plainto_tsquery('${cfg}', $1), ${String(norm)}) as rank
                        FROM ${tableName}
                        WHERE to_tsvector('${cfg}', ${tsvector}) @@ plainto_tsquery('${cfg}', $1)
                        ORDER BY rank DESC${limitClause}`;

    const result = await adapter.executeQuery(sql, [parsed.query]);
    const count = result.rows?.length ?? 0;
    const truncated = count === limitVal;
    return {
      success: true,
      rows: result.rows,
      count,
      ...(truncated
        ? {
            truncated: true,
            hint: `Results limited to ${String(limitVal)}. Use a higher limit or refine your query.`,
          }
        : {}),
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_text_rank",
    });
  }
}

export function createTextRankTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_text_rank",
    description:
      "Get relevance ranking for full-text search results. Returns matching rows only with rank score.",
    group: "text",
    inputSchema: TextRankSchemaBase, // Base schema for MCP visibility
    outputSchema: TextRowsOutputSchema,
    annotations: readOnly("Text Rank"),
    icons: getToolIcons("text", readOnly("Text Rank")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleTextRank(adapter, params),
  };
}

// =============================================================================
// pg_text_headline
// =============================================================================

function buildHeadlineOptions(parsed: {
  options?: string | undefined;
  startSel?: string | undefined;
  stopSel?: string | undefined;
  maxWords?: string | number | undefined;
  minWords?: string | number | undefined;
}): string {
  if (parsed.options) return parsed.options;
  const rawMaxWords = Number(parsed.maxWords);
  const maxWords =
    parsed.maxWords === undefined ? 35 : isNaN(rawMaxWords) ? 35 : rawMaxWords;
  const rawMinWords = Number(parsed.minWords);
  const minWords =
    parsed.minWords === undefined ? 15 : isNaN(rawMinWords) ? 15 : rawMinWords;
  return [
    `StartSel=${parsed.startSel ?? "<b>"}`,
    `StopSel=${parsed.stopSel ?? "</b>"}`,
    `MaxWords=${String(maxWords)}`,
    `MinWords=${String(minWords)}`,
  ].join(", ");
}

async function handleTextHeadline(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = HeadlineSchema.parse(params);
    const cfg = sanitizeFtsConfig(parsed.config ?? "english");
    const opts = buildHeadlineOptions(parsed);
    const resolvedTable = parsed.table ?? parsed.tableName;
    if (!resolvedTable) {
      throw new ValidationError("Either 'table' or 'tableName' is required");
    }
    const tableName = sanitizeTableName(resolvedTable, parsed.schema);
    if (!parsed.column || !parsed.query) {
      throw new ValidationError("column and query are required");
    }
    const columnName = sanitizeIdentifier(parsed.column);
    const selectCols =
      parsed.select !== undefined && parsed.select.length > 0
        ? sanitizeIdentifiers(parsed.select).join(", ") + ", "
        : "";
    const limitVal = resolveFtsLimit(parsed.limit);
    const limitClause = buildLimitClause(limitVal);

    const sql = `SELECT ${selectCols}ts_headline('${cfg}', ${columnName}, plainto_tsquery('${cfg}', $1), $2) as headline
                        FROM ${tableName}
                        WHERE to_tsvector('${cfg}', ${columnName}) @@ plainto_tsquery('${cfg}', $1)${limitClause}`;

    const result = await adapter.executeQuery(sql, [parsed.query, opts]);
    const count = result.rows?.length ?? 0;
    const truncated = count === limitVal;
    return {
      success: true,
      rows: result.rows,
      count,
      ...(truncated
        ? {
            truncated: true,
            hint: `Results limited to ${String(limitVal)}. Use a higher limit or refine your query.`,
          }
        : {}),
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_text_headline",
    });
  }
}

export function createTextHeadlineTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_text_headline",
    description:
      "Generate highlighted snippets from full-text search matches. Use select param for stable row identification (e.g., primary key).",
    group: "text",
    inputSchema: HeadlineSchemaBase, // Base schema for MCP visibility
    outputSchema: TextRowsOutputSchema,
    annotations: readOnly("Text Headline"),
    icons: getToolIcons("text", readOnly("Text Headline")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleTextHeadline(adapter, params),
  };
}

// =============================================================================
// pg_create_fts_index
// =============================================================================

export function createFtsIndexTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_create_fts_index",
    description: "Create a GIN index for full-text search on a column.",
    group: "text",
    inputSchema: FtsIndexSchemaBase, // Base schema for MCP visibility
    outputSchema: FtsIndexOutputSchema,
    annotations: write("Create FTS Index"),
    icons: getToolIcons("text", write("Create FTS Index")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = FtsIndexSchema.parse(params);
        const cfg = sanitizeFtsConfig(parsed.config ?? "english");
        // The preprocessor guarantees table is set (converts tableName → table)
        const resolvedTable = parsed.table ?? parsed.tableName;
        if (!resolvedTable) {
          throw new ValidationError(
            "Either 'table' or 'tableName' is required",
          );
        }
        if (!parsed.column) {
          throw new ValidationError("column is required");
        }
        const defaultIndexName = `idx_${resolvedTable}_${parsed.column}_fts`;
        const resolvedIndexName = parsed.name ?? defaultIndexName;
        const indexName = sanitizeIdentifier(resolvedIndexName);
        // Default to IF NOT EXISTS for safer operation (skip existing indexes)
        const useIfNotExists = parsed.ifNotExists !== false;
        const ifNotExists = useIfNotExists ? "IF NOT EXISTS " : "";

        // Build qualified table name with schema support
        const schemaName = parsed.schema ?? "public";
        const tableName = sanitizeTableName(resolvedTable, schemaName);
        const columnName = sanitizeIdentifier(parsed.column);

        // P154: Pre-validate table and columns exist
        const missing = await checkTableAndColumn(
          adapter,
          resolvedTable,
          parsed.column,
          schemaName,
          getOptionalTxId(params),
        );
        if (missing) {
          return { success: false, ...missing };
        }

        // Check if index exists before creation (to accurately report 'skipped')
        let existedBefore = false;
        if (useIfNotExists) {
          const checkResult = await adapter.executeQuery(
            `SELECT 1 FROM pg_indexes WHERE indexname = $1 LIMIT 1`,
            [resolvedIndexName],
          );
          existedBefore = (checkResult.rows?.length ?? 0) > 0;
        }

        const sql = `CREATE INDEX ${ifNotExists}${indexName} ON ${tableName} USING gin(to_tsvector('${cfg}', ${columnName}))`;
        await adapter.executeQuery(sql);

        return {
          success: true,
          index: resolvedIndexName,
          config: cfg,
          skipped: existedBefore,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_create_fts_index",
        });
      }
    },
  };
}
