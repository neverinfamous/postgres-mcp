/**
 * postgres-mcp - Text Search Tool Schemas
 *
 * Input validation schemas for full-text search and pattern matching.
 *
 * NOTE: Some tools use the "Split Schema" pattern where a Base schema (without
 * z.preprocess) is used for MCP inputSchema visibility, while the full schema
 * (with preprocess) is used in the handler. This is because z.preprocess() can
 * interfere with JSON Schema generation for direct MCP tool calls.
 */

import { z } from "zod";
import { coerceStrictNumber } from "../../../utils/query-helpers.js";
import { isRecord } from "../../../utils/type-guards.js";

/**
 * Preprocess text tool parameters to normalize common input patterns.
 * Exported so tools can apply it in their handlers.
 */
export function preprocessTextParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }
  const result: Record<string, unknown> = { ...input };

  // Alias: tableName → table
  if (result["tableName"] !== undefined && result["table"] === undefined) {
    result["table"] = result["tableName"];
  }
  // Alias: col → column
  if (result["col"] !== undefined && result["column"] === undefined) {
    result["column"] = result["col"];
  }
  // Alias: filter → where
  if (result["filter"] !== undefined && result["where"] === undefined) {
    result["where"] = result["filter"];
  }
  // Alias: text → value (for trigram/fuzzy tools)
  if (result["text"] !== undefined && result["value"] === undefined) {
    result["value"] = result["text"];
  }
  // Alias: query → value (cross-tool normalization)
  if (result["query"] !== undefined && result["value"] === undefined) {
    result["value"] = result["query"];
  }
  // Alias: value → query (cross-tool normalization)
  if (result["value"] !== undefined && result["query"] === undefined) {
    result["query"] = result["value"];
  }
  // Alias: value → pattern (for like search)
  if (result["value"] !== undefined && result["pattern"] === undefined) {
    result["pattern"] = result["value"];
  }
  // Alias: indexName → name (for FTS index tool)
  if (result["indexName"] !== undefined && result["name"] === undefined) {
    result["name"] = result["indexName"];
  }
  // Alias: column (singular) → columns (array) for text search
  if (
    result["column"] !== undefined &&
    result["columns"] === undefined &&
    typeof result["column"] === "string"
  ) {
    result["columns"] = [result["column"]];
  }

  // Parse schema.table format (explicit schema takes priority)
  if (typeof result["table"] === "string" && result["table"].includes(".")) {
    const parts = result["table"].split(".");
    if (parts.length === 2 && parts[0] && parts[1]) {
      // Only override schema if not already explicitly set
      if (result["schema"] === undefined) {
        result["schema"] = parts[0];
      }
      result["table"] = parts[1];
    }
  }

  return result;
}

// =============================================================================
// Base Schemas (for MCP inputSchema visibility - no preprocess)
// [INTENT]: Numeric fields use z.union([z.number(), z.string()]) on MCP-visible
// Base schemas so string inputs (e.g. "abc") pass SDK ingress and return
// structured handler JSON errors instead of raw MCP -32602 frames.
// =============================================================================

export const TextSearchSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  columns: z
    .array(z.string())
    .optional()
    .describe("Text columns to search (array)"),
  column: z
    .string()
    .optional()
    .describe("Text column to search (singular, alias for columns)"),
  col: z.string().optional().describe("Column name (alias for column)"),
  query: z.string().optional().describe("Search query"),
  value: z.string().optional().describe("Search query (alias for query)"),
  text: z.string().optional().describe("Search query (alias for query)"),
  config: z
    .string()
    .optional()
    .describe("Text search config (default: english)"),
  select: z.array(z.string()).optional().describe("Columns to return"),
  limit: z.union([z.number(), z.string()]).optional().describe("Max results"),
  cursor: z
    .string()
    .optional()
    .describe("Opaque base64 pagination cursor from previous nextCursor"),
  includeFacets: z
    .boolean()
    .optional()
    .describe("Include per-column and total match count facets"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

export const TrigramSimilaritySchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  column: z.string().optional().describe("Column to compare"),
  col: z.string().optional().describe("Column name (alias for column)"),
  value: z.string().optional().describe("Value to compare against"),
  text: z.string().optional().describe("Value to compare against (alias for value)"),
  query: z.string().optional().describe("Value to compare against (alias for value)"),
  threshold: z
    .union([z.number(), z.string()])
    .optional()
    .describe(
      "Similarity threshold (0-1, default 0.3; use 0.1-0.2 for partial matches)",
    ),
  select: z.array(z.string()).optional().describe("Columns to return"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Max results (default: 100 to prevent large payloads)"),
  where: z.string().optional().describe("Additional WHERE clause filter"),
  filter: z.string().optional().describe("WHERE clause filter (alias for where)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

export const RegexpMatchSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  column: z.string().optional().describe("Column to match"),
  col: z.string().optional().describe("Column name (alias for column)"),
  pattern: z.string().optional().describe("POSIX regex pattern"),
  flags: z
    .string()
    .optional()
    .describe("Regex flags (only 'i' case-insensitive is supported)"),
  select: z.array(z.string()).optional().describe("Columns to return"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Max results (default: 100 to prevent large payloads)"),
  where: z.string().optional().describe("Additional WHERE clause filter"),
  filter: z.string().optional().describe("WHERE clause filter (alias for where)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

export const TextRankSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  column: z.string().optional().describe("Single column to search"),
  col: z.string().optional().describe("Column name (alias for column)"),
  columns: z
    .array(z.string())
    .optional()
    .describe("Multiple columns to search (alternative to column)"),
  query: z.string().optional(),
  value: z.string().optional().describe("Search query (alias for query)"),
  text: z.string().optional().describe("Search query (alias for query)"),
  config: z.string().optional(),
  normalization: z.union([z.number(), z.string()]).optional(),
  select: z.array(z.string()).optional().describe("Columns to return"),
  limit: z.union([z.number(), z.string()]).optional().describe("Max results"),
  cursor: z
    .string()
    .optional()
    .describe("Opaque base64 pagination cursor from previous nextCursor"),
  includeFacets: z
    .boolean()
    .optional()
    .describe("Include per-column and total match count facets"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

export const HeadlineSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  column: z.string().optional(),
  col: z.string().optional().describe("Column name (alias for column)"),
  query: z.string().optional(),
  value: z.string().optional().describe("Search query (alias for query)"),
  text: z.string().optional().describe("Search query (alias for query)"),
  config: z.string().optional(),
  options: z
    .string()
    .optional()
    .describe(
      'Headline options (e.g., "MaxWords=20, MinWords=5"). Note: MinWords must be < MaxWords.',
    ),
  startSel: z
    .string()
    .optional()
    .describe("Start selection marker (default: <b>)"),
  stopSel: z
    .string()
    .optional()
    .describe("Stop selection marker (default: </b>)"),
  maxWords: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum words in headline"),
  minWords: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Minimum words in headline"),
  select: z
    .array(z.string())
    .optional()
    .describe('Columns to return for row identification (e.g., ["id"])'),
  limit: z.union([z.number(), z.string()]).optional().describe("Max results"),
  cursor: z
    .string()
    .optional()
    .describe("Opaque base64 pagination cursor from previous nextCursor"),
  includeFacets: z
    .boolean()
    .optional()
    .describe("Include per-column and total match count facets"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

export const FtsIndexSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  column: z.string().optional(),
  col: z.string().optional().describe("Column name (alias for column)"),
  name: z.string().optional(),
  indexName: z.string().optional().describe("Index name (alias for name)"),
  config: z.string().optional(),
  ifNotExists: z
    .boolean()
    .optional()
    .describe("Skip if index already exists (default: true)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

export const FuzzyMatchSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  column: z.string().optional(),
  col: z.string().optional().describe("Column name (alias for column)"),
  value: z.string().optional(),
  text: z.string().optional().describe("Value to match (alias for value)"),
  query: z.string().optional().describe("Value to match (alias for value)"),
  method: z
    .string()
    .optional()
    .describe(
      "Fuzzy match method (default: levenshtein). Valid: soundex, levenshtein, damerau-levenshtein, metaphone",
    ),
  maxDistance: z
    .union([z.number(), z.string()])
    .optional()
    .describe(
      "Max Levenshtein distance (default: 3, range: 0-100; use 5+ for longer strings)",
    ),
  select: z.array(z.string()).optional().describe("Columns to return"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Max results (default: 100 to prevent large payloads)"),
  where: z.string().optional().describe("Additional WHERE clause filter"),
  filter: z.string().optional().describe("WHERE clause filter (alias for where)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

export const LikeSearchSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  column: z.string().optional(),
  col: z.string().optional().describe("Column name (alias for column)"),
  pattern: z.string().optional(),
  value: z.string().optional().describe("Pattern (alias for pattern)"),
  text: z.string().optional().describe("Pattern (alias for pattern)"),
  query: z.string().optional().describe("Pattern (alias for pattern)"),
  caseSensitive: z
    .boolean()
    .optional()
    .describe("Use case-sensitive LIKE (default: false, uses ILIKE)"),
  select: z.array(z.string()).optional(),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Max results (default: 100 to prevent large payloads)"),
  where: z.string().optional().describe("Additional WHERE clause filter"),
  filter: z.string().optional().describe("WHERE clause filter (alias for where)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

export const SentimentSchemaBase = z.object({
  text: z.string().optional().describe("Text to analyze"),
  returnWords: z
    .boolean()
    .optional()
    .describe("Return matched sentiment words"),
});

export const NormalizeSchemaBase = z.object({
  text: z.string().optional().describe("Text to remove accent marks from"),
});

export const ToVectorSchemaBase = z.object({
  text: z.string().optional().describe("Text to convert to tsvector"),
  config: z
    .string()
    .optional()
    .describe("Text search configuration (default: english)"),
});

export const ToQuerySchemaBase = z.object({
  text: z.string().optional().describe("Text to convert to tsquery"),
  config: z
    .string()
    .optional()
    .describe("Text search configuration (default: english)"),
  mode: z
    .string()
    .optional()
    .describe(
      "Query parsing mode: plain (default), phrase (proximity), websearch (Google-like)",
    ),
});

export const TextSearchConfigSchemaBase = z.object({});

// =============================================================================
// Full Schemas (with preprocess - for handler parsing)
// =============================================================================

const TextLimitSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int()
      .min(1, "limit must be greater than 0")
      .max(100, "limit must not exceed 100")
      .refine(Number.isSafeInteger, "limit must be a safe integer")
      .optional(),
  )
  .optional();

export const TextSearchSchema = z.preprocess(
  preprocessTextParams,
  TextSearchSchemaBase.extend({
    limit: TextLimitSchema,
  }),
);

export const TrigramSimilaritySchema = z.preprocess(
  preprocessTextParams,
  TrigramSimilaritySchemaBase.extend({
    limit: TextLimitSchema,
    threshold: z
      .preprocess(coerceStrictNumber, z.number().min(0).max(1).optional())
      .optional(),
  }),
);

export const RegexpMatchSchema = z.preprocess(
  preprocessTextParams,
  RegexpMatchSchemaBase.extend({
    limit: TextLimitSchema,
  }),
);

const HeadlineWordsSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int("Headline word count must be an integer")
      .min(1, "Headline word count must be at least 1")
      .max(1000, "Headline word count must not exceed 1000")
      .refine(Number.isSafeInteger, "Headline word count must be a safe integer")
      .optional(),
  )
  .optional();

const TextRankNormalizationSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int("normalization must be an integer bitmask between 0 and 63")
      .min(0, "normalization must be an integer bitmask between 0 and 63")
      .max(63, "normalization must be an integer bitmask between 0 and 63")
      .refine(Number.isSafeInteger, "normalization must be a safe integer")
      .optional(),
  )
  .optional();

export const TextRankSchema = z.preprocess(
  preprocessTextParams,
  TextRankSchemaBase.extend({
    limit: TextLimitSchema,
    normalization: TextRankNormalizationSchema,
  }),
);

export const HeadlineSchema = z.preprocess(
  preprocessTextParams,
  HeadlineSchemaBase.extend({
    limit: TextLimitSchema,
    maxWords: HeadlineWordsSchema,
    minWords: HeadlineWordsSchema,
  }),
);

export const FtsIndexSchema = z.preprocess(
  preprocessTextParams,
  FtsIndexSchemaBase,
);

export const FuzzyMatchSchema = z.preprocess(
  preprocessTextParams,
  FuzzyMatchSchemaBase.extend({
    limit: TextLimitSchema,
    maxDistance: z
      .preprocess(
        coerceStrictNumber,
        z
          .number()
          .int()
          .min(0)
          .max(100)
          .refine(Number.isSafeInteger, "maxDistance must be a safe integer")
          .optional(),
      )
      .optional(),
  }),
);

export const LikeSearchSchema = z.preprocess(
  preprocessTextParams,
  LikeSearchSchemaBase.extend({
    limit: TextLimitSchema,
  }),
);

export const SentimentSchema = z.object({
  text: z.string().describe("Text to analyze"),
  returnWords: z
    .boolean()
    .optional()
    .describe("Return matched sentiment words"),
});

export const NormalizeSchema = z.object({
  text: z.string().describe("Text to remove accent marks from"),
});

export const ToVectorSchema = z.object({
  text: z.string().describe("Text to convert to tsvector"),
  config: z
    .string()
    .optional()
    .describe("Text search configuration (default: english)"),
});

export const ToQuerySchema = z.object({
  text: z.string().describe("Text to convert to tsquery"),
  config: z
    .string()
    .optional()
    .describe("Text search configuration (default: english)"),
  mode: z
    .enum(["plain", "phrase", "websearch"])
    .optional()
    .describe(
      "Query parsing mode: plain (default), phrase (proximity), websearch (Google-like)",
    ),
});

export * from "./text-search-output.js";
