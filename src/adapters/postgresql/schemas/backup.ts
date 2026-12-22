/**
 * postgres-mcp - Backup Tool Schemas
 *
 * Input validation schemas for backup and export operations.
 */

import { z } from "zod";
import { coerceStrictNumber } from "../../../utils/query-helpers.js";
import { sanitizeTableName } from "../../../utils/identifiers.js";
import { tokenizePgSql } from "../../../utils/pg-sql-lexer.js";
import { splitSqlStatements } from "../../../utils/pg-sql-splitter.js";

function enforceQueryExportLimit(query: string, effectiveLimit: number): string {
  const trimmed = query.trim();
  if (trimmed === "") return query;
  let tokens;
  try {
    tokens = tokenizePgSql(trimmed);
  } catch {
    // Defer invalid SQL syntax errors to executeReadQuery's read-only classifier.
    return query;
  }
  const hasTrailingSemi = tokens.length > 0 && tokens[tokens.length - 1]?.kind === "semi";
  const body = hasTrailingSemi ? tokens.slice(0, -1) : tokens;
  if (body.length === 0 || body.some((t) => t.kind === "semi")) {
    return query;
  }
  // If the statement already ends with a top-level `LIMIT <digits>` <= effectiveLimit, keep it.
  let digitEnd = body.length - 1;
  let digits = "";
  while (digitEnd >= 0) {
    const t = body[digitEnd];
    if (t?.kind === "op" && t.raw.length === 1 && t.raw >= "0" && t.raw <= "9") {
      digits = t.raw + digits;
      digitEnd--;
    } else {
      break;
    }
  }
  if (digits !== "" && digitEnd >= 0) {
    const limitKw = body[digitEnd];
    if (limitKw?.kind === "word" && limitKw.upper === "LIMIT") {
      const parsed = Number(digits);
      if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= effectiveLimit) {
        return query;
      }
    }
  }
  const inner = hasTrailingSemi
    ? (splitSqlStatements(trimmed)[0] ?? trimmed).replace(/;\s*$/, "")
    : trimmed;
  return `SELECT * FROM (\n${inner}\n) AS _mcp_export LIMIT ${String(effectiveLimit)}`;
}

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
    .describe("Output format (csv, text, binary) (default: csv)"),
  header: z.boolean().optional().describe("Include header row (default: true)"),
  delimiter: z.string().optional().describe("Field delimiter"),
  limit: z
    .unknown()
    .optional()
    .describe(
      "Maximum number of rows to export (default: 500, max: 10000; 0 uses max cap 10000)",
    ),
});

/** Default limit for copyExport when not specified */
const DEFAULT_EXPORT_LIMIT = 500;
/** Hard maximum row limit for copyExport */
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
export const CopyExportSchema = CopyExportSchemaParser.transform((input, ctx) => {
  const rawQuery = input.query ?? input.sql;
  const normalizedQuery = rawQuery?.trim();
  const hasQuery = normalizedQuery !== undefined && normalizedQuery !== "";
  let query = hasQuery ? normalizedQuery : undefined;
  let conflictWarning: string | undefined;

  if (hasQuery && input.table !== undefined) {
    conflictWarning =
      "Both query and table parameters provided. Using query parameter (table ignored).";
  }

  if (
    input.limit !== undefined &&
    (!Number.isInteger(input.limit) || input.limit < 0)
  ) {
    ctx.addIssue({
      code: "custom",
      message: "Validation error: limit must be a non-negative integer",
      path: ["limit"],
    });
    return z.NEVER;
  }

  // Resolve effective limit:
  // - undefined = use DEFAULT_EXPORT_LIMIT (500)
  // - 0 = MAX_EXPORT_LIMIT (10000)
  // - positive number = user-specified limit (<= MAX_EXPORT_LIMIT)
  const effectiveLimit =
    input.limit === undefined
      ? DEFAULT_EXPORT_LIMIT
      : input.limit === 0
        ? MAX_EXPORT_LIMIT
        : input.limit;

  // Track whether we used the default limit (handler will check actual row count)
  let usedDefaultLimit = false;

  // Auto-generate query from table if provided
  if (!hasQuery && input.table !== undefined) {
    // Parse schema.table format (e.g., 'public.users' -> schema='public', table='users')
    // If table contains a dot, always parse it as schema.table (embedded schema takes priority)
    let tableName = input.table;
    let schemaName = input.schema ?? "public";

    if (input.table.includes(".")) {
      const parts = input.table.split(".");
      if (parts.length === 2 && parts[0] && parts[1]) {
        schemaName = parts[0];
        tableName = parts[1];
      }
    }

    try {
      query = `SELECT * FROM ${sanitizeTableName(tableName, schemaName)} LIMIT ${String(effectiveLimit)}`;
    } catch (err: unknown) {
      ctx.addIssue({
        code: "custom",
        message: err instanceof Error ? err.message : String(err),
        path: ["table"],
      });
      return z.NEVER;
    }
    if (input.limit === undefined) {
      usedDefaultLimit = true;
    }
  } else if (query !== undefined) {
    query = enforceQueryExportLimit(query, effectiveLimit);
    if (input.limit === undefined) {
      usedDefaultLimit = true;
    }
  }

  if (query === undefined || query === "") {
    ctx.addIssue({
      code: "custom",
      message: "Either query/sql or table parameter is required",
    });
    return z.NEVER;
  }
  return {
    ...input,
    query,
    conflictWarning,
    usedDefaultLimit,
    effectiveLimit,
  };
});

export const DumpSchemaSchema = z.object({
  table: z.string().optional().describe("Table name"),
  schema: z.string().optional().describe("Schema name"),
  filename: z
    .string()
    .optional()
    .describe("Output filename (default: backup.dump)"),
});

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

export const CreateBackupPlanSchema = z.object({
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
});

export const PhysicalBackupSchemaBase = z.object({
  targetDir: z.string().optional().describe("Target directory for backup"),
  format: z.string().optional().describe("Backup format (plain, tar)"),
  checkpoint: z.string().optional().describe("Checkpoint mode (fast, spread)"),
  compress: z.unknown().optional().describe("Compression level 0-9"),
});

export const PhysicalBackupSchema = z.object({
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
});

export const DumpTableSchemaBase = z.object({
  table: z.string().optional().describe("Table or sequence name"),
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

export const CopyImportSchema = z.object({
  table: z.string().optional(),
  tableName: z.string().optional().describe("Alias for table"),
  schema: z.string().optional(),
  filePath: z
    .string()
    .optional()
    .describe("Path to import file (default: /path/to/file.csv)"),
  format: z.string().optional().describe("Format (csv, text, binary)"),
  header: z.boolean().optional(),
  delimiter: z.string().optional(),
  columns: z.array(z.string()).optional(),
});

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

/**
 * pg_audit_list_backups input schema
 */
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
      "If true, omits schema, requestId, and sizeBytes fields to save tokens (default: true)",
    ),
});

export const AuditListBackupsSchema = z.object({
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
});

/**
 * pg_audit_restore_backup input schema
 */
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

/**
 * pg_audit_diff_backup input schema
 */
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
