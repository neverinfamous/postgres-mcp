/**
 * postgres-mcp - pgvector Output Schemas
 *
 * Output validation schemas for MCP 2025-11-25 structured content compliance.
 * Analysis schemas live in `./output-analysis.ts`.
 */

import { ErrorResponseFields } from "../error-response-fields.js";
import { z } from "zod";

export {
  VectorAggregateOutputSchema,
  VectorClusterOutputSchema,
  VectorIndexOptimizeOutputSchema,
  HybridSearchOutputSchema,
  VectorPerformanceOutputSchema,
  VectorDimensionReduceOutputSchema,
  VectorEmbedOutputSchema,
  VectorValidateOutputSchema,
} from "./output-analysis.js";

/**
 * Output schema for pg_vector_create_extension
 */
export const VectorCreateExtensionOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether extension was enabled"),
    message: z.string().optional().describe("Status message"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Vector extension creation result");

/**
 * Output schema for pg_vector_add_column
 */
export const VectorAddColumnOutputSchema = z
  .object({
    success: z.boolean().describe("Whether operation succeeded"),
    table: z.string().optional().describe("Table name"),
    column: z.string().optional().describe("Column name"),
    dimensions: z.number().optional().describe("Vector dimensions"),
    ifNotExists: z.boolean().optional().describe("If NOT EXISTS was used"),
    alreadyExists: z.boolean().optional().describe("Column already existed"),
    message: z.string().optional().describe("Status message"),
    error: z.string().optional().describe("Error message"),
    requiredParams: z
      .array(z.string())
      .optional()
      .describe("Required parameters"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Vector column addition result");

/**
 * Output schema for pg_vector_insert
 */
export const VectorInsertOutputSchema = z
  .object({
    success: z.boolean().describe("Whether insert succeeded"),
    rowsAffected: z.number().optional().describe("Number of rows affected"),
    mode: z
      .enum(["insert", "update"])
      .optional()
      .describe("Operation mode used"),
    columnsUpdated: z
      .number()
      .optional()
      .describe("Number of columns updated (update mode)"),
    error: z.string().optional().describe("Error message"),
    expectedDimensions: z.number().optional().describe("Expected dimensions"),
    providedDimensions: z.number().optional().describe("Provided dimensions"),
    requiredParams: z
      .array(z.string())
      .optional()
      .describe("Required parameters"),
    example: z.string().optional().describe("Example usage"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Vector insert/update result");

/**
 * Output schema for pg_vector_search
 */
export const VectorSearchOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether search succeeded"),
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Search results with distance"),
    count: z.number().optional().describe("Number of results"),
    metric: z.string().optional().describe("Distance metric used"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether results were truncated"),
    hint: z.string().optional().describe("Helpful hint"),
    note: z.string().optional().describe("Additional note"),
    error: z.string().optional().describe("Error message"),
    expectedDimensions: z.number().optional().describe("Expected dimensions"),
    providedDimensions: z.number().optional().describe("Provided dimensions"),
    requiredParams: z
      .array(z.string())
      .optional()
      .describe("Required parameters"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Vector search result");

/**
 * Output schema for pg_vector_create_index
 */
export const VectorCreateIndexOutputSchema = z
  .object({
    success: z.boolean().describe("Whether index creation succeeded"),
    index: z.string().optional().describe("Index name"),
    type: z.string().optional().describe("Index type (ivfflat/hnsw)"),
    metric: z.string().optional().describe("Distance metric"),
    table: z.string().optional().describe("Table name"),
    column: z.string().optional().describe("Column name"),
    appliedParams: z
      .record(z.string(), z.number())
      .optional()
      .describe("Applied index parameters"),
    ifNotExists: z.boolean().optional().describe("If NOT EXISTS was used"),
    alreadyExists: z.boolean().optional().describe("Index already existed"),
    message: z.string().optional().describe("Status message"),
    error: z.string().optional().describe("Error message"),
    requiredParams: z
      .array(z.string())
      .optional()
      .describe("Required parameters"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Vector index creation result");

/**
 * Output schema for pg_vector_distance
 */
export const VectorDistanceOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether calculation succeeded"),
    distance: z.number().nullable().optional().describe("Calculated distance"),
    metric: z.string().optional().describe("Distance metric used"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Vector distance calculation result");

/**
 * Output schema for pg_vector_normalize
 */
export const VectorNormalizeOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether normalization succeeded"),
    normalized: z
      .array(z.number())
      .optional()
      .describe("Normalized vector (unit length)"),
    magnitude: z.number().optional().describe("Original vector magnitude"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Vector normalization result");

/**
 * Output schema for pg_vector_batch_insert
 */
export const VectorBatchInsertOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether batch insert succeeded"),
    rowsInserted: z.number().optional().describe("Number of vectors inserted"),
    rowsAffected: z.number().optional().describe("Rows affected by insert"),
    message: z.string().optional().describe("Status message"),
    error: z.string().optional().describe("Error message"),
    expectedDimensions: z.number().optional().describe("Expected dimensions"),
    providedDimensions: z.number().optional().describe("Provided dimensions"),
    requiredParams: z
      .array(z.string())
      .optional()
      .describe("Required parameters missing from input"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Vector batch insert result");
