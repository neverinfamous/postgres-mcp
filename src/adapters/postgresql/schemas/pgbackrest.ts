/**
 * postgres-mcp - pgBackRest CLI Schemas (`pgbackrest` group)
 *
 * Dual input/output Zod schemas for pgBackRest backup, verify, and guarded PITR restore.
 */

import { z } from "zod";
import { ErrorResponseFields } from "./error-response-fields.js";

export const STANZA_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;
export const BACKUP_SET_RE =
  /^(?:latest|[0-9]{8}-[0-9]{6}F(?:_[0-9]{8}-[0-9]{6}[DI])?)$/;

// =============================================================================
// Input Schemas
// =============================================================================

export const PgBackRestEmptySchemaBase = z.object({}).strict();

export const PgBackRestStanzaSchemaBase = z
  .object({
    stanza: z
      .string()
      .regex(STANZA_NAME_RE, "Invalid stanza name")
      .optional()
      .describe("pgBackRest stanza name (falls back to PGBACKREST_STANZA)"),
  })
  .strict();

export const PgBackRestStanzaSchema = z.preprocess(
  (val) => val ?? {},
  PgBackRestStanzaSchemaBase,
);

export const PgBackRestInfoSchemaBase = z
  .object({
    stanza: z
      .string()
      .regex(STANZA_NAME_RE, "Invalid stanza name")
      .optional()
      .describe("Optional stanza name (omit to inspect all configured stanzas)"),
    set: z
      .string()
      .regex(BACKUP_SET_RE, "Invalid backup set label")
      .optional()
      .describe("Optional backup set label (e.g., 'latest' or '20261216-120000F')"),
  })
  .strict();

export const PgBackRestInfoSchema = z.preprocess(
  (val) => val ?? {},
  PgBackRestInfoSchemaBase,
);

export const PgBackRestVerifySchemaBase = z
  .object({
    stanza: z
      .string()
      .regex(STANZA_NAME_RE, "Invalid stanza name")
      .optional()
      .describe("Stanza name (falls back to PGBACKREST_STANZA)"),
    set: z
      .string()
      .regex(BACKUP_SET_RE, "Invalid backup set label")
      .optional()
      .describe("Optional backup set label to verify"),
  })
  .strict();

export const PgBackRestVerifySchema = z.preprocess(
  (val) => val ?? {},
  PgBackRestVerifySchemaBase,
);

export const PgBackRestBackupSchemaBase = z
  .object({
    stanza: z
      .string()
      .regex(STANZA_NAME_RE, "Invalid stanza name")
      .optional()
      .describe("Stanza name (falls back to PGBACKREST_STANZA)"),
    type: z
      .enum(["full", "diff", "incr"])
      .optional()
      .describe("Backup type: full, diff, or incr (default: incr)"),
  })
  .strict();

export const PgBackRestBackupSchema = z.preprocess(
  (val) => val ?? {},
  PgBackRestBackupSchemaBase,
);

export const PgBackRestExpireSchemaBase = z
  .object({
    stanza: z
      .string()
      .regex(STANZA_NAME_RE, "Invalid stanza name")
      .optional()
      .describe("Stanza name (falls back to PGBACKREST_STANZA)"),
    dryRun: z
      .boolean()
      .optional()
      .describe("Preview expiration without deleting backups (default: false)"),
  })
  .strict();

export const PgBackRestExpireSchema = z.preprocess(
  (val) => val ?? {},
  PgBackRestExpireSchemaBase,
);

export const PgBackRestRestoreSchemaBase = z
  .object({
    stanza: z
      .string()
      .regex(STANZA_NAME_RE, "Invalid stanza name")
      .optional()
      .describe("Stanza name (falls back to PGBACKREST_STANZA)"),
    set: z
      .string()
      .regex(BACKUP_SET_RE, "Invalid backup set label")
      .optional()
      .describe("Optional backup set label"),
    targetType: z
      .enum(["default", "immediate", "time", "xid", "lsn", "name"])
      .optional()
      .describe("PITR recovery target type"),
    target: z
      .string()
      .max(64)
      .optional()
      .describe("PITR recovery target value (required for time, xid, lsn, name)"),
    targetAction: z
      .enum(["pause", "promote", "shutdown"])
      .optional()
      .describe("Recovery target action (default: pause)"),
    targetPath: z
      .string()
      .max(512)
      .optional()
      .describe("Destination PGDATA directory (--pg1-path; must be inside ALLOWED_IO_ROOTS for live restore)"),
    delta: z
      .boolean()
      .optional()
      .describe("Use checksum delta restore (--delta)"),
    dryRun: z
      .boolean()
      .optional()
      .describe("Defaults to true (plan/preview only). Live restore requires --allow-pgbackrest-restore and confirm: true."),
    confirm: z
      .boolean()
      .optional()
      .describe("Must be true when dryRun is false"),
  })
  .strict();

export const PgBackRestRestoreSchema = z.preprocess(
  (val) => val ?? {},
  PgBackRestRestoreSchemaBase,
);

// =============================================================================
// Output Schemas
// =============================================================================

export const PgBackRestVersionOutputSchema = z
  .object({
    version: z.string().optional(),
    raw: z.string().optional(),
  })
  .extend(ErrorResponseFields.shape);

export const PgBackRestInfoOutputSchema = z
  .object({
    stanzas: z.array(z.record(z.string(), z.unknown())).optional(),
    count: z.number().optional(),
  })
  .extend(ErrorResponseFields.shape);

export const PgBackRestCommandOutputSchema = z
  .object({
    stanza: z.string().optional(),
    command: z.string().optional(),
    dryRun: z.boolean().optional(),
    plannedArgs: z.array(z.string()).optional(),
    stdout: z.string().optional(),
    stderr: z.string().optional(),
    message: z.string().optional(),
  })
  .extend(ErrorResponseFields.shape);

export const PgBackRestArchiveStatusOutputSchema = z
  .object({
    stanza: z.string().optional(),
    archiveRange: z.array(z.record(z.string(), z.unknown())).optional(),
    latestBackup: z.record(z.string(), z.unknown()).nullable().optional(),
    pgArchiver: z.record(z.string(), z.unknown()).nullable().optional(),
  })
  .extend(ErrorResponseFields.shape);
