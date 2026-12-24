/**
 * postgres-mcp - JSONB Advanced Schemas
 *
 * Schemas for advanced JSONB operations: merge, diff, normalize, stats, index suggest, security scan.
 * Re-exports all JSONB output schemas from ./output.js.
 */

import { z } from "zod";

import { coerceStrictNumber } from "../../../../utils/query-helpers.js";
import { preprocessJsonbParams } from "./utils.js";

const JsonbNormalizeLimitSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int("limit must be an integer between 0 and 1000")
      .min(0, "limit must be an integer between 0 and 1000")
      .max(1000, "limit must be an integer between 0 and 1000")
      .refine(Number.isSafeInteger, "limit must be a safe integer")
      .optional(),
  )
  .optional();

const JsonbSampleSizeSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int("sampleSize must be an integer between 1 and 10000")
      .min(1, "sampleSize must be an integer between 1 and 10000")
      .max(10_000, "sampleSize must be an integer between 1 and 10000")
      .refine(Number.isSafeInteger, "sampleSize must be a safe integer")
      .optional(),
  )
  .optional();

const JsonbTopKeysLimitSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int("topKeysLimit must be an integer between 1 and 1000")
      .min(1, "topKeysLimit must be an integer between 1 and 1000")
      .max(1000, "topKeysLimit must be an integer between 1 and 1000")
      .refine(Number.isSafeInteger, "topKeysLimit must be a safe integer")
      .optional(),
  )
  .optional();

// ============== NORMALIZE SCHEMA ==============
// Base schema (for MCP inputSchema visibility - no preprocess)
export const JsonbNormalizeSchemaBase = z.object({
  json: z.string().optional().describe("Raw JSON string to normalize"),
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  name: z.string().optional().describe("Table name (alias for table)"),
  column: z.string().optional().describe("JSONB column"),
  col: z.string().optional().describe("JSONB column (alias for column)"),
  mode: z
    .string()
    .optional()
    .describe(
      "keys: text values (all converted to string). pairs: JSONB types preserved. array: for arrays. flatten: recursive. Valid values: keys, array, pairs, flatten.",
    ),
  where: z.string().optional().describe("WHERE clause"),
  filter: z.string().optional().describe("WHERE clause (alias for where)"),
  idColumn: z
    .string()
    .optional()
    .describe(
      'Column to use for row identification (e.g., "id"). If omitted, defaults to "id" if it exists, else uses ctid.',
    ),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe(
      "Maximum number of rows to return (default: 100, max: 1000; 0 = up to 1000).",
    ),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

// Internal schema with refine (for handler validation)
const JsonbNormalizeSchemaRefined = JsonbNormalizeSchemaBase.extend({
  limit: JsonbNormalizeLimitSchema,
})
  .refine(
    (data) =>
      data.json !== undefined ||
      data.table !== undefined ||
      data.tableName !== undefined,
    {
      error:
        "Either 'json' (raw string) or 'table' + 'column' (table mode) is required",
    },
  )
  .refine(
    (data) =>
      data.json !== undefined ||
      data.column !== undefined ||
      data.col !== undefined,
    {
      error:
        "Either 'json' (raw string) or 'table' + 'column' (table mode) is required",
    },
  );

// Full schema with preprocess (for handler parsing)
export const JsonbNormalizeSchema = z.preprocess(
  preprocessJsonbParams,
  JsonbNormalizeSchemaRefined,
);

// ============== STATS SCHEMA ==============
// Base schema (for MCP inputSchema visibility - no preprocess)
export const JsonbStatsSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  name: z.string().optional().describe("Table name (alias for table)"),
  column: z.string().optional().describe("JSONB column"),
  col: z.string().optional().describe("JSONB column (alias for column)"),
  sampleSize: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Sample rows to analyze"),
  where: z.string().optional().describe("WHERE clause to filter rows"),
  filter: z
    .string()
    .optional()
    .describe("WHERE clause to filter rows (alias for where)"),
  topKeysLimit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum number of top keys to return (default: 20)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

// Internal schema with refine (for handler validation)
const JsonbStatsSchemaRefined = JsonbStatsSchemaBase.extend({
  sampleSize: JsonbSampleSizeSchema,
  topKeysLimit: JsonbTopKeysLimitSchema,
})
  .refine((data) => data.table !== undefined || data.tableName !== undefined, {
    error: "Either 'table' or 'tableName' is required",
  })
  .refine((data) => data.column !== undefined || data.col !== undefined, {
    error: "Either 'column' or 'col' is required",
  });

// Full schema with preprocess (for handler parsing)
export const JsonbStatsSchema = z.preprocess(
  preprocessJsonbParams,
  JsonbStatsSchemaRefined,
);

// ============== INDEX SUGGEST SCHEMA ==============
// Base schema (for MCP inputSchema visibility - no preprocess)
export const JsonbIndexSuggestSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  name: z.string().optional().describe("Table name (alias for table)"),
  column: z.string().optional().describe("JSONB column"),
  col: z.string().optional().describe("JSONB column (alias for column)"),
  sampleSize: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Sample rows to analyze"),
  where: z.string().optional().describe("WHERE clause to filter rows"),
  filter: z
    .string()
    .optional()
    .describe("WHERE clause to filter rows (alias for where)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

// Internal schema with refine (for handler validation)
const JsonbIndexSuggestSchemaRefined = JsonbIndexSuggestSchemaBase.extend({
  sampleSize: JsonbSampleSizeSchema,
})
  .refine((data) => data.table !== undefined || data.tableName !== undefined, {
    error: "Either 'table' or 'tableName' is required",
  })
  .refine((data) => data.column !== undefined || data.col !== undefined, {
    error: "Either 'column' or 'col' is required",
  });

// Full schema with preprocess (for handler parsing)
export const JsonbIndexSuggestSchema = z.preprocess(
  preprocessJsonbParams,
  JsonbIndexSuggestSchemaRefined,
);

// ============== SECURITY SCAN SCHEMA ==============
// Base schema (for MCP inputSchema visibility - no preprocess)
export const JsonbSecurityScanSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  name: z.string().optional().describe("Table name (alias for table)"),
  column: z.string().optional().describe("JSONB column"),
  col: z.string().optional().describe("JSONB column (alias for column)"),
  sampleSize: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Sample rows to scan"),
  where: z.string().optional().describe("WHERE clause to filter rows"),
  filter: z
    .string()
    .optional()
    .describe("WHERE clause to filter rows (alias for where)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

// Internal schema with refine (for handler validation)
const JsonbSecurityScanSchemaRefined = JsonbSecurityScanSchemaBase.extend({
  sampleSize: JsonbSampleSizeSchema,
})
  .refine((data) => data.table !== undefined || data.tableName !== undefined, {
    error: "Either 'table' or 'tableName' is required",
  })
  .refine((data) => data.column !== undefined || data.col !== undefined, {
    error: "Either 'column' or 'col' is required",
  });

// Full schema with preprocess (for handler parsing)
export const JsonbSecurityScanSchema = z.preprocess(
  preprocessJsonbParams,
  JsonbSecurityScanSchemaRefined,
);

// ============== MERGE SCHEMA ==============
// Base schema (for MCP inputSchema visibility - no preprocess)
export const JsonbMergeSchemaBase = z.object({
  base: z.unknown().optional().describe("Base JSONB document"),
  json1: z.unknown().optional().describe("Alias for base document"),
  overlay: z.unknown().optional().describe("JSONB to merge on top"),
  json2: z.unknown().optional().describe("Alias for overlay document"),
  deep: z
    .boolean()
    .optional()
    .describe("Deep merge nested objects (default: true)"),
  mergeArrays: z
    .boolean()
    .optional()
    .describe("Concatenate arrays instead of replacing (default: false)"),
});

export const JsonbMergeSchema = JsonbMergeSchemaBase;

// ============== DIFF SCHEMA ==============
// Base schema (for MCP inputSchema visibility - no preprocess)
export const JsonbDiffSchemaBase = z.object({
  doc1: z.unknown().optional().describe("First JSONB object to compare"),
  doc2: z.unknown().optional().describe("Second JSONB object to compare"),
});

export const JsonbDiffSchema = JsonbDiffSchemaBase;

export * from "./output.js";
