/**
 * postgres-mcp - Performance Tool Extended Input Schemas
 *
 * Input validation schemas for baseline, connection pool, partitioning, index,
 * anomaly, and bloat risk tools.
 */

import { z } from "zod";
import { coerceStrictNumber } from "../../../utils/query-helpers.js";
import { isRecord } from "../../../utils/type-guards.js";
import { preprocessTableAliasParams } from "./performance.js";

// Helper to handle undefined params (allows tools to be called without {})
const defaultToEmpty = (val: unknown): unknown => val ?? {};

// [INTENT]: Non-numeric string limits intentionally fall back to defaults (tested in performance.test.ts).
const coerceLimitFallback = (val: unknown): unknown => {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : undefined;
};

// =============================================================================
// Migrated Input Schemas (from handlers)
// =============================================================================

export const PerformanceBaselineSchemaBase = z.object({
  name: z.unknown().optional().describe("Baseline name for reference"),
});

export const PerformanceBaselineSchema = z.preprocess(
  defaultToEmpty,
  z.object({
    name: z.string().optional(),
  }),
);

export const ConnectionPoolOptimizeInputSchemaBase = z.object({}).strict();
export const ConnectionPoolOptimizeInputSchema =
  ConnectionPoolOptimizeInputSchemaBase;

export const PartitionStrategySchemaBase = z.object({
  table: z.unknown().optional().describe("Table to analyze"),
  tableName: z.unknown().optional().describe("Alias for table"),
  name: z.unknown().optional().describe("Alias for table"),
  schema: z.unknown().optional().describe("Schema name"),
});

export const PartitionStrategySchema = z.preprocess(
  (input) => preprocessTableAliasParams(defaultToEmpty(input)),
  z.object({
    table: z.string().optional(),
    schema: z.string().optional(),
  }),
);

export const UnusedIndexesSchemaBase = z.object({
  schema: z
    .unknown()
    .optional()
    .describe("Schema to filter (default: all user schemas)"),
  minSize: z
    .unknown()
    .optional()
    .describe('Minimum index size to include (e.g., "1 MB")'),
  limit: z
    .unknown()
    .optional()
    .describe("Max indexes to return (default: 20, 0 = up to 10000)"),
  summary: z
    .unknown()
    .optional()
    .describe("Return aggregated summary instead of full list"),
});

export const UnusedIndexesSchema = z.preprocess(
  defaultToEmpty,
  z.object({
    schema: z.string().optional(),
    minSize: z.string().optional(),
    limit: z.preprocess(coerceLimitFallback, z.number().int().min(0).max(10_000).optional()),
    summary: z.boolean().optional(),
  }),
);

export const DuplicateIndexesSchemaBase = z.object({
  schema: z
    .string()
    .optional()
    .describe("Schema to filter (default: all user schemas)"),
  limit: z
    .unknown()
    .optional()
    .describe("Max rows to return (default: 50, 0 = up to 10000)"),
});

export const DuplicateIndexesSchema = z.preprocess(
  defaultToEmpty,
  z.object({
    schema: z.string().optional(),
    limit: z.preprocess(coerceLimitFallback, z.number().int().min(0).max(10_000).optional()),
  }),
);

export const ConnectionSpikeInputBase = z.object({
  warningPercent: z
    .unknown()
    .optional()
    .describe("Percentage threshold for flagging concentration (default: 70)"),
});

export const ConnectionSpikeInput = z.preprocess(
  defaultToEmpty,
  z.object({
    warningPercent: z.preprocess(
      coerceStrictNumber,
      z
        .number()
        .min(10, { error: "warningPercent must be between 10 and 100" })
        .max(100, { error: "warningPercent must be between 10 and 100" })
        .optional(),
    ),
  }),
);

export const QueryPlanCompareSchemaBase = z.object({
  query1: z.unknown().optional().describe("First SQL query"),
  query2: z.unknown().optional().describe("Second SQL query"),
  sql1: z.unknown().optional().describe("Alias for query1"),
  sql2: z.unknown().optional().describe("Alias for query2"),
  sqlA: z.unknown().optional().describe("Alias for query1"),
  sqlB: z.unknown().optional().describe("Alias for query2"),
  queryA: z.unknown().optional().describe("Alias for query1"),
  queryB: z.unknown().optional().describe("Alias for query2"),
  params1: z
    .unknown()
    .optional()
    .describe("Parameters for first query ($1, $2, etc.)"),
  params2: z
    .unknown()
    .optional()
    .describe("Parameters for second query ($1, $2, etc.)"),
  analyze: z
    .unknown()
    .optional()
    .describe("Run EXPLAIN ANALYZE (executes queries)"),
  compact: z
    .unknown()
    .optional()
    .describe("Omit full execution plans from output to save tokens"),
});

export const QueryPlanCompareSchema = z.preprocess((input) => {
  const normalized = defaultToEmpty(input);
  if (!isRecord(normalized)) return normalized;
  const result: Record<string, unknown> = { ...normalized };
  if (result["query1"] === undefined) {
    if (result["sql1"] !== undefined) result["query1"] = result["sql1"];
    else if (result["sqlA"] !== undefined) result["query1"] = result["sqlA"];
    else if (result["queryA"] !== undefined)
      result["query1"] = result["queryA"];
  }
  if (result["query2"] === undefined) {
    if (result["sql2"] !== undefined) result["query2"] = result["sql2"];
    else if (result["sqlB"] !== undefined) result["query2"] = result["sqlB"];
    else if (result["queryB"] !== undefined)
      result["query2"] = result["queryB"];
  }
  return result;
}, z.object({
  query1: z.string().optional(),
  query2: z.string().optional(),
  sql1: z.string().optional(),
  sql2: z.string().optional(),
  sqlA: z.string().optional(),
  sqlB: z.string().optional(),
  queryA: z.string().optional(),
  queryB: z.string().optional(),
  params1: z.array(z.unknown()).optional(),
  params2: z.array(z.unknown()).optional(),
  analyze: z.boolean().optional(),
  compact: z.boolean().optional(),
}));

export const QueryAnomaliesInputBase = z.object({
  threshold: z
    .unknown()
    .optional()
    .describe(
      "Standard deviation multiplier for anomaly detection (default: 2.0)",
    ),
  minCalls: z
    .unknown()
    .optional()
    .describe("Minimum call count to filter noise (default: 10)"),
  limit: z
    .unknown()
    .optional()
    .describe("Max anomalies to return (default: 20, max: 100)"),
});

export const QueryAnomaliesInput = z.preprocess(
  defaultToEmpty,
  z.object({
    threshold: z.preprocess(coerceStrictNumber, z.number().min(0).max(1000).optional()),
    minCalls: z.preprocess(coerceStrictNumber, z.number().int().min(0).max(1_000_000).optional()),
    limit: z.preprocess(coerceStrictNumber, z.number().int().min(0).max(100).optional()),
  }),
);

export const BloatRiskInputBase = z.object({
  schema: z
    .string()
    .optional()
    .describe("Filter to a specific schema (default: all user schemas)"),
  minRows: z
    .unknown()
    .optional()
    .describe("Minimum live rows to include (default: 1000)"),
});

export const BloatRiskInput = z.preprocess(
  defaultToEmpty,
  z.object({
    schema: z.string().optional(),
    minRows: z.preprocess(
      coerceStrictNumber,
      z
        .number()
        .int()
        .min(0, { error: "minRows must be between 0 and 1000000" })
        .max(1_000_000, { error: "minRows must be between 0 and 1000000" })
        .optional(),
    ),
  }),
);
