/**
 * postgres-mcp - Introspection Input Schemas
 *
 * Input validation schemas for agent-optimized introspection and migration tools.
 */

import { z } from "zod";
import { isRecord } from "../../../../utils/type-guards.js";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";

const IntrospectionLimitSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int("limit must be an integer between 1 and 500")
      .min(1, "limit must be an integer between 1 and 500")
      .max(500, "limit must be an integer between 1 and 500")
      .refine(Number.isSafeInteger, "limit must be a safe integer")
      .optional(),
  )
  .transform((v) => v ?? 100);

/**
 * pg_dependency_graph input
 */
export const DependencyGraphSchemaBase = z.object({
  schema: z
    .string()
    .optional()
    .describe("Schema to analyze (default: all user schemas)"),
  includeRowCounts: z
    .boolean()
    .optional()
    .describe("Include estimated row counts (default: true)"),
  excludeExtensionSchemas: z
    .boolean()
    .optional()
    .describe(
      "Exclude known extension schemas (cron, topology, tiger, tiger_data) from graph (default: true)",
    ),
  compact: z
    .boolean()
    .optional()
    .describe("Omit detailed metadata to reduce payload size (default: false)"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum tables to include in graph (default: 100, max: 500)"),
});

export const DependencyGraphSchema = z
  .object({
    schema: z.string().optional(),
    includeRowCounts: z.boolean().optional(),
    excludeExtensionSchemas: z.boolean().optional(),
    compact: z.boolean().optional(),
    limit: IntrospectionLimitSchema,
  })
  .default({ limit: 100 });

/**
 * pg_topological_sort input
 */
export const TopologicalSortSchemaBase = z.object({
  schema: z
    .string()
    .optional()
    .describe("Schema to analyze (default: all user schemas)"),
  direction: z
    .string()
    .optional()
    .describe(
      "Sort direction: 'create' = dependencies first, 'drop' = dependents first (default: create)",
    ),
  excludeExtensionSchemas: z
    .boolean()
    .optional()
    .describe(
      "Exclude known extension schemas (cron, topology, tiger, tiger_data) from sort (default: true)",
    ),
});

export const TopologicalSortSchema = z
  .object({
    schema: z.string().optional(),
    direction: z.enum(["create", "drop"]).optional(),
    excludeExtensionSchemas: z.boolean().optional(),
  })
  .default({});

/**
 * pg_cascade_simulator input
 */
export const CascadeSimulatorSchemaBase = z.object({
  table: z
    .string()
    .optional()
    .describe("Table name to simulate deletion from (supports schema.table)"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  operation: z
    .string()
    .optional()
    .describe("Operation to simulate (default: DELETE)"),
});

const CascadeSimulatorInnerSchema = z.object({
  table: z.string(),
  schema: z.string().optional(),
  operation: z.enum(["DELETE", "DROP", "TRUNCATE"]).optional(),
});

// [INVARIANT]: Skip schema.table splitting when schema is already set or table has multiple dots
// so conflicting or multi-dot names pass through untouched for downstream fail-closed validation.
export const CascadeSimulatorSchema = z.preprocess((input: unknown) => {
  const normalized = typeof input === "string" ? { table: input } : input;
  if (isRecord(normalized)) {
    const rawTable = normalized["table"];
    if (
      typeof rawTable === "string" &&
      typeof normalized["schema"] === "undefined"
    ) {
      const dotIdx = rawTable.indexOf(".");
      if (dotIdx > 0 && dotIdx < rawTable.length - 1 && !rawTable.includes(".", dotIdx + 1)) {
        return {
          ...normalized,
          schema: rawTable.slice(0, dotIdx),
          table: rawTable.slice(dotIdx + 1),
        };
      }
    }
  }
  return normalized;
}, CascadeSimulatorInnerSchema);

/**
 * pg_schema_snapshot input
 */
export const SchemaSnapshotSchemaBase = z.object({
  schema: z
    .string()
    .optional()
    .describe("Schema to snapshot (default: all user schemas)"),
  includeSystem: z
    .boolean()
    .optional()
    .describe("Include system schemas like pg_catalog (default: false)"),
  excludeExtensionSchemas: z
    .boolean()
    .optional()
    .describe(
      "Exclude known extension schemas (cron, topology, tiger, tiger_data) from snapshot (default: true)",
    ),
  sections: z
    .unknown()
    .optional()
    .describe("Specific sections to include (default: all)"),
  compact: z
    .boolean()
    .optional()
    .describe(
      "Omit table columns/row_count/size_bytes, view/index/constraint definitions, function arguments, and child partitions for reduced payload size (default: true). Set to false for full details.",
    ),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum objects per section (default: 100, max: 500)"),
});

export const SchemaSnapshotSchema = z
  .object({
    schema: z.string().optional(),
    includeSystem: z.boolean().optional(),
    excludeExtensionSchemas: z.boolean().optional(),
    sections: z
      .array(
        z.enum([
          "tables",
          "views",
          "indexes",
          "constraints",
          "functions",
          "triggers",
          "sequences",
          "types",
          "extensions",
        ]),
      )
      .optional(),
    compact: z.boolean().optional().default(true),
    limit: IntrospectionLimitSchema,
  })
  .default({ compact: true, limit: 100 });

/**
 * pg_constraint_analysis input
 */
export const ConstraintAnalysisSchemaBase = z.object({
  schema: z
    .string()
    .optional()
    .describe("Schema to analyze (default: all user schemas)"),
  table: z
    .string()
    .optional()
    .describe("Analyze constraints for a specific table only"),
  checks: z
    .unknown()
    .optional()
    .describe("Specific checks to run (default: all)"),
  excludeExtensionSchemas: z
    .boolean()
    .optional()
    .describe(
      "Exclude known extension schemas (cron, topology, tiger, tiger_data) from analysis (default: true)",
    ),
});

const ConstraintAnalysisInnerSchema = z.object({
  schema: z.string().optional(),
  table: z.string().optional(),
  checks: z
    .array(
      z.enum([
        "redundant",
        "missing_fk",
        "missing_not_null",
        "missing_pk",
        "unindexed_fk",
      ]),
    )
    .optional(),
  excludeExtensionSchemas: z.boolean().optional(),
});

// [INVARIANT]: Skip schema.table splitting when schema is already set or table has multiple dots
// so conflicting or multi-dot names pass through untouched for downstream fail-closed validation.
export const ConstraintAnalysisSchema = z.preprocess((input: unknown) => {
  const normalized = typeof input === "string" ? { table: input } : input;
  if (isRecord(normalized)) {
    const rawTable = normalized["table"];
    if (
      typeof rawTable === "string" &&
      typeof normalized["schema"] === "undefined"
    ) {
      const dotIdx = rawTable.indexOf(".");
      if (dotIdx > 0 && dotIdx < rawTable.length - 1 && !rawTable.includes(".", dotIdx + 1)) {
        return {
          ...normalized,
          schema: rawTable.slice(0, dotIdx),
          table: rawTable.slice(dotIdx + 1),
        };
      }
    }
  }
  return normalized;
}, ConstraintAnalysisInnerSchema.default({}));

/**
 * pg_migration_risks input
 */
export const MigrationRisksSchemaBase = z.object({
  statements: z
    .unknown()
    .optional()
    .describe("Array of DDL statements to analyze for risks"),
  statement: z
    .string()
    .optional()
    .describe("Single DDL statement (alias for statements)"),
  sql: z.string().optional().describe("Alias for statements/statement"),
  schema: z
    .string()
    .optional()
    .describe("Target schema context (default: public)"),
});

const MigrationRisksInnerSchema = z.object({
  statements: z.array(z.string()),
  statement: z.string().optional(),
  sql: z.string().optional(),
  schema: z.string().optional(),
});

export const MigrationRisksSchema = z.preprocess(
  (input: unknown) => {
    if (isRecord(input)) {
      if (
        input["statement"] !== undefined &&
        input["statements"] === undefined
      ) {
        return { ...input, statements: [input["statement"]] };
      }
      if (input["sql"] !== undefined && input["statements"] === undefined) {
        return { ...input, statements: [input["sql"]] };
      }
    }
    return input;
  },
  MigrationRisksInnerSchema,
);
