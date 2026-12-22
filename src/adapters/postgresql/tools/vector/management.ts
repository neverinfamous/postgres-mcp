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
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import {
  checkTableAndColumn,
  checkVectorColumnType,
  truncateVector,
} from "./data.js";
import {
  buildReducedTableRows,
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
        recoverable: true,
        requiredParams: ["table", "column"],
      };
    }

    const schemaName = parsed.schema ?? "public";
    const tableName = sanitizeTableName(parsed.table, schemaName);
    const columnName = sanitizeIdentifier(parsed.column);

    const typeCheck = await checkVectorColumnType(
      adapter,
      parsed.table,
      parsed.column,
      schemaName,
    );
    if (!typeCheck.ok) return typeCheck.error;

    const [statsResult, dimResult, indexResult] = await Promise.all([
      adapter.executeQuery(
        `SELECT reltuples::bigint as estimated_rows, pg_size_pretty(pg_total_relation_size(c.oid)) as table_size FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid WHERE c.relname = $1 AND n.nspname = $2`,
        [parsed.table, schemaName],
      ),
      adapter.executeQuery(
        `SELECT vector_dims(${columnName}) as dimensions FROM ${tableName} WHERE ${columnName} IS NOT NULL LIMIT 1`,
      ),
      adapter.executeQuery(
        `SELECT i.indexname, i.indexdef FROM pg_indexes i WHERE i.tablename = $1 AND i.schemaname = $2 AND i.indexdef LIKE '%vector%'`,
        [parsed.table, schemaName],
      ),
    ]);
    const statsRow = statsResult.rows?.[0] ?? {};
    const rows = asNumber(statsRow["estimated_rows"], 0);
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
        const rawDef = next["indexdef"];
        const bounded = rawDef.length > 8_192 ? rawDef.slice(0, 8_192) : rawDef;
        next["indexdef"] = fenceUntrustedContent(
          sanitizeLogText(redactPgSqlLiterals(bounded)),
          4_096,
          fenceNonce,
        );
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

function serializeUntrustedRowId(id: unknown): string | undefined {
  if (
    id === null ||
    id === undefined ||
    typeof id === "number" ||
    typeof id === "boolean" ||
    typeof id === "bigint"
  ) {
    return undefined;
  }
  if (typeof id === "string") return id;
  if (id instanceof Uint8Array) {
    const slice = id.subarray(0, 64);
    const hex = Buffer.from(
      slice.buffer,
      slice.byteOffset,
      slice.byteLength,
    ).toString("hex");
    return id.byteLength > 64
      ? `[bytes:${String(id.byteLength)}] ${hex}...`
      : hex;
  }
  if (id instanceof Date) {
    return Number.isNaN(id.getTime()) ? "Invalid Date" : id.toISOString();
  }
  try {
    return JSON.stringify(id) ?? "[unserializable]";
  } catch {
    return "[unserializable]";
  }
}

function fenceReducedRowIds(
  rows: Record<string, unknown>[],
): Record<string, unknown>[] {
  const nonce = createResponseFenceNonce();
  return rows.map((row) => {
    const { id } = row;
    const rawText = serializeUntrustedRowId(id);
    if (rawText === undefined) return row;
    return {
      ...row,
      id: fenceUntrustedContent(
        sanitizeLogText(rawText.slice(0, 8192)),
        1024,
        nonce,
      ),
    };
  });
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
  const schemaName = schema ?? "public";
  const existenceError = await checkTableAndColumn(
    adapter,
    table,
    column,
    schemaName,
  );
  if (existenceError !== null) return { success: false, ...existenceError };

  const quotedIdCol = sanitizeIdentifier(idColumn ?? "id");
  const quotedCol = sanitizeIdentifier(column);
  const quotedTable = sanitizeTableName(table, schemaName);
  const rawLimit = limit ?? 5;
  if (!Number.isSafeInteger(rawLimit) || rawLimit < 1) {
    throw new ValidationError("limit must be a positive integer");
  }
  const limitVal = Math.min(rawLimit, 100);
  const result = await adapter.executeQuery(
    `SELECT ${quotedIdCol} as id, ${quotedCol}::text as vector_text FROM ${quotedTable} WHERE ${quotedCol} IS NOT NULL LIMIT ${String(limitVal + 1)}`,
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

  const shouldSummarize = summarize ?? true;
  const { reducedRows, originalDim } = buildReducedTableRows(rows, targetDim, seed, shouldSummarize);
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
    ...(truncated ? { truncated: true, truncationNotice: `Results truncated at limit=${String(limitVal)}; additional rows exist.` } : {}),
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
    if (!Number.isSafeInteger(targetDim) || targetDim < 1 || targetDim > 16_000) {
      return {
        success: false,
        error: `Validation error: targetDimensions must be an integer between 1 and 16000, received "${String(parsed.targetDimensions)}"`,
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: true,
        suggestion:
          "Provide an integer value between 1 and 16000 for targetDimensions (e.g., 128, 256)",
      };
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
            recoverable: true,
            suggestion: "Provide text content to generate an embedding",
          });
        }

        if (parsed.text.length > 100_000) {
          return Promise.resolve({ success: false, error: "Validation error: text exceeds maximum length of 100000 characters", code: "VALIDATION_ERROR", category: "validation", recoverable: true, suggestion: "Shorten text to at most 100000 characters" });
        }
        const dims = parsed.dimensions ?? 384;
        if (!Number.isSafeInteger(dims) || dims < 1 || dims > 16_000) {
          return Promise.resolve({ success: false, error: `Validation error: dimensions must be an integer between 1 and 16000, received "${String(parsed.dimensions)}"`, code: "VALIDATION_ERROR", category: "validation", recoverable: true, suggestion: "Provide an integer value between 1 and 16000 for dimensions (e.g., 384, 768, 1536)" });
        }
        if (dims * parsed.text.length > 10_000_000) {
          return Promise.resolve({ success: false, error: "Validation error: embedding work (dimensions * text length) exceeds maximum allowed (10000000)", code: "VALIDATION_ERROR", category: "validation", recoverable: true, suggestion: "Reduce dimensions or shorten text so dimensions * text.length <= 10000000" });
        }
        const shouldSummarize = parsed.summarize ?? true;

        const vector: number[] = [];

        for (let i = 0; i < dims; i++) {
          let hash = 0;
          for (let j = 0; j < parsed.text.length; j++) {
            hash = ((hash << 5) - hash + parsed.text.charCodeAt(j) + i) | 0;
          }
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
