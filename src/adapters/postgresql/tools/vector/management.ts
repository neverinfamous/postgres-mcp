/**
 * PostgreSQL pgvector - Index & Utility Management
 *
 * Management tools: indexOptimize, dimensionReduce, embed.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  ValidationError,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { parseSchemaAndTable } from "./data-insert-helpers.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { sanitizeAndFenceSqlField } from "../schema/catalog-helpers.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import {
  checkVectorColumnType,
  truncateVector,
} from "./data.js";
import {
  buildReducedTableRows,
  fenceReducedRowIds,
  reduceVectorProjection,
} from "./management-helpers.js";
import {
  asNumber,
  asOptionalString,
} from "../../../../utils/type-guards.js";
import {
  VectorIndexOptimizeOutputSchema,
  VectorDimensionReduceOutputSchema,
  VectorEmbedOutputSchema,
  IndexOptimizeSchemaBase,
  IndexOptimizeSchema,
  VectorDimensionReduceSchemaBase,
  VectorDimensionReduceSchema,
  EmbedSchemaBase,
  EmbedSchema,
} from "../../schemas/index.js";
function buildIndexRecommendations(
  rows: number,
  dimensions: number | undefined,
): Record<string, unknown>[] {
  if (rows < 10000) {
    return [
      {
        type: "none",
        reason: "Table is small enough for brute force search",
      },
    ];
  }
  if (rows < 100000) {
    return [
      {
        type: "ivfflat",
        lists: Math.min(100, Math.round(Math.sqrt(rows))),
        reason: "IVFFlat recommended for medium tables",
      },
    ];
  }
  return [
    {
      type: "hnsw",
      m: dimensions !== undefined && dimensions > 768 ? 32 : 16,
      efConstruction: 64,
      reason: "HNSW recommended for large tables with high recall",
    },
    {
      type: "ivfflat",
      lists: Math.round(Math.sqrt(rows)),
      reason: "IVFFlat is faster to build but lower recall",
    },
  ];
}

async function handleVectorIndexOptimize(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = IndexOptimizeSchema.parse(params ?? {});
    if (parsed.table === "" || parsed.column === "") {
      return {
        success: false,
        error:
          parsed.table === ""
            ? "table (or tableName) parameter is required"
            : "column (or col) parameter is required",
        code: "VALIDATION_ERROR",
        category: "validation",
        suggestion: "Check the input parameters match the expected schema.",
        recoverable: false,
        requiredParams: ["table", "column"],
      };
    }

    const { resolvedTable, resolvedSchema } = parseSchemaAndTable(
      parsed.table,
      parsed.schema,
    );
    const schemaName = resolvedSchema ?? "public";
    const tableName = sanitizeTableName(resolvedTable, schemaName);
    const columnName = sanitizeIdentifier(parsed.column);

    const typeCheck = await checkVectorColumnType(
      adapter,
      resolvedTable,
      parsed.column,
      schemaName,
    );
    if (!typeCheck.ok) return typeCheck.error;

    const [statsResult, dimResult, indexResult] = await Promise.all([
      adapter.executeQuery(
        `SELECT reltuples::bigint as estimated_rows, pg_size_pretty(pg_total_relation_size(c.oid)) as table_size FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid WHERE c.relname = $1 AND n.nspname = $2`,
        [resolvedTable, schemaName],
      ),
      adapter.executeQuery(
        `SELECT vector_dims(${columnName}) as dimensions FROM ${tableName} WHERE ${columnName} IS NOT NULL LIMIT 1`,
      ),
      adapter.executeQuery(
        `SELECT i.indexname, i.indexdef FROM pg_indexes i WHERE i.tablename = $1 AND i.schemaname = $2 AND i.indexdef LIKE '%vector%' ORDER BY i.indexname`,
        [resolvedTable, schemaName],
      ),
    ]);
    const statsRow = statsResult.rows?.[0] ?? {};
    const rows = Math.max(0, asNumber(statsRow["estimated_rows"], 0));
    const tableSize = asOptionalString(statsRow["table_size"]);
    const rawDim = dimResult.rows?.[0]?.["dimensions"];
    const dimensions = typeof rawDim === "number" ? rawDim : undefined;

    const fenceNonce = createResponseFenceNonce();
    const existingIndexes = (indexResult.rows ?? []).map((row) => {
      const next: Record<string, unknown> = { ...row };
      if (typeof next["indexname"] === "string") {
        next["indexname"] = fenceMetadataIdentifier(next["indexname"], fenceNonce);
      }
      if (typeof next["indexdef"] === "string") {
        next["indexdef"] = sanitizeAndFenceSqlField(next["indexdef"], fenceNonce);
      }
      return next;
    });

    return {
      success: true,
      table: parsed.table,
      column: parsed.column,
      dimensions,
      estimatedRows: rows,
      tableSize,
      existingIndexes,
      recommendations: buildIndexRecommendations(rows, dimensions),
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_vector_index_optimize",
    });
  }
}

export function createVectorIndexOptimizeTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_vector_index_optimize",
    description:
      "Analyze vector column and recommend optimal index parameters for IVFFlat/HNSW.",
    group: "vector",
    inputSchema: IndexOptimizeSchemaBase,
    outputSchema: VectorIndexOptimizeOutputSchema,
    annotations: readOnly("Vector Index Optimize"),
    icons: getToolIcons("vector", readOnly("Vector Index Optimize")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleVectorIndexOptimize(adapter, params),
  };
}

function buildTableDimensionReduceResponse(
  table: string,
  column: string,
  targetDim: number,
  seed: number,
  rows: Record<string, unknown>[],
  truncated: boolean,
  limitVal: number,
  shouldSummarize: boolean,
): Record<string, unknown> {
  const { reducedRows, originalDim } = buildReducedTableRows(
    rows,
    targetDim,
    seed,
    shouldSummarize,
  );
  if (reducedRows.length === 0 && originalDim > 0 && targetDim >= originalDim) {
    return {
      success: false,
      error: "Target dimensions must be less than original",
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
      originalDimensions: originalDim,
      targetDimensions: targetDim,
      suggestion: `Specify targetDimensions less than ${String(originalDim)}`,
    };
  }
  const fencedRows = fenceReducedRowIds(reducedRows);
  return {
    success: true,
    mode: "table",
    table,
    column,
    originalDimensions: originalDim,
    targetDimensions: targetDim,
    rowsProcessed: fencedRows.length,
    rows: fencedRows,
    ...(truncated
      ? {
          truncated: true,
          truncationNotice: `Results truncated at limit=${String(limitVal)}; additional rows exist.`,
        }
      : {}),
    method: "random_projection",
    note: "For PCA or UMAP, use external libraries",
    ...(shouldSummarize
      ? {
          summarized: true,
          hint: "Vectors summarized to preview format. Use summarize: false for full vectors.",
        }
      : {}),
  };
}

async function handleTableDimensionReduce(
  adapter: PostgresAdapter,
  table: string,
  schema: string | undefined,
  column: string,
  idColumn: string | undefined,
  limit: number | undefined,
  summarize: boolean | undefined,
  targetDim: number,
  seed: number,
): Promise<Record<string, unknown>> {
  if (table === "" || column === "") {
    return {
      success: false,
      error:
        table === ""
          ? "table (or tableName) parameter is required for table mode"
          : "column (or col) parameter is required for table mode",
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: true,
      requiredParams: ["table", "column"],
    };
  }
  const { resolvedTable, resolvedSchema } = parseSchemaAndTable(table, schema);
  const schemaName = resolvedSchema ?? "public";
  const typeCheck = await checkVectorColumnType(
    adapter,
    resolvedTable,
    column,
    schemaName,
  );
  if (!typeCheck.ok) return typeCheck.error;

  const quotedIdCol = sanitizeIdentifier(idColumn ?? "id");
  const quotedCol = sanitizeIdentifier(column);
  const quotedTable = sanitizeTableName(resolvedTable, schemaName);
  const rawLimit = limit ?? 5;
  if (!Number.isSafeInteger(rawLimit) || rawLimit < 1) {
    throw new ValidationError("limit must be a positive integer");
  }
  const limitVal = Math.min(rawLimit, 100);
  const result = await adapter.executeQuery(
    `SELECT id, vector_val::text as vector_text FROM (SELECT ${quotedIdCol} as id, ${quotedCol} as vector_val FROM ${quotedTable} WHERE ${quotedCol} IS NOT NULL ORDER BY ${quotedIdCol} LIMIT ${String(limitVal + 1)}) sub ORDER BY id`,
  );
  const rawRows = result.rows ?? [];
  const truncated = rawRows.length > limitVal;
  const rows = rawRows.slice(0, limitVal);
  if (rows.length === 0) {
    return {
      success: false,
      error: "No vectors found in table",
      code: "NO_VECTORS_FOUND",
      category: "validation",
      recoverable: true,
      suggestion: "Ensure the table is populated",
    };
  }

  return buildTableDimensionReduceResponse(
    table,
    column,
    targetDim,
    seed,
    rows,
    truncated,
    limitVal,
    summarize ?? true,
  );
}

async function handleVectorDimensionReduce(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = VectorDimensionReduceSchema.parse(params);
    const targetDim = parsed.targetDimensions;
    if (targetDim === undefined) {
      throw new ValidationError(
        "targetDimensions (or dimensions alias) is required",
      );
    }
    const seed = parsed.seed ?? 42;

    if (parsed.vector !== undefined) {
      const originalDim = parsed.vector.length;
      if (targetDim >= originalDim) {
        return {
          success: false,
          error: "Target dimensions must be less than original",
          code: "VALIDATION_ERROR",
          category: "validation",
          recoverable: true,
          originalDimensions: originalDim,
          targetDimensions: targetDim,
          suggestion: `Reduce from ${String(originalDim)} to a smaller number`,
        };
      }
      return {
        success: true,
        mode: "direct",
        originalDimensions: originalDim,
        targetDimensions: targetDim,
        reducedVector: reduceVectorProjection(parsed.vector, targetDim, seed),
        method: "random_projection",
        note: "For PCA or UMAP, use external libraries",
      };
    }

    if (parsed.table !== undefined && parsed.column !== undefined) {
      return await handleTableDimensionReduce(
        adapter,
        parsed.table,
        parsed.schema,
        parsed.column,
        parsed.idColumn,
        parsed.limit,
        parsed.summarize,
        targetDim,
        seed,
      );
    }

    return {
      success: false,
      error:
        "Either vector (for direct mode) or table+column (for table mode) must be provided",
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: true,
      suggestion: "Provide vector: [...] OR table: '...' and column: '...'",
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_vector_dimension_reduce",
    });
  }
}

export function createVectorDimensionReduceTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_vector_dimension_reduce",
    description:
      "Reduce vector dimensions using random projection. Supports direct vector input OR table-based extraction.",
    group: "vector",
    inputSchema: VectorDimensionReduceSchemaBase,
    outputSchema: VectorDimensionReduceOutputSchema,
    annotations: readOnly("Vector Dimension Reduce"),
    icons: getToolIcons("vector", readOnly("Vector Dimension Reduce")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleVectorDimensionReduce(adapter, params),
  };
}

export function createVectorEmbedTool(): ToolDefinition {
  return {
    name: "pg_vector_embed",
    description:
      "Generate text embeddings. Returns a simple hash-based embedding for demos (use external APIs for production).",
    group: "vector",
    inputSchema: EmbedSchemaBase,
    outputSchema: VectorEmbedOutputSchema,
    annotations: readOnly("Vector Embed"),
    icons: getToolIcons("vector", readOnly("Vector Embed")),
    handler: (params: unknown, _context: RequestContext) => {
      try {
        const parsed = EmbedSchema.parse(params ?? {});

        if (!parsed.text || parsed.text === "") {
          return Promise.resolve({
            success: false,
            error:
              "Validation error: text parameter is required and must be non-empty",
            code: "VALIDATION_ERROR",
            category: "validation",
            recoverable: false,
            suggestion: "Provide text content to generate an embedding",
          });
        }

        const dims = parsed.dimensions ?? 384;
        if (dims * parsed.text.length > 10_000_000) {
          return Promise.resolve({ success: false, error: "Validation error: embedding work (dimensions * text length) exceeds maximum allowed (10000000)", code: "VALIDATION_ERROR", category: "validation", recoverable: true, suggestion: "Reduce dimensions or shorten text so dimensions * text.length <= 10000000" });
        }
        const shouldSummarize = parsed.summarize ?? true;

        const vector: number[] = [];

        // [INVARIANT]: Linear identity (baseHash + i * geoSum) mod 2^32 matches per-dim iterative hash bit-for-bit in O(dims + text.length).
        let baseHash = 0;
        let geoSum = 0;
        for (let j = 0; j < parsed.text.length; j++) {
          baseHash = ((baseHash << 5) - baseHash + parsed.text.charCodeAt(j)) | 0;
          geoSum = ((geoSum << 5) - geoSum + 1) | 0;
        }
        for (let i = 0; i < dims; i++) {
          const hash = (baseHash + Math.imul(i, geoSum)) | 0;
          vector.push(Math.sin(hash) * 0.5);
        }

        const magnitude = Math.sqrt(vector.reduce((sum, x) => sum + x * x, 0));
        const normalized =
          magnitude === 0
            ? vector.map(() => 0)
            : vector.map((x) => x / magnitude);

        // [INVARIANT]: Always return object format to satisfy VectorEmbedOutputSchema.
        const embeddingOutput = shouldSummarize
          ? truncateVector(normalized)
          : {
              preview: normalized,
              dimensions: dims,
              truncated: false,
            };

        return Promise.resolve({
          success: true,
          embedding: embeddingOutput,
          dimensions: dims,
          textLength: parsed.text.length,
          warning:
            "This is a demo embedding using hash functions. For production, use OpenAI, Cohere, or other embedding APIs.",
        });
      } catch (error: unknown) {
        return Promise.resolve(
          formatHandlerErrorResponse(error, { tool: "pg_vector_embed" }),
        );
      }
    },
  };
}
