/**
 * postgres-mcp - pg_partman Tool Schemas
 *
 * Input validation schemas for automated partition management.
 * Includes parameter preprocessing to smooth common agent input mistakes.
 */

import { z } from "zod";
import { isRecord } from "../../../../utils/type-guards.js";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";

const PartmanLimitSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int("limit must be an integer between 1 and 10000")
      .min(1, "limit must be an integer between 1 and 10000")
      .max(10_000, "limit must be an integer between 1 and 10000")
      .refine(Number.isSafeInteger, "limit must be a safe integer")
      .optional(),
  )
  .optional();

const PartmanPremakeSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int("premake must be an integer between 0 and 1000")
      .min(0, "premake must be an integer between 0 and 1000")
      .max(1000, "premake must be an integer between 0 and 1000")
      .refine(Number.isSafeInteger, "premake must be a safe integer")
      .optional(),
  )
  .optional();

const PartmanBatchSizeSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int("batchSize must be an integer between 1 and 10000")
      .min(1, "batchSize must be an integer between 1 and 10000")
      .max(10_000, "batchSize must be an integer between 1 and 10000")
      .refine(Number.isSafeInteger, "batchSize must be a safe integer")
      .optional(),
  )
  .optional();

const PartmanLockWaitSchema = z
  .preprocess(
    coerceStrictNumber,
    z
      .number()
      .int("lockWaitSeconds must be an integer between 0 and 3600")
      .min(0, "lockWaitSeconds must be an integer between 0 and 3600")
      .max(3600, "lockWaitSeconds must be an integer between 0 and 3600")
      .refine(Number.isSafeInteger, "lockWaitSeconds must be a safe integer")
      .optional(),
  )
  .optional();

/**
 * Deprecated interval keywords that pg_partman no longer accepts.
 * Maps legacy keywords to their PostgreSQL interval equivalents.
 */
export const DEPRECATED_INTERVALS: Record<string, string> = {
  daily: "1 day",
  weekly: "1 week",
  monthly: "1 month",
  quarterly: "3 months",
  yearly: "1 year",
  hourly: "1 hour",
};

/**
 * Preprocess partman aliases (`table`/`parent`/`name` -> `parentTable`, `column`/`control`/`partitionColumn` -> `controlColumn`, `target` -> `targetTable`, `partitionInterval`, `keepTable`) and auto-prefix `public.` on unqualified `parentTable`.
 */
function preprocessPartmanParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }

  const result: Record<string, unknown> = { ...input };

  const setIfMissing = (target: string, sources: readonly string[]): void => {
    if (result[target] !== undefined && result[target] !== "") return;
    for (const src of sources) {
      if (result[src] !== undefined && result[src] !== null && result[src] !== "") {
        result[target] = result[src];
        return;
      }
    }
  };
  setIfMissing("parentTable", ["table", "parent", "name"]);
  setIfMissing("controlColumn", ["column", "control", "partitionColumn"]);
  setIfMissing("targetTable", ["target"]);
  setIfMissing("interval", ["partitionInterval"]);

  // Alias: keepTable → retentionKeepTable (retention only; undo uses keepTable directly)
  if (
    result["keepTable"] !== undefined &&
    result["retentionKeepTable"] === undefined
  ) {
    result["retentionKeepTable"] = result["keepTable"];
  }

  // [INVARIANT]: Unqualified `parentTable` defaults to `public.` so OAuth `schema:public` authorization and `pg_inherits` lookups stay aligned.
  if (
    typeof result["parentTable"] === "string" &&
    result["parentTable"].trim() !== "" &&
    !result["parentTable"].includes(".")
  ) {
    result["parentTable"] = `public.${result["parentTable"]}`;
  }

  return result;
}

/**
 * Schema for enabling the pg_partman extension.
 */
export const PartmanCreateExtensionSchemaBase = z.object({
  schema: z
    .string()
    .optional()
    .describe("Schema to install the extension in (default: public)"),
});

export const PartmanCreateExtensionSchema = z
  .preprocess(
    preprocessPartmanParams,
    z.object({
      schema: z.string().optional().default("public"),
    }),
  )
  .default({ schema: "public" });

/**
 * Schema for creating a partition set with pg_partman.
 * Uses partman.create_parent() function.
 */
export const PartmanCreateParentSchemaBase = z.object({
  parentTable: z
    .string()
    .optional()
    .describe("Parent table name (schema.table format). Required."),
  table: z.string().optional().describe("Alias for parentTable"),
  name: z.string().optional().describe("Alias for parentTable"),
  parent: z.string().optional().describe("Alias for parentTable"),
  controlColumn: z
    .string()
    .optional()
    .describe("Column used for partitioning (timestamp or integer). Required."),
  control: z.string().optional().describe("Alias for controlColumn"),
  column: z.string().optional().describe("Alias for controlColumn"),
  partitionColumn: z.string().optional().describe("Alias for controlColumn"),
  interval: z
    .string()
    .optional()
    .describe(
      'Partition interval using PostgreSQL syntax (e.g., "1 month", "1 day", "1 week", "10000" for integer). Required.',
    ),
  partitionInterval: z.string().optional().describe("Alias for interval"),
  premake: z
    .unknown()
    .optional()
    .describe("Number of partitions to create in advance (default: 4)"),
  startPartition: z
    .string()
    .optional()
    .describe("Starting value for first partition (timestamp or integer)"),
  templateTable: z
    .string()
    .optional()
    .describe("Template table for indexes/privileges (schema.table format)"),
  epochType: z
    .unknown()
    .optional()
    .describe("If control column is integer representing epoch time"),
  defaultPartition: z
    .unknown()
    .optional()
    .describe("Create a default partition (default: true)"),
});

export const PartmanCreateParentSchema = z
  .preprocess(
    preprocessPartmanParams,
    z.object({
      parentTable: z.string().optional(),
      controlColumn: z.string().optional(),
      interval: z.string().optional(),
      premake: PartmanPremakeSchema,
      startPartition: z.string().optional(),
      templateTable: z.string().optional(),
      epochType: z.enum(["seconds", "milliseconds", "nanoseconds"]).optional(),
      defaultPartition: z.boolean().optional(),
    }),
  )
  .default({});

/**
 * Schema for running partition maintenance.
 * Uses <partman>.run_maintenance().
 */
export const PartmanRunMaintenanceSchemaBase = z.object({
  parentTable: z
    .string()
    .optional()
    .describe("Specific parent table to maintain (all if omitted)"),
  table: z.string().optional().describe("Alias for parentTable"),
  name: z.string().optional().describe("Alias for parentTable"),
  parent: z.string().optional().describe("Alias for parentTable"),
  analyze: z
    .unknown()
    .optional()
    .describe("Run ANALYZE on new partitions (default: true)"),
});

export const PartmanRunMaintenanceSchema = z
  .preprocess(
    preprocessPartmanParams,
    z.object({
      parentTable: z.string().optional(),
      analyze: z.boolean().optional(),
    }),
  )
  .default({});

/**
 * Schema for listing managed partitions.
 * Uses partman.show_partitions() function.
 */
export const PartmanShowPartitionsSchemaBase = z.object({
  parentTable: z
    .string()
    .optional()
    .describe(
      "Parent table name (schema.table format). Required - specify table to list partitions.",
    ),
  table: z.string().optional().describe("Alias for parentTable"),
  name: z.string().optional().describe("Alias for parentTable"),
  parent: z.string().optional().describe("Alias for parentTable"),
  includeDefault: z
    .unknown()
    .optional()
    .describe("Include default partition in results"),
  order: z.unknown().optional().describe("Order of partitions by boundary"),
  limit: z
    .unknown()
    .optional()
    .describe(
      "Maximum number of partitions to return (default: 50, max: 10000)",
    ),
});

export const PartmanShowPartitionsSchema = z
  .preprocess(
    preprocessPartmanParams,
    z.object({
      parentTable: z.string().optional(),
      includeDefault: z.boolean().optional(),
      order: z.enum(["asc", "desc"]).optional(),
      limit: PartmanLimitSchema,
    }),
  )
  .default({});

/**
 * Schema for viewing partition configuration.
 * Queries partman.part_config table.
 */
export const PartmanShowConfigSchemaBase = z.object({
  parentTable: z
    .string()
    .optional()
    .describe("Parent table name (all configs if omitted)"),
  table: z.string().optional().describe("Alias for parentTable"),
  name: z.string().optional().describe("Alias for parentTable"),
  parent: z.string().optional().describe("Alias for parentTable"),
  limit: z
    .unknown()
    .optional()
    .describe(
      "Maximum number of configs to return (default: 50, max: 10000)",
    ),
});

export const PartmanShowConfigSchema = z
  .preprocess(
    preprocessPartmanParams,
    z.object({
      parentTable: z.string().optional(),
      limit: PartmanLimitSchema,
    }),
  )
  .default({});

/**
 * Schema for checking data in default partition.
 * Inspects pg_inherits/pg_class and queries the default partition directly.
 */
export const PartmanCheckDefaultSchemaBase = z.object({
  parentTable: z
    .string()
    .optional()
    .describe(
      "Parent table name to check. Required - specify table to check default partition.",
    ),
  table: z.string().optional().describe("Alias for parentTable"),
  name: z.string().optional().describe("Alias for parentTable"),
  parent: z.string().optional().describe("Alias for parentTable"),
});

export const PartmanCheckDefaultSchema = z
  .preprocess(
    preprocessPartmanParams,
    z.object({
      parentTable: z.string().optional(),
    }),
  )
  .default({});

/**
 * Schema for moving data from default to child partitions.
 * Uses CALL <partman>.partition_data_proc(...).
 */
export const PartmanPartitionDataSchemaBase = z.object({
  parentTable: z
    .string()
    .optional()
    .describe(
      "Parent table name (schema.table format). Required - specify table to partition data.",
    ),
  table: z.string().optional().describe("Alias for parentTable"),
  name: z.string().optional().describe("Alias for parentTable"),
  parent: z.string().optional().describe("Alias for parentTable"),
  batchSize: z
    .unknown()
    .optional()
    .describe("Max batch loop iterations (p_loop_count, 1-10000; default: varies by function)"),
  lockWaitSeconds: z
    .unknown()
    .optional()
    .describe("Lock wait timeout in seconds"),
});

export const PartmanPartitionDataSchema = z
  .preprocess(
    preprocessPartmanParams,
    z.object({
      parentTable: z.string().optional(),
      batchSize: PartmanBatchSizeSchema,
      lockWaitSeconds: PartmanLockWaitSchema,
    }),
  )
  .default({});

/**
 * Schema for configuring retention policies.
 * Updates partman.part_config table.
 */
export const PartmanRetentionSchemaBase = z.object({
  parentTable: z
    .string()
    .optional()
    .describe("Parent table name (schema.table format). Required."),
  table: z.string().optional().describe("Alias for parentTable"),
  name: z.string().optional().describe("Alias for parentTable"),
  parent: z.string().optional().describe("Alias for parentTable"),
  retention: z
    .string()
    .nullable()
    .optional()
    .describe(
      'Retention period (e.g., "30 days"). Pass null to disable/clear retention.',
    ),
  retentionKeepTable: z
    .unknown()
    .optional()
    .describe(
      "Keep tables after detaching (true) or drop them (false). If omitted, preserves the existing part_config.retention_keep_table setting (pg_partman defaults new partition sets to true).",
    ),
  keepTable: z.unknown().optional().describe("Alias for retentionKeepTable"),
});

export const PartmanRetentionSchema = z
  .preprocess(
    preprocessPartmanParams,
    z.object({
      parentTable: z.string().optional(),
      retention: z.string().nullable().optional(),
      retentionKeepTable: z.boolean().optional(),
    }),
  )
  .default({});

/**
 * Schema for undoing partitioning.
 * Converts a partitioned table back to a regular table.
 */
export const PartmanUndoPartitionSchemaBase = z.object({
  parentTable: z
    .string()
    .optional()
    .describe("Parent table to convert back to regular table. Required."),
  table: z.string().optional().describe("Alias for parentTable"),
  name: z.string().optional().describe("Alias for parentTable"),
  parent: z.string().optional().describe("Alias for parentTable"),
  targetTable: z
    .string()
    .optional()
    .describe(
      "Target table for consolidated data. Must exist before calling. Required.",
    ),
  target: z.string().optional().describe("Alias for targetTable"),
  batchSize: z.unknown().optional().describe("Max batch loop iterations (p_loop_count, 1-10000)"),
  keepTable: z
    .unknown()
    .optional()
    .describe("Keep child tables after moving data"),
});

export const PartmanUndoPartitionSchema = z
  .preprocess(
    preprocessPartmanParams,
    z.object({
      parentTable: z.string().optional(),
      targetTable: z.string().optional(),
      batchSize: PartmanBatchSizeSchema,
      keepTable: z.boolean().optional(),
    }),
  )
  .default({});

/**
 * Schema for analyzing partition health.
 */
export const PartmanAnalyzeHealthSchemaBase = z.object({
  parentTable: z
    .string()
    .optional()
    .describe("Specific parent table to analyze (all if omitted)"),
  table: z.string().optional().describe("Alias for parentTable"),
  name: z.string().optional().describe("Alias for parentTable"),
  parent: z.string().optional().describe("Alias for parentTable"),
  limit: z
    .unknown()
    .optional()
    .describe(
      "Maximum number of partition sets to analyze (default: 50, max: 10000)",
    ),
});

export const PartmanAnalyzeHealthSchema = z
  .preprocess(
    preprocessPartmanParams,
    z.object({
      parentTable: z.string().optional(),
      limit: PartmanLimitSchema,
    }),
  )
  .default({});
