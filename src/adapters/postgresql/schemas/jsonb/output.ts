/**
 * postgres-mcp - JSONB Output Schemas
 *
 * Output validation schemas (MCP 2025-11-25 structuredContent) for JSONB tools.
 */

import { z } from "zod";
import { ErrorResponseFields } from "../error-response-fields.js";

// Output schema for pg_jsonb_extract
export const JsonbExtractOutputSchema = z
  .object({
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Extracted values with optional identifying columns"),
    count: z.number().optional().describe("Number of rows returned"),
    hint: z.string().optional().describe("Hint when all values are null"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_set
export const JsonbSetOutputSchema = z
  .object({
    rowsAffected: z.number().optional().describe("Number of rows updated"),
    hint: z.string().optional().describe("Additional information"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_insert
export const JsonbInsertOutputSchema = z
  .object({
    rowsAffected: z.number().optional().describe("Number of rows updated"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_delete
export const JsonbDeleteOutputSchema = z
  .object({
    rowsAffected: z.number().optional().describe("Number of rows updated"),
    hint: z.string().optional().describe("Note about rowsAffected semantics"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_contains
export const JsonbContainsOutputSchema = z
  .object({
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Matching rows"),
    count: z.number().optional().describe("Number of matching rows returned"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether results were truncated by the limit"),
    totalCount: z
      .number()
      .optional()
      .describe("Total matching rows before limit (present when truncated)"),
    warning: z
      .string()
      .optional()
      .describe("Warning for empty object containment"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_path_query
export const JsonbPathQueryOutputSchema = z
  .object({
    results: z.array(z.unknown()).optional().describe("Query results"),
    count: z.number().optional().describe("Number of results returned"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether results were truncated by the limit"),
    totalCount: z
      .number()
      .optional()
      .describe("Total results before limit (present when truncated)"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_agg
export const JsonbAggOutputSchema = z
  .object({
    result: z
      .unknown()
      .optional()
      .describe("Aggregated JSONB array or grouped results"),
    count: z.number().optional().describe("Number of items or groups"),
    grouped: z.boolean().optional().describe("Whether results are grouped"),
    hint: z.string().optional().describe("Empty result hint"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_object
export const JsonbObjectOutputSchema = z
  .object({
    object: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Built JSONB object"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_array
export const JsonbArrayOutputSchema = z
  .object({
    array: z.array(z.unknown()).optional().describe("Built JSONB array"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_keys
export const JsonbKeysOutputSchema = z
  .object({
    keys: z
      .array(z.string())
      .optional()
      .describe("Unique keys from JSONB column"),
    count: z.number().optional().describe("Number of unique keys"),
    hint: z.string().optional().describe("Deduplication note"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_strip_nulls (three modes: raw JSON, update, or preview)
// Uses combined schema with optional fields instead of union with z.literal() to avoid Zod validation issues
export const JsonbStripNullsOutputSchema = z
  .object({
    result: z
      .unknown()
      .optional()
      .describe("Stripped JSON (if raw json provided)"),
    // Update mode fields
    rowsAffected: z.number().optional().describe("Number of rows updated"),
    // Preview mode fields
    preview: z.boolean().optional().describe("Preview mode indicator"),
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Before/after comparison"),
    count: z.number().optional().describe("Number of rows"),
    hint: z.string().optional().describe("Preview mode note"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_typeof
export const JsonbTypeofOutputSchema = z
  .object({
    types: z
      .array(z.string().nullable())
      .optional()
      .describe("JSONB types for each row (null if path doesn't exist)"),
    count: z.number().optional().describe("Number of rows"),
    columnNull: z
      .boolean()
      .optional()
      .describe("Whether any column was NULL (uses .some() aggregation)"),
    hint: z.string().optional().describe("Additional information"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// ============== ADVANCED JSONB OUTPUT SCHEMAS ==============

// Output schema for pg_jsonb_validate_path
export const JsonbValidatePathOutputSchema = z
  .object({
    valid: z.boolean().optional().describe("Whether path is valid"),
    path: z.string().optional().describe("The validated path expression"),
    error: z.string().optional().describe("Error message if invalid"),
    results: z
      .array(z.unknown())
      .optional()
      .describe("Test results if testValue provided"),
    varsUsed: z
      .boolean()
      .optional()
      .describe("Whether vars were used in the query"),
    success: z.boolean().optional().describe("False on error"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_merge
export const JsonbMergeOutputSchema = z
  .object({
    merged: z.unknown().optional().describe("Merged JSONB document"),
    deep: z.boolean().optional().describe("Whether deep merge was used"),
    mergeArrays: z
      .boolean()
      .optional()
      .describe("Whether arrays were concatenated"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_normalize
export const JsonbNormalizeOutputSchema = z
  .object({
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Normalized rows"),
    count: z.number().optional().describe("Number of rows"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether results were truncated by the limit"),
    totalCount: z
      .number()
      .optional()
      .describe("Total results before limit (present when truncated)"),
    mode: z.string().optional().describe("Normalization mode used"),
    hint: z.string().optional().describe("Additional information"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_diff
export const JsonbDiffOutputSchema = z
  .object({
    differences: z
      .array(
        z.object({
          key: z.string().describe("Key that differs"),
          status: z
            .enum(["added", "removed", "modified"])
            .describe("Type of difference"),
          value1: z.unknown().optional().describe("Value in doc1"),
          value2: z.unknown().optional().describe("Value in doc2"),
        }),
      )
      .optional()
      .describe("List of differences"),
    hasDifferences: z
      .boolean()
      .optional()
      .describe("Whether any differences exist"),
    comparison: z.string().optional().describe("Comparison type performed"),
    hint: z.string().optional().describe("Explanation of comparison scope"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_index_suggest
export const JsonbIndexSuggestOutputSchema = z
  .object({
    recommendations: z
      .array(z.string())
      .optional()
      .describe("Index creation SQL recommendations"),
    keyDistribution: z
      .array(
        z.object({
          key: z.string(),
          frequency: z.number(),
          value_type: z.string(),
        }),
      )
      .optional()
      .describe("Key frequency distribution"),
    existingIndexes: z
      .array(
        z.object({
          indexname: z.string(),
          indexdef: z.string(),
        }),
      )
      .optional()
      .describe("Existing indexes found"),
    hint: z.string().optional().describe("Additional hint"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_security_scan
export const JsonbSecurityScanOutputSchema = z
  .object({
    issues: z
      .array(
        z.object({
          type: z.string().describe("Issue type"),
          key: z.string().optional().describe("Affected key"),
          count: z.number().optional().describe("Occurrence count"),
          severity: z.string().optional().describe("Issue severity"),
        }),
      )
      .optional()
      .describe("Security issues found"),
    riskLevel: z
      .enum(["low", "medium", "high"])
      .optional()
      .describe("Overall risk level"),
    scannedRows: z.number().optional().describe("Number of rows scanned"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_jsonb_stats
export const JsonbStatsOutputSchema = z
  .object({
    basics: z
      .object({
        total_rows: z.number().describe("Total rows"),
        non_null_count: z.number().optional().describe("Non-null values"),
        avg_size_bytes: z.number().optional().describe("Average size"),
        max_size_bytes: z.number().optional().describe("Maximum size"),
      })
      .optional()
      .describe("Basic statistics"),
    topKeys: z
      .array(
        z.object({
          key: z.string().describe("Key name"),
          frequency: z.number().describe("Occurrence count"),
        }),
      )
      .optional()
      .describe("Most common keys"),
    typeDistribution: z
      .array(
        z.object({
          type: z
            .string()
            .nullable()
            .describe("JSONB type (null = SQL NULL column)"),
          count: z.number().describe("Count"),
        }),
      )
      .optional()
      .describe("Type distribution"),
    sqlNullCount: z
      .number()
      .optional()
      .describe("Count of rows with SQL NULL in the JSONB column"),
    hint: z.string().optional().describe("Usage hints or notes"),
    success: z.boolean().optional().describe("False on error"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape);
