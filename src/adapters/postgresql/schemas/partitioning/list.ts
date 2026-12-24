/**
 * postgres-mcp — Partitioning Schemas: List & Info (Read-Only Operations)
 *
 * Input validation schemas for listing partitions and partition info queries.
 * Includes parameter preprocessing and output schemas.
 */

import { z } from "zod";
import { asOptionalString, isRecord } from "../../../../utils/type-guards.js";

import { ErrorResponseFields } from "../error-response-fields.js";

/**
 * Preprocess list/info parameters:
 * - Resolve table from aliases (table, parent, parentTable, name)
 * - Parse schema.table format
 */
function preprocessListInfoParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }

  const result: Record<string, unknown> = { ...input };

  // Resolve table from aliases
  const resolvedTable =
    asOptionalString(input["table"]) ??
    asOptionalString(input["parent"]) ??
    asOptionalString(input["parentTable"]) ??
    asOptionalString(input["name"]);
  if (resolvedTable !== undefined) {
    result["table"] = resolvedTable;
  }

  // Parse schema.table format
  if (typeof result["table"] === "string" && result["table"].includes(".")) {
    const parts = result["table"].split(".");
    if (parts.length === 2 && parts[0] !== "" && parts[1] !== "") {
      if (result["schema"] === undefined) {
        result["schema"] = parts[0];
      }
      result["table"] = parts[1];
    }
  }

  // Forward limit unchanged to PartitionLimitSchema for strict validation/rejection
  if (input["limit"] !== undefined) {
    result["limit"] = input["limit"];
  }

  return result;
}

const PartitionLimitSchema = z
  .preprocess(
    (val) => {
      if (val === undefined || val === null) return undefined;
      if (typeof val === "number") return val;
      if (typeof val === "string") {
        const trimmed = val.trim();
        if (/^[1-9]\d*$/.test(trimmed)) return Number(trimmed);
      }
      return val;
    },
    z
      .number()
      .int("limit must be an integer between 1 and 10000")
      .min(1, "limit must be an integer between 1 and 10000")
      .max(10_000, "limit must be an integer between 1 and 10000")
      .refine(Number.isSafeInteger, "limit must be a safe integer")
      .optional(),
  )
  .optional();

// Base schema for MCP visibility (with alias parameters for Split Schema compliance)
export const ListPartitionsSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  parent: z.string().optional().describe("Alias for table"),
  parentTable: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum partitions to return"),
});

// Preprocessed schema for handler parsing (with alias support)
export const ListPartitionsSchema = z.preprocess(
  preprocessListInfoParams,
  ListPartitionsSchemaBase.extend({ limit: PartitionLimitSchema }).refine(
    (data) =>
      data.table !== undefined ||
      data.parent !== undefined ||
      data.parentTable !== undefined ||
      data.name !== undefined,
    {
      error: "One of table, parent, parentTable, or name is required",
      path: ["table"],
    },
  ),
);

// Base schema for MCP visibility (with alias parameters for Split Schema compliance)
export const PartitionInfoSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  parent: z.string().optional().describe("Alias for table"),
  parentTable: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum partitions to return"),
});

// Preprocessed schema for handler parsing (with alias support)
export const PartitionInfoSchema = z.preprocess(
  preprocessListInfoParams,
  PartitionInfoSchemaBase.extend({ limit: PartitionLimitSchema }).refine(
    (data) =>
      data.table !== undefined ||
      data.parent !== undefined ||
      data.parentTable !== undefined ||
      data.name !== undefined,
    {
      error: "One of table, parent, parentTable, or name is required",
      path: ["table"],
    },
  ),
);

// ============================================================================
// Output Schemas
// ============================================================================

/**
 * pg_list_partitions output
 */
export const ListPartitionsOutputSchema = z
  .object({
    partitions: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Partition list with name, bounds, size"),
    count: z.number().optional().describe("Number of partitions returned"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether results were truncated"),
    totalCount: z.number().optional().describe("Total count when truncated"),
    warning: z
      .string()
      .optional()
      .describe("Warning message if table not partitioned"),
  })
  .extend(ErrorResponseFields.shape);

/**
 * pg_partition_info output
 */
export const PartitionInfoOutputSchema = z
  .object({
    tableInfo: z
      .record(z.string(), z.unknown())
      .nullable()
      .optional()
      .describe("Table partitioning info"),
    partitions: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Partition details with size and row counts"),
    totalSizeBytes: z
      .number()
      .optional()
      .describe("Total size of all partitions"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether partitions list was truncated"),
    warning: z
      .string()
      .optional()
      .describe("Warning message if table not partitioned"),
  })
  .extend(ErrorResponseFields.shape);
