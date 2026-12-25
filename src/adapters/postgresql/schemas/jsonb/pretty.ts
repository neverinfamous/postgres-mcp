/**
 * postgres-mcp - JSONB Pretty Schema
 *
 * Input and output schemas for pg_jsonb_pretty tool.
 */

import { z } from "zod";
import { ErrorResponseFields } from "../error-response-fields.js";
import { preprocessJsonbParams } from "./utils.js";

const STRICT_INT_STR_RE = /^[1-9]\d*$/;

function parseStrictPositiveInt(val: unknown): unknown {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!STRICT_INT_STR_RE.test(trimmed)) return val;
    return Number(trimmed);
  }
  return val;
}

// =============================================================================
// Base Schema (for MCP visibility)
// =============================================================================

export const JsonbPrettySchemaBase = z.object({
  json: z
    .string()
    .optional()
    .describe("Raw JSON string to format (use this OR table+column)"),
  value: z
    .string()
    .optional()
    .describe("Raw JSON string to format (alias for json)"),
  table: z
    .string()
    .optional()
    .describe("Table name (for formatting column data)"),
  tableName: z.string().optional().describe("Table name (alias for table)"),
  name: z.string().optional().describe("Table name (alias for table)"),
  column: z.string().optional().describe("JSONB column name"),
  col: z.string().optional().describe("JSONB column name (alias for column)"),
  where: z.string().optional().describe("WHERE clause to filter rows"),
  filter: z.string().optional().describe("WHERE clause (alias for where)"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum rows to format (default: 10, max: 1000)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

// Preprocessed schema for handler parsing
export const JsonbPrettySchema = z.preprocess(
  preprocessJsonbParams,
  JsonbPrettySchemaBase.extend({
    limit: z
      .preprocess(
        parseStrictPositiveInt,
        z.number().int().min(1).max(1000).refine(Number.isSafeInteger, {
          error: "limit must be a safe positive integer",
        }).optional(),
      )
      .optional(),
  }),
);

// =============================================================================
// Output Schema
// =============================================================================

export const JsonbPrettyOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    formatted: z
      .string()
      .optional()
      .describe("Formatted JSON string (raw mode)"),
    rows: z
      .array(
        z.object({
          formatted: z.string().describe("Pretty-printed JSONB value"),
        }),
      )
      .optional()
      .describe("Formatted rows (table mode)"),
    count: z.number().optional().describe("Number of formatted values"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("JSONB pretty-print output");
