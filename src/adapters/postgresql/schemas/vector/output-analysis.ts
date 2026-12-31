/**
 * postgres-mcp - pgvector Analysis Output Schemas
 *
 * Output validation schemas for pgvector analysis and utility tools.
 */

import { ErrorResponseFields } from "../error-response-fields.js";
import { z } from "zod";

/**
 * Output schema for pg_vector_aggregate
 */
export const VectorAggregateOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether aggregation succeeded"),
    table: z.string().optional().describe("Table name"),
    column: z.string().optional().describe("Column name"),
    count: z.number().optional().describe("Number of vectors aggregated"),
    average_vector: z
      .union([
        z.object({
          preview: z.array(z.number()).nullable().describe("Vector preview"),
          dimensions: z.number().describe("Vector dimensions"),
          truncated: z.boolean().describe("Whether vector is truncated"),
        }),
        z.array(z.number()),
        z.string(),
      ])
      .nullable()
      .optional()
      .describe("Average vector"),
    groups: z
      .array(
        z.object({
          group_key: z.unknown().describe("Group key value"),
          count: z.number().describe("Count in group"),
          average_vector: z
            .union([
              z.object({
                preview: z
                  .array(z.number())
                  .nullable()
                  .describe("Vector preview"),
                dimensions: z.number().describe("Vector dimensions"),
                truncated: z.boolean().describe("Whether vector is truncated"),
              }),
              z.array(z.number()),
              z.string(),
            ])
            .nullable()
            .optional(),
        }),
      )
      .optional()
      .describe("Grouped aggregation results"),
    note: z.string().optional().describe("Additional note"),
    error: z.string().optional().describe("Error message"),
    requiredParams: z
      .array(z.string())
      .optional()
      .describe("Required parameters"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Vector aggregation result");

/**
 * Output schema for pg_vector_cluster
 */
export const VectorClusterOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether clustering succeeded"),
    k: z.number().optional().describe("Number of clusters"),
    iterations: z.number().optional().describe("Number of iterations executed"),
    converged: z
      .boolean()
      .optional()
      .describe("Whether K-means converged before max iterations"),
    sampleSize: z.number().optional().describe("Sample size used"),
    centroids: z
      .array(
        z.object({
          vector: z
            .union([z.array(z.number()), z.string()])
            .optional()
            .describe("Full centroid"),
          preview: z.array(z.number()).optional().describe("Centroid preview"),
          dimensions: z.number().optional().describe("Dimensions"),
          truncated: z.boolean().optional().describe("Truncated flag"),
        }),
      )
      .optional()
      .describe("Cluster centroids"),
    note: z.string().optional().describe("Additional note"),
    error: z.string().optional().describe("Error message"),
    availableDataPoints: z
      .number()
      .optional()
      .describe("Available data points"),
    requiredParams: z
      .array(z.string())
      .optional()
      .describe("Required parameters"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Vector clustering result");

/**
 * Output schema for pg_vector_index_optimize
 */
export const VectorIndexOptimizeOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether analysis succeeded"),
    table: z.string().optional().describe("Table name"),
    column: z.string().optional().describe("Column name"),
    dimensions: z.number().nullable().optional().describe("Vector dimensions"),
    estimatedRows: z.number().optional().describe("Estimated row count"),
    tableSize: z.string().optional().describe("Table size"),
    existingIndexes: z
      .array(
        z.object({
          indexname: z.string().describe("Index name"),
          indexdef: z.string().describe("Index definition"),
        }),
      )
      .optional()
      .describe("Existing vector indexes"),
    recommendations: z
      .array(
        z.object({
          type: z.string().describe("Index type recommendation"),
          lists: z.number().optional().describe("IVFFlat lists parameter"),
          m: z.number().optional().describe("HNSW m parameter"),
          efConstruction: z
            .number()
            .optional()
            .describe("HNSW ef_construction"),
          reason: z.string().describe("Recommendation reason"),
        }),
      )
      .optional()
      .describe("Index recommendations"),
    error: z.string().optional().describe("Error message"),
    requiredParams: z
      .array(z.string())
      .optional()
      .describe("Required parameters"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Vector index optimization result");

/**
 * Output schema for pg_hybrid_search
 */
export const HybridSearchOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether search succeeded"),
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Hybrid search results"),
    count: z.number().optional().describe("Number of results"),
    vectorWeight: z.number().optional().describe("Vector score weight"),
    textWeight: z.number().optional().describe("Text score weight"),
    error: z.string().optional().describe("Error message"),
    expectedDimensions: z.number().optional().describe("Expected dimensions"),
    providedDimensions: z.number().optional().describe("Provided dimensions"),
    parameterWithIssue: z.string().optional().describe("Parameter with error"),
    columnType: z.string().optional().describe("Actual column type"),
    requiredParams: z
      .array(z.string())
      .optional()
      .describe("Required parameters"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Hybrid search result");

/**
 * Output schema for pg_vector_performance
 */
export const VectorPerformanceOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether analysis succeeded"),
    table: z.string().optional().describe("Table name"),
    column: z.string().optional().describe("Column name"),
    tableSize: z.string().optional().describe("Table size"),
    estimatedRows: z.number().optional().describe("Estimated row count"),
    indexes: z
      .array(
        z.object({
          indexname: z.string().describe("Index name"),
          indexdef: z.string().describe("Index definition"),
          index_size: z.string().describe("Index size"),
          idx_scan: z.number().nullable().describe("Index scans"),
          idx_tup_read: z.number().nullable().describe("Tuples read"),
        }),
      )
      .optional()
      .describe("Vector indexes"),
    benchmark: z
      .array(z.record(z.string(), z.unknown()))
      .nullable()
      .optional()
      .describe("EXPLAIN ANALYZE output"),
    recommendations: z
      .array(z.string())
      .optional()
      .describe("Performance recommendations"),
    testVectorSource: z.string().optional().describe("Test vector source"),
    hint: z.string().optional().describe("Helpful hint"),
    error: z.string().optional().describe("Error message"),
    expectedDimensions: z.number().optional().describe("Expected dimensions"),
    providedDimensions: z.number().optional().describe("Provided dimensions"),
    requiredParams: z
      .array(z.string())
      .optional()
      .describe("Required parameters"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Vector performance analysis result");

/**
 * Output schema for pg_vector_dimension_reduce
 */
export const VectorDimensionReduceOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether reduction succeeded"),
    mode: z.string().optional().describe("Execution mode (direct or table)"),
    originalDimensions: z.number().optional().describe("Original dimensions"),
    targetDimensions: z.number().optional().describe("Target dimensions"),
    reducedVector: z
      .array(z.number())
      .optional()
      .describe("Reduced vector (direct mode)"),
    seed: z.number().optional().describe("Random seed used"),
    method: z
      .string()
      .optional()
      .describe("Reduction method used (random_projection)"),
    note: z.string().optional().describe("Additional note"),
    table: z.string().optional().describe("Table name"),
    column: z.string().optional().describe("Column name"),
    rows: z
      .array(
        z.object({
          id: z.unknown().optional().describe("Row ID"),
          original_dimensions: z
            .number()
            .optional()
            .describe("Original vector dimensions"),
          preview: z
            .array(z.number())
            .nullable()
            .optional()
            .describe("Vector preview"),
          dimensions: z.number().optional().describe("Dimensions"),
          truncated: z.boolean().optional().describe("Truncated flag"),
        }),
      )
      .optional()
      .describe("Reduced vectors (table mode)"),
    rowsProcessed: z.number().optional().describe("Rows processed"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether table-mode results were truncated at limit"),
    truncationNotice: z
      .string()
      .optional()
      .describe("Truncation notice when more rows exist beyond limit"),
    summarized: z
      .boolean()
      .optional()
      .describe("Whether table-mode vectors were summarized"),
    hint: z.string().optional().describe("Output format hint"),
    error: z.string().optional().describe("Error message"),
    requiredParams: z
      .array(z.string())
      .optional()
      .describe("Required parameters"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Vector dimension reduction result");

/**
 * Output schema for pg_vector_embed
 */
export const VectorEmbedOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether embedding succeeded"),
    text: z.string().optional().describe("Input text"),
    textLength: z.number().optional().describe("Input text length"),
    dimensions: z.number().optional().describe("Embedding dimensions"),
    embedding: z
      .object({
        preview: z.array(z.number()).nullable().describe("Embedding preview"),
        dimensions: z.number().describe("Full dimensions"),
        truncated: z.boolean().describe("Whether truncated"),
      })
      .optional()
      .describe("Generated embedding"),
    warning: z.string().optional().describe("Demo embedding warning"),
    note: z.string().optional().describe("Production usage note"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Vector embedding result");

/**
 * Output schema for pg_vector_validate
 */
export const VectorValidateOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether validation succeeded"),
    valid: z.boolean().optional().describe("Whether validation passed"),
    vectorDimensions: z
      .number()
      .optional()
      .describe("Dimensions of provided vector"),
    columnDimensions: z
      .number()
      .optional()
      .describe("Dimensions expected by column"),
    expectedDimensions: z
      .number()
      .optional()
      .describe("Expected dimensions (from column or param)"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Vector validation result");
