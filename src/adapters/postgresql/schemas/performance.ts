/**
 * postgres-mcp - Performance Tool Schemas
 *
 * Input validation schemas for query analysis and performance monitoring.
 */

import { z } from "zod";
import { isRecord } from "../../../utils/type-guards.js";
import { coerceStrictNumber } from "../../../utils/query-helpers.js";

// Helper to handle undefined params (allows tools to be called without {})
const defaultToEmpty = (val: unknown): unknown => val ?? {};

/**
 * Coerce string-typed numbers to actual numbers for z.preprocess().
 * Returns undefined for non-numeric strings so .optional() defaults kick in.
 * Prevents NaN leaking into SQL via z.coerce.number().
 */
const coerceNumber = (val: unknown): unknown => {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : undefined;
};

/**
 * Preprocess explain params to normalize aliases.
 * Exported so tools can apply it in their handlers.
 */
export function preprocessExplainParams(input: unknown): unknown {
  const normalized = input ?? {};
  if (!isRecord(normalized)) {
    return normalized;
  }
  const result: Record<string, unknown> = { ...normalized };

  // Alias: query → sql
  if (result["query"] !== undefined && result["sql"] === undefined) {
    result["sql"] = result["query"];
  }

  return result;
}

/**
 * Preprocess table params to normalize aliases.
 * Exported so tools can apply it in their handlers.
 */
export function preprocessTableAliasParams(input: unknown): unknown {
  const normalized = input ?? {};
  if (!isRecord(normalized)) {
    return normalized;
  }
  const result: Record<string, unknown> = { ...normalized };

  // Alias: tableName, name → table
  if (result["tableName"] !== undefined && result["table"] === undefined) {
    result["table"] = result["tableName"];
  } else if (result["name"] !== undefined && result["table"] === undefined) {
    result["table"] = result["name"];
  }

  return result;
}

// =============================================================================
// Base Schema (for MCP inputSchema visibility - no preprocess)
// =============================================================================

/**
 * Base schema for EXPLAIN tools - used for MCP inputSchema visibility.
 * Both sql and query are optional here; the preprocessor maps query → sql,
 * and the handler validates that at least one is provided.
 */
export const ExplainSchemaBase = z.object({
  sql: z.string().optional().describe("Query to explain"),
  query: z.string().optional().describe("Alias for sql"),
  params: z.array(z.unknown()).optional().describe("Query parameters"),
  analyze: z.boolean().optional().describe("Run EXPLAIN ANALYZE"),
  buffers: z.boolean().optional().describe("Include buffer usage"),
  format: z
    .string()
    .optional()
    .describe("Output format: text, json, xml, or yaml"),
});

export const ExplainToolInputSchemaBase = ExplainSchemaBase.omit({
  analyze: true,
  buffers: true,
});

// =============================================================================
// Full Schema (with preprocess - for handler parsing)
// =============================================================================

/**
 * Full schema with preprocessing for alias support.
 * Used in handler to parse params after MCP has collected them.
 */
export const ExplainSchema = z.preprocess(
  preprocessExplainParams,
  ExplainSchemaBase.extend({
    format: z.enum(["text", "json", "xml", "yaml"]).optional(),
  }),
);

export const IndexStatsSchemaBase = z.object({
  table: z.string().optional().describe("Table name (all tables if omitted)"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name"),
  limit: z
    .unknown()
    .optional()
    .describe("Max rows to return (default: 10, max: 100, use 0 for max 100)"),
});

// [BOUNDARY]: Handlers clamp `limit`/`topN` to documented 100/50 caps while Zod permits up to 10_000/1000.
export const IndexStatsSchema = z.preprocess(
  (input) => {
    const tableMapped = preprocessTableAliasParams(input);
    return defaultToEmpty(tableMapped);
  },
  z.object({
    table: z.string().optional(),
    schema: z.string().optional(),
    limit: z.preprocess(coerceNumber, z.number().int().min(0).max(10_000).optional()),
  }),
);

export const TableStatsSchemaBase = z.object({
  table: z.string().optional().describe("Table name (all tables if omitted)"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name"),
  limit: z
    .unknown()
    .optional()
    .describe("Max rows to return (default: 10, max: 100, use 0 for max 100)"),
});

export const TableStatsSchema = z.preprocess(
  (input) => {
    const tableMapped = preprocessTableAliasParams(input);
    return defaultToEmpty(tableMapped);
  },
  z.object({
    table: z.string().optional(),
    schema: z.string().optional(),
    limit: z.preprocess(coerceNumber, z.number().int().min(0).max(10_000).optional()),
  }),
);

export const VacuumStatsSchemaBase = z.object({
  schema: z.string().optional().describe("Schema to filter"),
  table: z.string().optional().describe("Table name to filter"),
  limit: z
    .unknown()
    .optional()
    .describe("Max rows to return (default: 10, max: 100, use 0 for max 100)"),
});

export const VacuumStatsSchema = z.preprocess(
  defaultToEmpty,
  z.object({
    schema: z.string().optional(),
    table: z.string().optional(),
    limit: z.preprocess(coerceNumber, z.number().int().min(0).max(10_000).optional()),
  }),
);

export const StatStatementsSchemaBase = z.object({
  limit: z
    .unknown()
    .optional()
    .describe(
      "Max statements to return (default: 10, max: 50, use 0 for max 50)",
    ),
  orderBy: z.string().optional().describe("Sort order (default: total_time)"),
  truncateQuery: z
    .unknown()
    .optional()
    .describe("Max query length in chars (default: 100, use 0 for full text)"),
});

export const StatStatementsSchema = z.preprocess(
  defaultToEmpty,
  z.object({
    limit: z.preprocess(coerceNumber, z.number().int().min(0).max(10_000).optional()),
    orderBy: z.string().optional(),
    truncateQuery: z.preprocess(coerceStrictNumber, z.number().int().min(0).max(4096).refine(Number.isSafeInteger).optional()),
  }),
);

export const StatActivitySchemaBase = z.object({
  includeIdle: z
    .unknown()
    .optional()
    .describe("Include idle connections (default: false)"),
  truncateQuery: z
    .unknown()
    .optional()
    .describe("Max query length in chars (default: 100, use 0 for full text)"),
  limit: z
    .unknown()
    .optional()
    .describe("Max connections to return (default: 100, max: 100, use 0 for max 100)"),
});

export const StatActivitySchema = z.preprocess(
  defaultToEmpty,
  z.object({
    includeIdle: z.boolean().optional(),
    truncateQuery: z.preprocess(coerceStrictNumber, z.number().int().min(0).max(4096).refine(Number.isSafeInteger).optional()),
    limit: z.preprocess(coerceNumber, z.number().int().min(0).max(10_000).optional()),
  }),
);

export const QueryPlanStatsSchemaBase = z.object({
  limit: z
    .unknown()
    .optional()
    .describe(
      "Number of queries to return (default: 10, max: 50, use 0 for max 50)",
    ),
  truncateQuery: z
    .unknown()
    .optional()
    .describe("Max query length in chars (default: 100, use 0 for full text)"),
});

export const QueryPlanStatsSchema = z.preprocess(
  defaultToEmpty,
  z.object({
    limit: z.preprocess(coerceNumber, z.number().int().min(0).max(10_000).optional()),
    truncateQuery: z.preprocess(coerceStrictNumber, z.number().int().min(0).max(4096).refine(Number.isSafeInteger).optional()),
  }),
);

export const LocksSchemaBase = z.object({
  showBlocked: z
    .unknown()
    .optional()
    .describe("Show only blocked queries (default: false)"),
  limit: z
    .unknown()
    .optional()
    .describe("Max locks to return (default: 100, max: 100, use 0 for max 100)"),
});

export const LocksSchema = z.preprocess(
  defaultToEmpty,
  z.object({
    showBlocked: z.boolean().optional(),
    limit: z.preprocess(coerceNumber, z.number().int().min(0).max(10_000).optional()),
  }),
);

export const BloatCheckSchemaBase = z.object({
  table: z
    .string()
    .optional()
    .describe("Table name to check (all tables if omitted)"),
  schema: z.string().optional().describe("Schema name to filter"),
  limit: z
    .unknown()
    .optional()
    .describe("Max rows to return (default: 20, max: 100; 0 uses max 100)"),
});

export const BloatCheckSchema = z.preprocess(
  defaultToEmpty,
  z.object({
    table: z.string().optional(),
    schema: z.string().optional(),
    limit: z.preprocess(coerceNumber, z.number().int().min(0).max(100).optional()),
  }),
);

export const CacheHitRatioInputSchema = z.object({});

export const DiagnoseInputSchemaBase = z.object({
  schema: z
    .unknown()
    .optional()
    .describe("Filter top tables to a specific schema"),
  topN: z
    .unknown()
    .optional()
    .describe("Number of top tables to return (default: 5, max: 100)"),
});

export const DiagnoseInputSchema = z.preprocess(
  defaultToEmpty,
  z.object({
    schema: z.string().optional(),
    topN: z.preprocess(coerceStrictNumber, z.number().int().min(1).max(1000).refine(Number.isSafeInteger).optional()),
  }),
);

export const SeqScanTablesSchemaBase = z.object({
  minScans: z
    .unknown()
    .optional()
    .describe("Minimum seq scans to include (default: 10)"),
  schema: z.string().optional().describe("Schema to filter"),
  limit: z
    .unknown()
    .optional()
    .describe("Max rows to return (default: 20, max: 100, use 0 for 100)"),
});

export const SeqScanTablesSchema = z.preprocess(
  defaultToEmpty,
  z.object({
    minScans: z.preprocess(coerceStrictNumber, z.number().int().min(0).max(1_000_000_000).refine(Number.isSafeInteger).optional()),
    schema: z.string().optional(),
    limit: z.preprocess(coerceNumber, z.number().int().min(0).max(10_000).optional()),
  }),
);

export const IndexRecommendationsInputSchemaBase = z.object({
  table: z.string().optional().describe("Table name to analyze"),
  sql: z
    .string()
    .optional()
    .describe("SQL query to analyze for index recommendations"),
  query: z
    .string()
    .optional()
    .describe("Alias for sql - SQL query to analyze"),
  params: z
    .array(z.unknown())
    .optional()
    .describe("Query parameters for $1, $2, etc. placeholders"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

export const IndexRecommendationsInputSchema = z.preprocess((input) => {
  const normalized = input ?? {};
  if (!isRecord(normalized)) {
    return normalized;
  }
  const result: Record<string, unknown> = { ...normalized };
  if (result["sql"] === undefined && result["query"] !== undefined) {
    result["sql"] = result["query"];
  }
  return result;
}, IndexRecommendationsInputSchemaBase);

export * from "./performance-input-extra.js";
export * from "./performance-output-core.js";
export * from "./performance-output-diagnostics.js";
