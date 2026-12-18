/**
 * PostgreSQL Core Tools - Input Schemas
 *
 * Input validation schemas for core tool parameters:
 * ListObjects, ObjectDetails, AnalyzeDbHealth, AnalyzeWorkloadIndexes,
 * AnalyzeQueryIndexes.
 */

import { z } from "zod";
import { isRecord } from "../../../../../utils/type-guards.js";

// Helper to handle undefined params (allows tools to be called without {})
const defaultToEmpty = (val: unknown): unknown => val ?? {};

/**
 * Preprocess list objects params for type/types alias handling
 */
function preprocessListObjectsParams(input: unknown): unknown {
  if (input === undefined || input === null) return {};
  if (!isRecord(input)) return input;
  const result: Record<string, unknown> = { ...input };

  // Handle 'type' as alias for 'types' (support singular form)
  if (result["types"] === undefined && result["type"] !== undefined) {
    const typeValue = result["type"];
    // Convert single string to array
    if (typeof typeValue === "string") {
      result["types"] = [typeValue];
    } else if (Array.isArray(typeValue)) {
      result["types"] = typeValue;
    }
    delete result["type"];
  }

  // If types is a single string, wrap in array
  if (typeof result["types"] === "string") {
    result["types"] = [result["types"]];
  }

  return result;
}

// Base schema for MCP visibility - exposes all parameters without transform
// Valid object types for ListObjects
export const VALID_OBJECT_TYPES = [
  "table",
  "view",
  "materialized_view",
  "function",
  "procedure",
  "sequence",
  "index",
  "trigger",
] as const;

export const ListObjectsSchemaBase = z.object({
  schema: z
    .string()
    .optional()
    .describe("Schema name (default: all user schemas)"),
  types: z.array(z.string()).optional().describe("Object types to include"),
  type: z
    .union([z.string(), z.array(z.string())])
    .optional()
    .describe("Alias for types (singular or array)"),
  limit: z
    .unknown()
    .optional()
    .describe("Maximum number of objects to return (default: 20)"),
  exclude: z.unknown().optional().describe("Schemas to exclude"),
});

const ListObjectsParseSchema = z.object({
  schema: z.string().optional(),
  types: z.array(z.string()).optional(),
  type: z.union([z.string(), z.array(z.string())]).optional(),
  limit: z.number().int().min(0).max(10_000).optional(),
  exclude: z.array(z.string()).optional(),
});

// Transformed schema with preprocess for handler parsing
export const ListObjectsSchema = z.preprocess(
  preprocessListObjectsParams,
  ListObjectsParseSchema,
);

// Inner schema for ObjectDetails (used by preprocess and as base for MCP visibility)
// Valid object types for ObjectDetails
export const VALID_OBJECT_DETAIL_TYPES = [
  "table",
  "view",
  "materialized_view",
  "partitioned_table",
  "function",
  "sequence",
  "index",
] as const;

const ObjectDetailsInnerSchema = z.object({
  name: z
    .string()
    .optional()
    .describe("Object name (supports schema.name format)"),
  object: z.string().optional().describe("Alias for name"),
  objectName: z.string().optional().describe("Alias for name (Code Mode API)"),
  table: z.string().optional().describe("Alias for name"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  type: z.string().optional().describe("Object type hint (case-insensitive)"),
  objectType: z.string().optional().describe("Alias for type"),
});

// Preprocess function for ObjectDetails
function preprocessObjectDetailsParams(val: unknown): unknown {
  const obj: Record<string, unknown> = isRecord(val) ? { ...val } : {};
  // Support 'table', 'object', and 'objectName' as aliases for 'name'
  if (obj["name"] === undefined) {
    if (obj["table"] !== undefined) obj["name"] = obj["table"];
    else if (obj["object"] !== undefined) obj["name"] = obj["object"];
    else if (obj["objectName"] !== undefined) obj["name"] = obj["objectName"];
  }
  // Parse schema.name format if schema not explicitly provided
  if (
    typeof obj["name"] === "string" &&
    obj["name"].includes(".") &&
    obj["schema"] === undefined
  ) {
    const parts = obj["name"].split(".");
    if (parts.length === 2) {
      obj["schema"] = parts[0];
      obj["name"] = parts[1];
    }
  }
  // Normalize 'type' and 'objectType' to lowercase for case-insensitivity
  if (typeof obj["type"] === "string") {
    obj["type"] = obj["type"].toLowerCase();
  }
  if (typeof obj["objectType"] === "string") {
    obj["objectType"] = obj["objectType"].toLowerCase();
  }
  return obj;
}

// Base schema for MCP visibility - exported directly without preprocess wrapper
// so MCP clients can see all input parameters
export const ObjectDetailsSchemaBase = z.object({
  name: z
    .string()
    .optional()
    .describe("Object name (supports schema.name format)"),
  object: z.string().optional().describe("Alias for name"),
  objectName: z.string().optional().describe("Alias for name (Code Mode API)"),
  table: z.string().optional().describe("Alias for name"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  type: z.string().optional().describe("Object type hint (case-insensitive)"),
  objectType: z.string().optional().describe("Alias for type"),
});

// Full schema with transform for handler parsing
export const ObjectDetailsSchema = z
  .preprocess(preprocessObjectDetailsParams, ObjectDetailsInnerSchema)
  .transform((data) => ({
    name: data.name ?? data.object ?? data.objectName ?? data.table ?? "",
    schema: data.schema,
    type: data.type ?? data.objectType,
  }))
  .refine((data) => data.name !== "", {
    error: "name (or object/objectName/table alias) is required",
  });

export const AnalyzeDbHealthSchemaBase = z.object({
  includeIndexes: z
    .unknown()
    .optional()
    .describe("Include unused indexes analysis (default: true)"),
  includeVacuum: z
    .unknown()
    .optional()
    .describe("Include tables needing vacuum analysis (default: true)"),
  includeConnections: z
    .unknown()
    .optional()
    .describe("Include connection stats (default: true)"),
});

const AnalyzeDbHealthParseSchema = z.object({
  includeIndexes: z.boolean().optional(),
  includeVacuum: z.boolean().optional(),
  includeConnections: z.boolean().optional(),
});

export const AnalyzeDbHealthSchema = z.preprocess(
  defaultToEmpty,
  AnalyzeDbHealthParseSchema,
);

export const AnalyzeWorkloadIndexesSchemaBase = z.object({
  topQueries: z
    .unknown()
    .optional()
    .describe("Number of top queries to analyze (default: 20)"),
  minCalls: z.unknown().optional().describe("Minimum call count threshold"),
  queryPreviewLength: z
    .unknown()
    .optional()
    .describe(
      "Maximum characters for query preview (default: 200). Truncated queries end with '…'",
    ),
});

const AnalyzeWorkloadIndexesParseSchema = z.object({
  topQueries: z.number().optional(),
  minCalls: z.number().optional(),
  queryPreviewLength: z.number().optional(),
});

export const AnalyzeWorkloadIndexesSchema = z.preprocess(
  defaultToEmpty,
  AnalyzeWorkloadIndexesParseSchema,
);

// Base schema for MCP visibility - exported so tool can use it for inputSchema
export const AnalyzeQueryIndexesSchemaBase = z.object({
  sql: z
    .string()
    .optional()
    .describe("Query to analyze for index recommendations"),
  query: z.string().optional().describe("Alias for sql"),
  params: z.unknown().optional().describe("Query parameters"),
  verbosity: z
    .string()
    .optional()
    .describe(
      "Response detail level: 'summary' (compact), 'full' (include full plan). Default: summary",
    ),
});

const AnalyzeQueryIndexesParseSchema = z.object({
  sql: z.string().optional(),
  query: z.string().optional(),
  params: z.array(z.unknown()).optional(),
  verbosity: z.string().optional(),
});

// Transformed schema with alias resolution
export const AnalyzeQueryIndexesSchema =
  AnalyzeQueryIndexesParseSchema.transform((data) => ({
    sql: data.sql ?? data.query ?? "",
    params: data.params,
    verbosity: data.verbosity ?? "summary",
  })).refine((data) => data.sql !== "", {
    error: "sql (or query alias) is required",
  });
