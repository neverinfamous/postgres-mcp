/**
 * PostgreSQL pg_cron Extension Tools - Management
 *
 * Job management and monitoring: alter, list, run details, cleanup.
 * 4 tools total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { write, destructive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { redactPgSqlLiterals } from "../../../../utils/pg-sql-redactor.js";
import { assertNoCopyProgram } from "../../../../utils/pg-sql-classifier.js";
import {
  isRecord,
  asOptionalString,
  asOptionalBoolean,
  asNullableNumber,
} from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  CronAlterJobSchemaBase,
  CronAlterJobSchema,
  CronCleanupHistorySchema,
  CronCleanupHistorySchemaBase,
  CronAlterJobOutputSchema,
  CronCleanupHistoryOutputSchema,
} from "../../schemas/index.js";

export {
  createCronListJobsTool,
  createCronJobRunDetailsTool,
} from "./management-queries.js";

async function handleCronAlterJob(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  let parsedJobId: number | undefined;
  let parsedJobName: string | undefined;
  try {
    const raw: unknown = CronAlterJobSchema.parse(params);
    const parsed = isRecord(raw) ? raw : {};
    const schedule = asOptionalString(parsed["schedule"]);
    const command = asOptionalString(parsed["command"]);
    if (command !== undefined) {
      assertNoCopyProgram(command);
    }
    const database = asOptionalString(parsed["database"]);
    const username = asOptionalString(parsed["username"]);
    const active = asOptionalBoolean(parsed["active"]);

    parsedJobId = asNullableNumber(parsed["jobId"]) ?? undefined;
    parsedJobName = asOptionalString(parsed["jobName"]);

    if (parsedJobId === undefined && parsedJobName !== undefined) {
      const lookupSql = "SELECT jobid FROM cron.job WHERE jobname = $1 LIMIT 1";
      const lookupResult = await adapter.executeQuery(lookupSql, [
        parsedJobName,
      ]);
      if (lookupResult.rows && lookupResult.rows.length > 0) {
        parsedJobId = Number(lookupResult.rows[0]?.["jobid"]);
      } else {
        return {
          success: false,
          error: `Job '${parsedJobName}' not found. Use pg_cron_list_jobs to see available jobs.`,
          code: "JOB_NOT_FOUND",
          category: "resource",
          suggestion:
            "Job not found. Use pg_cron_list_jobs to see available jobs.",
          recoverable: false,
        };
      }
    }

    const sql = `SELECT cron.alter_job($1, $2, $3, $4, $5, $6)`;
    const queryParams = [
      parsedJobId,
      schedule ?? null,
      command ?? null,
      database ?? null,
      username ?? null,
      active ?? null,
    ];

    await adapter.executeQuery(sql, queryParams);

    return {
      success: true,
      jobId: parsedJobId,
      changes: {
        schedule: schedule ?? undefined,
        command: command !== undefined ? redactPgSqlLiterals(command) : undefined,
        database: database ?? undefined,
        username: username ?? undefined,
        active: active ?? undefined,
      },
      message: `Job ${String(parsedJobId)} ${parsedJobName ? `("${parsedJobName}") ` : ""}updated successfully`,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_cron_alter_job",
      ...(parsedJobId !== undefined && {
        target: String(parsedJobId),
      }),
    });
  }
}

/**
 * Modify an existing job
 */
export function createCronAlterJobTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_cron_alter_job",
    description: `Modify an existing cron job. Can change schedule, command, database, username,
or active status. Only specify the parameters you want to change.`,
    group: "cron",
    inputSchema: CronAlterJobSchemaBase,
    outputSchema: CronAlterJobOutputSchema,
    annotations: write("Alter Cron Job"),
    icons: getToolIcons("cron", write("Alter Cron Job")),
    handler: (params: unknown, _context: RequestContext) =>
      handleCronAlterJob(adapter, params),
  };
}

/**
 * Clean up old job run history
 */
export function createCronCleanupHistoryTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_cron_cleanup_history",
    description: `Delete old job run history records. Helps prevent the cron.job_run_details table
from growing too large. By default, removes records older than 7 days.`,
    group: "cron",
    inputSchema: CronCleanupHistorySchemaBase,
    outputSchema: CronCleanupHistoryOutputSchema,
    annotations: destructive("Cleanup Cron History"),
    icons: getToolIcons("cron", destructive("Cleanup Cron History")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const raw: unknown = CronCleanupHistorySchema.parse(params);
        const parsed = isRecord(raw) ? raw : {};
        const olderThanDays =
          asNullableNumber(parsed["olderThanDays"]) ?? undefined;
        const jobId = asNullableNumber(parsed["jobId"]) ?? undefined;

        const days = olderThanDays ?? 7;

        if (days < 0) {
          return {
            success: false,
            error: `olderThanDays must be non-negative, got ${String(days)}`,
            code: "VALIDATION_ERROR",
            category: "validation",
            recoverable: false,
          };
        }

        const conditions: string[] = [
          `end_time < now() - ($1 || ' days')::interval`,
        ];
        const queryParams: unknown[] = [String(days)];

        if (jobId !== undefined) {
          conditions.push("jobid = $2");
          queryParams.push(jobId);
        }

        const sql = `
                DELETE FROM cron.job_run_details
                WHERE ${conditions.join(" AND ")}
            `;

        const result = await adapter.executeQuery(sql, queryParams);

        return {
          success: true,
          deletedCount: result.rowsAffected ?? 0,
          olderThanDays: days,
          jobId: jobId ?? null,
          message: `Deleted ${String(result.rowsAffected ?? 0)} old job run records`,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_cron_cleanup_history",
        });
      }
    },
  };
}
