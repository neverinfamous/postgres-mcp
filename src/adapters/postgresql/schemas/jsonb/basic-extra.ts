/**
 * postgres-mcp - JSONB Inspection & Aggregation Schemas
 *
 * Input validation schemas for typeof, keys, strip_nulls, and agg operations.
 */

import { z } from "zod";

import { coerceStrictNumber } from "../../../../utils/query-helpers.js";
import { preprocessJsonbParams } from "./utils.js";

const JsonbLimitSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int("limit must be an integer between 0 and 10000")
      .min(0, "limit must be an integer between 0 and 10000")
      .max(10_000, "limit must be an integer between 0 and 10000")
      .refine(Number.isSafeInteger, "limit must be a safe integer")
      .optional(),
  )
  .optional();

// ============== TYPEOF SCHEMA ==============
// Base schema (for MCP inputSchema visibility - no preprocess)
export const JsonbTypeofSchemaBase = z.object({
  json: z.string().optional().describe("Raw JSON string"),
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  name: z.string().optional().describe("Table name (alias for table)"),
  column: z.string().optional().describe("JSONB column name"),
  col: z.string().optional().describe("JSONB column name (alias for column)"),
  path: z
    .union([z.string(), z.number(), z.array(z.union([z.string(), z.number()]))])
    .optional()
    .describe("Path to check type of nested value (string or array format)"),
  where: z.string().optional().describe("WHERE clause"),
  filter: z.string().optional().describe("WHERE clause (alias for where)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

// Internal schema with refine (for handler validation)
const JsonbTypeofSchemaRefined = JsonbTypeofSchemaBase.refine(
  (data) =>
    data.json !== undefined ||
    data.table !== undefined ||
    data.tableName !== undefined,
  {
    error:
      "Either 'json' (raw string) or 'table' + 'column' (table mode) is required",
  },
).refine(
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
export const JsonbTypeofSchema = z.preprocess(
  preprocessJsonbParams,
  JsonbTypeofSchemaRefined,
);

// ============== KEYS SCHEMA ==============
// Base schema (for MCP inputSchema visibility - no preprocess)
export const JsonbKeysSchemaBase = z.object({
  json: z.string().optional().describe("Raw JSON string"),
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  name: z.string().optional().describe("Table name (alias for table)"),
  column: z.string().optional().describe("JSONB column name"),
  col: z.string().optional().describe("JSONB column name (alias for column)"),
  where: z.string().optional().describe("WHERE clause"),
  filter: z.string().optional().describe("WHERE clause (alias for where)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

// Internal schema with refine (for handler validation)
const JsonbKeysSchemaRefined = JsonbKeysSchemaBase.refine(
  (data) =>
    data.json !== undefined ||
    data.table !== undefined ||
    data.tableName !== undefined,
  {
    error:
      "Either 'json' (raw string) or 'table' + 'column' (table mode) is required",
  },
).refine(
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
export const JsonbKeysSchema = z.preprocess(
  preprocessJsonbParams,
  JsonbKeysSchemaRefined,
);

// ============== STRIP NULLS SCHEMA ==============
export const JsonbStripNullsSchemaBase = z.object({
  json: z
    .unknown()
    .optional()
    .describe("Raw JSON string or object to strip nulls from"),
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  name: z.string().optional().describe("Table name (alias for table)"),
  column: z.string().optional().describe("JSONB column name"),
  col: z.string().optional().describe("JSONB column name (alias for column)"),
  where: z.string().optional().describe("WHERE clause"),
  filter: z.string().optional().describe("WHERE clause (alias for where)"),
  preview: z
    .boolean()
    .optional()
    .describe("Preview what would be stripped without modifying data"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

// Internal schema with refine (for handler validation)
const JsonbStripNullsSchemaRefined = JsonbStripNullsSchemaBase.refine(
  (data) =>
    data.json !== undefined ||
    data.table !== undefined ||
    data.tableName !== undefined,
  {
    error:
      "Either 'json' (raw json) or 'table' + 'column' (table mode) is required",
  },
).refine(
  (data) =>
    data.json !== undefined ||
    data.column !== undefined ||
    data.col !== undefined,
  {
    error:
      "Either 'json' (raw json) or 'table' + 'column' (table mode) is required",
  },
);

// Full schema with preprocess (for handler parsing)
export const JsonbStripNullsSchema = z.preprocess(
  preprocessJsonbParams,
  JsonbStripNullsSchemaRefined,
);

// ============== AGG SCHEMA ==============
// Base schema (for MCP inputSchema visibility - no preprocess)
export const JsonbAggSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  name: z.string().optional().describe("Table name (alias for table)"),
  select: z
    .array(z.string())
    .optional()
    .describe(
      'Columns or expressions to include. Supports AS aliases: ["id", "metadata->\'name\' AS name"]',
    ),
  where: z.string().optional().describe("WHERE clause"),
  filter: z.string().optional().describe("WHERE clause (alias for where)"),
  groupBy: z
    .string()
    .optional()
    .describe(
      "Column or expression to group by. Returns {result: [{group_key, items}], count, grouped: true}",
    ),
  orderBy: z
    .string()
    .optional()
    .describe('ORDER BY clause (e.g., "id DESC", "name ASC")'),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum number of rows to aggregate"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

// Internal schema with refine (for handler validation)
const JsonbAggSchemaRefined = JsonbAggSchemaBase.extend({
  limit: JsonbLimitSchema,
}).refine((data) => data.table !== undefined || data.tableName !== undefined, {
  error: "Either 'table' or 'tableName' is required",
});

// Full schema with preprocess (for handler parsing)
export const JsonbAggSchema = z.preprocess(
  preprocessJsonbParams,
  JsonbAggSchemaRefined,
);
