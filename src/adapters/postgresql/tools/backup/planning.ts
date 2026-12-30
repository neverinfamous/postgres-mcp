/**
 * PostgreSQL Backup Tools - Planning
 *
 * Backup planning tools: backup_plan, restore_command, physical_backup, restore_validate, backup_schedule_optimize.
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
import { validateIdentifier } from "../../../../utils/identifiers.js";
import { sanitizeShellDoubleQuotedArg } from "../../../../utils/pg-sql-fragments.js";
import {
  CreateBackupPlanOutputSchema,
  RestoreCommandOutputSchema,
  PhysicalBackupOutputSchema,
  CreateBackupPlanSchemaBase,
  CreateBackupPlanSchema,
  PhysicalBackupSchemaBase,
  PhysicalBackupSchema,
  RestoreCommandSchema,
} from "../../schemas/index.js";

export {
  createRestoreValidateTool,
  createBackupScheduleOptimizeTool,
} from "./planning-optimize.js";

function getCronSchedule(frequency: string): string {
  switch (frequency) {
    case "hourly":
      return "0 * * * *";
    case "weekly":
      return "0 2 * * 0";
    default:
      return "0 2 * * *";
  }
}

async function handleBackupPlan(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const parsed = CreateBackupPlanSchema.parse(params);
  if (
    parsed.frequency &&
    !["hourly", "daily", "weekly"].includes(parsed.frequency)
  ) {
    throw new ValidationError(
      "Validation error: frequency must be 'hourly', 'daily', or 'weekly'",
    );
  }
  const freq = parsed.frequency ?? "daily";

  if (parsed.retention !== undefined && parsed.retention < 1) {
    throw new ValidationError(
      "retention must be at least 1 (cannot retain zero or negative backups)",
    );
  }
  const retention = parsed.retention ?? 7;
  const cronSchedule = getCronSchedule(freq);

  const sizeResult = await adapter.executeQuery(
    `SELECT pg_database_size(current_database()) as bytes`,
  );
  const sizeBytes = Number(sizeResult.rows?.[0]?.["bytes"] ?? 0);
  const sizeGbNum = sizeBytes / (1024 * 1024 * 1024);
  const sizeGB = sizeGbNum.toFixed(2);

  return {
    success: true,
    strategy: {
      fullBackup: {
        command:
          freq === "hourly"
            ? "pg_dump --format=custom --verbose --file=backup_$(date +%Y%m%d_%H%M).dump $POSTGRES_CONNECTION_STRING"
            : "pg_dump --format=custom --verbose --file=backup_$(date +%Y%m%d).dump $POSTGRES_CONNECTION_STRING",
        frequency: freq,
        cronSchedule,
        retention: `${String(retention)} backups`,
      },
      walArchiving: {
        note: "Enable archive_mode and archive_command for point-in-time recovery",
        configChanges: [
          "archive_mode = on",
          "archive_command = 'cp %p /path/to/wal_archive/%f'",
        ],
      },
    },
    estimates: {
      databaseSize: `${sizeGB} GB`,
      backupSizeEach: `~${(sizeGbNum * 0.3).toFixed(2)} GB (compressed)`,
      ...(freq === "weekly"
        ? { backupsPerWeek: 1 }
        : { backupsPerDay: freq === "hourly" ? 24 : 1 }),
      totalStorageNeeded: `~${(sizeGbNum * 0.3 * retention).toFixed(2)} GB (${String(retention)} backups retained)`,
    },
  };
}

export function createBackupPlanTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_create_backup_plan",
    description:
      "Generate a backup strategy recommendation with cron schedule.",
    group: "backup",
    inputSchema: CreateBackupPlanSchemaBase,
    outputSchema: CreateBackupPlanOutputSchema,
    annotations: readOnly("Create Backup Plan"),
    icons: getToolIcons("backup", readOnly("Create Backup Plan")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleBackupPlan(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_create_backup_plan",
        });
      }
    },
  };
}

function handleRestoreCommand(params: unknown): Record<string, unknown> {
  const parsed = RestoreCommandSchema.parse(params);
  const backupFile = parsed.backupFile ?? parsed.filename;
  if (backupFile === undefined || backupFile.trim() === "") {
    throw new ValidationError(
      "Validation error: backupFile (or filename) parameter is required",
    );
  }
  if (parsed.dataOnly === true && parsed.schemaOnly === true) {
    throw new ValidationError(
      "Validation error: dataOnly and schemaOnly cannot both be true - pg_restore only supports one at a time",
    );
  }

  let command = "pg_restore --verbose";
  const warnings: string[] = [];

  if (parsed.database !== undefined) {
    validateIdentifier(parsed.database);
    command += ` --dbname=${sanitizeShellDoubleQuotedArg(parsed.database, "database")}`;
  } else {
    warnings.push(
      "No database specified - add --dbname=DBNAME to run this command",
    );
  }
  if (parsed.schema !== undefined) {
    validateIdentifier(parsed.schema);
    command += ` --schema=${sanitizeShellDoubleQuotedArg(parsed.schema, "schema")}`;
  }
  if (parsed.table !== undefined) {
    if (parsed.table.includes(".")) {
      const parts = parsed.table.split(".");
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        throw new ValidationError("Validation error: invalid schema.table format");
      }
      validateIdentifier(parts[0]);
      validateIdentifier(parts[1]);
      if (parsed.schema !== undefined && parsed.schema !== parts[0]) {
        throw new ValidationError(
          `Validation error: conflicting schema "${parsed.schema}" and qualified table "${parsed.table}"`,
        );
      }
    } else {
      validateIdentifier(parsed.table);
    }
    command += ` --table=${sanitizeShellDoubleQuotedArg(parsed.table, "table")}`;
  }
  if (parsed.dataOnly === true) command += " --data-only";
  if (parsed.schemaOnly === true) command += " --schema-only";
  command += ` ${sanitizeShellDoubleQuotedArg(backupFile, "backupFile", { rejectLeadingDash: true })}`;

  return {
    success: true,
    command,
    ...(warnings.length > 0 && { warnings }),
    notes: [
      "Add --clean to drop database objects before recreating",
      "Add --if-exists to avoid errors on drop",
      "Add --no-owner to skip ownership commands",
      "Use -j N for parallel restore (N workers)",
      "For remote restores, add -h HOST -p PORT -U USER to the command",
    ],
  };
}

export function createRestoreCommandTool(
  _adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_restore_command",
    description: "Generate pg_restore command for restoring backups.",
    group: "backup",
    inputSchema: RestoreCommandSchema,
    outputSchema: RestoreCommandOutputSchema,
    annotations: readOnly("Restore Command"),
    icons: getToolIcons("backup", readOnly("Restore Command")),
    handler: (params: unknown, _context: RequestContext) => {
      try {
        return Promise.resolve(handleRestoreCommand(params));
      } catch (error: unknown) {
        return Promise.resolve(
          formatHandlerErrorResponse(error, { tool: "pg_restore_command" }),
        );
      }
    },
  };
}

function handlePhysicalBackup(params: unknown): Record<string, unknown> {
  const parsed = PhysicalBackupSchema.parse(params);

  if (parsed.format && !["plain", "tar"].includes(parsed.format)) {
    throw new ValidationError("Validation error: format must be 'plain' or 'tar'");
  }
  if (parsed.checkpoint && !["fast", "spread"].includes(parsed.checkpoint)) {
    throw new ValidationError(
      "Validation error: checkpoint must be 'fast' or 'spread'",
    );
  }
  if (parsed.targetDir === undefined || parsed.targetDir.trim() === "") {
    throw new ValidationError("Validation error: targetDir parameter is required");
  }
  if (
    parsed.compress !== undefined &&
    (parsed.compress < 0 || parsed.compress > 9)
  ) {
    throw new ValidationError("Validation error: compress must be between 0 and 9");
  }

  let command = "pg_basebackup";
  command += ` -D ${sanitizeShellDoubleQuotedArg(parsed.targetDir, "targetDir", { rejectLeadingDash: true })}`;
  command += parsed.format === "plain" ? " -Fp" : " -Ft";
  command += " -Xs -P";

  if (parsed.checkpoint === "fast") {
    command += " -c fast";
  } else if (parsed.checkpoint === "spread") {
    command += " -c spread";
  }
  if (parsed.compress !== undefined && parsed.compress > 0) {
    command += ` -Z ${String(parsed.compress)}`;
  }
  command +=
    " -h ${PGHOST:-localhost} -p ${PGPORT:-5432} -U ${PGUSER:-postgres}";

  return {
    success: true,
    command,
    notes: [
      "Set PGHOST, PGPORT, PGUSER environment variables or replace the placeholders directly",
      "Requires replication connection permission",
      "Modify -h/-U flags above to change connection target",
      "Add --slot=NAME to use a replication slot",
      "Physical backups capture the entire cluster",
      parsed.format === "plain"
        ? "Plain format (-Fp): Creates directory structure with individual data files"
        : "Tar format (-Ft): Creates single compressed archive file",
    ],
    requirements: [
      "wal_level = replica (or higher)",
      "max_wal_senders > 0",
      "pg_hba.conf must allow replication connections",
    ],
  };
}

/**
 * Generate pg_basebackup command for physical backup
 */
export function createPhysicalBackupTool(
  _adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_backup_physical",
    description: "Generate pg_basebackup command for physical (binary) backup.",
    group: "backup",
    inputSchema: PhysicalBackupSchemaBase,
    outputSchema: PhysicalBackupOutputSchema,
    annotations: readOnly("Physical Backup"),
    icons: getToolIcons("backup", readOnly("Physical Backup")),
    handler: (params: unknown, _context: RequestContext) => {
      try {
        return Promise.resolve(handlePhysicalBackup(params));
      } catch (error: unknown) {
        return Promise.resolve(
          formatHandlerErrorResponse(error, { tool: "pg_backup_physical" }),
        );
      }
    },
  };
}
