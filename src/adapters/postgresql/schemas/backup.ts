/**
 * postgres-mcp - Backup Tool Schemas
 *
 * Input validation schemas for backup and export operations.
 */

import { z } from "zod";
import { coerceStrictNumber } from "../../../utils/query-helpers.js";
import {
  enforceQueryExportLimit,
  resolveCopyExportTableQuery,
} from "./backup-query-helpers.js";

/**
 * Base schema for MCP visibility (shows all parameters in JSON Schema).
 * This schema is used for tool registration so MCP clients can see the parameters.
 */
export const CopyExportSchemaBase = z.object({
  query: z.string().optional().describe("SELECT query for data to export"),
  sql: z.string().optional().describe("Alias for query parameter"),
  table: z
    .string()
    .optional()
    .describe(
      "Table name to export (auto-generates SELECT *). Supports 'schema.table' format",
    ),
  schema: z
    .string()
    .optional()
    .describe("Schema name when using table (default: public)"),
  format: z
    .string()
    .optional()
    .describe("Output format (csv, text) (default: csv; binary is not supported via MCP)"),
  header: z.boolean().optional().describe("Include header row (default: true)"),
  delimiter: z.string().optional().describe("Field delimiter"),
  limit: z
    .unknown()
    .optional()
    .describe(
      "Maximum number of rows to export (default: 500, max: 10000; 0 uses max cap 10000)",
    ),
});

const DEFAULT_EXPORT_LIMIT = 500;
const MAX_EXPORT_LIMIT = 10_000;

const CopyExportSchemaParser = CopyExportSchemaBase.extend({
  limit: z
    .preprocess(
      coerceStrictNumber,
      z
        .number()
        .int()
        .min(0)
        .max(MAX_EXPORT_LIMIT)
        .refine(Number.isSafeInteger, "limit must be a safe integer")
        .optional(),
    )
    .optional(),
});

/**
 * Transformed schema with alias resolution, table shortcut, and schema.table parsing.
 */
function resolveCopyExportInputs(input: z.output<typeof CopyExportSchemaParser>): {
  query: string | undefined;
  hasQuery: boolean;
  effectiveLimit: number;
} {
  const rawQuery =
    input.query !== undefined && input.query.trim() !== ""
      ? input.query
      : input.sql;
  const normalizedQuery = rawQuery?.trim();
  const hasQuery = normalizedQuery !== undefined && normalizedQuery !== "";
  // - undefined = DEFAULT_EXPORT_LIMIT (500); 0 = MAX_EXPORT_LIMIT (10000); >0 = user limit
  const effectiveLimit =
    input.limit === undefined
      ? DEFAULT_EXPORT_LIMIT
      : input.limit === 0
        ? MAX_EXPORT_LIMIT
        : input.limit;
  return { query: hasQuery ? normalizedQuery : undefined, hasQuery, effectiveLimit };
}

export const CopyExportSchema = CopyExportSchemaParser.superRefine(
  (input, ctx) => {
    const { hasQuery, effectiveLimit } = resolveCopyExportInputs(input);
    if (!hasQuery && input.table !== undefined) {
      const resolved = resolveCopyExportTableQuery(
        input.table,
        input.schema,
        effectiveLimit,
      );
      if (!resolved.ok) {
        ctx.addIssue({ code: "custom", message: resolved.message, path: resolved.path });
      }
      return;
    }
    if (!hasQuery) {
      ctx.addIssue({ code: "custom", message: "Either query/sql or table parameter is required" });
    }
  },
).transform((input) => {
  const { query: rawQuery, hasQuery, effectiveLimit } = resolveCopyExportInputs(input);
  let query = rawQuery ?? "";
  const conflictWarning =
    hasQuery && input.table !== undefined
      ? "Both query and table parameters provided. Using query parameter (table ignored)."
      : undefined;

  if (!hasQuery && input.table !== undefined) {
    const resolved = resolveCopyExportTableQuery(input.table, input.schema, effectiveLimit);
    if (resolved.ok) query = resolved.query;
  } else if (hasQuery) {
    query = enforceQueryExportLimit(query, effectiveLimit);
  }

  return {
    ...input,
    query,
    conflictWarning,
    usedDefaultLimit: input.limit === undefined,
    effectiveLimit,
  };
});

export const DumpSchemaSchemaBase = z.object({
  table: z.unknown().optional().describe("Table name"),
  schema: z.unknown().optional().describe("Schema name"),
  filename: z
    .unknown()
    .optional()
    .describe("Output filename (default: backup.dump)"),
});

export const DumpSchemaSchema = z.preprocess(
  (val: unknown) => val ?? {},
  z.object({
    table: z.string().optional(),
    schema: z.string().optional(),
    filename: z.string().optional(),
  }),
);

export const CreateBackupPlanSchemaBase = z.object({
  frequency: z
    .string()
    .optional()
    .describe("Backup frequency (hourly, daily, weekly) (default: daily)"),
  retention: z
    .unknown()
    .optional()
    .describe("Number of backups to retain (default: 7)"),
});

export const CreateBackupPlanSchema = z.preprocess(
  (val: unknown) => val ?? {},
  z.object({
    frequency: z.string().optional(),
    retention: z
      .preprocess(
        coerceStrictNumber,
        z
          .number()
          .int()
          .min(1, "retention must be at least 1")
          .max(10_000, "retention must be at most 10000")
          .refine(Number.isSafeInteger, "retention must be a safe integer")
          .optional(),
      )
      .optional(),
  }),
);

export const PhysicalBackupSchemaBase = z.object({
  targetDir: z.string().optional().describe("Target directory for backup"),
  format: z.string().optional().describe("Backup format (plain, tar)"),
  checkpoint: z.string().optional().describe("Checkpoint mode (fast, spread)"),
  compress: z.unknown().optional().describe("Compression level 0-9"),
});

export const PhysicalBackupSchema = z.preprocess(
  (val: unknown) => val ?? {},
  z.object({
    targetDir: z.string().optional(),
    format: z.string().optional(),
    checkpoint: z.string().optional(),
    compress: z
      .preprocess(
        coerceStrictNumber,
        z
          .number()
          .int()
          .min(0, "compress must be between 0 and 9")
          .max(9, "compress must be between 0 and 9")
          .refine(Number.isSafeInteger, "compress must be a safe integer")
          .optional(),
      )
      .optional(),
  }),
);

export const DumpTableSchemaBase = z.object({
  table: z
    .string()
    .optional()
    .describe(
      "Table, sequence, view, or materialized view name (supports 'schema.table' format)",
    ),
  schema: z.string().optional().describe("Schema name (default: public)"),
  includeData: z
    .boolean()
    .optional()
    .describe("Include INSERT statements for table data"),
  limit: z
    .unknown()
    .optional()
    .describe(
      "Maximum rows to include when includeData is true (default: 500, max: 10000; 0 uses max cap 10000)",
    ),
});

export const DumpTableSchema = z.object({
  table: z.string().optional(),
  schema: z.string().optional(),
  includeData: z.boolean().optional(),
  limit: z
    .preprocess(
      coerceStrictNumber,
      z
        .number()
        .int()
        .min(0)
        .max(10_000)
        .refine(Number.isSafeInteger, "limit must be a safe integer")
        .optional(),
    )
    .optional(),
});

export const CopyImportSchemaBase = z.object({
  table: z.string().optional(),
  tableName: z.string().optional().describe("Alias for table"),
  schema: z.string().optional(),
  filePath: z
    .string()
    .optional()
    .describe(
      "Path to import file (default: /path/to/file.<csv|txt|bin> based on format)",
    ),
  format: z.string().optional().describe("Format (csv, text, binary)"),
  header: z.boolean().optional(),
  delimiter: z.string().optional(),
  columns: z.array(z.string()).optional(),
});

export const CopyImportSchema = CopyImportSchemaBase;

export const RestoreCommandSchema = z.object({
  backupFile: z.string().optional(),
  filename: z.string().optional().describe("Alias for backupFile"),
  database: z
    .string()
    .optional()
    .describe("Target database name (required for complete command)"),
  schema: z.string().optional(),
  table: z.string().optional(),
  dataOnly: z.boolean().optional(),
  schemaOnly: z.boolean().optional(),
});

export const RestoreValidateSchema = z.object({
  backupFile: z.string().optional().describe("Path to backup file"),
  filename: z.string().optional().describe("Alias for backupFile"),
  backupType: z
    .string()
    .optional()
    .describe("Backup type (pg_dump, pg_basebackup)"),
});

export const BackupScheduleOptimizeSchema = z.object({});

export const AuditListBackupsSchemaBase = z.object({
  tool: z.string().optional().describe("Filter by tool name"),
  target: z.string().optional().describe("Filter by target object name"),
  limit: z
    .unknown()
    .optional()
    .describe(
      "Max snapshots to return (default: 20, max: 500, use 0 for unlimited up to 500)",
    ),
  compact: z
    .boolean()
    .optional()
    .describe(
      "If true, retains only filename, timestamp, tool, target, type, and non-negative rowCount to save tokens (default: true)",
    ),
});

export const AuditListBackupsSchema = z.preprocess(
  (val: unknown) => val ?? {},
  z.object({
    tool: z.string().optional(),
    target: z.string().optional(),
    limit: z
      .preprocess(
        coerceStrictNumber,
        z
          .number()
          .int()
          .min(0)
          .max(500)
          .refine(Number.isSafeInteger, "limit must be a safe integer")
          .optional(),
      )
      .optional(),
    compact: z.boolean().optional(),
  }),
);

export const AuditRestoreBackupSchema = z.object({
  filename: z
    .string()
    .optional()
    .describe("Snapshot filename from pg_audit_list_backups"),
  dryRun: z
    .boolean()
    .optional()
    .describe("If true, return the DDL without executing it (default: false)"),
  restoreAs: z
    .string()
    .optional()
    .describe(
      "Create snapshot as a new table with this name instead of overwriting the original. " +
        "Enables side-by-side comparison without disrupting live data.",
    ),
  confirm: z
    .boolean()
    .optional()
    .describe("Required confirmation flag for destructive restore operations"),
});

export const AuditDiffBackupSchemaBase = z.object({
  filename: z
    .string()
    .optional()
    .describe("Snapshot filename from pg_audit_list_backups"),
  compact: z
    .boolean()
    .optional()
    .describe(
      "If true, omits full DDL strings and caps diff additions/removals at 50 lines (compact: false caps at 500 lines / 100 KB) to save tokens (default: true)",
    ),
});

export const AuditDiffBackupSchema = z.object({
  filename: z.string().optional(),
  compact: z.boolean().optional().default(true),
});

export * from "./backup-output.js";
