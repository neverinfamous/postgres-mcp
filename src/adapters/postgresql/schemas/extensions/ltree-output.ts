/**
 * postgres-mcp - ltree Extension Output Schemas
 *
 * Output validation schemas for ltree tools.
 */

import { z } from "zod";
import { ErrorResponseFields } from "../error-response-fields.js";

/**
 * Output schema for pg_ltree_create_extension
 */
export const LtreeCreateExtensionOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether extension was enabled"),
    message: z.string().optional().describe("Status message"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("ltree extension creation result");

/**
 * Output schema for pg_ltree_query
 */
export const LtreeQueryOutputSchema = z
  .object({
    path: z.string().optional().describe("Query path"),
    mode: z.string().optional().describe("Query mode"),
    isPattern: z.boolean().optional().describe("Whether query uses patterns"),
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Query results"),
    count: z.number().optional().describe("Number of results"),
    truncated: z.boolean().optional().describe("Results were truncated"),
    totalCount: z.number().optional().describe("Total available count"),
    success: z.boolean().optional().describe("Whether query succeeded"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Ltree query result");

/**
 * Output schema for pg_ltree_subpath
 */
export const LtreeSubpathOutputSchema = z
  .object({
    originalPath: z.string().optional().describe("Original path"),
    offset: z.number().optional().describe("Offset used"),
    length: z
      .union([z.number(), z.string()])
      .optional()
      .describe("Length used"),
    subpath: z.string().optional().describe("Extracted subpath"),
    originalDepth: z.number().optional().describe("Original path depth"),
    pathDepth: z.number().optional().describe("Path depth for error"),
    success: z.boolean().optional().describe("Whether extraction succeeded"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Subpath extraction result");

/**
 * Output schema for pg_ltree_lca
 */
export const LtreeLcaOutputSchema = z
  .object({
    paths: z.array(z.string()).optional().describe("Input paths"),
    longestCommonAncestor: z.string().optional().describe("LCA path"),
    hasCommonAncestor: z.boolean().optional().describe("Whether LCA exists"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Longest common ancestor result");

/**
 * Output schema for pg_ltree_match
 */
export const LtreeMatchOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether match succeeded"),
    pattern: z.string().optional().describe("Query pattern"),
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Matching results"),
    count: z.number().optional().describe("Number of results"),
    truncated: z.boolean().optional().describe("Results were truncated"),
    totalCount: z.number().optional().describe("Total available count"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Pattern match result");

/**
 * Output schema for pg_ltree_list_columns
 */
export const LtreeListColumnsOutputSchema = z
  .object({
    columns: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("ltree columns"),
    count: z.number().optional().describe("Number of columns"),
    totalCount: z.number().optional().describe("Total matching columns"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether results were truncated by limit"),
    limit: z.number().optional().describe("Applied result limit"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("List of ltree columns");

/**
 * Output schema for pg_ltree_convert_column
 */
export const LtreeConvertColumnOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether conversion succeeded"),
    message: z.string().optional().describe("Status message"),
    table: z.string().optional().describe("Qualified table name"),
    previousType: z.string().optional().describe("Previous column type"),
    wasAlreadyLtree: z
      .boolean()
      .optional()
      .describe("Column was already ltree"),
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
  })
  .extend(ErrorResponseFields.shape)
  .describe("Column conversion result");

/**
 * Output schema for pg_ltree_create_index
 */
export const LtreeCreateIndexOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether index was created"),
    message: z.string().optional().describe("Status message"),
    indexName: z.string().optional().describe("Index name"),
    alreadyExists: z.boolean().optional().describe("Index already existed"),
    table: z.string().optional().describe("Qualified table name"),
    column: z.string().optional().describe("Column name"),
    indexType: z.string().optional().describe("Index type (gist)"),
    error: z.string().optional().describe("Error message"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Index creation result");
