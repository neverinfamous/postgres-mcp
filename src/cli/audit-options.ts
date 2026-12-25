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
} from "../audit/types.js";

import { ValidationError } from "../types/index.js";
import {
  nonEmptyEnv,
  parseStrictCliInt,
  parseStrictEnvBoolean,
  type IntBounds,
} from "./config.js";
import { getInvalidRawCliPathReason } from "./option-parsers.js";

export interface CliAuditOptions {
  auditLog?: string;
  auditReadPath?: string;
  auditRedact?: boolean;
  auditReads?: boolean;
  auditLogMaxSize?: number;
  auditBackup?: boolean;
  auditBackupData?: boolean;
  auditBackupMaxAge?: number;
  auditBackupMaxCount?: number;
  auditBackupMaxDataSize?: number;
}

export const MAX_AUDIT_LOG_MAX_SIZE_BYTES = 1_073_741_824; // 1 GiB
export const MAX_AUDIT_BACKUP_MAX_AGE_DAYS = 3650;
export const MAX_AUDIT_BACKUP_MAX_COUNT = 100_000;
export const MAX_AUDIT_BACKUP_MAX_DATA_SIZE_BYTES = 1_073_741_824; // 1 GiB

function validateRawAuditPath(raw: string | undefined, label: string): void {
  if (raw === undefined) {
    return;
  }
  const reason = getInvalidRawCliPathReason(raw);
  if (reason !== undefined) {
    throw new ValidationError(`Invalid ${label}: ${reason}`);
  }
}

function resolveAuditPaths(
  options: CliAuditOptions,
  env: NodeJS.ProcessEnv,
): { logPath: string; readPath?: string } | undefined {
  validateRawAuditPath(options.auditLog, "--audit-log");
  validateRawAuditPath(options.auditReadPath, "--audit-read-path");
  validateRawAuditPath(env["AUDIT_LOG_PATH"], "AUDIT_LOG_PATH");
  validateRawAuditPath(env["AUDIT_READ_PATH"], "AUDIT_READ_PATH");
  if (options.auditLog?.trim() === "") {
    throw new ValidationError(
      "Invalid --audit-log path: must be a non-empty file path",
    );
  }
  if (options.auditReadPath?.trim() === "") {
    throw new ValidationError(
      "Invalid --audit-read-path: must be a non-empty file path",
    );
  }
  const cliLog = nonEmptyEnv(options.auditLog);
  const envLog = nonEmptyEnv(env["AUDIT_LOG_PATH"]);
  const logPath = cliLog ?? envLog;
  const explicitRead =
    nonEmptyEnv(options.auditReadPath) ?? nonEmptyEnv(env["AUDIT_READ_PATH"]);
  if (logPath === undefined) {
    if (explicitRead !== undefined) {
      throw new ValidationError(
        "Invalid audit configuration: --audit-read-path / AUDIT_READ_PATH requires --audit-log or AUDIT_LOG_PATH",
      );
    }
    return undefined;
  }
  // [INTENT]: Split-Path exporter convention — when `--audit-log` writes exporter-own
  // logs while `AUDIT_LOG_PATH` points at the primary host JSONL, tail `AUDIT_LOG_PATH`.
  const inferredRead =
    cliLog !== undefined &&
    envLog !== undefined &&
    envLog !== cliLog &&
    envLog.toLowerCase() !== "stderr"
      ? envLog
      : undefined;
  const readPath = explicitRead ?? inferredRead;
  return readPath !== undefined ? { logPath, readPath } : { logPath };
}

function resolveAuditInt(
  explicit: number | undefined,
  cliLabel: string,
  rawEnv: string | undefined,
  envLabel: string,
  bounds: IntBounds,
  fallback: number,
): number {
  if (explicit !== undefined) {
    return parseStrictCliInt(String(explicit), cliLabel, bounds);
  }
  if (rawEnv !== undefined && rawEnv.trim() !== "") {
    return parseStrictCliInt(rawEnv, envLabel, bounds);
  }
  return fallback;
}

export function buildAuditConfigFromOptions(
  options: CliAuditOptions,
  env: NodeJS.ProcessEnv = process.env,
): AuditConfig | undefined {
  const paths = resolveAuditPaths(options, env);
  const auditRedact =
    options.auditRedact ??
    (parseStrictEnvBoolean(env["AUDIT_REDACT"], "AUDIT_REDACT") ?? false);
  const auditReads =
    options.auditReads ??
    (parseStrictEnvBoolean(env["AUDIT_READS"], "AUDIT_READS") ?? false);

  const auditLogMaxSize = resolveAuditInt(
    options.auditLogMaxSize,
    "--audit-log-max-size",
    env["AUDIT_LOG_MAX_SIZE"],
    "AUDIT_LOG_MAX_SIZE",
    { min: 1, max: MAX_AUDIT_LOG_MAX_SIZE_BYTES },
    DEFAULT_AUDIT_LOG_MAX_SIZE_BYTES,
  );

  const backupEnabled =
    options.auditBackup ??
    (parseStrictEnvBoolean(env["AUDIT_BACKUP"], "AUDIT_BACKUP") ?? false);
  const backupIncludeData =
    options.auditBackupData ??
    (parseStrictEnvBoolean(env["AUDIT_BACKUP_DATA"], "AUDIT_BACKUP_DATA") ??
      false);
  const backupMaxAgeDays = resolveAuditInt(
    options.auditBackupMaxAge,
    "--audit-backup-max-age",
    env["AUDIT_BACKUP_MAX_AGE"],
    "AUDIT_BACKUP_MAX_AGE",
    { min: 1, max: MAX_AUDIT_BACKUP_MAX_AGE_DAYS },
    DEFAULT_AUDIT_BACKUP_MAX_AGE_DAYS,
  );
  const backupMaxCount = resolveAuditInt(
    options.auditBackupMaxCount,
    "--audit-backup-max-count",
    env["AUDIT_BACKUP_MAX_COUNT"],
    "AUDIT_BACKUP_MAX_COUNT",
    { min: 1, max: MAX_AUDIT_BACKUP_MAX_COUNT },
    DEFAULT_AUDIT_BACKUP_MAX_COUNT,
  );
  const backupMaxDataSizeBytes = resolveAuditInt(
    options.auditBackupMaxDataSize,
    "--audit-backup-max-data-size",
    env["AUDIT_BACKUP_MAX_DATA_SIZE"],
    "AUDIT_BACKUP_MAX_DATA_SIZE",
    { min: 1, max: MAX_AUDIT_BACKUP_MAX_DATA_SIZE_BYTES },
    DEFAULT_AUDIT_BACKUP_MAX_DATA_SIZE_BYTES,
  );

  // [INVARIANT]: Validate all AUDIT_* flags above before early-returning on missing paths (matches buildOAuthConfig).
  if (!paths) return undefined;
  const { logPath: auditLogPath, readPath: splitReadPath } = paths;

  return {
    enabled: true,
    logPath: auditLogPath,
    ...(splitReadPath !== undefined ? { readPath: splitReadPath } : {}),
    redact: auditRedact,
    auditReads,
    maxSizeBytes: auditLogMaxSize,
    backup: backupEnabled
      ? {
          enabled: true,
          includeData: backupIncludeData,
          maxAgeDays: backupMaxAgeDays,
          maxCount: backupMaxCount,
          maxDataSizeBytes: backupMaxDataSizeBytes,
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
      "--audit-read-path <path>",
      "Separate read-only JSONL audit path for Split-Path exporter delta ingestion (env: AUDIT_READ_PATH)",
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
      makeIntParser("--audit-backup-max-age", {
        min: 1,
        max: MAX_AUDIT_BACKUP_MAX_AGE_DAYS,
      }),
    )
    .option(
      "--audit-backup-max-count <count>",
      "Maximum number of snapshots to retain (default: 1000, env: AUDIT_BACKUP_MAX_COUNT)",
      makeIntParser("--audit-backup-max-count", {
        min: 1,
        max: MAX_AUDIT_BACKUP_MAX_COUNT,
      }),
    )
    .option(
      "--audit-backup-max-data-size <bytes>",
      "Maximum table size in bytes for data capture in snapshots (default: 52428800 / 50MB, env: AUDIT_BACKUP_MAX_DATA_SIZE)",
      makeIntParser("--audit-backup-max-data-size", {
        min: 1,
        max: MAX_AUDIT_BACKUP_MAX_DATA_SIZE_BYTES,
      }),
    )
    .option(
      "--audit-reads",
      "Enable audit logging for read-scoped tool calls (default: off, env: AUDIT_READS)",
    )
    .option(
      "--audit-log-max-size <bytes>",
      "Maximum audit log file size in bytes before rotation (default: 10485760 / 10MB, env: AUDIT_LOG_MAX_SIZE)",
      makeIntParser("--audit-log-max-size", {
        min: 1,
        max: MAX_AUDIT_LOG_MAX_SIZE_BYTES,
      }),
    );
}
