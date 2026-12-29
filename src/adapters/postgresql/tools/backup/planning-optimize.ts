/**
 * PostgreSQL Backup Tools - Restore Validation & Schedule Optimization
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  ValidationError,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { sanitizeShellDoubleQuotedArg } from "../../../../utils/pg-sql-fragments.js";
import {
  RestoreValidateOutputSchema,
  BackupScheduleOptimizeOutputSchema,
  RestoreValidateSchema,
  BackupScheduleOptimizeSchema,
} from "../../schemas/index.js";

const BackupScheduleOptimizeStrictSchema =
  BackupScheduleOptimizeSchema.strict();

function buildPgDumpValidationResult(
  backupFile: string,
  defaultUsed: boolean,
): Record<string, unknown> {
  const quotedFile = sanitizeShellDoubleQuotedArg(backupFile, "backupFile", {
    rejectLeadingDash: true,
  });
  return {
    success: true,
    ...(defaultUsed && {
      note: "No backupType specified - defaulting to pg_dump validation steps",
    }),
    validationSteps: [
      {
        step: 1,
        name: "Check backup file integrity",
        command: `pg_restore --list ${quotedFile}`,
      },
      {
        step: 2,
        name: "Test restore to temporary database",
        commands: [
          "createdb test_restore",
          `pg_restore --dbname=test_restore ${quotedFile}`,
          "-- Run validation queries",
          "dropdb test_restore",
        ],
      },
      {
        step: 3,
        name: "Verify table counts match",
        note: "Compare pg_class counts between source and restored database",
      },
    ],
    recommendations: [
      "Automate validation as part of backup workflow",
      "Keep validation logs for compliance",
      "Test restores regularly, not just during incidents",
    ],
  };
}

function buildBaseBackupValidationResult(
  backupFile: string,
): Record<string, unknown> {
  const quotedFile = sanitizeShellDoubleQuotedArg(backupFile, "backupFile", {
    rejectLeadingDash: true,
  });
  return {
    success: true,
    validationSteps: [
      {
        step: 1,
        name: "Verify backup with pg_verifybackup (PostgreSQL 13+)",
        command: `pg_verifybackup ${quotedFile}`,
      },
      {
        step: 2,
        name: "Verify base backup files",
        command: `ls -la ${quotedFile}/`,
      },
      {
        step: 3,
        name: "Check backup_label file",
        command: `cat ${quotedFile}/backup_label`,
      },
      {
        step: 4,
        name: "Test recovery in isolated environment",
        note: "Configure recovery.conf/recovery.signal and start standby",
      },
    ],
    recommendations: [
      "pg_verifybackup validates checksums (requires data checksums enabled)",
      "Maintain WAL archives for point-in-time recovery testing",
      "Document recovery procedures and test quarterly",
    ],
  };
}

function handleRestoreValidate(params: unknown): Record<string, unknown> {
  const parsed = RestoreValidateSchema.parse(params);

  if (
    parsed.backupType &&
    !["pg_dump", "pg_basebackup"].includes(parsed.backupType)
  ) {
    throw new ValidationError(
      "Validation error: backupType must be 'pg_dump' or 'pg_basebackup'",
    );
  }

  const backupFile = parsed.backupFile ?? parsed.filename;
  if (backupFile === undefined || backupFile.trim() === "") {
    throw new ValidationError(
      "Validation error: backupFile (or filename) parameter is required",
    );
  }

  const backupType = parsed.backupType ?? "pg_dump";
  const defaultUsed = parsed.backupType === undefined;
  return backupType === "pg_dump"
    ? buildPgDumpValidationResult(backupFile, defaultUsed)
    : buildBaseBackupValidationResult(backupFile);
}

/**
 * Generate commands to validate backup integrity and restorability
 */
export function createRestoreValidateTool(
  _adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_restore_validate",
    description:
      "Generate commands to validate backup integrity and restorability.",
    group: "backup",
    inputSchema: RestoreValidateSchema,
    outputSchema: RestoreValidateOutputSchema,
    annotations: readOnly("Restore Validate"),
    icons: getToolIcons("backup", readOnly("Restore Validate")),
    handler: (params: unknown, _context: RequestContext) => {
      try {
        return Promise.resolve(handleRestoreValidate(params));
      } catch (error: unknown) {
        return Promise.resolve(
          formatHandlerErrorResponse(error, { tool: "pg_restore_validate" }),
        );
      }
    },
  };
}

function selectScheduleRecommendation(
  sizeBytes: number,
  changePercent: number,
): {
  strategy: string;
  fullBackupFrequency: string;
  incrementalFrequency: string;
} {
  if (sizeBytes > 100 * 1024 * 1024 * 1024) {
    return {
      strategy: "Large database - use incremental/WAL-based backups",
      fullBackupFrequency: "Weekly",
      incrementalFrequency: "Continuous WAL archiving",
    };
  }
  if (changePercent > 50) {
    return {
      strategy: "High change rate - frequent backups recommended",
      fullBackupFrequency: "Daily",
      incrementalFrequency: "Every 6 hours",
    };
  }
  if (changePercent > 10) {
    return {
      strategy: "Moderate activity - standard backup schedule",
      fullBackupFrequency: "Daily",
      incrementalFrequency: "Every 12 hours",
    };
  }
  return {
    strategy: "Low activity - conservative backup schedule",
    fullBackupFrequency: "Daily",
    incrementalFrequency: "Not required",
  };
}

async function handleBackupScheduleOptimize(
  adapter: PostgresAdapter,
): Promise<Record<string, unknown>> {
  const [dbSize, changeRate, connActivity] = await Promise.all([
    adapter.executeQuery(`
      SELECT
          pg_database_size(current_database()) as size_bytes,
          pg_size_pretty(pg_database_size(current_database())) as size
    `),
    adapter.executeQuery(`
      SELECT
          sum(n_tup_ins + n_tup_upd + n_tup_del) as total_changes,
          sum(n_live_tup) as total_rows
      FROM pg_stat_user_tables
    `),
    adapter.executeQuery(`
      SELECT
          extract(hour from backend_start) as hour,
          count(*) as connection_count
      FROM pg_stat_activity
      WHERE backend_type = 'client backend' AND datname = current_database()
      GROUP BY extract(hour from backend_start)
      ORDER BY hour
    `),
  ]);

  const sizeBytes = Number(dbSize.rows?.[0]?.["size_bytes"] ?? 0);
  const totalChanges = Number(changeRate.rows?.[0]?.["total_changes"] ?? 0);
  const totalRows = Number(changeRate.rows?.[0]?.["total_rows"] ?? 1);
  const changePercent = (totalChanges / Math.max(totalRows, 1)) * 100;
  const { strategy, fullBackupFrequency, incrementalFrequency } =
    selectScheduleRecommendation(sizeBytes, changePercent);

  return {
    success: true,
    analysis: {
      databaseSize: dbSize.rows?.[0]?.["size"],
      totalChanges,
      changeVelocity: Number(changePercent.toFixed(2)),
      changeVelocityRatio: changePercent.toFixed(2) + "%",
      activityByHour: connActivity.rows?.map((row) => ({
        hour: Number(row["hour"]),
        connection_count: Number(row["connection_count"]),
      })),
      activityNote:
        "Activity data reflects current session connections only, not historical patterns",
    },
    recommendation: {
      strategy,
      fullBackupFrequency,
      incrementalFrequency,
      bestTimeForBackup: "Off-peak hours (typically 2-4 AM local time)",
      retentionPolicy: "Keep 7 daily, 4 weekly, 12 monthly",
    },
    commands: {
      cronSchedule: `0 2 * * * pg_dump -Fc -f /backups/daily_$(date +\\%Y\\%m\\%d).dump $POSTGRES_CONNECTION_STRING`,
      walArchive:
        "archive_command = 'test ! -f /wal_archive/%f && cp %p /wal_archive/%f'",
    },
  };
}

/**
 * Analyze database activity and recommend an optimal backup schedule
 */
export function createBackupScheduleOptimizeTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_backup_schedule_optimize",
    description:
      "Analyze database activity patterns and recommend optimal backup schedule.",
    group: "backup",
    inputSchema: BackupScheduleOptimizeSchema,
    outputSchema: BackupScheduleOptimizeOutputSchema,
    annotations: readOnly("Backup Schedule Optimize"),
    icons: getToolIcons("backup", readOnly("Backup Schedule Optimize")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        BackupScheduleOptimizeStrictSchema.parse(params ?? {});
        return await handleBackupScheduleOptimize(adapter);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_backup_schedule_optimize",
        });
      }
    },
  };
}
