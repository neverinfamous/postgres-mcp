/**
 * postgres-mcp - Schema Management List Input Schemas
 *
 * Split Schema input definitions for listing sequences, views, functions,
 * triggers, and constraints.
 */

import { z } from "zod";
import { isRecord } from "../../../utils/type-guards.js";
import { coerceStrictNumber } from "../../../utils/query-helpers.js";

// =============================================================================
// List Sequences & Views Schemas - Split Schema pattern for MCP visibility
// =============================================================================

export const ListSequencesSchemaBase = z.object({
  schema: z.string().optional().describe("Schema name"),
  limit: z
    .unknown()
    .optional()
    .describe(
      "Maximum number of sequences to return (number, default: 50, 0 = up to 10000).",
    ),
});

export const ListSequencesSchema = z.preprocess(
  (input: unknown) => {
    const val = input ?? {};
    if (!isRecord(val)) return val;
    return { ...val };
  },
  z.object({
    schema: z.string().optional(),
    limit: z.preprocess(coerceStrictNumber, z.number().int().min(0).max(10_000).optional()),
  }),
);

export const ListViewsSchemaBase = z.object({
  schema: z.string().optional().describe("Schema name"),
  exclude: z
    .array(z.string())
    .optional()
    .describe(
      'Array of extension names/schemas to exclude, e.g., ["postgis", "ltree", "pgcrypto", "vector"]',
    ),
  includeMaterialized: z
    .boolean()
    .optional()
    .describe("Whether to include materialized views"),
  truncateDefinition: z
    .unknown()
    .optional()
    .describe(
      "Max length for view definitions (number, default: 100). Use 0 for no truncation.",
    ),
  limit: z
    .unknown()
    .optional()
    .describe(
      "Maximum number of views to return (number, default: 50, 0 = up to 10000).",
    ),
});

export const ListViewsSchema = z.preprocess(
  (input: unknown) => {
    const val = input ?? {};
    if (!isRecord(val)) return val;
    return { ...val };
  },
  z.object({
    schema: z.string().optional(),
    exclude: z.array(z.string()).optional(),
    includeMaterialized: z.boolean().optional(),
    truncateDefinition: z.preprocess(coerceStrictNumber, z.number().int().min(0).max(1_000_000).optional()),
    limit: z.preprocess(coerceStrictNumber, z.number().int().min(0).max(10_000).optional()),
  }),
);

// =============================================================================
// List Functions Schema - Split Schema pattern for MCP visibility
// =============================================================================

/**
 * Base schema for listing functions - used for MCP inputSchema visibility.
 * All parameters are visible to MCP clients.
 */
export const ListFunctionsSchemaBase = z.object({
  schema: z.string().optional().describe("Filter to specific schema"),
  exclude: z
    .array(z.string())
    .optional()
    .describe(
      'Array of extension names/schemas to exclude, e.g., ["postgis", "ltree", "pgcrypto", "vector"]',
    ),
  language: z
    .string()
    .optional()
    .describe('Filter by language (e.g., "plpgsql", "sql", "c")'),
  limit: z
    .unknown()
    .optional()
    .describe(
      "Max results (number, default: 50). Increase for databases with many extensions.",
    ),
});

/**
 * Full schema with preprocessing that handles null/undefined params.
 * Used in the handler for validation.
 */
export const ListFunctionsSchema = z.preprocess(
  (val: unknown) => val ?? {},
  z.object({
    schema: z.string().optional(),
    exclude: z.array(z.string()).optional(),
    language: z.string().optional(),
    limit: z.preprocess(coerceStrictNumber, z.number().int().min(0).max(10_000).optional()),
  }),
);

// =============================================================================
// List Triggers Schema - Split Schema pattern for MCP visibility
// =============================================================================

export const ListTriggersSchemaBase = z.object({
  schema: z.string().optional().describe("Schema name"),
  table: z.string().optional().describe("Table name"),
  limit: z
    .unknown()
    .optional()
    .describe(
      "Maximum number of triggers to return (number, default: 50, 0 = up to 10000).",
    ),
});

export const ListTriggersSchema = z.preprocess(
  (val: unknown) => val ?? {},
  z.object({
    schema: z.string().optional(),
    table: z.string().optional(),
    limit: z.preprocess(coerceStrictNumber, z.number().int().min(0).max(10_000).optional()),
  }),
);

// =============================================================================
// List Constraints Schema - Split Schema pattern for MCP visibility
// =============================================================================

export const ListConstraintsSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  schema: z.string().optional().describe("Schema name"),
  type: z
    .string()
    .optional()
    .describe(
      "Constraint type filter: 'primary_key', 'foreign_key', 'unique', 'check'",
    ),
  limit: z
    .unknown()
    .optional()
    .describe(
      "Maximum number of constraints to return (number, default: 50, 0 = up to 10000).",
    ),
});

export const ListConstraintsSchema = z.preprocess(
  (val: unknown) => val ?? {},
  z.object({
    table: z.string().optional(),
    schema: z.string().optional(),
    type: z.string().optional(),
    limit: z.preprocess(coerceStrictNumber, z.number().int().min(0).max(10_000).optional()),
  }),
);
