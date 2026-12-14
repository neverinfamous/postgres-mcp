/**
 * postgres-mcp - CLI Audit Configuration Builder & Option Wiring
 */

import type { Command } from "commander";
import {
  DEFAULT_AUDIT_LOG_MAX_SIZE_BYTES,
  DEFAULT_AUDIT_BACKUP_MAX_DATA_SIZE_BYTES,
  DEFAULT_AUDIT_BACKUP_MAX_AGE_DAYS,
  DEFAULT_AUDIT_BACKUP_MAX_COUNT,
  type AuditConfig,
} from "../audit/index.js";

import { ValidationError } from "../types/index.js";
import {
  parseStrictCliInt,
  parseStrictEnvBoolean,
  type IntBounds,
} from "./config.js";

export interface CliAuditOptions {
  auditLog?: string;
  auditRedact?: boolean;
  auditReads?: boolean;
  auditLogMaxSize?: number;
  auditBackup?: boolean;
  auditBackupData?: boolean;
  auditBackupMaxAge?: number;
  auditBackupMaxCount?: number;
  auditBackupMaxDataSize?: number;
}

export function buildAuditConfigFromOptions(
  options: CliAuditOptions,
  env: NodeJS.ProcessEnv = process.env,
): AuditConfig | undefined {
  if (options.auditLog?.trim() === "") {
    throw new ValidationError(
      "Invalid --audit-log path: must be a non-empty file path",
    );
  }
  const auditLogPath = options.auditLog ?? env["AUDIT_LOG_PATH"]?.trim();
  if (!auditLogPath) return undefined;

  const auditRedact =
    options.auditRedact ??
    (parseStrictEnvBoolean(env["AUDIT_REDACT"], "AUDIT_REDACT") ?? false);
  const auditReads =
    options.auditReads ??
    (parseStrictEnvBoolean(env["AUDIT_READS"], "AUDIT_READS") ?? false);

  const rawLogMaxSize = env["AUDIT_LOG_MAX_SIZE"];
  const auditLogMaxSize =
    options.auditLogMaxSize ??
    (rawLogMaxSize !== undefined && rawLogMaxSize.trim() !== ""
      ? parseStrictCliInt(rawLogMaxSize, "AUDIT_LOG_MAX_SIZE", { min: 1024 })
      : DEFAULT_AUDIT_LOG_MAX_SIZE_BYTES);

  const backupEnabled =
    options.auditBackup ??
    (parseStrictEnvBoolean(env["AUDIT_BACKUP"], "AUDIT_BACKUP") ?? false);

  const rawMaxAge = env["AUDIT_BACKUP_MAX_AGE"];
  const rawMaxCount = env["AUDIT_BACKUP_MAX_COUNT"];
  const rawMaxDataSize = env["AUDIT_BACKUP_MAX_DATA_SIZE"];

  return {
    enabled: true,
    logPath: auditLogPath,
    redact: auditRedact,
    auditReads,
    maxSizeBytes: auditLogMaxSize,
    backup: backupEnabled
      ? {
          enabled: true,
          includeData:
            options.auditBackupData ??
            (parseStrictEnvBoolean(
              env["AUDIT_BACKUP_DATA"],
              "AUDIT_BACKUP_DATA",
            ) ?? false),
          maxAgeDays:
            options.auditBackupMaxAge ??
            (rawMaxAge !== undefined && rawMaxAge.trim() !== ""
              ? parseStrictCliInt(rawMaxAge, "AUDIT_BACKUP_MAX_AGE", { min: 1 })
              : DEFAULT_AUDIT_BACKUP_MAX_AGE_DAYS),
          maxCount:
            options.auditBackupMaxCount ??
            (rawMaxCount !== undefined && rawMaxCount.trim() !== ""
              ? parseStrictCliInt(rawMaxCount, "AUDIT_BACKUP_MAX_COUNT", {
                  min: 1,
                })
              : DEFAULT_AUDIT_BACKUP_MAX_COUNT),
          maxDataSizeBytes:
            options.auditBackupMaxDataSize ??
            (rawMaxDataSize !== undefined && rawMaxDataSize.trim() !== ""
              ? parseStrictCliInt(
                  rawMaxDataSize,
                  "AUDIT_BACKUP_MAX_DATA_SIZE",
                  { min: 1024 },
                )
              : DEFAULT_AUDIT_BACKUP_MAX_DATA_SIZE_BYTES),
        }
      : undefined,
  };
}

export function registerAuditCliOptions(
  program: Command,
  makeIntParser: (label: string, bounds: IntBounds) => (value: string) => number,
): Command {
  return program
    .option(
      "--audit-log <path>",
      "Enable audit logging to the specified JSONL file path (env: AUDIT_LOG_PATH)",
    )
    .option(
      "--audit-redact",
      "Redact tool arguments from audit entries (env: AUDIT_REDACT)",
    )
    .option(
      "--audit-backup",
      "Enable pre-mutation snapshots for destructive operations (env: AUDIT_BACKUP)",
    )
    .option(
      "--audit-backup-data",
      "Include sample data rows in backup snapshots (env: AUDIT_BACKUP_DATA)",
    )
    .option(
      "--audit-backup-max-age <days>",
      "Maximum snapshot age in days (default: 30, env: AUDIT_BACKUP_MAX_AGE)",
      makeIntParser("--audit-backup-max-age", { min: 1 }),
    )
    .option(
      "--audit-backup-max-count <count>",
      "Maximum number of snapshots to retain (default: 1000, env: AUDIT_BACKUP_MAX_COUNT)",
      makeIntParser("--audit-backup-max-count", { min: 1 }),
    )
    .option(
      "--audit-backup-max-data-size <bytes>",
      "Maximum table size in bytes for data capture in snapshots (default: 52428800 / 50MB, env: AUDIT_BACKUP_MAX_DATA_SIZE)",
      makeIntParser("--audit-backup-max-data-size", { min: 1024 }),
    )
    .option(
      "--audit-reads",
      "Enable audit logging for read-scoped tool calls (default: off, env: AUDIT_READS)",
    )
    .option(
      "--audit-log-max-size <bytes>",
      "Maximum audit log file size in bytes before rotation (default: 10485760 / 10MB, env: AUDIT_LOG_MAX_SIZE)",
      makeIntParser("--audit-log-max-size", { min: 1024 }),
    );
}
