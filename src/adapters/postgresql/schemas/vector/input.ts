/**
 * postgres-mcp - pgvector Tool Schemas
 *
 * Input validation schemas for vector similarity search.
 * Supports parameter smoothing: col -> column, tableName -> table
 */

import { z } from "zod";

const STRICT_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
const POSITIVE_INT_RE = /^[1-9]\d*$/;

function coerceNumber(val: unknown): unknown {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!STRICT_DECIMAL_RE.test(trimmed)) return val;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : val;
  }
  return val;
}

/**
 * Validates that an array contains only finite numbers (rejects Infinity, -Infinity, NaN).
 * Provides clear error message instead of confusing "expected number, received number".
 */
export const FiniteNumberArray = z
  .array(z.number())
  .max(16_000)
  .superRefine((arr: number[], ctx) => {
    let invalidIndexes: number[] | undefined;
    for (let i = 0; i < arr.length; i++) {
      if (!Number.isFinite(arr[i])) {
        invalidIndexes ??= [];
        invalidIndexes.push(i);
      }
    }

    if (invalidIndexes !== undefined) {
      const invalidValues = invalidIndexes
        .map((i: number) => String(arr[i]))
        .join(", ");
      ctx.addIssue({
        code: "custom",
        message: `Vector contains invalid values at index ${invalidIndexes.join(", ")}: ${invalidValues}. Only finite numbers are allowed (no Infinity or NaN).`,
      });
    }
  });

// Base schema for MCP exposure (shows all accepted parameters)
export const VectorSearchSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Vector column name"),
  col: z.string().optional().describe("Alias for column"),
  vector: FiniteNumberArray.optional().describe("Query vector"),
  queryVector: FiniteNumberArray.optional().describe("Alias for vector"),
  metric: z.string().optional().describe("Distance metric"),
  limit: z.unknown().optional().describe("Number of results"),
  select: z
    .array(z.string())
    .optional()
    .describe("Additional columns to return"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  distanceMetric: z.string().optional().describe("Alias for metric"),
  schema: z.string().optional().describe("Database schema (default: public)"),
  excludeNull: z
    .boolean()
    .optional()
    .describe("Exclude rows with NULL vectors (default: false)"),
});

// Transformed schema with alias resolution and schema.table parsing
export const VectorSearchSchema = VectorSearchSchemaBase.transform(
  (data, ctx) => {
    // Parse schema.table format (embedded schema takes priority over explicit schema param)
    let resolvedTable = data.table ?? data.tableName ?? "";
    let resolvedSchema = data.schema;
    if (resolvedTable.includes(".")) {
      const parts = resolvedTable.split(".");
      if (parts.length === 2 && parts[0] && parts[1]) {
        resolvedSchema = parts[0];
        resolvedTable = parts[1];
      }
    }

    let rawLimit: number | undefined;
    if (data.limit !== undefined) {
      if (typeof data.limit === "number") {
        rawLimit = data.limit;
      } else if (
        typeof data.limit === "string" &&
        POSITIVE_INT_RE.test(data.limit.trim())
      ) {
        rawLimit = Number(data.limit.trim());
      } else {
        rawLimit = Number.NaN;
      }
    }

    if (
      rawLimit !== undefined &&
      (!Number.isSafeInteger(rawLimit) || rawLimit <= 0 || rawLimit > 1000)
    ) {
      ctx.addIssue({
        code: "custom",
        message: `limit must be an integer between 1 and 1000, received: ${String(data.limit)}`,
        path: ["limit"],
      });
      return z.NEVER;
    }

    const validDistanceMetric =
      data.distanceMetric === "cosine" ||
      data.distanceMetric === "l2" ||
      data.distanceMetric === "inner_product"
        ? data.distanceMetric
        : undefined;
    if (data.distanceMetric !== undefined && validDistanceMetric === undefined) {
      ctx.addIssue({
        code: "custom",
        message: `Invalid distance metric: ${data.distanceMetric}. Must be l2, cosine, or inner_product`,
        path: ["distanceMetric"],
      });
      return z.NEVER;
    }
    // Resolve metric vs distanceMetric
    const resolvedMetric = data.metric ?? validDistanceMetric;
    if (
      resolvedMetric !== undefined &&
      resolvedMetric !== "cosine" &&
      resolvedMetric !== "l2" &&
      resolvedMetric !== "inner_product"
    ) {
      ctx.addIssue({
        code: "custom",
        message: `Invalid distance metric: ${resolvedMetric}. Must be l2, cosine, or inner_product`,
        path: ["metric"],
      });
      return z.NEVER;
    }

    return {
      table: resolvedTable,
      column: data.column ?? data.col ?? "",
      vector: data.vector ?? data.queryVector,
      metric: resolvedMetric,
      limit: rawLimit,
      select: data.select,
      where: data.where ?? data.filter,
      schema: resolvedSchema,
      excludeNull: data.excludeNull,
    };
  },
);

// Base schema for MCP exposure
export const VectorCreateIndexSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Vector column name"),
  col: z.string().optional().describe("Alias for column"),
  type: z.string().optional().describe("Index type"),
  method: z.string().optional().describe("Alias for type"),
  metric: z.string().optional().describe("Distance metric (default: l2)"),
  distanceMetric: z.string().optional().describe("Alias for metric"),
  ifNotExists: z
    .boolean()
    .optional()
    .describe("Skip if index already exists (default: false)"),
  lists: z
    .unknown()
    .optional()
    .describe("Number of lists for IVFFlat"),
  m: z
    .unknown()
    .optional()
    .describe("HNSW m parameter"),
  efConstruction: z
    .unknown()
    .optional()
    .describe("HNSW ef_construction parameter"),
  ef_construction: z
    .unknown()
    .optional()
    .describe("Alias for efConstruction"),
  schema: z.string().optional().describe("Database schema (default: public)"),
  indexName: z
    .string()
    .optional()
    .describe(
      "Custom index name (default: auto-generated from table_column_type)",
    ),
  name: z.string().optional().describe("Alias for indexName"),
});

// Transformed schema with alias resolution
export const VectorCreateIndexSchema = VectorCreateIndexSchemaBase.extend({
  lists: z.preprocess(coerceNumber, z.number().int().min(1).max(1_000_000).optional()),
  m: z.preprocess(coerceNumber, z.number().int().min(2).max(100).optional()),
  efConstruction: z.preprocess(coerceNumber, z.number().int().min(4).max(1000).optional()),
  ef_construction: z.preprocess(coerceNumber, z.number().int().min(4).max(1000).optional()),
}).transform(
  (data, ctx) => {
    const resolvedType = data.type ?? data.method;

    // Resolve metric vs distanceMetric
    const validDistanceMetric =
      data.distanceMetric === "cosine" ||
      data.distanceMetric === "l2" ||
      data.distanceMetric === "inner_product"
        ? data.distanceMetric
        : undefined;
    if (data.distanceMetric !== undefined && validDistanceMetric === undefined) {
      ctx.addIssue({
        code: "custom",
        message: `Invalid distance metric: ${data.distanceMetric}. Must be l2, cosine, or inner_product (distanceMetric)`,
        path: ["distanceMetric"],
      });
      return z.NEVER;
    }
    const resolvedMetric = data.metric ?? validDistanceMetric;
    if (
      resolvedMetric !== undefined &&
      resolvedMetric !== "cosine" &&
      resolvedMetric !== "l2" &&
      resolvedMetric !== "inner_product"
    ) {
      ctx.addIssue({
        code: "custom",
        message: `Invalid distance metric: ${resolvedMetric}. Must be l2, cosine, or inner_product`,
        path: ["metric"],
      });
      return z.NEVER;
    }

    return {
      table: data.table ?? data.tableName ?? "",
      column: data.column ?? data.col ?? "",
      type: resolvedType,
      metric: resolvedMetric ?? "l2",
      ifNotExists: data.ifNotExists,
      lists: data.lists,
      m: data.m,
      efConstruction: data.efConstruction ?? data.ef_construction,
      schema: data.schema,
      indexName: data.indexName ?? data.name,
    };
  },
);

// Base schema exposure for MCP
export const VectorCreateExtensionSchemaBase = z.object({
  schema: z
    .string()
    .optional()
    .describe("Database schema to create the extension in (default: public)"),
});

// Advanced Search schemas
export const HybridSearchSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  vectorColumn: z.string().optional().describe("Vector column"),
  vectorCol: z.string().optional().describe("Alias for vectorColumn"),
  vector_column: z.string().optional().describe("Alias for vectorColumn"),
  column: z.string().optional().describe("Alias for vectorColumn"),
  col: z.string().optional().describe("Alias for vectorColumn"),
  textColumn: z.string().optional().describe("Text column for FTS"),
  searchColumn: z.string().optional().describe("Alias for textColumn"),
  search_column: z.string().optional().describe("Alias for textColumn"),
  vector: FiniteNumberArray.optional().describe("Query vector"),
  queryVector: FiniteNumberArray.optional().describe("Alias for vector"),
  query_vector: FiniteNumberArray.optional().describe("Alias for vector"),
  textQuery: z.string().optional().describe("Text search query"),
  queryText: z.string().optional().describe("Alias for text search query"),
  query: z.string().optional().describe("Alias for text search query"),
  vectorWeight: z
    .unknown()
    .optional()
    .describe("Weight for vector score (0-1, default: 0.5)"),
  limit: z
    .unknown()
    .optional()
    .describe("Max results (1-1000, default: 10)"),
  select: z
    .array(z.string())
    .optional()
    .describe("Columns to return (defaults to non-vector columns)"),
});

export const HybridSearchSchema = HybridSearchSchemaBase.extend({
  vectorWeight: z.preprocess(coerceNumber, z.number().min(0).max(1).optional()),
  limit: z.preprocess(coerceNumber, z.number().int().min(1).max(1000).optional()),
}).transform((data) => ({
  table: data.table ?? data.tableName ?? "",
  vectorColumn:
    data.vectorColumn ??
    data.vector_column ??
    data.vectorCol ??
    data.column ??
    data.col ??
    "",
  textColumn: data.textColumn ?? data.searchColumn ?? data.search_column,
  vector: data.vector ?? data.queryVector ?? data.query_vector,
  textQuery: data.textQuery ?? data.queryText ?? data.query,
  vectorWeight: data.vectorWeight,
  limit: data.limit,
  select: data.select,
}));

export const PerformanceSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Vector column"),
  col: z.string().optional().describe("Alias for column"),
  testVector: FiniteNumberArray.optional().describe(
    "Test vector for benchmarking",
  ),
  schema: z.string().optional().describe("Database schema (default: public)"),
});

export const PerformanceSchema = PerformanceSchemaBase.transform((data) => ({
  table: data.table ?? data.tableName ?? "",
  column: data.column ?? data.col ?? "",
  testVector: data.testVector,
  schema: data.schema,
}));

// Management schemas
export const VectorClusterSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Vector column"),
  col: z.string().optional().describe("Alias for column"),
  k: z
    .unknown()
    .optional()
    .describe("Number of clusters (1-100)"),
  clusters: z
    .unknown()
    .optional()
    .describe("Alias for k (number of clusters, 1-100)"),
  iterations: z
    .unknown()
    .optional()
    .describe("Max iterations (1-100, default: 10)"),
  sampleSize: z
    .unknown()
    .optional()
    .describe("Sample size for large tables (1-100000)"),
  schema: z.string().optional().describe("Database schema (default: public)"),
});

export const VectorClusterSchema = VectorClusterSchemaBase.extend({
  k: z.preprocess(coerceNumber, z.number().int().min(1, { error: "k must be at least 1" }).max(100).optional()),
  clusters: z.preprocess(coerceNumber, z.number().int().min(1, { error: "k must be at least 1" }).max(100).optional()),
  iterations: z.preprocess(coerceNumber, z.number().int().min(1).max(100).optional()),
  sampleSize: z.preprocess(coerceNumber, z.number().int().min(1).max(100_000).optional()),
}).transform((data) => ({
  table: data.table ?? data.tableName ?? "",
  column: data.column ?? data.col ?? "",
  k: data.k ?? data.clusters,
  iterations: data.iterations,
  sampleSize: data.sampleSize,
  schema: data.schema,
})).refine((data) => data.k !== undefined, {
  error: "k (or clusters alias) is required",
});

export const IndexOptimizeSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Vector column"),
  col: z.string().optional().describe("Alias for column"),
  schema: z.string().optional().describe("Database schema (default: public)"),
});

export const IndexOptimizeSchema = IndexOptimizeSchemaBase.transform(
  (data) => ({
    table: data.table ?? data.tableName ?? "",
    column: data.column ?? data.col ?? "",
    schema: data.schema,
  }),
);

export const VectorDimensionReduceSchemaBase = z.object({
  vector: FiniteNumberArray.optional().describe(
    "Vector to reduce (for direct mode)",
  ),
  table: z.string().optional().describe("Table name (for table mode)"),
  tableName: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  column: z.string().optional().describe("Vector column name (for table mode)"),
  col: z.string().optional().describe("Alias for column"),
  idColumn: z
    .string()
    .optional()
    .describe("ID column to include in results (default: id)"),
  limit: z
    .unknown()
    .optional()
    .describe("Max rows to process (default: 5, max: 100)"),
  targetDimensions: z
    .unknown()
    .optional()
    .describe("Target number of dimensions (1-16000)"),
  target_dimensions: z
    .unknown()
    .optional()
    .describe("Alias for targetDimensions"),
  dimensions: z
    .unknown()
    .optional()
    .describe("Alias for targetDimensions"),
  seed: z
    .unknown()
    .optional()
    .describe("Random seed for reproducibility"),
  summarize: z
    .boolean()
    .optional()
    .describe(
      "Summarize reduced vectors to preview format in table mode (default: true)",
    ),
});

export const VectorDimensionReduceSchema =
  VectorDimensionReduceSchemaBase.extend({
    limit: z.preprocess(coerceNumber, z.number().int().min(1).max(100).optional()),
    targetDimensions: z.preprocess(coerceNumber, z.number().int().min(1).max(16_000).optional()),
    target_dimensions: z.preprocess(coerceNumber, z.number().int().min(1).max(16_000).optional()),
    dimensions: z.preprocess(coerceNumber, z.number().int().min(1).max(16_000).optional()),
    seed: z.preprocess(coerceNumber, z.number().optional()),
  }).transform((data) => ({
    vector: data.vector,
    table: data.table ?? data.tableName,
    schema: data.schema,
    column: data.column ?? data.col,
    idColumn: data.idColumn,
    targetDimensions:
      data.targetDimensions ?? data.target_dimensions ?? data.dimensions,
    limit: data.limit,
    seed: data.seed,
    summarize: data.summarize,
  })).refine((data) => data.targetDimensions !== undefined, {
    error: "targetDimensions (or target_dimensions/dimensions alias) is required",
  });

export const EmbedSchemaBase = z.object({
  text: z.string().max(100_000).optional().describe("Text to embed"),
  input: z.string().max(100_000).optional().describe("Alias for text"),
  model: z
    .string()
    .optional()
    .describe("Model name (ignored, for compatibility)"),
  dimensions: z
    .unknown()
    .optional()
    .describe("Vector dimensions (1-16000, default: 384)"),
  summarize: z
    .boolean()
    .optional()
    .describe("Truncate embedding for display (default: true)"),
});

export const EmbedSchema = EmbedSchemaBase.extend({
  text: z.string().max(100_000).optional(),
  input: z.string().max(100_000).optional(),
  dimensions: z.preprocess(coerceNumber, z.number().int().min(1).max(16_000).optional()),
}).transform((data) => ({
  text: data.text ?? data.input,
  model: data.model,
  dimensions: data.dimensions,
  summarize: data.summarize,
}));
