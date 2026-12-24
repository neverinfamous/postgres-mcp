/**
 * postgres-mcp — MCP Server Admin & Audit Search Schemas
 *
 * Dual-schema definitions for `pg_server_config` and `pg_audit_search`.
 */

import { z } from "zod";
import { coerceStrictNumber } from "../../../utils/query-helpers.js";
import { ErrorResponseFields } from "./error-response-fields.js";

export const VALID_LOG_LEVEL_VALUES = [
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
] as const;

// ============== pg_server_config ==============

export const ServerConfigSchemaBase = z.object({
  action: z
    .string()
    .optional()
    .describe('Operation to perform: "get" (default) or "set"'),
  setting: z
    .string()
    .optional()
    .describe('Runtime setting to update when action is "set" ("logLevel")'),
  value: z
    .string()
    .optional()
    .describe(
      "New value for the setting (e.g., debug, info, notice, warning, error, critical, alert, emergency)",
    ),
});

export const ServerConfigSchema = z
  .object({
    action: z.enum(["get", "set"]).default("get"),
    setting: z.enum(["logLevel"]).optional(),
    value: z.string().max(64).optional(),
  })
  .strict();

export const ServerConfigOutputSchema = z
  .object({
    success: z.boolean().describe("Whether the configuration operation succeeded"),
    config: z
      .object({
        logLevel: z.string().describe("Active runtime server log level"),
      })
      .optional()
      .describe('Current runtime configuration when action is "get"'),
    message: z
      .string()
      .optional()
      .describe('Status message when action is "set"'),
    error: z.string().optional().describe("Error message if operation failed"),
  })
  .extend(ErrorResponseFields.shape);

// ============== pg_audit_search ==============

export const AuditSearchSchemaBase = z.object({
  tool: z.string().optional().describe("Exact MCP tool name filter"),
  category: z
    .string()
    .optional()
    .describe("Audit event category filter: read, write, admin, auth, or error"),
  success: z
    .boolean()
    .optional()
    .describe("Filter by execution outcome (true = succeeded, false = failed)"),
  requestId: z
    .string()
    .optional()
    .describe("Filter by exact MCP requestId"),
  fromTimestamp: z
    .string()
    .optional()
    .describe("Inclusive ISO-8601 lower timestamp bound"),
  toTimestamp: z
    .string()
    .optional()
    .describe("Inclusive ISO-8601 upper timestamp bound"),
  search: z
    .string()
    .optional()
    .describe("Case-insensitive substring search over tool name, error, and args"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum audit entries to return (1-1000, default 50)"),
  offset: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Zero-based pagination offset (default 0)"),
});

export const AuditSearchSchema = z
  .object({
    tool: z.string().max(128).optional(),
    category: z.enum(["read", "write", "admin", "auth", "error"]).optional(),
    success: z.boolean().optional(),
    requestId: z.string().max(128).optional(),
    fromTimestamp: z.string().max(64).optional(),
    toTimestamp: z.string().max(64).optional(),
    search: z.string().max(256).optional(),
    limit: z
      .preprocess(
        coerceStrictNumber,
        z.number().int().min(1).max(1000).refine(Number.isSafeInteger),
      )
      .optional(),
    offset: z
      .preprocess(
        coerceStrictNumber,
        z.number().int().min(0).max(100_000).refine(Number.isSafeInteger),
      )
      .optional(),
  })
  .strict();

export const AuditSearchOutputSchema = z
  .object({
    success: z.boolean().describe("Whether the audit search succeeded"),
    entries: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Matching structured audit trail entries (newest first)"),
    count: z
      .number()
      .int()
      .optional()
      .describe("Number of entries returned in this page"),
    totalCount: z
      .number()
      .int()
      .optional()
      .describe("Total matching entries across the audit store"),
    source: z
      .enum(["sqlite", "jsonl"])
      .optional()
      .describe("Backing store queried (SystemDb SQLite sidecar or JSONL log)"),
    error: z.string().optional().describe("Error message if operation failed"),
  })
  .extend(ErrorResponseFields.shape);
