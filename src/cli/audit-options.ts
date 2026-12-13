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
): AuditConfig | undefined {
  const auditLogPath = options.auditLog ?? process.env["AUDIT_LOG_PATH"];
  if (!auditLogPath) return undefined;
  const auditRedact =
    options.auditRedact ?? process.env["AUDIT_REDACT"] === "true";
  const auditReads =
    options.auditReads ?? process.env["AUDIT_READS"] === "true";
  const auditLogMaxSize =
    options.auditLogMaxSize ??
    Number(
      process.env["AUDIT_LOG_MAX_SIZE"] ?? DEFAULT_AUDIT_LOG_MAX_SIZE_BYTES,
    );
  const backupEnabled =
    options.auditBackup ?? process.env["AUDIT_BACKUP"] === "true";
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
            process.env["AUDIT_BACKUP_DATA"] === "true",
          maxAgeDays:
            options.auditBackupMaxAge ??
            Number(
              process.env["AUDIT_BACKUP_MAX_AGE"] ??
                DEFAULT_AUDIT_BACKUP_MAX_AGE_DAYS,
            ),
          maxCount:
            options.auditBackupMaxCount ??
            Number(
              process.env["AUDIT_BACKUP_MAX_COUNT"] ??
                DEFAULT_AUDIT_BACKUP_MAX_COUNT,
            ),
          maxDataSizeBytes:
            options.auditBackupMaxDataSize ??
            Number(
              process.env["AUDIT_BACKUP_MAX_DATA_SIZE"] ??
                DEFAULT_AUDIT_BACKUP_MAX_DATA_SIZE_BYTES,
            ),
        }
      : undefined,
  };
}

export function registerAuditCliOptions(
  program: Command,
  parseIntArg: (value: string) => number,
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
      parseIntArg,
    )
    .option(
      "--audit-backup-max-count <count>",
      "Maximum number of snapshots to retain (default: 1000, env: AUDIT_BACKUP_MAX_COUNT)",
      parseIntArg,
    )
    .option(
      "--audit-backup-max-data-size <bytes>",
      "Maximum table size in bytes for data capture in snapshots (default: 52428800 / 50MB, env: AUDIT_BACKUP_MAX_DATA_SIZE)",
      parseIntArg,
    )
    .option(
      "--audit-reads",
      "Enable audit logging for read-scoped tool calls (default: off, env: AUDIT_READS)",
    )
    .option(
      "--audit-log-max-size <bytes>",
      "Maximum audit log file size in bytes before rotation (default: 10485760 / 10MB, env: AUDIT_LOG_MAX_SIZE)",
      parseIntArg,
    );
}
