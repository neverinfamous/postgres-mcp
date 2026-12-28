/**
 * postgres-mcp - Advanced Statistics Schemas
 *
 * Schemas for outlier detection, top-N, distinct, frequency, and summary tools.
 */

import { z } from "zod";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";
import { ErrorResponseFields } from "../error-response-fields.js";
import { preprocessBasicStatsParams } from "./preprocessing.js";

// =============================================================================
// Base Schemas (for MCP visibility)
// =============================================================================

export const StatsOutliersSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Numeric column to analyze"),
  col: z.string().optional().describe("Alias for column"),
  method: z
    .string()
    .optional()
    .describe("Detection method: 'iqr' or 'zscore' (default: iqr)"),
  threshold: z
    .unknown()
    .optional()
    .describe("IQR multiplier (default 1.5) or Z-score threshold (default 3)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  limit: z
    .unknown()
    .optional()
    .describe("Maximum outliers to return, capped with maxOutliers (default: 10000, max: 10000)"),
  maxOutliers: z
    .unknown()
    .optional()
    .describe(
      "Maximum outliers to return (default: 50). Reduces payload for large datasets.",
    ),
});

export const StatsTopNSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Column to rank by"),
  col: z.string().optional().describe("Alias for column"),
  n: z
    .unknown()
    .optional()
    .describe("Number of top values (default: 10, max: 100)"),
  direction: z
    .string()
    .optional()
    .describe("Sort direction: 'asc' or 'desc' (default: desc)"),
  selectColumns: z
    .array(z.string())
    .optional()
    .describe("Columns to include (default: auto-exclude long text)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
});

export const StatsDistinctSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Column to get distinct values from"),
  col: z.string().optional().describe("Alias for column"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  limit: z
    .unknown()
    .optional()
    .describe("Maximum values to return (default: 100, max: 1000)"),
});

export const StatsFrequencySchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Column to count frequency"),
  col: z.string().optional().describe("Alias for column"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  limit: z
    .unknown()
    .optional()
    .describe("Maximum frequency entries (default: 20, max: 1000)"),
});

export const StatsSummarySchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  columns: z
    .array(z.string())
    .optional()
    .describe("Columns to summarize (default: all numeric)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
});

// =============================================================================
// Preprocessed Schemas (for handler parsing with alias support)
// =============================================================================

export const StatsOutliersSchema = z.preprocess(
  preprocessBasicStatsParams,
  StatsOutliersSchemaBase.extend({
    table: z.string().describe("Table name"),
    column: z.string().describe("Numeric column to analyze"),
    method: z.enum(["iqr", "zscore"]).optional(),
    limit: z.preprocess(
      coerceStrictNumber,
      z
        .number()
        .int()
        .min(1)
        .max(10_000)
        .refine(Number.isSafeInteger)
        .optional(),
    ),
    maxOutliers: z.preprocess(
      coerceStrictNumber,
      z
        .number()
        .int()
        .min(1)
        .max(1000)
        .refine(Number.isSafeInteger)
        .optional(),
    ),
    threshold: z.preprocess(
      coerceStrictNumber,
      z.number().positive().optional(),
    ),
  }),
);

export const StatsTopNSchema = z.preprocess(
  preprocessBasicStatsParams,
  StatsTopNSchemaBase.extend({
    table: z.string().describe("Table name"),
    column: z.string().describe("Column to rank by"),
    direction: z.enum(["asc", "desc"]).optional(),
    n: z.preprocess(
      coerceStrictNumber,
      z.number().int().min(1).max(100).refine(Number.isSafeInteger).optional(),
    ),
  }),
);

export const StatsDistinctSchema = z.preprocess(
  preprocessBasicStatsParams,
  StatsDistinctSchemaBase.extend({
    table: z.string().describe("Table name"),
    column: z.string().describe("Column to get distinct values from"),
    limit: z.preprocess(
      coerceStrictNumber,
      z.number().int().min(1).max(1000).refine(Number.isSafeInteger).optional(),
    ),
  }),
);

export const StatsFrequencySchema = z.preprocess(
  preprocessBasicStatsParams,
  StatsFrequencySchemaBase.extend({
    table: z.string().describe("Table name"),
    column: z.string().describe("Column to count frequency"),
    limit: z.preprocess(
      coerceStrictNumber,
      z.number().int().min(1).max(1000).refine(Number.isSafeInteger).optional(),
    ),
  }),
);

export const StatsSummarySchema = z.preprocess(
  preprocessBasicStatsParams,
  StatsSummarySchemaBase.extend({
    table: z.string().describe("Table name"),
  }),
);

// =============================================================================
// Output Schemas
// =============================================================================

const OutlierStatsSchema = z.union([
  z.object({
    mean: z.number().describe("Mean value"),
    stdDev: z.number().describe("Standard deviation"),
    lowerBound: z.number().describe("Lower bound"),
    upperBound: z.number().describe("Upper bound"),
  }),
  z.object({
    q1: z.number().describe("First quartile"),
    q3: z.number().describe("Third quartile"),
    iqr: z.number().describe("Interquartile range"),
    lowerBound: z.number().describe("Lower bound"),
    upperBound: z.number().describe("Upper bound"),
  }),
]);

export const StatsOutliersOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    method: z
      .string()
      .optional()
      .describe("Detection method used (iqr or zscore)"),
    stats: OutlierStatsSchema.optional().describe(
      "Statistical parameters used for detection",
    ),
    outlierCount: z.number().optional().describe("Number of outliers found"),
    totalRows: z.number().optional().describe("Total rows analyzed"),
    outliers: z
      .array(
        z.object({
          value: z.number().describe("Outlier value"),
          ctid: z.string().optional().describe("Row physical location"),
        }),
      )
      .optional()
      .describe("Detected outlier values"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether outlier list was truncated"),
    totalOutliers: z
      .number()
      .optional()
      .describe("Total outliers before truncation"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Outlier detection output");

export const StatsTopNOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    column: z.string().optional().describe("Column ranked by"),
    direction: z.string().optional().describe("Sort direction used"),
    count: z.number().optional().describe("Number of rows returned"),
    rows: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Top N rows"),
    hint: z.string().optional().describe("Hint about excluded columns"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Top N values output");

export const StatsDistinctOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    column: z.string().optional().describe("Column analyzed"),
    distinctCount: z.number().optional().describe("Number of distinct values"),
    values: z.array(z.unknown()).optional().describe("Distinct values"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Distinct values output");

export const StatsFrequencyOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    column: z.string().optional().describe("Column analyzed"),
    distinctValues: z.number().optional().describe("Number of distinct values"),
    distribution: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Frequency distribution rows"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Frequency distribution output");

export const StatsSummaryOutputSchema = z
  .object({
    success: z.boolean().optional().describe("Whether the operation succeeded"),
    table: z.string().optional().describe("Table analyzed"),
    summaries: z
      .array(
        z.object({
          column: z.string().describe("Column name"),
          count: z.number().optional().describe("Non-null value count"),
          avg: z.number().nullable().optional().describe("Average value"),
          min: z.number().nullable().optional().describe("Minimum value"),
          max: z.number().nullable().optional().describe("Maximum value"),
          stddev: z
            .number()
            .nullable()
            .optional()
            .describe("Standard deviation"),
          error: z
            .string()
            .optional()
            .describe("Error message when no summary row is returned"),
        }),
      )
      .optional()
      .describe("Per-column summaries"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Summary statistics output");
