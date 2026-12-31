/**
 * postgres-mcp - pgvector Tool Schemas
 *
 * Input validation schemas for vector search, indexing, clustering, optimization, reduction, and embedding.
 * Supports parameter smoothing: col -> column, tableName -> table
 */

import { z } from "zod";
import {
  coerceNumber,
  FiniteNumberArray,
} from "./input-primitives.js";

export { FiniteNumberArray };
export * from "./input-management.js";

// Base schema for MCP exposure (shows all accepted parameters)
export const VectorSearchSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Vector column name"),
  col: z.string().optional().describe("Alias for column"),
  vector: z.array(z.number()).optional().describe("Query vector"),
  queryVector: z.array(z.number()).optional().describe("Alias for vector"),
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
export const VectorSearchSchema = VectorSearchSchemaBase.extend({
  vector: FiniteNumberArray.optional(),
  queryVector: FiniteNumberArray.optional(),
})
  .superRefine((data, ctx) => {
    const rawLimit =
      data.limit !== undefined ? coerceNumber(data.limit) : undefined;
    if (
      rawLimit !== undefined &&
      (typeof rawLimit !== "number" ||
        !Number.isSafeInteger(rawLimit) ||
        rawLimit <= 0 ||
        rawLimit > 1000)
    ) {
      ctx.addIssue({
        code: "custom",
        message: `limit must be an integer between 1 and 1000, received: ${String(data.limit)}`,
        path: ["limit"],
      });
      return;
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
      return;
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
    }
  })
  .transform((data) => {
    let resolvedTable = data.table ?? data.tableName ?? "";
    let resolvedSchema = data.schema;
    // [INVARIANT]: Keep conflicting explicit schema and embedded schema.table intact so downstream OAuth scope authorization sees both.
    if (resolvedTable.includes(".")) {
      const parts = resolvedTable.split(".");
      if (parts.length === 2 && parts[0] && parts[1]) {
        if (resolvedSchema === undefined) {
          resolvedSchema = parts[0];
          resolvedTable = parts[1];
        } else if (resolvedSchema === parts[0]) {
          resolvedTable = parts[1];
        }
      }
    }

    const rawLimit =
      data.limit !== undefined ? coerceNumber(data.limit) : undefined;
    const validLimit =
      typeof rawLimit === "number" &&
      Number.isSafeInteger(rawLimit) &&
      rawLimit > 0 &&
      rawLimit <= 1000
        ? rawLimit
        : undefined;
    const metricCandidate = data.metric ?? data.distanceMetric;
    const resolvedMetric =
      metricCandidate === "cosine" ||
      metricCandidate === "l2" ||
      metricCandidate === "inner_product"
        ? metricCandidate
        : undefined;

    return {
      table: resolvedTable,
      column: data.column ?? data.col ?? "",
      vector: data.vector ?? data.queryVector,
      metric: resolvedMetric,
      limit: validLimit,
      select: data.select,
      where: data.where ?? data.filter,
      schema: resolvedSchema,
      excludeNull: data.excludeNull,
    };
  });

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

export const VectorCreateIndexSchema = VectorCreateIndexSchemaBase.extend({
  lists: z.preprocess(coerceNumber, z.number().int().min(1).max(1_000_000).optional()),
  m: z.preprocess(coerceNumber, z.number().int().min(2).max(100).optional()),
  efConstruction: z.preprocess(coerceNumber, z.number().int().min(4).max(1000).optional()),
  ef_construction: z.preprocess(coerceNumber, z.number().int().min(4).max(1000).optional()),
})
  .superRefine((data, ctx) => {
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
      return;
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
    }
  })
  .transform((data) => {
    const metricCandidate = data.metric ?? data.distanceMetric;
    const resolvedMetric =
      metricCandidate === "cosine" ||
      metricCandidate === "l2" ||
      metricCandidate === "inner_product"
        ? metricCandidate
        : "l2";

    return {
      table: data.table ?? data.tableName ?? "",
      column: data.column ?? data.col ?? "",
      type: data.type ?? data.method,
      metric: resolvedMetric,
      ifNotExists: data.ifNotExists,
      lists: data.lists,
      m: data.m,
      efConstruction: data.efConstruction ?? data.ef_construction,
      schema: data.schema,
      indexName: data.indexName ?? data.name,
    };
  });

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
  schema: z.string().optional().describe("Database schema (default: public)"),
  vectorColumn: z.string().optional().describe("Vector column"),
  vectorCol: z.string().optional().describe("Alias for vectorColumn"),
  vector_column: z.string().optional().describe("Alias for vectorColumn"),
  column: z.string().optional().describe("Alias for vectorColumn"),
  col: z.string().optional().describe("Alias for vectorColumn"),
  textColumn: z.string().optional().describe("Text column for FTS"),
  searchColumn: z.string().optional().describe("Alias for textColumn"),
  search_column: z.string().optional().describe("Alias for textColumn"),
  vector: z.array(z.number()).optional().describe("Query vector"),
  queryVector: z.array(z.number()).optional().describe("Alias for vector"),
  query_vector: z.array(z.number()).optional().describe("Alias for vector"),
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
  vector: FiniteNumberArray.optional(),
  queryVector: FiniteNumberArray.optional(),
  query_vector: FiniteNumberArray.optional(),
  vectorWeight: z.preprocess(coerceNumber, z.number().min(0).max(1).optional()),
  limit: z.preprocess(coerceNumber, z.number().int().min(1).max(1000).optional()),
}).transform((data) => ({
  table: data.table ?? data.tableName ?? "",
  schema: data.schema,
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
  testVector: z.array(z.number()).optional().describe(
    "Test vector for benchmarking",
  ),
  schema: z.string().optional().describe("Database schema (default: public)"),
});

export const PerformanceSchema = PerformanceSchemaBase.extend({
  testVector: FiniteNumberArray.optional(),
}).transform((data) => ({
  table: data.table ?? data.tableName ?? "",
  column: data.column ?? data.col ?? "",
  testVector: data.testVector,
  schema: data.schema,
}));

// Clustering and index optimization schemas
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
