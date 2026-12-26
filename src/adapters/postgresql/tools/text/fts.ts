/**
 * PostgreSQL Text Tools - Core Full-Text Search
 *
 * Core FTS tools: search, rank, headline, and index creation.
 * Supports query sanitization, cursor pagination, and match facets.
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
import {
  makeBoundedCatalogIndexName,
  sanitizeIdentifier,
  sanitizeIdentifiers,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { checkTableAndColumn } from "../vector/data.js";
import { sanitizeFtsConfig } from "../../../../utils/fts-config.js";
import {
  TextSearchSchema,
  TextSearchSchemaBase,
  TextRankSchema,
  TextRankSchemaBase,
  HeadlineSchema,
  HeadlineSchemaBase,
  FtsIndexSchema,
  FtsIndexSchemaBase,
  TextRowsOutputSchema,
  FtsIndexOutputSchema,
} from "../../schemas/index.js";
import {
  FTS_TOTAL_WINDOW_COL,
  buildFtsPaginationPlan,
  collectPgFtsFacets,
  finalizeFtsRows,
  resolveFtsColumns,
  sanitizePgFtsQuery,
} from "./fts-helpers.js";

function getOptionalTxId(params: unknown): string | undefined {
  return isRecord(params)
    ? asOptionalString(params["transactionId"])
    : undefined;
}

function buildFtsResponse(
  finalized: ReturnType<typeof finalizeFtsRows>,
  limitVal: number,
  facets?: Record<string, number>,
): Record<string, unknown> {
  return {
    success: true,
    rows: finalized.rows,
    count: finalized.count,
    ...(finalized.nextCursor !== undefined
      ? { nextCursor: finalized.nextCursor }
      : {}),
    ...(facets !== undefined ? { facets } : {}),
    ...(finalized.truncated
      ? {
          truncated: true,
          hint: `Results limited to ${String(limitVal)}. Pass cursor: nextCursor to paginate or increase limit.`,
        }
      : {}),
  };
}

// =============================================================================
// pg_text_search
// =============================================================================

async function validateFtsColumns(
  adapter: PostgresAdapter,
  resolvedTable: string,
  cols: readonly string[],
  schema: string,
  txId: string | undefined,
): Promise<Record<string, unknown> | null> {
  if (cols.length === 1 && cols[0] !== undefined) {
    return checkTableAndColumn(adapter, resolvedTable, cols[0], schema, txId);
  }
  if (cols.length <= 1) return null;
  const colCheck = await adapter.executeQuery(
    `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = ANY($3)`,
    [schema, resolvedTable, cols],
  );
  const foundCols = new Set(
    (colCheck.rows ?? []).map((r) => String(r["column_name"])),
  );
  const missingCol = cols.find((c) => !foundCols.has(c));
  return missingCol !== undefined
    ? checkTableAndColumn(adapter, resolvedTable, missingCol, schema, txId)
    : null;
}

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
    const schemaName =
      parsed.schema !== undefined && parsed.schema.trim() !== ""
        ? parsed.schema
        : "public";
    const tableName = sanitizeTableName(resolvedTable, schemaName);
    const txId = getOptionalTxId(params);

    const missing = await validateFtsColumns(
      adapter,
      resolvedTable,
      cols,
      schemaName,
      txId,
    );
    if (missing !== null) {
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
    const plan = buildFtsPaginationPlan(parsed.limit, parsed.cursor);
    const cleanQuery = sanitizePgFtsQuery(parsed.query ?? "");
    const windowCol =
      parsed.includeFacets === true
        ? `, COUNT(*) OVER ()::int AS ${FTS_TOTAL_WINDOW_COL}`
        : "";

    const sql = `SELECT ${selectCols}, ts_rank_cd(to_tsvector('${cfg}', ${tsvector}), plainto_tsquery('${cfg}', $1)) as rank${windowCol}
                        FROM ${tableName}
                        WHERE to_tsvector('${cfg}', ${tsvector}) @@ plainto_tsquery('${cfg}', $1)
                        ORDER BY rank DESC${plan.limitClause}`;

    const result = await adapter.executeQuery(sql, [cleanQuery]);
    const finalized = finalizeFtsRows(result.rows ?? [], plan);
    const facets =
      parsed.includeFacets === true
        ? await collectPgFtsFacets(
            adapter,
            tableName,
            cfg,
            cols,
            sanitizedCols,
            tsvector,
            cleanQuery,
            finalized.windowTotal,
          )
        : undefined;

    return buildFtsResponse(finalized, plan.limitVal, facets);
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_text_search" });
  }
}

export function createTextSearchTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_text_search",
    description:
      "Full-text search using tsvector and tsquery with query sanitization, cursor pagination, and optional match facets.",
    group: "text",
    inputSchema: TextSearchSchemaBase,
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
    const rawNorm = parsed.normalization ?? 0;
    if (!Number.isInteger(rawNorm) || rawNorm < 0 || rawNorm > 63) {
      throw new ValidationError(
        "normalization must be an integer bitmask between 0 and 63",
      );
    }
    const cols = resolveFtsColumns(
      parsed.columns,
      parsed.column,
      "Either column or columns parameter is required",
    );
    const resolvedTable = parsed.table ?? parsed.tableName;
    if (!resolvedTable) {
      throw new ValidationError("Either 'table' or 'tableName' is required");
    }
    const schemaName =
      parsed.schema !== undefined && parsed.schema.trim() !== ""
        ? parsed.schema
        : "public";
    const tableName = sanitizeTableName(resolvedTable, schemaName);
    const sanitizedCols = sanitizeIdentifiers(cols);
    const selectCols =
      parsed.select !== undefined && parsed.select.length > 0
        ? sanitizeIdentifiers(parsed.select).join(", ")
        : "*";
    const tsvector = sanitizedCols
      .map((c) => `coalesce(${c}, '')`)
      .join(" || ' ' || ");
    const plan = buildFtsPaginationPlan(parsed.limit, parsed.cursor);
    const cleanQuery = sanitizePgFtsQuery(parsed.query ?? "");
    const windowCol =
      parsed.includeFacets === true
        ? `, COUNT(*) OVER ()::int AS ${FTS_TOTAL_WINDOW_COL}`
        : "";

    const sql = `SELECT ${selectCols}, ts_rank_cd(to_tsvector('${cfg}', ${tsvector}), plainto_tsquery('${cfg}', $1), ${String(rawNorm)}) as rank${windowCol}
                        FROM ${tableName}
                        WHERE to_tsvector('${cfg}', ${tsvector}) @@ plainto_tsquery('${cfg}', $1)
                        ORDER BY rank DESC${plan.limitClause}`;

    const result = await adapter.executeQuery(sql, [cleanQuery]);
    const finalized = finalizeFtsRows(result.rows ?? [], plan);
    const facets =
      parsed.includeFacets === true
        ? await collectPgFtsFacets(
            adapter,
            tableName,
            cfg,
            cols,
            sanitizedCols,
            tsvector,
            cleanQuery,
            finalized.windowTotal,
          )
        : undefined;

    return buildFtsResponse(finalized, plan.limitVal, facets);
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_text_rank" });
  }
}

export function createTextRankTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_text_rank",
    description:
      "Get relevance ranking for full-text search results with query sanitization, cursor pagination, and optional match facets.",
    group: "text",
    inputSchema: TextRankSchemaBase,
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
    const schemaName =
      parsed.schema !== undefined && parsed.schema.trim() !== ""
        ? parsed.schema
        : "public";
    const tableName = sanitizeTableName(resolvedTable, schemaName);
    if (!parsed.column || !parsed.query) {
      throw new ValidationError("column and query are required");
    }
    const columnName = sanitizeIdentifier(parsed.column);
    const selectCols =
      parsed.select !== undefined && parsed.select.length > 0
        ? sanitizeIdentifiers(parsed.select).join(", ") + ", "
        : "";
    const plan = buildFtsPaginationPlan(parsed.limit, parsed.cursor);
    const cleanQuery = sanitizePgFtsQuery(parsed.query);
    const windowCol =
      parsed.includeFacets === true
        ? `, COUNT(*) OVER ()::int AS ${FTS_TOTAL_WINDOW_COL}`
        : "";

    const sql = `SELECT ${selectCols}ts_headline('${cfg}', ${columnName}, plainto_tsquery('${cfg}', $1), $2) as headline${windowCol}
                        FROM ${tableName}
                        WHERE to_tsvector('${cfg}', ${columnName}) @@ plainto_tsquery('${cfg}', $1)${plan.limitClause}`;

    const result = await adapter.executeQuery(sql, [cleanQuery, opts]);
    const finalized = finalizeFtsRows(result.rows ?? [], plan);
    const facets =
      parsed.includeFacets === true
        ? await collectPgFtsFacets(
            adapter,
            tableName,
            cfg,
            [parsed.column],
            [columnName],
            `coalesce(${columnName}, '')`,
            cleanQuery,
            finalized.windowTotal,
          )
        : undefined;

    return buildFtsResponse(finalized, plan.limitVal, facets);
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_text_headline" });
  }
}

export function createTextHeadlineTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_text_headline",
    description:
      "Generate highlighted snippets from full-text search matches. Supports query sanitization, cursor pagination, and optional match facets.",
    group: "text",
    inputSchema: HeadlineSchemaBase,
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

async function checkFtsIndexTarget(
  adapter: PostgresAdapter,
  schemaName: string,
  indexName: string,
  config: string,
): Promise<Record<string, unknown> | null> {
  // [INVARIANT]: Inspect pg_class.relkind (not pg_indexes) so non-index collisions fail closed.
  const checkResult = await adapter.executeQuery(
    `SELECT c.relkind FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2 LIMIT 1`,
    [schemaName, indexName],
  );
  const existing = checkResult.rows?.[0];
  if (existing === undefined) return null;
  const relkind = asOptionalString(existing["relkind"]) ?? "unknown";
  if (relkind !== "i" && relkind !== "I") {
    return {
      success: false,
      error: `Relation "${indexName}" in schema "${schemaName}" already exists with incompatible type (relkind='${relkind}').`,
      code: "RELATION_CONFLICT",
      category: "validation",
      recoverable: false,
      suggestion:
        "Choose a different index name or drop the conflicting relation.",
    };
  }
  return { success: true, index: indexName, config, skipped: true };
}

export function createFtsIndexTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_create_fts_index",
    description: "Create a GIN index for full-text search on a column.",
    group: "text",
    inputSchema: FtsIndexSchemaBase,
    outputSchema: FtsIndexOutputSchema,
    annotations: write("Create FTS Index"),
    icons: getToolIcons("text", write("Create FTS Index")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = FtsIndexSchema.parse(params);
        const cfg = sanitizeFtsConfig(parsed.config ?? "english");
        const resolvedTable = parsed.table ?? parsed.tableName;
        if (!resolvedTable) {
          throw new ValidationError(
            "Either 'table' or 'tableName' is required",
          );
        }
        if (!parsed.column) {
          throw new ValidationError("column is required");
        }
        const defaultIndexName = makeBoundedCatalogIndexName(
          `idx_${resolvedTable}_${parsed.column}_fts`,
          new Set(),
        );
        const resolvedIndexName = parsed.name ?? defaultIndexName;
        const indexName = sanitizeIdentifier(resolvedIndexName);
        const useIfNotExists = parsed.ifNotExists !== false;
        const ifNotExists = useIfNotExists ? "IF NOT EXISTS " : "";
        const schemaName =
          parsed.schema !== undefined && parsed.schema.trim() !== ""
            ? parsed.schema
            : "public";
        const tableName = sanitizeTableName(resolvedTable, schemaName);
        const columnName = sanitizeIdentifier(parsed.column);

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

        const existedBefore = false;
        if (useIfNotExists) {
          const conflict = await checkFtsIndexTarget(
            adapter,
            schemaName,
            resolvedIndexName,
            cfg,
          );
          if (conflict !== null) return conflict;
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
