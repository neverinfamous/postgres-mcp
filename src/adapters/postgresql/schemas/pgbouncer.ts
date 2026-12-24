/**
 * postgres-mcp - PgBouncer Admin Console Schemas (`pgbouncer` group)
 *
 * Dual input/output Zod schemas for PgBouncer inspection and control tools.
 */

import { z } from "zod";
import { coerceStrictNumber } from "../../../utils/query-helpers.js";
import { ErrorResponseFields } from "./error-response-fields.js";

const PGBOUNCER_DB_RE = /^[a-zA-Z0-9_$-]{1,63}$/;

// =============================================================================
// Input Schemas
// =============================================================================

export const PgBouncerEmptySchemaBase = z.object({});

export const PgBouncerStatsSchemaBase = z.object({
  mode: z
    .string()
    .optional()
    .describe("Stats view: all (SHOW STATS), totals (SHOW STATS_TOTALS), or averages (SHOW STATS_AVERAGES)"),
});

export const PgBouncerStatsSchema = z.preprocess(
  (val) => val ?? {},
  z
    .object({
      mode: z
        .enum(["all", "totals", "averages"])
        .optional()
        .describe("Stats view: all (SHOW STATS), totals (SHOW STATS_TOTALS), or averages (SHOW STATS_AVERAGES)"),
    })
    .strict(),
);

export const PgBouncerClientsSchemaBase = z.object({
  database: z.string().optional().describe("Filter clients by database name"),
  user: z.string().optional().describe("Filter clients by username"),
  state: z.string().optional().describe("Filter clients by state (active, waiting, etc.)"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum clients to return (default: 50, max: 200)"),
});

export const PgBouncerClientsSchema = z.preprocess(
  (val) => val ?? {},
  z
    .object({
      database: z.string().max(63).optional(),
      user: z.string().max(63).optional(),
      state: z.string().max(32).optional(),
      limit: z.preprocess(coerceStrictNumber, z.number().int().min(1).max(200).refine(Number.isSafeInteger).optional()),
    })
    .strict(),
);

export const PgBouncerServersSchemaBase = z.object({
  database: z.string().optional().describe("Filter servers by database name"),
  state: z.string().optional().describe("Filter servers by state (active, idle, used, etc.)"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum servers to return (default: 50, max: 200)"),
});

export const PgBouncerServersSchema = z.preprocess(
  (val) => val ?? {},
  z
    .object({
      database: z.string().max(63).optional(),
      state: z.string().max(32).optional(),
      limit: z.preprocess(coerceStrictNumber, z.number().int().min(1).max(200).refine(Number.isSafeInteger).optional()),
    })
    .strict(),
);

export const PgBouncerConfigSchemaBase = z.object({
  pattern: z.string().optional().describe("Case-insensitive substring filter on config key"),
});

export const PgBouncerConfigSchema = z.preprocess(
  (val) => val ?? {},
  z
    .object({
      pattern: z.string().max(64).optional(),
    })
    .strict(),
);

export const PgBouncerDatabaseTargetSchemaBase = z.object({
  database: z
    .string()
    .optional()
    .describe("Optional target database name (omitting applies to all pools)"),
});

export const PgBouncerDatabaseTargetSchema = z.preprocess(
  (val) => val ?? {},
  z
    .object({
      database: z
        .string()
        .regex(PGBOUNCER_DB_RE, "Database name must match /^[a-zA-Z0-9_$-]{1,63}$/")
        .optional()
        .describe("Optional target database name (omitting applies to all pools)"),
    })
    .strict(),
);

// =============================================================================
// Output Schemas
// =============================================================================

export const PgBouncerRowsOutputSchema = z
  .object({
    rows: z.array(z.record(z.string(), z.unknown())).optional(),
    count: z.number().optional(),
    totalCount: z.number().optional(),
    truncated: z.boolean().optional(),
  })
  .extend(ErrorResponseFields.shape);

export const PgBouncerListsOutputSchema = z
  .object({
    version: z.string().nullable().optional(),
    lists: z.array(z.record(z.string(), z.unknown())).optional(),
    memory: z.array(z.record(z.string(), z.unknown())).optional(),
  })
  .extend(ErrorResponseFields.shape);

export const PgBouncerCommandOutputSchema = z
  .object({
    command: z.string().optional(),
    database: z.string().nullable().optional(),
    message: z.string().optional(),
  })
  .extend(ErrorResponseFields.shape);
