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
import { checkTableAndColumn, truncateVector } from "./data.js";
import {
  asNumber,
  asOptionalString,
  asString,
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
        requiredParams: ["table", "column"],
      };
    }

    const tableName = sanitizeTableName(parsed.table, parsed.schema);
    const columnName = sanitizeIdentifier(parsed.column);
    const schemaName = parsed.schema ?? "public";

    const existenceCheck = await checkTableAndColumn(
      adapter,
      parsed.table,
      parsed.column,
      schemaName,
    );
    if (existenceCheck) return { success: false, ...existenceCheck };

    const statsResult = await adapter.executeQuery(
      `SELECT reltuples::bigint as estimated_rows, pg_size_pretty(pg_total_relation_size(c.oid)) as table_size FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid WHERE c.relname = $1 AND n.nspname = $2`,
      [parsed.table, schemaName],
    );
    const statsRow = statsResult.rows?.[0] ?? {};
    const rows = asNumber(statsRow["estimated_rows"], 0);
    const tableSize = asOptionalString(statsRow["table_size"]);

    const typeResult = await adapter.executeQuery(
      `SELECT udt_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
      [schemaName, parsed.table, parsed.column],
    );
    const udtName = asOptionalString(typeResult.rows?.[0]?.["udt_name"]);
    if (udtName !== "vector") {
      return {
        success: false,
        error: `Column '${parsed.column}' is not a vector column (type: ${udtName ?? "unknown"})`,
        suggestion: "Use a column with vector type for index optimization",
      };
    }

    const dimResult = await adapter.executeQuery(
      `SELECT vector_dims(${columnName}) as dimensions FROM ${tableName} WHERE ${columnName} IS NOT NULL LIMIT 1`,
    );
    const rawDim = dimResult.rows?.[0]?.["dimensions"];
    const dimensions = typeof rawDim === "number" ? rawDim : undefined;

    const indexResult = await adapter.executeQuery(
      `SELECT i.indexname, i.indexdef FROM pg_indexes i WHERE i.tablename = $1 AND i.schemaname = $2 AND i.indexdef LIKE '%vector%'`,
      [parsed.table, schemaName],
    );

    return {
      success: true,
      table: parsed.table,
      column: parsed.column,
      dimensions,
      estimatedRows: rows,
      tableSize,
      existingIndexes: indexResult.rows,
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

function reduceVectorProjection(
  vector: number[],
  targetDim: number,
  seed: number,
): number[] {
  const originalDim = vector.length;
  if (originalDim * targetDim > 10_000_000) {
    throw new ValidationError(
      "Projection size (originalDimensions * targetDimensions) exceeds maximum allowed work (10,000,000)",
    );
  }
  const seededRandom = (s: number): number => {
    const x = Math.sin(s) * 10000;
    return x - Math.floor(x);
  };
  const reduced: number[] = [];
  const scaleFactor = Math.sqrt(originalDim / targetDim);
  for (let i = 0; i < targetDim; i++) {
    let sum = 0;
    for (let j = 0; j < originalDim; j++) {
      const randVal = seededRandom(seed + i * originalDim + j) > 0.5 ? 1 : -1;
      sum += (vector[j] ?? 0) * randVal;
    }
    reduced.push(sum / scaleFactor);
  }
  return reduced;
}

function buildReducedTableRows(
  rows: Record<string, unknown>[],
  targetDim: number,
  seed: number,
  shouldSummarize: boolean,
): {
  reducedRows: {
    id: unknown;
    original_dimensions: number;
    preview: number[] | null;
    dimensions: number;
    truncated: boolean;
  }[];
  originalDim: number;
} {
  const reducedRows: {
    id: unknown;
    original_dimensions: number;
    preview: number[] | null;
    dimensions: number;
    truncated: boolean;
  }[] = [];
  let originalDim = 0;

  for (const row of rows) {
    const vectorMatch = /\[([\d.,\s-e]+)\]/.exec(asString(row["vector_text"]));
    if (vectorMatch?.[1] === undefined) continue;
    const vector = vectorMatch[1].split(",").map((s) => parseFloat(s.trim()));
    if (originalDim === 0) originalDim = vector.length;
    if (targetDim >= vector.length) continue;

    const reducedVector = reduceVectorProjection(vector, targetDim, seed);
    const outputObj = shouldSummarize
      ? truncateVector(reducedVector)
      : {
          preview: reducedVector,
          dimensions: reducedVector.length,
          truncated: false,
        };
    reducedRows.push({
      id: row["id"],
      original_dimensions: vector.length,
      ...outputObj,
    });
  }
  return { reducedRows, originalDim };
}

async function handleTableDimensionReduce(
  adapter: PostgresAdapter,
  table: string,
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
      requiredParams: ["table", "column"],
    };
  }
  const existenceError = await checkTableAndColumn(
    adapter,
    table,
    column,
    "public",
  );
  if (existenceError !== null) return { success: false, ...existenceError };

  const quotedIdCol = sanitizeIdentifier(idColumn ?? "id");
  const quotedCol = sanitizeIdentifier(column);
  const quotedTable = sanitizeTableName(table);
  const rawLimit = limit ?? 5;
  if (!Number.isInteger(rawLimit) || rawLimit < 1) {
    throw new ValidationError("limit must be a positive integer");
  }
  const limitVal = Math.min(rawLimit, 100);
  const result = await adapter.executeQuery(
    `SELECT ${quotedIdCol} as id, ${quotedCol}::text as vector_text FROM ${quotedTable} WHERE ${quotedCol} IS NOT NULL LIMIT ${String(limitVal)}`,
  );
  const rows = result.rows ?? [];
  if (rows.length === 0) {
    return {
      success: false,
      error: "No vectors found in table",
      suggestion: "Ensure the table is populated",
    };
  }

  const shouldSummarize = summarize ?? true;
  const { reducedRows, originalDim } = buildReducedTableRows(
    rows,
    targetDim,
    seed,
    shouldSummarize,
  );
  return {
    success: true,
    mode: "table",
    table,
    column,
    originalDimensions: originalDim,
    targetDimensions: targetDim,
    rowsProcessed: reducedRows.length,
    rows: reducedRows,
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

        // Validate required text parameter
        if (!parsed.text || parsed.text === "") {
          return Promise.resolve({
            success: false,
            error:
              "Validation error: text parameter is required and must be non-empty",
            code: "VALIDATION_ERROR",
            category: "validation",
            suggestion: "Provide text content to generate an embedding",
          });
        }

        if (parsed.text.length > 100_000) {
          return Promise.resolve({ success: false, error: "Validation error: text exceeds maximum length of 100000 characters", code: "VALIDATION_ERROR", category: "validation", suggestion: "Shorten text to at most 100000 characters" });
        }
        const dims = parsed.dimensions ?? 384;
        if (!Number.isSafeInteger(dims) || dims < 1 || dims > 16_000) {
          return Promise.resolve({ success: false, error: `Validation error: dimensions must be an integer between 1 and 16000, received "${String(parsed.dimensions)}"`, code: "VALIDATION_ERROR", category: "validation", suggestion: "Provide an integer value between 1 and 16000 for dimensions (e.g., 384, 768, 1536)" });
        }
        if (dims * parsed.text.length > 10_000_000) {
          return Promise.resolve({ success: false, error: "Validation error: embedding work (dimensions * text length) exceeds maximum allowed (10000000)", code: "VALIDATION_ERROR", category: "validation" });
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
        const normalized = vector.map((x) => x / magnitude);

        // Always return object format for output schema compliance
        // When summarized: use truncateVector helper
        // When not summarized: wrap full vector in object format with truncated: false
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
