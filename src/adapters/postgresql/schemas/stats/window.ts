/**
 * postgres-mcp - Window Function Schemas
 *
 * Base, preprocessed, and output schemas for window function tools.
 */

import { z } from "zod";
import { ErrorResponseFields } from "../error-response-fields.js";
import { preprocessBasicStatsParams } from "./preprocessing.js";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";

const StrictWindowLimitSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int("limit must be an integer")
      .min(1, "limit must be a positive safe integer")
      .max(1000, "limit cannot exceed 1000")
      .refine(Number.isSafeInteger, "limit must be a positive safe integer")
      .optional(),
  )
  .optional();

const strictPosInt = (name: string, max: number): z.ZodType<number | undefined> =>
  z
    .preprocess(
      coerceStrictNumber,
      z
        .number()
        .int(`${name} must be an integer`)
        .min(1, `${name} must be a positive safe integer`)
        .max(max, `${name} cannot exceed ${String(max)}`)
        .refine(Number.isSafeInteger, `${name} must be a positive safe integer`)
        .optional(),
    )
    .optional();

// =============================================================================
// Base Schemas (for MCP visibility)
// =============================================================================

export const StatsRowNumberSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  orderBy: z.string().describe("Column(s) to order by"),
  partitionBy: z.string().optional().describe("Column(s) to partition by"),
  selectColumns: z
    .array(z.string())
    .optional()
    .describe("Columns to include in result"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  limit: z
    .unknown()
    .optional()
    .describe("Maximum rows to return (default: 20)"),
});

export const StatsRankSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  orderBy: z.string().describe("Column(s) to order by (determines rank)"),
  partitionBy: z.string().optional().describe("Column(s) to partition by"),
  selectColumns: z
    .array(z.string())
    .optional()
    .describe("Columns to include in result"),
  method: z
    .string()
    .optional()
    .describe("Rank function type: rank, dense_rank, percent_rank (default: rank)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  limit: z
    .unknown()
    .optional()
    .describe("Maximum rows to return (default: 20)"),
});

export const StatsLagLeadSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Column to get lag/lead value from"),
  col: z.string().optional().describe("Alias for column"),
  orderBy: z.string().describe("Column(s) to order by"),
  direction: z
    .string()
    .describe("LAG (previous row) or LEAD (next row): 'lag' or 'lead'"),
  offset: z
    .unknown()
    .optional()
    .describe("Number of rows to look back/ahead (default: 1, max: 10000)"),
  defaultValue: z
    .string()
    .optional()
    .describe("Default value if no row exists"),
  partitionBy: z.string().optional().describe("Column(s) to partition by"),
  selectColumns: z
    .array(z.string())
    .optional()
    .describe("Columns to include in result"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  limit: z
    .unknown()
    .optional()
    .describe("Maximum rows to return (default: 20)"),
});

export const StatsRunningTotalSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Numeric column to sum"),
  col: z.string().optional().describe("Alias for column"),
  orderBy: z.string().describe("Column(s) to order by"),
  partitionBy: z
    .string()
    .optional()
    .describe("Reset running total for each partition"),
  selectColumns: z
    .array(z.string())
    .optional()
    .describe("Columns to include in result"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  limit: z
    .unknown()
    .optional()
    .describe("Maximum rows to return (default: 20)"),
});

export const StatsMovingAvgSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Numeric column to average"),
  col: z.string().optional().describe("Alias for column"),
  orderBy: z.string().describe("Column(s) to order by"),
  windowSize: z
    .unknown()
    .optional()
    .describe("Number of rows in the moving window (default: 3, max: 10000)"),
  partitionBy: z.string().optional().describe("Column(s) to partition by"),
  selectColumns: z
    .array(z.string())
    .optional()
    .describe("Columns to include in result"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  limit: z
    .unknown()
    .optional()
    .describe("Maximum rows to return (default: 20)"),
});

export const StatsNtileSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  orderBy: z.string().describe("Column(s) to order by"),
  buckets: z
    .unknown()
    .optional()
    .describe("Number of buckets (e.g., 4 for quartiles, default: 4, max: 10000)"),
  partitionBy: z.string().optional().describe("Column(s) to partition by"),
  selectColumns: z
    .array(z.string())
    .optional()
    .describe("Columns to include in result"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  limit: z
    .unknown()
    .optional()
    .describe("Maximum rows to return (default: 20)"),
});

// =============================================================================
// Preprocessed Schemas (for handler parsing with alias support)
// =============================================================================

export const StatsRowNumberSchema = z.preprocess(
  preprocessBasicStatsParams,
  StatsRowNumberSchemaBase.extend({ table: z.string().describe("Table name"), limit: StrictWindowLimitSchema }),
);

export const StatsRankSchema = z.preprocess(
  preprocessBasicStatsParams,
  StatsRankSchemaBase.extend({
    table: z.string().describe("Table name"),
    method: z
      .enum(["rank", "dense_rank", "percent_rank"])
      .optional()
      .describe("Rank function type (default: rank)"),
    limit: StrictWindowLimitSchema,
  }),
);

export const StatsLagLeadSchema = z.preprocess(
  preprocessBasicStatsParams,
  StatsLagLeadSchemaBase.extend({
    table: z.string().describe("Table name"),
    column: z.string().describe("Column to get lag/lead value from"),
    direction: z
      .enum(["lag", "lead"])
      .describe("LAG (previous row) or LEAD (next row)"),
    offset: strictPosInt("offset", 10000),
    limit: StrictWindowLimitSchema,
  }),
);

export const StatsRunningTotalSchema = z.preprocess(
  preprocessBasicStatsParams,
  StatsRunningTotalSchemaBase.extend({
    table: z.string().describe("Table name"),
    column: z.string().describe("Numeric column to sum"),
    limit: StrictWindowLimitSchema,
  }),
);

export const StatsMovingAvgSchema = z.preprocess(
  preprocessBasicStatsParams,
  StatsMovingAvgSchemaBase.extend({
    table: z.string().describe("Table name"),
    column: z.string().describe("Numeric column to average"),
    windowSize: strictPosInt("windowSize", 10000),
    limit: StrictWindowLimitSchema,
  }),
);

export const StatsNtileSchema = z.preprocess(
  preprocessBasicStatsParams,
  StatsNtileSchemaBase.extend({
    table: z.string().describe("Table name"),
    buckets: strictPosInt("buckets", 10000),
    limit: StrictWindowLimitSchema,
  }),
);

// =============================================================================
// Output Schemas
// =============================================================================

export const WindowRowNumberOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    rowCount: z.number().optional().describe("Number of rows returned"),
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Result rows with row_number column"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Window ROW_NUMBER output");

export const WindowRankOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    rankType: z
      .string()
      .optional()
      .describe("Rank function used (rank, dense_rank, percent_rank)"),
    rowCount: z.number().optional().describe("Number of rows returned"),
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Result rows with rank column"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Window RANK output");

export const WindowLagLeadOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    direction: z.string().optional().describe("Direction used (lag or lead)"),
    offset: z.number().optional().describe("Offset used"),
    rowCount: z.number().optional().describe("Number of rows returned"),
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Result rows with lag/lead value column"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Window LAG/LEAD output");

export const WindowRunningTotalOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    valueColumn: z.string().optional().describe("Column being summed"),
    rowCount: z.number().optional().describe("Number of rows returned"),
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Result rows with running_total column"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Window running total output");

export const WindowMovingAvgOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    valueColumn: z.string().optional().describe("Column being averaged"),
    windowSize: z.number().optional().describe("Window size used"),
    rowCount: z.number().optional().describe("Number of rows returned"),
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Result rows with moving_avg column"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Window moving average output");

export const WindowNtileOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    buckets: z.number().optional().describe("Number of buckets used"),
    rowCount: z.number().optional().describe("Number of rows returned"),
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Result rows with ntile column"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Window NTILE output");
