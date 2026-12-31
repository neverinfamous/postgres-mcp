/**
 * postgres-mcp - pgvector Management Input Schemas
 *
 * Input validation schemas for dimension reduction and embedding generation.
 */

import { z } from "zod";
import { coerceNumber, FiniteNumberArray } from "./input-primitives.js";

export const VectorDimensionReduceSchemaBase = z.object({
  vector: z.array(z.number()).optional().describe(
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
    vector: FiniteNumberArray.optional(),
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
  text: z.string().optional().describe("Text to embed"),
  input: z.string().optional().describe("Alias for text"),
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
