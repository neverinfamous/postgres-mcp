/**
 * postgres-mcp - Statistics Base Schemas
 *
 * Base Zod schemas for MCP visibility (input schema declarations).
 * These are the schemas exposed to agents — preprocessing is applied separately.
 */

import { z } from "zod";

// =============================================================================
// Base Schemas (for MCP visibility)
// =============================================================================

export const StatsDescriptiveSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Numeric column to analyze"),
  col: z.string().optional().describe("Alias for column"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  params: z
    .array(z.unknown())
    .optional()
    .describe("Parameters for $1, $2 placeholders in where clause"),
  groupBy: z.string().optional().describe("Column to group statistics by"),
  limit: z
    .unknown()
    .optional()
    .describe("Max groups when using groupBy (default: 100, range: 1-1000)"),
});

export const StatsPercentilesSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Numeric column"),
  col: z.string().optional().describe("Alias for column"),
  percentiles: z
    .array(z.union([z.number(), z.string()]))
    .optional()
    .describe(
      "Percentiles to calculate (0-1 range, max 100 items), default: [0.25, 0.5, 0.75]",
    ),
  fractions: z
    .array(z.union([z.number(), z.string()]))
    .optional()
    .describe("Alias for percentiles"),
  schema: z.string().optional().describe("Schema name"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  params: z
    .array(z.unknown())
    .optional()
    .describe("Parameters for $1, $2 placeholders in where clause"),
  groupBy: z.string().optional().describe("Column to group percentiles by"),
  limit: z
    .unknown()
    .optional()
    .describe("Max groups when using groupBy (default: 100, range: 1-1000)"),
});

export const StatsCorrelationSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column1: z.string().optional().describe("First numeric column"),
  column2: z.string().optional().describe("Second numeric column"),
  col1: z.string().optional().describe("Alias for column1"),
  col2: z.string().optional().describe("Alias for column2"),
  x: z.string().optional().describe("Alias for column1"),
  y: z.string().optional().describe("Alias for column2"),
  schema: z.string().optional().describe("Schema name"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  params: z
    .array(z.unknown())
    .optional()
    .describe("Parameters for $1, $2 placeholders in where clause"),
  groupBy: z.string().optional().describe("Column to group correlation by"),
  limit: z
    .unknown()
    .optional()
    .describe("Max groups when using groupBy (default: 100, range: 1-1000)"),
});

export const StatsRegressionSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  xColumn: z.string().optional().describe("Independent variable (X)"),
  yColumn: z.string().optional().describe("Dependent variable (Y)"),
  independentColumn: z.string().optional().describe("Alias for xColumn"),
  dependentColumn: z.string().optional().describe("Alias for yColumn"),
  x: z.string().optional().describe("Alias for xColumn"),
  y: z.string().optional().describe("Alias for yColumn"),
  column1: z
    .string()
    .optional()
    .describe("Alias for xColumn (consistency with correlation)"),
  column2: z
    .string()
    .optional()
    .describe("Alias for yColumn (consistency with correlation)"),
  schema: z.string().optional().describe("Schema name"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  params: z
    .array(z.unknown())
    .optional()
    .describe("Parameters for $1, $2 placeholders in where clause"),
  groupBy: z.string().optional().describe("Column to group regression by"),
  limit: z
    .unknown()
    .optional()
    .describe("Max groups when using groupBy (default: 100, range: 1-1000)"),
});

export const StatsTimeSeriesSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  valueColumn: z.string().optional().describe("Numeric column to aggregate"),
  timeColumn: z.string().optional().describe("Timestamp column"),
  value: z.string().optional().describe("Alias for valueColumn"),
  time: z.string().optional().describe("Alias for timeColumn"),
  interval: z
    .string()
    .optional()
    .describe(
      "Time bucket size (second, minute, hour, day, week, month, year; also accepts shorthands/intervals like 'daily' or '1 day'; default: day)",
    ),
  column: z.string().optional().describe("Alias for valueColumn"),
  bucket: z.string().optional().describe("Alias for interval"),
  filter: z.string().optional().describe("Alias for where"),
  aggregation: z
    .string()
    .optional()
    .describe("Aggregation function: sum, avg, min, max, count (default: avg)"),
  schema: z.string().optional().describe("Schema name"),
  where: z.string().optional().describe("Filter condition"),
  params: z
    .array(z.unknown())
    .optional()
    .describe("Parameters for $1, $2 placeholders in where clause"),
  limit: z
    .unknown()
    .optional()
    .describe("Max time buckets to return (default: 100, range: 1-10000)"),
  groupBy: z.string().optional().describe("Column to group time series by"),
  groupLimit: z
    .unknown()
    .optional()
    .describe(
      "Max number of groups when using groupBy (default: 20, range: 1-1000). Prevents large payloads with many groups",
    ),
});

export const StatsDistributionSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Numeric column"),
  col: z.string().optional().describe("Alias for column"),
  buckets: z
    .unknown()
    .optional()
    .describe("Number of histogram buckets (default: 10, range: 1-1000)"),
  schema: z.string().optional().describe("Schema name"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  params: z
    .array(z.unknown())
    .optional()
    .describe("Parameters for $1, $2 placeholders in where clause"),
  groupBy: z.string().optional().describe("Column to group distribution by"),
  groupLimit: z
    .unknown()
    .optional()
    .describe(
      "Max number of groups when using groupBy (default: 20, range: 1-1000). Prevents large payloads with many groups",
    ),
});

export const StatsHypothesisSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Numeric column"),
  col: z.string().optional().describe("Alias for column"),
  testType: z
    .string()
    .optional()
    .describe(
      "Type of hypothesis test: t_test or z_test (accepts shorthand: t, z, ttest, ztest; default: t_test)",
    ),
  test: z.string().optional().describe("Alias for testType"),
  hypothesizedMean: z
    .unknown()
    .optional()
    .describe("Hypothesized population mean (default: 0)"),
  mean: z.unknown().optional().describe("Alias for hypothesizedMean"),
  expected: z.unknown().optional().describe("Alias for hypothesizedMean"),
  populationStdDev: z
    .unknown()
    .optional()
    .describe(
      "Known population standard deviation (if provided, uses z-test; otherwise uses t-test)",
    ),
  sigma: z.unknown().optional().describe("Alias for populationStdDev"),
  schema: z.string().optional().describe("Schema name"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  params: z
    .array(z.unknown())
    .optional()
    .describe("Parameters for $1, $2 placeholders in where clause"),
  groupBy: z.string().optional().describe("Column to group hypothesis test by"),
  limit: z
    .unknown()
    .optional()
    .describe(
      "Maximum number of groups to return when groupBy is set (default: 100, max: 1000)",
    ),
});

export const StatsSamplingSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  method: z
    .string()
    .optional()
    .describe(
      "Sampling method: random, bernoulli, system (default: random). Note: system uses page-level sampling and may return 0 rows on small tables",
    ),
  sampleSize: z
    .unknown()
    .optional()
    .describe("Number of rows for random sampling (default: 20)"),
  percentage: z
    .unknown()
    .optional()
    .describe("Percentage for bernoulli/system sampling (0-100)"),
  schema: z.string().optional().describe("Schema name"),
  select: z.array(z.string()).optional().describe("Columns to select"),
  columns: z.array(z.string()).optional().describe("Alias for select"),
  where: z.string().optional().describe("Filter condition"),
  filter: z.string().optional().describe("Alias for where"),
  params: z
    .array(z.unknown())
    .optional()
    .describe("Parameters for $1, $2 placeholders in where clause"),
});

// =============================================================================
// Output Schemas (for MCP structured content)
// =============================================================================

/**
 * Statistics object schema for descriptive stats
 */
export const StatisticsObjectSchema = z.object({
  count: z.number().describe("Number of non-null values"),
  min: z.number().nullable().describe("Minimum value"),
  max: z.number().nullable().describe("Maximum value"),
  avg: z.number().nullable().describe("Mean/average value"),
  mean: z.number().nullable().optional().describe("Alias for avg"),
  stddev: z.number().nullable().describe("Standard deviation"),
  variance: z.number().nullable().describe("Variance"),
  sum: z.number().nullable().describe("Sum of all values"),
  mode: z.number().nullable().describe("Most frequent value"),
});
