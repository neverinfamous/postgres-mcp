/**
 * postgres-mcp - ltree Extension Schemas
 *
 * Input validation schemas for ltree tools (output schemas re-exported from `./ltree-output.ts`).
 */

import { z } from "zod";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";
import { isRecord } from "../../../../utils/type-guards.js";
import { normalizeOptionalParams } from "./shared.js";

// =============================================================================
// Preprocessors
// =============================================================================

/**
 * Preprocess ltree table parameters:
 * - Alias: tableName/name -> table
 * - Alias: col -> column
 * - Parse schema.table format
 */
function preprocessLtreeTableParams(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const result: Record<string, unknown> = { ...input };

  if (result["table"] === undefined) {
    if (result["tableName"] !== undefined)
      result["table"] = result["tableName"];
    else if (result["name"] !== undefined) result["table"] = result["name"];
  }

  if (result["col"] !== undefined && result["column"] === undefined) {
    result["column"] = result["col"];
  }

  if (
    typeof result["table"] === "string" &&
    result["table"].includes(".") &&
    result["schema"] === undefined
  ) {
    const parts = result["table"].split(".");
    if (parts.length === 2 && parts[0] !== "" && parts[1] !== "") {
      result["schema"] = parts[0];
      result["table"] = parts[1];
    }
  }

  return result;
}

// =============================================================================
// Base Schemas (MCP Visibility)
// =============================================================================

/**
 * Base schema for MCP visibility.
 */
export const LtreeCreateExtensionSchemaBase = z.object({
  schema: z.string().optional().describe("Schema name (default: public)"),
});

export const LtreeCreateExtensionSchema = z.object({
  schema: z.string().optional().describe("Schema name (default: public)"),
});

/**
 * Base schema for MCP visibility.
 */
export const LtreeQuerySchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("ltree column name"),
  col: z.string().optional().describe("Alias for column"),
  path: z
    .string()
    .optional()
    .describe('ltree path to query (e.g., "Top.Science.Astronomy")'),
  pattern: z.string().optional().describe("Alias for path"),
  mode: z
    .string()
    .optional()
    .describe("Query mode: ancestors, descendants (default), or exact"),
  type: z
    .string()
    .optional()
    .describe("Alias for mode"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum results"),
  maxResults: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Alias for limit"),
});

/**
 * Base schema for MCP visibility.
 */
export const LtreeSubpathSchemaBase = z.object({
  path: z
    .string()
    .optional()
    .describe('ltree path (e.g., "Top.Science.Astronomy.Stars")'),
  offset: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Starting position (0-indexed, negative counts from end)"),
  start: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Alias for offset"),
  from: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Alias for offset"),
  length: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Number of labels (omit for rest of path)"),
  len: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Alias for length"),
  end: z
    .union([z.number(), z.string()])
    .optional()
    .describe("End index (calculates length)"),
});

/**
 * Base schema for MCP visibility.
 */
export const LtreeMatchSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("ltree column name"),
  col: z.string().optional().describe("Alias for column"),
  pattern: z
    .string()
    .optional()
    .describe('lquery pattern (e.g., "*.Science.*" or "Top.*{1,3}.Stars")'),
  query: z.string().optional().describe("Alias for pattern"),
  lquery: z.string().optional().describe("Alias for pattern"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum results"),
  maxResults: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Alias for limit"),
});

/**
 * Base schema for MCP visibility.
 */
export const LtreeConvertColumnSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Text column to convert to ltree"),
  col: z.string().optional().describe("Alias for column"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

/**
 * Base schema for MCP visibility.
 */
export const LtreeIndexSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("ltree column name"),
  col: z.string().optional().describe("Alias for column"),
  indexName: z
    .string()
    .optional()
    .describe("Custom index name (auto-generated if omitted)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

// =============================================================================
// Transformed Schemas (Handler Validation)
// =============================================================================

/**
 * Schema for querying ltree hierarchies (ancestors/descendants).
 * Accepts 'pattern' as alias for 'path', 'type' as alias for 'mode', 'col'/'tableName'/'name' aliases.
 */
export const LtreeQuerySchema = z.preprocess(
  (input) => {
    const obj = preprocessLtreeTableParams(input);
    if (!isRecord(obj)) return obj;
    const result: Record<string, unknown> = { ...obj };
    if (result["pattern"] !== undefined && result["path"] === undefined) {
      result["path"] = result["pattern"];
    }
    // Alias: type -> mode
    if (result["type"] !== undefined && result["mode"] === undefined) {
      result["mode"] = result["type"];
    }
    // Alias: maxResults -> limit
    if (result["maxResults"] !== undefined && result["limit"] === undefined) {
      result["limit"] = result["maxResults"];
    }
    return result;
  },
  z.object({
    table: z.string().describe("Table name"),
    column: z.string().describe("ltree column name"),
    path: z
      .string()
      .describe('ltree path to query (e.g., "Top.Science.Astronomy")'),
    mode: z
      .enum(["ancestors", "descendants", "exact"])
      .optional()
      .describe(
        "Query mode: ancestors (@>), descendants (<@), or exact (default: descendants)",
      ),
    schema: z.string().optional().describe("Schema name (default: public)"),
    limit: z
      .preprocess(
        coerceStrictNumber,
        z
          .number()
          .int()
          .min(1)
          .max(10_000)
          .refine(Number.isSafeInteger, {
            error: "limit must be a safe integer between 1 and 10000",
          })
          .default(50),
      )
      .describe("Maximum results (default: 50)"),
  }),
);

/**
 * Schema for extracting subpath from ltree.
 * Accepts 'start'/'from' as alias for 'offset', 'len' for 'length', and 'end' (computes length = end - offset).
 */
export const LtreeSubpathSchema = z.preprocess(
  (input) => {
    if (!isRecord(input)) return input;
    const result: Record<string, unknown> = { ...input };
    // Alias: len -> length (PostgreSQL function uses len)
    if (result["len"] !== undefined && result["length"] === undefined) {
      result["length"] = result["len"];
    }
    // Alias: start/from -> offset
    if (result["start"] !== undefined && result["offset"] === undefined) {
      result["offset"] = result["start"];
    } else if (result["from"] !== undefined && result["offset"] === undefined) {
      result["offset"] = result["from"];
    }
    // Default offset to 0 if not provided
    if (result["offset"] === undefined) {
      result["offset"] = 0;
    }
    // Alias: end -> length (computed as end - offset, where offset defaults to 0)
    if (
      result["end"] !== undefined &&
      result["length"] === undefined &&
      result["len"] === undefined
    ) {
      const start = coerceStrictNumber(result["offset"]);
      const end = coerceStrictNumber(result["end"]);
      if (
        typeof start === "number" &&
        Number.isFinite(start) &&
        typeof end === "number" &&
        Number.isFinite(end)
      ) {
        result["length"] = end - start;
      } else {
        result["length"] = end;
      }
    }
    return result;
  },
  z.object({
    path: z
      .string()
      .describe('ltree path (e.g., "Top.Science.Astronomy.Stars")'),
    offset: z
      .preprocess(
        coerceStrictNumber,
        z
          .number()
          .int()
          .min(-2_147_483_648)
          .max(2_147_483_647)
          .refine(Number.isSafeInteger, {
            error: "offset must be a safe 32-bit integer",
          }),
      )
      .describe(
        "Starting position (0-indexed, negative counts from end). Default: 0",
      ),
    length: z
      .preprocess(
        coerceStrictNumber,
        z
          .number()
          .int()
          .min(-2_147_483_648)
          .max(2_147_483_647)
          .refine(Number.isSafeInteger, {
            error: "length must be a safe 32-bit integer",
          })
          .optional(),
      )
      .describe("Number of labels (omit for rest of path). Alias: len"),
  }),
);

/**
 * Base schema for MCP visibility - no min constraint.
 */
export const LtreeLcaSchemaBase = z.object({
  paths: z
    .array(z.string())
    .optional()
    .describe("Array of ltree paths to find common ancestor (minimum 1)"),
});

/**
 * Schema for finding longest common ancestor.
 * Enforces minimum 1 path; used inside handler try/catch.
 */
export const LtreeLcaSchema = z.object({
  paths: z
    .array(z.string())
    .min(1, { error: "At least 1 path is required" })
    .describe("Array of ltree paths to find common ancestor"),
});

/**
 * Schema for pattern matching with lquery.
 * Accepts 'query'/'lquery' as aliases for 'pattern', 'maxResults' as alias for 'limit'.
 */
export const LtreeMatchSchema = z.preprocess(
  (input) => {
    const obj = preprocessLtreeTableParams(input);
    if (!isRecord(obj)) return obj;
    const result: Record<string, unknown> = { ...obj };
    // Alias: query/lquery -> pattern
    if (result["pattern"] === undefined) {
      if (result["query"] !== undefined) result["pattern"] = result["query"];
      else if (result["lquery"] !== undefined)
        result["pattern"] = result["lquery"];
    }
    // Alias: maxResults -> limit
    if (result["maxResults"] !== undefined && result["limit"] === undefined) {
      result["limit"] = result["maxResults"];
    }
    return result;
  },
  z.object({
    table: z.string().describe("Table name"),
    column: z.string().describe("ltree column name"),
    pattern: z
      .string()
      .describe('lquery pattern (e.g., "*.Science.*" or "Top.*{1,3}.Stars")'),
    schema: z.string().optional().describe("Schema name (default: public)"),
    limit: z
      .preprocess(
        coerceStrictNumber,
        z
          .number()
          .int()
          .min(1)
          .max(10_000)
          .refine(Number.isSafeInteger, {
            error: "limit must be a safe integer between 1 and 10000",
          })
          .default(50),
      )
      .describe("Maximum results (default: 50)"),
  }),
);

/**
 * Schema for listing ltree columns in the database.
 */
export const LtreeListColumnsSchemaBase = z.object({
  schema: z
    .string()
    .optional()
    .describe("Schema name to filter (all schemas if omitted)"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum columns to return (default: 100, max: 100)"),
});

export const LtreeListColumnsSchema = z.preprocess(
  normalizeOptionalParams,
  z.object({
    schema: z.string().optional(),
    limit: z
      .preprocess(
        coerceStrictNumber,
        z
          .number()
          .int()
          .min(1)
          .max(100)
          .refine(Number.isSafeInteger, {
            error: "limit must be a safe integer between 1 and 100",
          })
          .default(100),
      )
      .describe("Maximum columns to return (default: 100, max: 100)"),
  }),
);

/**
 * Schema for converting a text column to ltree.
 * Accepts 'tableName'/'name' as aliases for 'table', 'col' as alias for 'column'.
 */
export const LtreeConvertColumnSchema = z.preprocess(
  preprocessLtreeTableParams,
  z.object({
    table: z.string().describe("Table name"),
    column: z.string().describe("Text column to convert to ltree"),
    schema: z.string().optional().describe("Schema name (default: public)"),
  }),
);

/**
 * Schema for creating a GiST index on ltree column.
 * Accepts 'tableName'/'name' as aliases for 'table', 'col' as alias for 'column'.
 */
export const LtreeIndexSchema = z.preprocess(
  preprocessLtreeTableParams,
  z.object({
    table: z.string().describe("Table name"),
    column: z.string().describe("ltree column name"),
    indexName: z
      .string()
      .optional()
      .describe("Custom index name (auto-generated if omitted)"),
    schema: z.string().optional().describe("Schema name (default: public)"),
  }),
);

// =============================================================================
// Output Schemas (re-exported from ./ltree-output.ts)
// =============================================================================

export {
  LtreeCreateExtensionOutputSchema,
  LtreeQueryOutputSchema,
  LtreeSubpathOutputSchema,
  LtreeLcaOutputSchema,
  LtreeMatchOutputSchema,
  LtreeListColumnsOutputSchema,
  LtreeConvertColumnOutputSchema,
  LtreeCreateIndexOutputSchema,
} from "./ltree-output.js";
