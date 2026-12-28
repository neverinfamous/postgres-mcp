/**
 * postgres-mcp - Statistics Tool Schemas
 *
 * Preprocessed input schemas for handler parsing.
 * Re-exports base schemas and preprocessing utilities from sub-modules.
 */

import { z } from "zod";

import { coerceStrictNumber } from "../../../../utils/query-helpers.js";

// Re-export base schemas and preprocessing for consumers
export {
  StatsDescriptiveSchemaBase,
  StatsPercentilesSchemaBase,
  StatsCorrelationSchemaBase,
  StatsRegressionSchemaBase,
  StatsTimeSeriesSchemaBase,
  StatsDistributionSchemaBase,
  StatsHypothesisSchemaBase,
  StatsSamplingSchemaBase,
  StatisticsObjectSchema,
} from "./base-schemas.js";

export {
  parseSchemaTable,
  VALID_INTERVALS,
  INTERVAL_SHORTHANDS,
  preprocessBasicStatsParams,
  preprocessCorrelationParams,
  preprocessRegressionParams,
  preprocessTimeSeriesParams,
  preprocessHypothesisParams,
  preprocessDistributionParams,
  preprocessSamplingParams,
} from "./preprocessing.js";

// Import for local use in preprocessed schema definitions
import {
  StatsDescriptiveSchemaBase,
  StatsPercentilesSchemaBase,
  StatsCorrelationSchemaBase,
  StatsRegressionSchemaBase,
  StatsTimeSeriesSchemaBase,
  StatsDistributionSchemaBase,
  StatsHypothesisSchemaBase,
  StatsSamplingSchemaBase,
} from "./base-schemas.js";

import {
  preprocessBasicStatsParams,
  preprocessCorrelationParams,
  preprocessRegressionParams,
  preprocessTimeSeriesParams,
  preprocessHypothesisParams,
  preprocessDistributionParams,
  preprocessSamplingParams,
} from "./preprocessing.js";

// =============================================================================
// Preprocessed Schemas (for handler parsing with alias support)
// =============================================================================

const GroupedStatsLimitSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int()
      .min(1, { error: "limit must be between 1 and 1000" })
      .max(1_000, { error: "limit must be between 1 and 1000" })
      .optional(),
  )
  .optional();

export const StatsDescriptiveSchema = z.preprocess(
  preprocessBasicStatsParams,
  StatsDescriptiveSchemaBase.extend({
    table: z.string().describe("Table name"),
    column: z.string().describe("Numeric column to analyze"),
    limit: GroupedStatsLimitSchema,
  }),
);

export const StatsPercentilesSchema = z.preprocess(
  preprocessBasicStatsParams,
  StatsPercentilesSchemaBase.extend({
    table: z.string().describe("Table name"),
    column: z.string().describe("Numeric column"),
    limit: GroupedStatsLimitSchema,
    percentiles: z
      .array(z.number())
      .max(100, { error: "percentiles cannot exceed 100 items" })
      .optional()
      .describe(
        "Percentiles to calculate (0-1 range, max 100 items), default: [0.25, 0.5, 0.75]",
      ),
    _percentileScaleWarning: z
      .string()
      .optional()
      .describe("Internal: warning about mixed scales"),
  }).refine(
    (data) =>
      data.percentiles === undefined ||
      data.percentiles.every((p) => p >= 0 && p <= 1),
    {
      error: "All percentiles must be between 0 and 1",
      path: ["percentiles"],
    },
  ),
);

export const StatsCorrelationSchema = z.preprocess(
  preprocessCorrelationParams,
  StatsCorrelationSchemaBase.extend({
    table: z.string().describe("Table name"),
    limit: GroupedStatsLimitSchema,
  })
    .refine((data) => data.column1 !== undefined, {
      error: "column1 (or alias 'x') is required",
      path: ["column1"],
    })
    .refine((data) => data.column2 !== undefined, {
      error: "column2 (or alias 'y') is required",
      path: ["column2"],
    }),
);

export const StatsRegressionSchema = z.preprocess(
  preprocessRegressionParams,
  StatsRegressionSchemaBase.extend({
    table: z.string().describe("Table name"),
    limit: GroupedStatsLimitSchema,
  })
    .refine((data) => data.xColumn !== undefined, {
      error: "xColumn (or alias 'x' or 'column1') is required",
      path: ["xColumn"],
    })
    .refine((data) => data.yColumn !== undefined, {
      error: "yColumn (or alias 'y' or 'column2') is required",
      path: ["yColumn"],
    }),
);

export const StatsTimeSeriesSchema = z.preprocess(
  preprocessTimeSeriesParams,
  StatsTimeSeriesSchemaBase.extend({
    table: z.string().describe("Table name"),
    interval: z
      .enum(["second", "minute", "hour", "day", "week", "month", "year"])
      .describe("Time bucket size (default: day)"),
    aggregation: z
      .enum(["sum", "avg", "min", "max", "count"])
      .optional()
      .describe("Aggregation function (default: avg)"),
    limit: z
      .number()
      .int()
      .min(1, { error: "limit must be greater than 0" })
      .max(10_000)
      .refine((n) => Number.isSafeInteger(n), {
        error: "limit must be a safe integer between 1 and 10000",
      })
      .optional(),
    groupLimit: z
      .number()
      .int()
      .min(1)
      .max(1_000)
      .refine((n) => Number.isSafeInteger(n), {
        error: "groupLimit must be a safe integer between 1 and 1000",
      })
      .optional(),
  })
    .refine((data) => data.valueColumn !== undefined, {
      error: "valueColumn (or alias 'value') is required",
      path: ["valueColumn"],
    })
    .refine((data) => data.timeColumn !== undefined, {
      error: "timeColumn (or alias 'time') is required",
      path: ["timeColumn"],
    }),
);

export const StatsDistributionSchema = z.preprocess(
  preprocessDistributionParams,
  StatsDistributionSchemaBase.extend({
    table: z.string().describe("Table name"),
    column: z.string().describe("Numeric column"),
    buckets: z
      .number()
      .int()
      .min(1, { error: "buckets must be greater than 0" })
      .max(1_000)
      .refine((n) => Number.isSafeInteger(n), {
        error: "buckets must be a safe integer between 1 and 1000",
      })
      .optional(),
    groupLimit: z
      .number()
      .int()
      .min(1)
      .max(1_000)
      .refine((n) => Number.isSafeInteger(n), {
        error: "groupLimit must be a safe integer between 1 and 1000",
      })
      .optional(),
  }),
);

export const StatsHypothesisSchema = z.preprocess(
  preprocessHypothesisParams,
  StatsHypothesisSchemaBase.extend({
    table: z.string().describe("Table name"),
    column: z.string().describe("Numeric column"),
    testType: z
      .enum(["t_test", "z_test"])
      .describe(
        "Type of hypothesis test: t_test or z_test (accepts shorthand: t, z, ttest, ztest)",
      ),
    hypothesizedMean: z
      .number()
      .optional()
      .describe("Hypothesized population mean (default: 0)"),
    populationStdDev: z
      .number()
      .positive({ error: "populationStdDev must be greater than 0" })
      .optional()
      .describe(
        "Known population standard deviation (if provided, uses z-test; otherwise uses t-test)",
      ),
    mean: z.number().optional().describe("Alias for hypothesizedMean"),
    expected: z
      .number()
      .optional()
      .describe("Alias for hypothesizedMean"),
    sigma: z
      .number()
      .positive({ error: "sigma must be greater than 0" })
      .optional()
      .describe("Alias for populationStdDev"),
    limit: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .refine((n) => Number.isSafeInteger(n), {
        error: "limit must be a safe integer between 1 and 1000",
      })
      .optional()
      .describe(
        "Maximum number of groups to return when groupBy is set (default: 100, max: 1000)",
      ),
  })
    .transform((data) => ({
      table: data.table,
      column: data.column,
      testType: data.testType,
      hypothesizedMean:
        data.hypothesizedMean ?? data.mean ?? data.expected ?? 0,
      populationStdDev: data.populationStdDev ?? data.sigma,
      schema: data.schema,
      where: data.where,
      params: data.params,
      groupBy: data.groupBy,
      limit: data.limit,
    }))
    .refine(
      (data) =>
        data.populationStdDev === undefined || data.populationStdDev > 0,
      {
        error: "populationStdDev must be greater than 0",
        path: ["populationStdDev"],
      },
    ),
);

export const StatsSamplingSchema = z.preprocess(
  preprocessSamplingParams,
  StatsSamplingSchemaBase.extend({
    table: z.string().describe("Table name"),
    method: z
      .enum(["random", "bernoulli", "system"])
      .optional()
      .describe(
        "Sampling method (default: random). Note: system uses page-level sampling and may return 0 rows on small tables",
      ),
    sampleSize: z
      .number()
      .int()
      .min(1, { error: "sampleSize must be greater than 0" })
      .max(10_000)
      .refine((n) => Number.isSafeInteger(n), {
        error: "sampleSize must be a safe integer between 1 and 10000",
      })
      .optional(),
    percentage: z
      .number()
      .gt(0, { error: "percentage must be between 0 and 100" })
      .max(100, { error: "percentage must be between 0 and 100" })
      .optional(),
  }),
);
