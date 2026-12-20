/**
 * postgres-mcp - Schema Management Tool Schemas
 *
 * Input validation schemas for schema, sequence, and view management.
 */

import { z } from "zod";
import { isRecord } from "../../../utils/type-guards.js";
import { coerceStrictNumber } from "../../../utils/query-helpers.js";

// Base schema for MCP visibility — name is optional so MCP framework
// doesn't reject {} calls; handler validates via the full schema.
export const CreateSchemaSchemaBase = z.object({
  name: z.string().optional().describe("Schema name"),
  schema: z.string().optional().describe("Alias for name"),
  schemaName: z.string().optional().describe("Alias for name"),
  authorization: z.string().optional().describe("Owner role"),
  ifNotExists: z.boolean().optional().describe("Use IF NOT EXISTS"),
});

function preprocessCreateSchemaParams(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const result: Record<string, unknown> = { ...input };

  if (result["name"] === undefined || result["name"] === "") {
    if (result["schema"] !== undefined && result["schema"] !== "") {
      result["name"] = result["schema"];
    } else if (
      result["schemaName"] !== undefined &&
      result["schemaName"] !== ""
    ) {
      result["name"] = result["schemaName"];
    }
  }
  return result;
}

// Full schema parsed inside the handler
export const CreateSchemaSchema = z
  .preprocess(preprocessCreateSchemaParams, CreateSchemaSchemaBase)
  .transform((data) => ({
    name: data.name ?? data.schema ?? data.schemaName ?? "",
    authorization: data.authorization,
    ifNotExists: data.ifNotExists,
  }))
  .refine((data) => data.name !== "", {
    error: "name (or schema alias) is required",
  });

export const DropSchemaSchemaBase = z.object({
  name: z.string().optional().describe("Schema name"),
  schema: z.string().optional().describe("Alias for name"),
  schemaName: z.string().optional().describe("Alias for name"),
  cascade: z.boolean().optional().describe("Drop objects in schema"),
  ifExists: z.boolean().optional().describe("Use IF EXISTS"),
});

// Full schema parsed inside the handler
export const DropSchemaSchema = z
  .preprocess(preprocessCreateSchemaParams, DropSchemaSchemaBase)
  .refine((data) => typeof data.name === "string" && data.name.length > 0, {
    error: "name (or schema alias) is required",
  });

// Base schema for MCP visibility (shows both name and sequenceName)
// Exported so MCP Direct Tool Calls can show parameter schema
export const CreateSequenceSchemaBase = z.object({
  name: z.string().optional().describe("Sequence name"),
  sequenceName: z.string().optional().describe("Alias for name"),
  sequence: z.string().optional().describe("Alias for name"),
  schema: z.string().optional().describe("Schema name"),
  start: z.unknown().optional().describe("Start value (number)"),
  increment: z
    .unknown()
    .optional()
    .describe("Increment by (number, default: 1)"),
  minValue: z.unknown().optional().describe("Minimum value (number)"),
  maxValue: z.unknown().optional().describe("Maximum value (number)"),
  cache: z
    .unknown()
    .optional()
    .describe("Number of sequence values to pre-allocate (number, default: 1)"),
  cycle: z
    .boolean()
    .optional()
    .describe("Cycle when limit reached (default: no cycle)"),
  ownedBy: z
    .string()
    .optional()
    .describe(
      "Column that owns this sequence (format: table.column or schema.table.column)",
    ),
  ifNotExists: z
    .boolean()
    .optional()
    .describe("Use IF NOT EXISTS to avoid error if sequence already exists"),
});

/**
 * Extract schema from dotted name format (e.g., "myschema.myname" → schema="myschema", name="myname").
 * Shared across all schema-mgmt preprocessing functions.
 */
function extractSchemaFromDottedName(
  result: Record<string, unknown>,
  nameField = "name",
): Record<string, unknown> {
  const nameVal = result[nameField];
  if (
    typeof nameVal === "string" &&
    nameVal.includes(".") &&
    result["schema"] === undefined
  ) {
    const parts = nameVal.split(".");
    if (parts.length === 2 && parts[0] !== "" && parts[1] !== "") {
      result["schema"] = parts[0];
      result[nameField] = parts[1];
    }
  }
  return result;
}

/**
 * Preprocess sequence create params to handle schema.name format
 */
function preprocessCreateSequenceParams(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const result: Record<string, unknown> = { ...input };

  // Resolve sequenceName/sequence alias to name before dotted-name extraction
  if (result["name"] === undefined || result["name"] === "") {
    if (result["sequenceName"] !== undefined && result["sequenceName"] !== "") {
      result["name"] = result["sequenceName"];
    } else if (result["sequence"] !== undefined && result["sequence"] !== "") {
      result["name"] = result["sequence"];
    }
  }

  // Handle case-insensitive aliases for Postgres defaults
  if (result["maxValue"] === undefined && result["maxvalue"] !== undefined) {
    result["maxValue"] = result["maxvalue"];
  }
  if (result["minValue"] === undefined && result["minvalue"] !== undefined) {
    result["minValue"] = result["minvalue"];
  }

  return extractSchemaFromDottedName(result);
}

// Transformed schema with alias resolution and schema.name preprocessing
export const CreateSequenceSchema = z.preprocess(
  preprocessCreateSequenceParams,
  z
    .object({
      name: z.string().optional(),
      sequenceName: z.string().optional(),
      sequence: z.string().optional(),
      schema: z.string().optional(),
      start: z.preprocess(
        coerceStrictNumber,
        z.number().int().refine(Number.isSafeInteger, "start must be a safe integer").optional(),
      ),
      increment: z.preprocess(
        coerceStrictNumber,
        z
          .number()
          .int()
          .refine(Number.isSafeInteger, "increment must be a safe integer")
          .refine((v) => v !== 0, "increment cannot be zero")
          .optional(),
      ),
      minValue: z.preprocess(
        coerceStrictNumber,
        z.number().int().refine(Number.isSafeInteger, "minValue must be a safe integer").optional(),
      ),
      maxValue: z.preprocess(
        coerceStrictNumber,
        z.number().int().refine(Number.isSafeInteger, "maxValue must be a safe integer").optional(),
      ),
      cache: z.preprocess(
        coerceStrictNumber,
        z.number().int().min(1).refine(Number.isSafeInteger, "cache must be a positive safe integer").optional(),
      ),
      cycle: z.boolean().optional(),
      ownedBy: z.string().optional(),
      ifNotExists: z.boolean().optional(),
    })
    .transform((data) => ({
      name: data.name ?? data.sequenceName ?? data.sequence ?? "",
      schema: data.schema,
      start: data.start,
      increment: data.increment,
      minValue: data.minValue,
      maxValue: data.maxValue,
      cache: data.cache,
      cycle: data.cycle,
      ownedBy: data.ownedBy,
      ifNotExists: data.ifNotExists,
    }))
    .refine((data) => data.name !== "", {
      error: "name (or sequenceName/sequence alias) is required",
    }),
);

// Valid checkOption values for views
const CHECK_OPTION_VALUES = ["cascaded", "local", "none"] as const;

// Base schema for MCP visibility (shows both name and viewName, query/sql/definition)
// Exported so MCP Direct Tool Calls can show parameter schema
export const CreateViewSchemaBase = z.object({
  name: z
    .string()
    .optional()
    .describe("View name (supports schema.name format)"),
  viewName: z.string().optional().describe("Alias for name"),
  view: z.string().optional().describe("Alias for name"),
  schema: z.string().optional().describe("Schema name"),
  query: z.string().optional().describe("SELECT query for view"),
  sql: z.string().optional().describe("Alias for query"),
  definition: z.string().optional().describe("Alias for query"),
  materialized: z.boolean().optional().describe("Create materialized view"),
  orReplace: z.boolean().optional().describe("Replace if exists"),
  checkOption: z
    .enum(CHECK_OPTION_VALUES)
    .optional()
    .describe("WITH CHECK OPTION: 'cascaded', 'local', or 'none'"),
});

/**
 * Preprocess view create params to handle schema.name format
 */
function preprocessCreateViewParams(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const result: Record<string, unknown> = { ...input };

  // Resolve viewName/view alias to name before dotted-name extraction
  if (result["name"] === undefined || result["name"] === "") {
    if (result["viewName"] !== undefined && result["viewName"] !== "") {
      result["name"] = result["viewName"];
    } else if (result["view"] !== undefined && result["view"] !== "") {
      result["name"] = result["view"];
    }
  }

  return extractSchemaFromDottedName(result);
}

// Transformed schema with alias resolution and schema.name preprocessing
export const CreateViewSchema = z
  .preprocess(preprocessCreateViewParams, CreateViewSchemaBase)
  .transform((data) => ({
    name: data.name ?? data.viewName ?? data.view ?? "",
    schema: data.schema,
    query: data.query ?? data.sql ?? data.definition ?? "",
    materialized: data.materialized,
    orReplace: data.orReplace,
    checkOption: data.checkOption,
  }))
  .refine((data) => data.name !== "", {
    error: "name (or viewName alias) is required",
  })
  .refine((data) => data.query !== "", {
    error: "query (or sql/definition alias) is required",
  });

// =============================================================================
// Drop Schemas - Split Schema pattern for MCP visibility
// =============================================================================

/**
 * Base schema for dropping sequences - used for MCP inputSchema visibility.
 */
export const DropSequenceSchemaBase = z.object({
  name: z
    .string()
    .optional()
    .describe("Sequence name (supports schema.name format)"),
  sequenceName: z.string().optional().describe("Alias for name"),
  sequence: z.string().optional().describe("Alias for name"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  ifExists: z.boolean().optional().describe("Use IF EXISTS to avoid errors"),
  cascade: z.boolean().optional().describe("Drop dependent objects"),
});

/**
 * Preprocess sequence drop params to handle schema.name format
 */
function preprocessDropSequenceParams(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const result: Record<string, unknown> = { ...input };
  if (result["name"] === undefined || result["name"] === "") {
    if (result["sequenceName"] !== undefined && result["sequenceName"] !== "") {
      result["name"] = result["sequenceName"];
    } else if (result["sequence"] !== undefined && result["sequence"] !== "") {
      result["name"] = result["sequence"];
    }
  }
  return extractSchemaFromDottedName(result);
}

/**
 * Full schema with preprocessing for alias support.
 */
export const DropSequenceSchema = z
  .preprocess(preprocessDropSequenceParams, DropSequenceSchemaBase)
  .refine((data) => typeof data.name === "string" && data.name.length > 0, {
    error: "name (or sequenceName/sequence alias) is required",
  });

/**
 * Base schema for dropping views - used for MCP inputSchema visibility.
 */
export const DropViewSchemaBase = z.object({
  name: z
    .string()
    .optional()
    .describe("View name (supports schema.name format)"),
  viewName: z.string().optional().describe("Alias for name"),
  view: z.string().optional().describe("Alias for name"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  materialized: z
    .boolean()
    .optional()
    .describe("Whether the view is materialized"),
  ifExists: z.boolean().optional().describe("Use IF EXISTS to avoid errors"),
  cascade: z.boolean().optional().describe("Drop dependent objects"),
});

/**
 * Preprocess view drop params to handle schema.name format
 */
function preprocessDropViewParams(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const result: Record<string, unknown> = { ...input };
  if (result["name"] === undefined || result["name"] === "") {
    if (result["viewName"] !== undefined && result["viewName"] !== "") {
      result["name"] = result["viewName"];
    } else if (result["view"] !== undefined && result["view"] !== "") {
      result["name"] = result["view"];
    }
  }
  return extractSchemaFromDottedName(result);
}

/**
 * Full schema with preprocessing for alias support.
 */
export const DropViewSchema = z
  .preprocess(preprocessDropViewParams, DropViewSchemaBase)
  .refine((data) => typeof data.name === "string" && data.name.length > 0, {
    error: "name (or viewName/view alias) is required",
  });

export * from "./schema-mgmt-list.js";
export * from "./schema-mgmt-output.js";
