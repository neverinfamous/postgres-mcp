/**
 * postgres-mcp - Monitoring Tool Schemas
 *
 * Input validation schemas for database monitoring.
 */

import { z } from "zod";
import { coerceStrictNumber } from "../../../utils/query-helpers.js";

// Helper to handle undefined params (allows tools to be called without {})
const defaultToEmpty = (val: unknown): unknown => val ?? {};

// Base schemas for MCP visibility (Split Schema pattern)
export const DatabaseSizeSchemaBase = z.object({
  database: z
    .unknown()
    .optional()
    .describe("Database name (current if omitted)"),
});

export const ConnectionStatsSchemaBase = z.object({
  database: z.unknown().optional().describe("Filter by specific database name"),
});

export const ConnectionStatsSchema = z.preprocess(
  defaultToEmpty,
  ConnectionStatsSchemaBase.extend({
    database: z.string().optional(),
  }),
);

export const DatabaseSizeSchema = z.preprocess(
  defaultToEmpty,
  DatabaseSizeSchemaBase.extend({
    database: z.string().optional(),
  }),
);

export const TableSizesSchemaBase = z.object({
  schema: z.unknown().optional().describe("Schema name exact match"),
  pattern: z
    .unknown()
    .optional()
    .describe("Table name pattern (LIKE syntax or exact)"),
  table: z.unknown().optional().describe("Alias for pattern - table name"),
  name: z.unknown().optional().describe("Alias for pattern - table name"),
  limit: z.unknown().optional().describe("Max tables to return"),
});

export const TableSizesSchema = z.preprocess(
  defaultToEmpty,
  TableSizesSchemaBase.extend({
    schema: z.string().optional(),
    pattern: z.string().optional(),
    table: z.string().optional(),
    name: z.string().optional(),
    limit: z.preprocess(coerceStrictNumber, z.number().int().min(1).max(10_000).optional()).optional(),
  }).transform((data) => ({
    schema: data.schema,
    pattern: data.pattern ?? data.table ?? data.name,
    limit: data.limit,
  })),
);

export const ShowSettingsSchemaBase = z.object({
  pattern: z
    .unknown()
    .optional()
    .describe("Setting name pattern (LIKE syntax with %)"),
  like: z
    .unknown()
    .optional()
    .describe("Alias for pattern - setting name or pattern"),
  setting: z
    .unknown()
    .optional()
    .describe("Alias for pattern - setting name or pattern"),
  name: z
    .unknown()
    .optional()
    .describe("Alias for pattern - setting name or pattern"),
  limit: z
    .unknown()
    .optional()
    .describe("Max settings to return (default: 15 when no pattern specified)"),
});

export const ShowSettingsSchema = z.preprocess(
  defaultToEmpty,
  ShowSettingsSchemaBase.extend({
    pattern: z.string().optional(),
    like: z.string().optional(),
    setting: z.string().optional(),
    name: z.string().optional(),
    limit: z.preprocess(coerceStrictNumber, z.number().int().min(1).max(10_000).optional()).optional(),
  }).transform((data) => {
    // Resolve alias: like, setting or name → pattern
    const pattern = data.pattern ?? data.like ?? data.setting ?? data.name;
    // Default limit to 15 only when NO filter is specified (to avoid payload explosion)
    const limit =
      data.limit ?? (pattern === undefined || pattern === "" ? 15 : undefined);
    return { pattern, limit };
  }),
);

export const AlertThresholdSetSchemaBase = z.object({
  metric: z
    .unknown()
    .optional()
    .describe("Specific metric to set thresholds for"),
  warning_threshold: z
    .unknown()
    .optional()
    .describe("Alias for warningThreshold"),
  warningThreshold: z
    .unknown()
    .optional()
    .describe("Warning threshold (e.g. '70%')"),
  critical_threshold: z
    .unknown()
    .optional()
    .describe("Alias for criticalThreshold"),
  criticalThreshold: z
    .unknown()
    .optional()
    .describe("Critical threshold (e.g. '90%')"),
});

export const AlertThresholdSetSchema = z.preprocess(
  defaultToEmpty,
  AlertThresholdSetSchemaBase.extend({
    metric: z.string().optional(),
    warning_threshold: z.string().optional(),
    warningThreshold: z.string().optional(),
    critical_threshold: z.string().optional(),
    criticalThreshold: z.string().optional(),
  }).transform((data) => ({
    metric: data.metric,
    warningThreshold: data.warningThreshold ?? data.warning_threshold,
    criticalThreshold: data.criticalThreshold ?? data.critical_threshold,
  })),
);

export const CapacityPlanningSchemaBase = z.object({
  projectionDays: z
    .unknown()
    .optional()
    .describe("Days to project growth (default: 90)"),
  days: z.unknown().optional().describe("Alias for projectionDays"),
});

export const CapacityPlanningSchema = z.preprocess(
  defaultToEmpty,
  CapacityPlanningSchemaBase.extend({
    projectionDays: z
      .preprocess(
        coerceStrictNumber,
        z
          .number()
          .int()
          .min(0, { error: "Projection days must be a non-negative number" })
          .max(36500)
          .optional(),
      )
      .optional(),
    days: z
      .preprocess(
        coerceStrictNumber,
        z
          .number()
          .int()
          .min(0, { error: "Projection days must be a non-negative number" })
          .max(36500)
          .optional(),
      )
      .optional(),
  })
    .transform((data) => ({
      ...data,
      projectionDays: data.projectionDays ?? data.days ?? 90,
    })),
);

export const SystemHealthSchemaBase = z.object({});

export const SystemHealthSchema = z.preprocess(
  defaultToEmpty,
  SystemHealthSchemaBase,
);

export * from "./monitoring-output.js";
