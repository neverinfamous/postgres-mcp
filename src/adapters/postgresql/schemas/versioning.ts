/**
 * postgres-mcp — Optimistic Concurrency Control (OCC) Tool Schemas
 *
 * Dual schemas (`*SchemaBase`, `*Schema`, `*OutputSchema`) for:
 * - `pg_enable_versioning`
 * - `pg_disable_versioning`
 * - `pg_check_version`
 * - `pg_conditional_update`
 */

import { z } from "zod";
import { isRecord } from "../../../utils/type-guards.js";
import { preprocessTableParams } from "./core/queries.js";
import { ErrorResponseFields } from "./error-response-fields.js";
import { safeUnknownRecordSchema } from "./prototype-guard.js";

function normalizeSchema(schema: string | undefined): string {
  return schema !== undefined && schema.trim() !== "" ? schema : "public";
}

function preprocessConditionalUpdateParams(input: unknown): unknown {
  const withTable = preprocessTableParams(input);
  if (!isRecord(withTable)) return withTable;
  const out: Record<string, unknown> = { ...withTable };
  if (out["data"] === undefined && out["values"] !== undefined) {
    out["data"] = out["values"];
  }
  return out;
}

// =============================================================================
// pg_enable_versioning
// =============================================================================

export const EnableVersioningSchemaBase = z.object({
  table: z
    .string()
    .optional()
    .describe("Table name (supports schema.table format)"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  column: z
    .string()
    .optional()
    .describe("Version column name (default: _version)"),
});

export const EnableVersioningSchema = z
  .preprocess(preprocessTableParams, EnableVersioningSchemaBase)
  .transform((d) => ({
    table: d.table ?? d.tableName ?? d.name ?? "",
    schema: normalizeSchema(d.schema),
    column: d.column ?? "_version",
  }))
  .refine((d) => d.table !== "", {
    error: "table (or tableName/name alias) is required",
  });

export const EnableVersioningOutputSchema = z
  .object({
    success: z.boolean().describe("Whether versioning setup succeeded"),
    table: z.string().optional().describe("Schema-qualified table name"),
    column: z.string().optional().describe("Version column name"),
    triggerName: z.string().optional().describe("Created BEFORE UPDATE trigger"),
    functionName: z.string().optional().describe("Created trigger function"),
    alreadyEnabled: z
      .boolean()
      .optional()
      .describe("Whether column already existed prior to enabling"),
    error: z.string().optional(),
  })
  .extend(ErrorResponseFields.shape);

// =============================================================================
// pg_disable_versioning
// =============================================================================

export const DisableVersioningSchemaBase = z.object({
  table: z
    .string()
    .optional()
    .describe("Table name (supports schema.table format)"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  column: z
    .string()
    .optional()
    .describe("Version column name (default: _version)"),
  dropColumn: z
    .boolean()
    .optional()
    .describe("Also drop the version column from the table (default: false)"),
  ifExists: z
    .boolean()
    .optional()
    .describe("Use IF EXISTS when dropping trigger/function/column (default: true)"),
});

export const DisableVersioningSchema = z
  .preprocess(preprocessTableParams, DisableVersioningSchemaBase)
  .transform((d) => ({
    table: d.table ?? d.tableName ?? d.name ?? "",
    schema: normalizeSchema(d.schema),
    column: d.column ?? "_version",
    dropColumn: d.dropColumn === true,
    ifExists: d.ifExists !== false,
  }))
  .refine((d) => d.table !== "", {
    error: "table (or tableName/name alias) is required",
  });

export const DisableVersioningOutputSchema = z
  .object({
    success: z.boolean().describe("Whether versioning teardown succeeded"),
    table: z.string().optional().describe("Schema-qualified table name"),
    triggerDropped: z.string().optional().describe("Dropped trigger name"),
    functionDropped: z.string().optional().describe("Dropped function name"),
    columnDropped: z
      .boolean()
      .optional()
      .describe("Whether the version column was dropped"),
    error: z.string().optional(),
  })
  .extend(ErrorResponseFields.shape);

// =============================================================================
// pg_check_version
// =============================================================================

export const CheckVersionSchemaBase = z.object({
  table: z
    .string()
    .optional()
    .describe("Table name (supports schema.table format)"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  filter: z
    .unknown()
    .optional()
    .describe("Key-value equality filter uniquely identifying the row (e.g., { id: 42 })"),
  column: z
    .string()
    .optional()
    .describe("Version column name (default: _version)"),
  select: z
    .array(z.string())
    .optional()
    .describe("Optional subset of columns to return alongside version"),
});

export const CheckVersionSchema = z
  .preprocess(
    preprocessTableParams,
    CheckVersionSchemaBase.extend({
      filter: safeUnknownRecordSchema().optional(),
    }),
  )
  .transform((d) => ({
    table: d.table ?? d.tableName ?? d.name ?? "",
    schema: normalizeSchema(d.schema),
    filter: d.filter ?? {},
    column: d.column ?? "_version",
    select: d.select,
  }))
  .refine((d) => d.table !== "", {
    error: "table (or tableName/name alias) is required",
  })
  .refine((d) => Object.keys(d.filter).length > 0, {
    error: "filter must contain at least one column equality predicate",
  });

export const CheckVersionOutputSchema = z
  .object({
    success: z.boolean().describe("Whether row version lookup succeeded"),
    table: z.string().optional(),
    column: z.string().optional(),
    version: z.number().optional().describe("Current integer row version"),
    row: z.record(z.string(), z.unknown()).optional(),
    error: z.string().optional(),
  })
  .extend(ErrorResponseFields.shape);

// =============================================================================
// pg_conditional_update
// =============================================================================

export const ConditionalUpdateSchemaBase = z.object({
  table: z
    .string()
    .optional()
    .describe("Table name (supports schema.table format)"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  filter: z
    .unknown()
    .optional()
    .describe("Key-value equality filter uniquely identifying the target row"),
  data: z
    .unknown()
    .optional()
    .describe("Columns and new values to update"),
  values: z
    .unknown()
    .optional()
    .describe("Alias for data"),
  expectedVersion: z
    .unknown()
    .optional()
    .describe("Expected current row version; update fails with ConflictError on mismatch"),
  column: z
    .string()
    .optional()
    .describe("Version column name (default: _version)"),
  returning: z
    .array(z.string())
    .optional()
    .describe("Columns to return from updated row (default: all columns)"),
});

export const ConditionalUpdateSchema = z
  .preprocess(
    preprocessConditionalUpdateParams,
    ConditionalUpdateSchemaBase.extend({
      filter: safeUnknownRecordSchema().optional(),
      data: safeUnknownRecordSchema().optional(),
      values: safeUnknownRecordSchema().optional(),
    }),
  )
  .transform((d) => ({
    table: d.table ?? d.tableName ?? d.name ?? "",
    schema: normalizeSchema(d.schema),
    filter: d.filter ?? {},
    data: d.data ?? d.values ?? {},
    expectedVersion: d.expectedVersion,
    column: d.column ?? "_version",
    returning: d.returning,
  }))
  .refine((d) => d.table !== "", {
    error: "table (or tableName/name alias) is required",
  })
  .refine((d) => Object.keys(d.filter).length > 0, {
    error: "filter must contain at least one column equality predicate",
  })
  .refine((d) => Object.keys(d.data).length > 0, {
    error: "data (or values alias) must contain at least one column to update",
  })
  .refine(
    (d) =>
      typeof d.expectedVersion === "number" &&
      Number.isSafeInteger(d.expectedVersion) &&
      d.expectedVersion >= 1,
    {
      error: "expectedVersion must be a positive safe integer (>= 1)",
    },
  );

export const ConditionalUpdateOutputSchema = z
  .object({
    success: z.boolean().describe("Whether conditional update succeeded"),
    updated: z.boolean().optional().describe("Whether the row was updated"),
    newVersion: z
      .number()
      .optional()
      .describe("Incremented version after successful update"),
    expectedVersion: z
      .number()
      .optional()
      .describe("Expected version supplied by caller (populated on conflict)"),
    currentVersion: z
      .number()
      .optional()
      .describe("Actual version stored in row (populated on conflict)"),
    row: z.record(z.string(), z.unknown()).optional(),
    error: z.string().optional(),
  })
  .extend(ErrorResponseFields.shape);
