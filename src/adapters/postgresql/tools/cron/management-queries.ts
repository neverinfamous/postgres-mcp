/**
 * PostgreSQL pg_cron Extension Tools - Management Queries
 *
 * Read-only job listing and run-details monitoring tools.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
} from "../../metadata-fencing.js";
import {
  isRecord,
  asOptionalBoolean,
  asOptionalString,
  asNumber,
  asNullableIsoString,
  asNullableNumber,
  asNullableString,
  asString,
} from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  CronJobRunDetailsSchemaBase,
  CronJobRunDetailsSchema,
  CronListJobsSchemaBase,
  CronListJobsSchema,
  CronListJobsOutputSchema,
  CronJobRunDetailsOutputSchema,
} from "../../schemas/index.js";

const VALID_RUN_STATUSES = ["running", "succeeded", "failed"];

function parseCronLimit(
  rawLimit: unknown,
  defaultLimit: number,
):
  | { ok: true; limitVal: number }
  | { ok: false; error: Record<string, unknown> } {
  const coercedLimit =
    rawLimit !== undefined && rawLimit !== null ? Number(rawLimit) : undefined;

  if (
    coercedLimit !== undefined &&
    (!Number.isSafeInteger(coercedLimit) ||
      coercedLimit < 1 ||
      coercedLimit > 10_000)
  ) {
    return {
      ok: false,
      error: {
        count: 0,
        success: false,
        error: `Invalid limit value: ${String(rawLimit)}. Must be an integer between 1 and 10000.`,
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
      },
    };
  }

  return { ok: true, limitVal: coercedLimit ?? defaultLimit };
}

function truncateText(value: string, maxLen = 200): string {
  return value.length > maxLen ? value.substring(0, maxLen - 3) + "..." : value;
}

async function handleCronListJobs(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const raw: unknown = CronListJobsSchema.parse(params ?? {});
    const parsed = isRecord(raw) ? raw : {};
    const compact = asOptionalBoolean(parsed["compact"]) ?? true;
    const active = asOptionalBoolean(parsed["active"]);
    const limitParsed = parseCronLimit(parsed["limit"], 50);
    if (!limitParsed.ok) return limitParsed.error;
    const { limitVal } = limitParsed;

    const countSelect = ", COUNT(*) OVER () as _total_count";
    let sql = `SELECT jobid, jobname, schedule, command, nodename, nodeport, database, username, active${countSelect} FROM cron.job`;
    const queryParams: unknown[] = [];
    if (active !== undefined) {
      sql += " WHERE active = $1";
      queryParams.push(active);
    }
    sql += ` ORDER BY jobid LIMIT ${String(limitVal)}`;

    const result = await adapter.executeQuery(sql, queryParams);
    const rawRows = result.rows ?? [];
    const totalCount =
      rawRows.length > 0 && rawRows[0]?.["_total_count"] !== undefined
        ? Number(rawRows[0]["_total_count"])
        : undefined;
    const nonce = createResponseFenceNonce();
    const jobs: Record<string, unknown>[] = rawRows.map(({ _total_count, ...row }) => {
      const cmdRaw = asOptionalString(row["command"]);
      const cmdTrunc =
        compact && cmdRaw !== undefined ? truncateText(cmdRaw) : cmdRaw;
      const jobname = asOptionalString(row["jobname"]);
      const schedule = asOptionalString(row["schedule"]);
      const nodename = asOptionalString(row["nodename"]);
      const database = asOptionalString(row["database"]);
      const username = asOptionalString(row["username"]);
      return {
        ...row,
        ...(jobname !== undefined && { jobname: fenceMetadataIdentifier(jobname, nonce) }),
        ...(schedule !== undefined && { schedule: fenceMetadataComment(schedule, nonce) }),
        ...(nodename !== undefined && { nodename: fenceMetadataIdentifier(nodename, nonce) }),
        ...(database !== undefined && { database: fenceMetadataIdentifier(database, nonce) }),
        ...(username !== undefined && { username: fenceMetadataIdentifier(username, nonce) }),
        command: cmdTrunc !== undefined ? fenceMetadataSqlExpr(cmdTrunc, nonce) : cmdTrunc,
        jobid: row["jobid"] !== null && row["jobid"] !== undefined ? Number(row["jobid"]) : null,
      };
    });
    const unnamedCount = jobs.filter((j) => j["jobname"] === null).length;
    const truncated = totalCount !== undefined && jobs.length < totalCount;
    const resultPayload: Record<string, unknown> = { success: true, count: jobs.length, jobs };
    if (truncated) {
      resultPayload["truncated"] = true;
      resultPayload["totalCount"] = totalCount;
    }
    if (unnamedCount > 0) {
      resultPayload["hint"] = `${String(unnamedCount)} job(s) have no name. Use jobId to reference them with alterJob or unschedule.`;
    }
    return resultPayload;
  } catch (error: unknown) {
    return { count: 0, ...formatHandlerErrorResponse(error, { tool: "pg_cron_list_jobs" }) };
  }
}

interface RunSummaryStats {
  succeeded: number;
  failed: number;
  running: number;
}

function buildRunDetailsFilter(parsed: Record<string, unknown>): {
  conditions: string[];
  queryParams: unknown[];
} {
  const jobId = asNullableNumber(parsed["jobId"]) ?? undefined;
  const jobName = asOptionalString(parsed["jobName"]);
  const status = asOptionalString(parsed["status"]);

  const conditions: string[] = [];
  const queryParams: unknown[] = [];
  let paramIndex = 1;

  if (jobId !== undefined) {
    conditions.push(`jobid = $${String(paramIndex++)}`);
    queryParams.push(jobId);
  } else if (jobName !== undefined) {
    conditions.push(
      `jobid IN (SELECT jobid FROM cron.job WHERE jobname = $${String(paramIndex++)})`,
    );
    queryParams.push(jobName);
  }

  if (status !== undefined) {
    conditions.push(`status = $${String(paramIndex)}`);
    queryParams.push(status);
  }

  return { conditions, queryParams };
}

function normalizeRunRows(
  rows: Record<string, unknown>[],
  compact: boolean,
): Record<string, unknown>[] {
  const nonce = createResponseFenceNonce();
  return rows.map((r) => {
    const cmdRaw = asString(r["command"]);
    const retMsgRaw = asNullableString(r["return_message"]);
    const cmd = compact ? truncateText(cmdRaw) : cmdRaw;
    const retMsg =
      compact && retMsgRaw !== null ? truncateText(retMsgRaw) : retMsgRaw;

    const database = asOptionalString(r["database"]);
    const username = asOptionalString(r["username"]);
    const status = asOptionalString(r["status"]);

    return {
      ...r,
      ...(database !== undefined && { database: fenceMetadataIdentifier(database, nonce) }),
      ...(username !== undefined && { username: fenceMetadataIdentifier(username, nonce) }),
      ...(status !== undefined && { status: fenceMetadataComment(status, nonce) }),
      command: fenceMetadataSqlExpr(cmd, nonce),
      return_message:
        retMsg !== null ? fenceMetadataSqlExpr(retMsg, nonce) : null,
      runid:
        r["runid"] !== null && r["runid"] !== undefined
          ? Number(r["runid"])
          : null,
      jobid:
        r["jobid"] !== null && r["jobid"] !== undefined
          ? Number(r["jobid"])
          : null,
      start_time: asNullableIsoString(r["start_time"]),
      end_time: asNullableIsoString(r["end_time"]),
    };
  });
}

async function fetchRunSummaryCounts(
  adapter: PostgresAdapter,
  whereClause: string,
  queryParams: unknown[],
): Promise<{ totalCount: number; summaryStats: RunSummaryStats }> {
  const countSql = `SELECT status, COUNT(*)::int as total FROM cron.job_run_details ${whereClause} GROUP BY status`;
  const countResult = await adapter.executeQuery(countSql, queryParams);
  let totalCount = 0;
  const summaryStats: RunSummaryStats = { succeeded: 0, failed: 0, running: 0 };

  for (const row of countResult.rows ?? []) {
    const rowStatus = asString(row["status"]);
    const rowTotal = asNumber(row["total"]);
    totalCount += rowTotal;
    if (rowStatus === "succeeded") summaryStats.succeeded = rowTotal;
    if (rowStatus === "failed") summaryStats.failed = rowTotal;
    if (rowStatus === "running") summaryStats.running = rowTotal;
  }

  return { totalCount, summaryStats };
}

function summarizeRunRows(rows: Record<string, unknown>[]): RunSummaryStats {
  return {
    succeeded: rows.filter((r) => r["status"] === "succeeded").length,
    failed: rows.filter((r) => r["status"] === "failed").length,
    running: rows.filter((r) => r["status"] === "running").length,
  };
}

function validateRunDetailsLimitAndStatus(parsed: Record<string, unknown>):
  | { ok: true; limitVal: number | null }
  | { ok: false; error: Record<string, unknown> } {
  const status = asOptionalString(parsed["status"]);
  const limitParsed = parseCronLimit(parsed["limit"], 10);
  if (!limitParsed.ok) return limitParsed;

  if (status !== undefined && !VALID_RUN_STATUSES.includes(status)) {
    return {
      ok: false,
      error: {
        success: false,
        error: `Invalid status "${status}". Valid statuses: ${VALID_RUN_STATUSES.join(", ")}`,
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
      },
    };
  }
  return limitParsed;
}

async function handleCronJobRunDetails(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const raw: unknown = CronJobRunDetailsSchema.parse(params);
    const parsed = isRecord(raw) ? raw : {};
    const compact = asOptionalBoolean(parsed["compact"]) ?? true;

    const validation = validateRunDetailsLimitAndStatus(parsed);
    if (!validation.ok) return validation.error;
    const { limitVal } = validation;

    const { conditions, queryParams } = buildRunDetailsFilter(parsed);
    const whereClause =
      conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";

    const limitClause = limitVal !== null ? `LIMIT ${String(limitVal)}` : "";
    const sql = `SELECT runid, jobid, job_pid, database, username, command, status, return_message, start_time, end_time FROM cron.job_run_details ${whereClause} ORDER BY start_time DESC ${limitClause}`;
    const [counts, result] = await Promise.all([
      limitVal !== null
        ? fetchRunSummaryCounts(adapter, whereClause, queryParams)
        : Promise.resolve(null),
      adapter.executeQuery(sql, queryParams),
    ]);
    const totalCount = counts?.totalCount;
    const rows = normalizeRunRows(result.rows ?? [], compact);
    const summaryStats =
      counts !== null ? counts.summaryStats : summarizeRunRows(rows);

    const truncated =
      limitVal !== null && totalCount !== undefined && rows.length < totalCount;
    const resultPayload: Record<string, unknown> = {
      success: true,
      count: rows.length,
      runs: rows,
      summary: summaryStats,
    };
    if (truncated) {
      resultPayload["truncated"] = true;
      resultPayload["totalCount"] = totalCount;
    }
    return resultPayload;
  } catch (error: unknown) {
    return {
      count: 0,
      ...formatHandlerErrorResponse(error, {
        tool: "pg_cron_job_run_details",
      }),
    };
  }
}

/**
 * List all scheduled jobs
 */
export function createCronListJobsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_cron_list_jobs",
    description:
      "List all scheduled cron jobs. Shows job ID, name, schedule, command, and status. Jobs without names (jobname: null) must be referenced by jobId. Default limit: 50 rows.",
    group: "cron",
    inputSchema: CronListJobsSchemaBase,
    outputSchema: CronListJobsOutputSchema,
    annotations: readOnly("List Cron Jobs"),
    icons: getToolIcons("cron", readOnly("List Cron Jobs")),
    handler: (params: unknown, _context: RequestContext) =>
      handleCronListJobs(adapter, params),
  };
}

/**
 * View job execution history
 */
export function createCronJobRunDetailsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_cron_job_run_details",
    description: `View execution history for cron jobs. Shows start/end times, status, and return messages.
Useful for monitoring and debugging scheduled jobs. Default limit is 10 rows.`,
    group: "cron",
    inputSchema: CronJobRunDetailsSchemaBase,
    outputSchema: CronJobRunDetailsOutputSchema,
    annotations: readOnly("Cron Job Run Details"),
    icons: getToolIcons("cron", readOnly("Cron Job Run Details")),
    handler: (params: unknown, _context: RequestContext) =>
      handleCronJobRunDetails(adapter, params),
  };
}
