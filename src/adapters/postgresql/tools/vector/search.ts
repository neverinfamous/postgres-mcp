/**
 * PostgreSQL pgvector - Search & Index Operations
 *
 * Vector similarity search and index creation tools.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly, write } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse, getPgSqlState } from "../core/error-helpers.js";
import { executeReadOnlyQuery } from "../core/read-only-query.js";
import {
  makeBoundedCatalogIndexName,
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import { checkTableAndColumn, checkVectorColumnType, parseVector, truncateVector } from "./data.js";
import {
  VectorSearchSchemaBase,
  VectorCreateIndexSchemaBase,
  VectorSearchSchema,
  VectorCreateIndexSchema,
  VectorSearchOutputSchema,
  VectorCreateIndexOutputSchema,
} from "../../schemas/index.js";
import { ValidationError } from "../../../../types/errors.js";
import {
  buildProgressContext,
  sendProgress,
} from "../../../../utils/progress-utils.js";

function resolveDistanceExpression(
  columnName: string,
  vectorParamExpr: string,
  metric: string | null | undefined,
): string | null {
  switch (metric) {
    case "cosine":
      return `${columnName} <=> ${vectorParamExpr}`;
    case "inner_product":
      return `${columnName} <#> ${vectorParamExpr}`;
    case "l2":
    case undefined:
    case null:
      return `${columnName} <-> ${vectorParamExpr}`;
    default:
      return null;
  }
}

function truncateVectorRowValues(
  rows: Record<string, unknown>[],
): Record<string, unknown>[] {
  return rows.map((row) => {
    const newRow = { ...row };
    for (const [k, v] of Object.entries(newRow)) {
      if (typeof v === "string" && v.startsWith("[") && v.endsWith("]")) {
        const vec = parseVector(v);
        if (vec) newRow[k] = truncateVector(vec);
      }
    }
    return newRow;
  });
}

function mapDimensionMismatchError(
  error: unknown,
  column: string,
  providedDim: number,
): Record<string, unknown> | null {
  if (!(error instanceof Error)) return null;
  const dimMatch = /different vector dimensions (\d+) and (\d+)/.exec(
    error.message,
  );
  if (!dimMatch) return null;
  const dim1 = parseInt(dimMatch[1] ?? "0", 10);
  const dim2 = parseInt(dimMatch[2] ?? "0", 10);
  const expectedDim = dim1 === providedDim ? dim2 : dim1;
  return {
    success: false,
    error: `Vector dimension mismatch: column '${column}' expects ${String(expectedDim)} dimensions, but you provided ${String(providedDim)} dimensions.`,
    code: "DIMENSION_MISMATCH",
    category: "query",
    expectedDimensions: expectedDim,
    providedDimensions: providedDim,
    suggestion:
      "Ensure your query vector has the same dimensions as the column.",
  };
}

function buildSearchResponse(
  rawRows: Record<string, unknown>[],
  limitVal: number,
  limitWasLowered: boolean,
  metric: string | null | undefined,
  select: string[] | undefined,
  column: string,
): Record<string, unknown> {
  const hasMore = rawRows.length > limitVal;
  const trimmedRows = hasMore ? rawRows.slice(0, limitVal) : rawRows;
  const nullCount = trimmedRows.filter((r) => r["distance"] === null).length;
  const finalRows = truncateVectorRowValues(trimmedRows);

  const response: Record<string, unknown> = {
    success: true,
    rows: finalRows,
    count: finalRows.length,
    metric: metric ?? "l2",
  };
  const hints: string[] = [];
  if (hasMore) {
    response["truncated"] = true;
    hints.push(
      limitWasLowered
        ? `Results truncated to max limit of ${String(limitVal)} rows.`
        : `Results truncated to requested limit of ${String(limitVal)} rows.`,
    );
  }
  if (select === undefined || select.length === 0) {
    hints.push(
      'Results only contain distance. Use select param (e.g., select: ["id", "name"]) to include identifying columns.',
    );
  }
  if (hints.length > 0) response["hint"] = hints.join(" ");
  if (nullCount > 0) {
    response["note"] =
      `${String(nullCount)} result(s) have NULL distance (rows with NULL vectors). Filter with WHERE ${column} IS NOT NULL.`;
  }
  return response;
}

async function verifyVectorSearchTarget(
  adapter: PostgresAdapter,
  table: string,
  column: string,
  vector: unknown,
  schema: string | undefined,
): Promise<
  | { ok: true; tableName: string; columnName: string; vector: number[] }
  | { ok: false; error: Record<string, unknown> }
> {
  if (table === "") {
    throw new ValidationError("table (or tableName) parameter is required");
  }
  if (column === "") {
    throw new ValidationError(
      "column (or col) parameter is required for the vector column name",
    );
  }
  if (!Array.isArray(vector)) {
    throw new ValidationError(
      "vector parameter is required and must be an array of numbers",
    );
  }
  const schemaName = schema ?? "public";
  const colCheck = await checkVectorColumnType(
    adapter,
    table,
    column,
    schemaName,
  );
  if (!colCheck.ok) {
    return colCheck;
  }
  if (!Array.isArray(vector) || !vector.every((v): v is number => typeof v === "number")) {
    throw new ValidationError("vector parameter must be an array of numbers");
  }
  return {
    ok: true,
    tableName: sanitizeTableName(table, schema),
    columnName: sanitizeIdentifier(column),
    vector,
  };
}

async function handleVectorSearch(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const {
      table,
      column,
      vector,
      metric,
      limit,
      select,
      where,
      schema,
      excludeNull,
    } = VectorSearchSchema.parse(params);
    const target = await verifyVectorSearchTarget(
      adapter,
      table,
      column,
      vector,
      schema,
    );
    if (!target.ok) return target.error;

    const requestedLimit = limit ?? 10;
    if (requestedLimit === 0) {
      throw new ValidationError(
        "limit: 0 is not permitted. Please specify a reasonable limit (max 100) or omit for the default limit.",
      );
    }
    const limitWasLowered = requestedLimit > 100;
    const limitVal = limitWasLowered ? 100 : requestedLimit;
    const vectorLiteral = `[${target.vector.join(",")}]`;
    const distanceExpr = resolveDistanceExpression(
      target.columnName,
      "$1::vector",
      metric,
    );
    if (distanceExpr === null) {
      return {
        success: false,
        error: `Validation error: Invalid metric '${String(metric)}'`,
        code: "VALIDATION_ERROR",
        category: "validation",
        suggestion: "Metric must be one of: 'l2', 'cosine', 'inner_product'",
      };
    }

    const selectCols =
      select !== undefined && select.length > 0
        ? select.map((c) => sanitizeIdentifier(c)).join(", ") + ", "
        : "";
    const whereClause = where ? ` AND (${sanitizeWhereClause(where)})` : "";
    const nullFilter =
      excludeNull === true ? ` AND ${target.columnName} IS NOT NULL` : "";
    const sql = `SELECT ${selectCols}${distanceExpr} as distance FROM ${target.tableName} WHERE TRUE${nullFilter}${whereClause} ORDER BY ${distanceExpr} LIMIT ${String(limitVal + 1)} `;

    try {
      const result = await executeReadOnlyQuery(adapter, sql, [vectorLiteral]);
      return buildSearchResponse(
        result.rows ?? [],
        limitVal,
        limitWasLowered,
        metric,
        select,
        column,
      );
    } catch (error: unknown) {
      const mapped = mapDimensionMismatchError(
        error,
        column,
        target.vector.length,
      );
      if (mapped !== null) return mapped;
      throw error;
    }
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_vector_search" });
  }
}

export function createVectorSearchTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_vector_search",
    description:
      'Search for similar vectors. Requires: table, column, vector. Use select param to include identifying columns (e.g., select: ["id", "name"]).',
    group: "vector",
    inputSchema: VectorSearchSchemaBase,
    outputSchema: VectorSearchOutputSchema,
    annotations: readOnly("Vector Search"),
    icons: getToolIcons("vector", readOnly("Vector Search")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleVectorSearch(adapter, params),
  };
}

function mapCreateIndexError(
  error: unknown,
  ifNotExists: boolean | undefined,
  indexNameRaw: string,
  type: string,
  table: string,
  column: string,
): Record<string, unknown> | null {
  if (!(error instanceof Error)) return null;
  if (ifNotExists === true) {
    const sqlState = getPgSqlState(error);
    const msg = error.message.toLowerCase();
    if (sqlState === "42P07" || (sqlState === undefined && msg.includes("already exists"))) {
      return {
        success: true,
        index: indexNameRaw,
        type,
        table,
        column,
        ifNotExists: true,
        alreadyExists: true,
        message: `Index ${indexNameRaw} already exists`,
      };
    }
  }
  const opClassMatch = /does not accept data type (\w+)/.exec(error.message);
  if (opClassMatch) {
    return {
      success: false,
      error: `Column '${column}' is not a vector column (type: ${opClassMatch[1] ?? "unknown"}). Vector indexes can only be created on vector columns.`,
      code: "INVALID_COLUMN_TYPE",
      category: "validation",
      suggestion:
        "Use a column with vector type, or use pg_vector_add_column to create one",
    };
  }
  return null;
}

const INDEX_OPS_MAP: Readonly<Record<string, string>> = {
  l2: "vector_l2_ops",
  cosine: "vector_cosine_ops",
  inner_product: "vector_ip_ops",
};

function validateCreateIndexParams(
  table: string,
  column: string,
  type: string | undefined,
  metric: string | undefined,
): Record<string, unknown> | null {
  if (table === "") {
    throw new ValidationError("table (or tableName) parameter is required");
  }
  if (column === "") {
    throw new ValidationError(
      "column (or col) parameter is required for the vector column name",
    );
  }
  if (type === undefined) {
    throw new ValidationError("type (or method alias) is required");
  }
  if (type !== "ivfflat" && type !== "hnsw") {
    return {
      success: false,
      error: `Validation error: Invalid index type '${type}'`,
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion: "Index type must be one of: 'ivfflat', 'hnsw'",
    };
  }
  if (
    metric !== undefined &&
    metric !== "l2" &&
    metric !== "cosine" &&
    metric !== "inner_product"
  ) {
    return {
      success: false,
      error: `Validation error: Invalid distance metric '${metric}'`,
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion: "Metric must be one of: 'l2', 'cosine', 'inner_product'",
    };
  }
  return null;
}

function buildVectorIndexConfig(
  table: string,
  column: string,
  indexType: "ivfflat" | "hnsw",
  metric: string,
  customIndexName: string | undefined,
  lists: number | undefined,
  m: number | undefined,
  efConstruction: number | undefined,
): {
  indexNameRaw: string;
  indexName: string;
  opsClass: string;
  withClause: string;
  appliedParams: Record<string, number>;
} {
  const metricSuffix = metric !== "l2" ? `_${metric}` : "";
  const indexNameRaw =
    customIndexName ??
    makeBoundedCatalogIndexName(
      `idx_${table}_${column}_${indexType}${metricSuffix}`,
      new Set(),
    );
  const isIvfflat = indexType === "ivfflat";
  const resolvedLists = lists ?? 100;
  const resolvedM = m ?? 16;
  const resolvedEf = efConstruction ?? 64;
  if (
    !Number.isSafeInteger(resolvedLists) ||
    resolvedLists < 1 ||
    !Number.isSafeInteger(resolvedM) ||
    resolvedM < 1 ||
    !Number.isSafeInteger(resolvedEf) ||
    resolvedEf < 1
  ) {
    throw new ValidationError("Index parameters (lists, m, efConstruction) must be positive integers");
  }
  const appliedParams = isIvfflat
    ? { lists: resolvedLists }
    : { m: resolvedM, efConstruction: resolvedEf };
  const withClause = isIvfflat
    ? `WITH(lists = ${String(resolvedLists)})`
    : `WITH(m = ${String(resolvedM)}, ef_construction = ${String(resolvedEf)})`;
  return {
    indexNameRaw,
    indexName: sanitizeIdentifier(indexNameRaw),
    opsClass: INDEX_OPS_MAP[metric] ?? "vector_l2_ops",
    withClause,
    appliedParams,
  };
}

async function handleVectorCreateIndex(
  adapter: PostgresAdapter,
  params: unknown,
  context: RequestContext,
): Promise<unknown> {
  try {
    const { table, column, type, metric, ifNotExists, lists, m, efConstruction, schema, indexName: customIndexName } =
      VectorCreateIndexSchema.parse(params);
    const paramErr = validateCreateIndexParams(table, column, type, metric);
    if (paramErr !== null) return paramErr;
    const indexType = type === "hnsw" ? "hnsw" : "ivfflat";
    const existenceError = await checkTableAndColumn(adapter, table, column, schema ?? "public");
    if (existenceError !== null) return { success: false, ...existenceError };
    const cfg = buildVectorIndexConfig(table, column, indexType, metric, customIndexName, lists, m, efConstruction);
    if (ifNotExists === true) {
      const checkResult = await adapter.executeQuery(
        `SELECT c.relkind FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $2 AND c.relname = $1 LIMIT 1`,
        [cfg.indexNameRaw, schema ?? "public"],
      );
      const existingRow = checkResult.rows?.[0];
      if (existingRow !== undefined) {
        const relkindVal: unknown = existingRow["relkind"];
        const relkind = typeof relkindVal === "string" ? relkindVal : "";
        if (relkind !== "i" && relkind !== "I") {
          return {
            success: false,
            error: `Relation '${cfg.indexNameRaw}' already exists in schema '${schema ?? "public"}' and is not an index (relkind='${relkind}')`,
            code: "RELATION_CONFLICT",
            category: "validation",
            recoverable: false,
          };
        }
        return {
          success: true, index: cfg.indexNameRaw, type: indexType, metric, table, column,
          ifNotExists: true, alreadyExists: true, message: `Index ${cfg.indexNameRaw} already exists`,
        };
      }
    }
    const progress = buildProgressContext(context);
    await sendProgress(
      progress,
      1,
      2,
      `Creating ${indexType} index on ${table}.${column}...`,
    );
    try {
      await adapter.executeQuery(
        `CREATE INDEX ${cfg.indexName} ON ${sanitizeTableName(table, schema)} USING ${indexType} (${sanitizeIdentifier(column)} ${cfg.opsClass}) ${cfg.withClause} `,
      );
      await sendProgress(progress, 2, 2, "Vector index created");
      return {
        success: true, index: cfg.indexNameRaw, type: indexType, metric, table, column,
        appliedParams: cfg.appliedParams, ifNotExists: ifNotExists ?? false,
      };
    } catch (error: unknown) {
      const mapped = mapCreateIndexError(error, ifNotExists, cfg.indexNameRaw, indexType, table, column);
      if (mapped !== null) return mapped;
      throw error;
    }
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_vector_create_index" });
  }
}

export function createVectorCreateIndexTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_vector_create_index",
    description:
      "Create vector index. Requires: table, column, type (ivfflat or hnsw).",
    group: "vector",
    inputSchema: VectorCreateIndexSchemaBase,
    outputSchema: VectorCreateIndexOutputSchema,
    annotations: write("Create Vector Index"),
    icons: getToolIcons("vector", write("Create Vector Index")),
    handler: async (params: unknown, context: RequestContext) =>
      handleVectorCreateIndex(adapter, params, context),
  };
}
