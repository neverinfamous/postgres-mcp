/**
 * postgres-mcp - citext Extension Schemas
 *
 * Input validation and output schemas for citext tools.
 */

import { z } from "zod";
import { isRecord } from "../../../../utils/type-guards.js";
import { normalizeOptionalParams } from "./shared.js";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";
import { ErrorResponseFields } from "../error-response-fields.js";

// =============================================================================
// Extension & Compare Schemas
// =============================================================================

export const CitextCreateExtensionSchemaBase = z.object({
  schema: z
    .string()
    .optional()
    .describe("Schema in which to install the extension (default: public)"),
});

export const CitextCreateExtensionSchema = z.preprocess(
  normalizeOptionalParams,
  CitextCreateExtensionSchemaBase,
);

/**
 * Base schema for MCP visibility - shows parameters with optional types for framework passthrough.
 */
export const CitextCompareSchemaBase = z.object({
  value1: z.string().optional().describe("First value to compare"),
  value2: z.string().optional().describe("Second value to compare"),
});

/**
 * Handler-side schema for compare tool.
 * Validates required fields within try/catch.
 */
export const CitextCompareSchema = z
  .preprocess(normalizeOptionalParams, CitextCompareSchemaBase)
  .refine((data) => typeof data.value1 === "string", {
    error: "value1 is required",
  })
  .refine((data) => typeof data.value2 === "string", {
    error: "value2 is required",
  });

// =============================================================================
// Preprocessors
// =============================================================================

/**
 * Preprocess citext table parameters:
 * - Alias: tableName -> table
 * - Alias: col -> column
 * - Parse schema.table format
 */
export function preprocessCitextTableParams(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const result: Record<string, unknown> = { ...input };

  // Alias: tableName -> table
  if (result["table"] === undefined && result["tableName"] !== undefined) {
    result["table"] = result["tableName"];
  }

  // Alias: col -> column
  if (result["col"] !== undefined && result["column"] === undefined) {
    result["column"] = result["col"];
  }

  // Parse schema.table format
  if (
    typeof result["table"] === "string" &&
    result["table"].includes(".") &&
    result["schema"] === undefined &&
    /^[^.]+\.[^.]+$/.test(result["table"]) &&
    !result["table"].includes("(") &&
    !result["table"].includes("[")
  ) {
    const parts = result["table"].split(".");
    if (parts.length === 2) {
      result["schema"] = parts[0];
      result["table"] = parts[1];
    }
  }

  return result;
}

// =============================================================================
// Input Schemas
// =============================================================================

/**
 * Base schema for MCP visibility (shows all parameters including aliases).
 */
export const CitextConvertColumnSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z
    .string()
    .optional()
    .describe("Text column to convert from/to citext"),
  col: z.string().optional().describe("Alias for column"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  toType: z
    .string()
    .optional()
    .describe(
      "Target data type (e.g. text, varchar, citext) (default: citext)",
    ),
});

/**
 * Transformed schema for converting a text column to citext.
 * Resolves aliases, parses schema.table format, and validates required fields.
 */
export const CitextConvertColumnSchema = z
  .preprocess(preprocessCitextTableParams, CitextConvertColumnSchemaBase)
  .transform((data) => ({
    table: data.table ?? "",
    column: data.column ?? data.col ?? "",
    schema: data.schema,
    toType: data.toType?.toLowerCase() ?? "citext",
  }))
  .refine((data) => data.table !== "", {
    error: "table is required",
  })
  .refine((data) => data.column !== "", {
    error: "column (or col alias) is required",
  });

/**
 * Base schema for MCP visibility - shows all parameters for listColumns.
 */
export const CitextListColumnsSchemaBase = z.object({
  schema: z
    .string()
    .optional()
    .describe("Schema name to filter (all schemas if omitted)"),
  table: z.string().optional().describe("Table name to filter"),
  tableName: z.string().optional().describe("Alias for table name"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum number of columns to return (default: 50, max 100)"),
});

/**
 * Schema for listing citext columns.
 * Preprocesses to handle empty/null params and table name aliases.
 */
export const CitextListColumnsSchema = z
  .preprocess(
    (input) => preprocessCitextTableParams(normalizeOptionalParams(input)),
    CitextListColumnsSchemaBase.extend({
      limit: z.preprocess(
        coerceStrictNumber,
        z
          .number()
          .int("limit must be an integer between 1 and 100")
          .min(1, "limit must be an integer between 1 and 100")
          .max(100, "limit must be an integer between 1 and 100")
          .refine(Number.isSafeInteger, "limit must be a safe integer")
          .optional(),
      ),
    }),
  )
  .transform((data) => ({
    schema: data.schema,
    table: data.table ?? data.tableName,
    limit: data.limit,
  }));

/**
 * Base schema for MCP visibility - shows all parameters for analyzeCandidates.
 */
export const CitextAnalyzeCandidatesSchemaBase = z.object({
  patterns: z
    .array(z.string())
    .optional()
    .describe(
      "Column name patterns to match (default: email, username, name, etc.)",
    ),
  schema: z.string().optional().describe("Schema name to filter"),
  table: z
    .string()
    .optional()
    .describe("Table name to filter (analyzes single table)"),
  tableName: z.string().optional().describe("Alias for table"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum number of candidates to return (default: 50, max 100)"),
  excludeSystemSchemas: z
    .boolean()
    .optional()
    .describe(
      "Exclude extension/system schemas like cron, topology, partman (default: true)",
    ),
});

/**
 * Schema for analyzing candidate columns for citext conversion.
 * Preprocesses to handle empty/null params.
 */
export const CitextAnalyzeCandidatesSchema = z.preprocess(
  (input) => preprocessCitextTableParams(normalizeOptionalParams(input)),
  CitextAnalyzeCandidatesSchemaBase.extend({
    limit: z.preprocess(
      coerceStrictNumber,
      z
        .number()
        .int("limit must be an integer between 1 and 100")
        .min(1, "limit must be an integer between 1 and 100")
        .max(100, "limit must be an integer between 1 and 100")
        .refine(Number.isSafeInteger, "limit must be a safe integer")
        .optional(),
    ),
  }),
);

/**
 * Base schema for MCP visibility (shows all parameters including aliases).
 */
export const CitextSchemaAdvisorSchemaBase = z.object({
  table: z.string().optional().describe("Table name to analyze (required)"),
  tableName: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  compact: z
    .boolean()
    .optional()
    .describe("Omit recommendations to 'keep' current types (default: true)"),
});

/**
 * Transformed schema for citext schema advisor tool.
 * Resolves aliases, parses schema.table format, and validates required fields.
 */
export const CitextSchemaAdvisorSchema = z
  .preprocess(preprocessCitextTableParams, CitextSchemaAdvisorSchemaBase)
  .transform((data) => ({
    table: data.table ?? data.tableName ?? "",
    schema: data.schema,
    compact: data.compact ?? true,
  }))
  .refine((data) => data.table !== "", {
    error: "table (or tableName alias) is required",
  });

// =============================================================================
// Output Schemas
// =============================================================================

/**
 * Output schema for pg_citext_create_extension
 */
export const CitextCreateExtensionOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether extension was enabled"),
    message: z.string().optional().describe("Status message"),
    usage: z.string().optional().describe("Usage information"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("citext extension creation result");

/**
 * Output schema for pg_citext_convert_column
 */
export const CitextConvertColumnOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether conversion succeeded"),
    message: z.string().optional().describe("Status message"),
    table: z.string().optional().describe("Qualified table name"),
    previousType: z.string().optional().describe("Previous column type"),
    wasAlreadyCitext: z
      .boolean()
      .optional()
      .describe("Column was already citext"),
    error: z.string().optional().describe("Error message"),
    currentType: z.string().optional().describe("Current column type"),
    allowedTypes: z
      .array(z.string())
      .optional()
      .describe("Allowed source types"),
    suggestion: z.string().optional().describe("Suggestion for resolution"),
    dependentViews: z
      .array(z.string())
      .optional()
      .describe("Views that depend on this column"),
    hint: z.string().optional().describe("Helpful hint"),
    affectedViews: z
      .array(z.string())
      .optional()
      .describe("Views affected by conversion"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Column conversion result");

/**
 * Output schema for pg_citext_list_columns
 */
export const CitextListColumnsOutputSchema = z
  .object({
    columns: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("citext columns"),
    count: z.number().optional().describe("Number of columns returned"),
    totalCount: z.number().optional().describe("Total available count"),
    truncated: z.boolean().optional().describe("Results were truncated"),
    limit: z.number().optional().describe("Limit applied"),
    schema: z.string().optional().describe("Schema filter applied"),
    table: z.string().optional().describe("Table filter applied"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("List of citext columns");

/**
 * Output schema for pg_citext_analyze_candidates
 */
export const CitextAnalyzeCandidatesOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether analysis succeeded"),
    candidates: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Candidate columns"),
    count: z.number().optional().describe("Number of candidates returned"),
    totalCount: z.number().optional().describe("Total available count"),
    truncated: z.boolean().optional().describe("Results were truncated"),
    limit: z.number().optional().describe("Limit applied"),
    table: z.string().optional().describe("Table filter applied"),
    schema: z.string().optional().describe("Schema filter applied"),
    summary: z
      .object({
        highConfidence: z.number().describe("High confidence count"),
        mediumConfidence: z.number().describe("Medium confidence count"),
      })
      .optional()
      .describe("Confidence summary"),
    recommendation: z.string().optional().describe("Recommendation"),
    excludedSchemas: z
      .array(z.string())
      .optional()
      .describe("Excluded schemas"),
    patternsUsed: z
      .array(z.string())
      .optional()
      .describe("Search patterns used"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Candidate analysis result");

/**
 * Output schema for pg_citext_compare
 */
export const CitextCompareOutputSchema = z
  .object({
    value1: z.string().optional().describe("First value"),
    value2: z.string().optional().describe("Second value"),
    citextEqual: z.boolean().optional().describe("citext equality result"),
    textEqual: z.boolean().optional().describe("Text equality result"),
    lowerEqual: z.boolean().optional().describe("Lowercase equality result"),
    extensionInstalled: z
      .boolean()
      .optional()
      .describe("Whether citext is installed"),
    hint: z.string().optional().describe("Helpful hint"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Comparison result");

/**
 * Output schema for pg_citext_schema_advisor
 */
export const CitextSchemaAdvisorOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether analysis succeeded"),
    table: z.string().optional().describe("Analyzed table"),
    recommendations: z
      .array(
        z.object({
          column: z.string().describe("Column name"),
          currentType: z.string().describe("Current data type"),
          previousType: z.string().optional().describe("Previous type"),
          recommendation: z
            .enum(["convert", "keep", "already_citext"])
            .describe("Recommendation"),
          confidence: z.enum(["high", "medium", "low"]).describe("Confidence"),
          reason: z.string().describe("Reason for recommendation"),
        }),
      )
      .optional()
      .describe("Column recommendations"),
    summary: z
      .object({
        totalTextColumns: z.number().describe("Total text columns"),
        recommendConvert: z.number().describe("Columns to convert"),
        highConfidence: z.number().describe("High confidence count"),
        alreadyCitext: z.number().describe("Already citext count"),
      })
      .optional()
      .describe("Summary statistics"),
    nextSteps: z.array(z.string()).optional().describe("Suggested next steps"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Schema advisor result");
