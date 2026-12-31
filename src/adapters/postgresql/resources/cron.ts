/**
 * pg_cron Status Resource
 *
 * Provides pg_cron job status, schedules, and execution history.
 */

import type { PostgresAdapter } from "../postgres-adapter.js";
import type { ResourceDefinition } from "../../../types/index.js";
import { LOW_PRIORITY } from "../../../utils/resource-annotations.js";
import { stringifyWithTokenEstimate } from "../../../utils/tokens.js";
import { toStr } from "../../../utils/query-helpers.js";
import {
  asBoolean,
  asNullableNumber,
  asNumber,
  asRecordArray,
} from "../../../utils/type-guards.js";
import {
  MAX_ERROR_SCAN_CHARS,
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
} from "../metadata-fencing.js";

interface CronJob {
  jobid: number;
  jobname: string | null;
  schedule: string;
  command: string;
  nodename: string;
  nodeport: number;
  database: string;
  username: string;
  active: boolean;
  lastRunTime?: string;
  lastRunStatus?: string;
}

interface CronResourceData {
  extensionInstalled: boolean;
  extensionVersion: string | null;
  jobs: CronJob[];
  truncated: boolean;
  jobCount: number;
  activeJobCount: number;
  recentRuns: {
    total: number;
    successful: number;
    failed: number;
  };
  failedJobs: {
    jobid: number;
    command: string;
    lastFailure: string;
    failureCount: number;
  }[];
  failedJobsTruncated: boolean;
  untrustedCommandDigest?: string;
  error?: string;
  recommendations: string[];
}

function createEmptyCronData(): CronResourceData {
  return {
    extensionInstalled: false,
    extensionVersion: null,
    jobs: [],
    truncated: false,
    jobCount: 0,
    activeJobCount: 0,
    recentRuns: { total: 0, successful: 0, failed: 0 },
    failedJobs: [],
    failedJobsTruncated: false,
    recommendations: [],
  };
}

const MAX_CRON_JOBS = 100;

async function fetchCronJobs(
  adapter: PostgresAdapter,
  rawUntrusted: string[],
  nonce: string,
): Promise<{
  jobs: CronJob[];
  truncated: boolean;
  totalJobs: number | null;
  activeJobs: number | null;
}> {
  const jobsResult = await adapter.executeQuery(
    `SELECT jobid, LEFT(jobname, 256) as jobname, LEFT(schedule, 128) as schedule, LEFT(command, 8193) as command, LEFT(nodename, 256) as nodename, nodeport, database, username, active,
            COUNT(*) OVER ()::int as total_jobs,
            COUNT(*) FILTER (WHERE active) OVER ()::int as active_jobs
     FROM cron.job ORDER BY jobid LIMIT ${String(MAX_CRON_JOBS + 1)}`,
  );
  if (!jobsResult.rows || jobsResult.rows.length === 0) {
    return { jobs: [], truncated: false, totalJobs: 0, activeJobs: 0 };
  }
  const firstRow = jobsResult.rows[0];
  const totalJobs = asNullableNumber(firstRow?.["total_jobs"]);
  const activeJobs = asNullableNumber(firstRow?.["active_jobs"]);
  const truncated = jobsResult.rows.length > MAX_CRON_JOBS;
  const sliced = truncated
    ? jobsResult.rows.slice(0, MAX_CRON_JOBS)
    : jobsResult.rows;
  const jobs = sliced.map((row) => {
    const rawJobname = row["jobname"];
    const cleanJobname =
      typeof rawJobname === "string"
        ? sanitizeLogText(rawJobname.slice(0, 8192))
        : null;
    const cleanSchedule = sanitizeLogText(toStr(row["schedule"]).slice(0, 8192));
    const cleanCommand = sanitizeLogText(
      redactPgSqlLiterals(toStr(row["command"]).slice(0, 8192)),
    );
    const cleanNodename = sanitizeLogText(toStr(row["nodename"]).slice(0, 8192));
    if (cleanCommand !== "") rawUntrusted.push(cleanCommand);
    return {
      jobid: asNumber(row["jobid"]),
      jobname:
        cleanJobname !== null && cleanJobname !== ""
          ? fenceUntrustedContent(cleanJobname, 256, nonce)
          : cleanJobname,
      schedule:
        cleanSchedule === ""
          ? ""
          : fenceUntrustedContent(cleanSchedule, 128, nonce),
      command:
        cleanCommand === ""
          ? ""
          : fenceUntrustedContent(cleanCommand, 4096, nonce),
      nodename:
        cleanNodename === ""
          ? ""
          : fenceUntrustedContent(cleanNodename, 256, nonce),
      nodeport: asNumber(row["nodeport"]),
      database: fenceMetadataIdentifier(toStr(row["database"]), nonce),
      username: fenceMetadataIdentifier(toStr(row["username"]), nonce),
      active: asBoolean(row["active"]),
    };
  });
  return { jobs, truncated, totalJobs, activeJobs };
}

// [INVARIANT]: Keep single-pass DISTINCT ON + JOIN top_jobs (not CROSS JOIN LATERAL) because pg_cron's cron.job_run_details only has PRIMARY KEY (runid) and no (jobid, start_time DESC NULLS LAST, runid DESC) index.
const CRON_RUN_DETAILS_SQL = `WITH counts AS (
       SELECT
         COUNT(*) FILTER (WHERE start_time > NOW() - INTERVAL '7 days')::int as total_recent,
         COUNT(*) FILTER (WHERE start_time > NOW() - INTERVAL '7 days' AND status = 'succeeded')::int as successful_recent,
         COUNT(*) FILTER (WHERE start_time > NOW() - INTERVAL '7 days' AND status = 'failed')::int as failed_recent,
         COUNT(*) FILTER (WHERE start_time < NOW() - INTERVAL '30 days')::int as old_count
       FROM cron.job_run_details
     ),
     top_jobs AS (
       SELECT jobid FROM cron.job ORDER BY jobid LIMIT ${String(MAX_CRON_JOBS)}
     ),
     last_runs AS (
       SELECT DISTINCT ON (r.jobid)
         r.jobid, LEFT(r.status, 128) as last_status, r.start_time as last_run_time
       FROM cron.job_run_details r
       JOIN top_jobs tj ON tj.jobid = r.jobid
       ORDER BY r.jobid, r.start_time DESC NULLS LAST, r.runid DESC
     ),
     failed_top AS (
       SELECT jobid, return_message, failure_count,
              ROW_NUMBER() OVER (ORDER BY failure_count DESC, jobid, return_message) as rn
       FROM (
         SELECT r.jobid,
                MIN(LEFT(r.return_message, 8193)) as return_message,
                COUNT(*)::int as failure_count
         FROM cron.job_run_details r
         WHERE r.status = 'failed'
           AND r.start_time > NOW() - INTERVAL '7 days'
           AND EXISTS (SELECT 1 FROM cron.job j WHERE j.jobid = r.jobid)
         GROUP BY r.jobid, md5(COALESCE(r.return_message, ''))
         ORDER BY failure_count DESC, r.jobid, MIN(LEFT(r.return_message, 8193))
         LIMIT 6
       ) sub
     ),
     failed AS (
       SELECT f.jobid, LEFT(j.command, 8193) as command, f.return_message, f.failure_count, f.rn
       FROM failed_top f
       JOIN cron.job j ON j.jobid = f.jobid
     )
     SELECT
       c.total_recent, c.successful_recent, c.failed_recent, c.old_count,
       COALESCE((SELECT json_agg(lr) FROM last_runs lr), '[]'::json) as last_runs,
       COALESCE((SELECT json_agg(json_build_object('jobid', f.jobid, 'command', f.command, 'return_message', f.return_message, 'failure_count', f.failure_count) ORDER BY f.rn) FROM failed f), '[]'::json) as failed_jobs
     FROM counts c`;

async function fetchCronRunDetailsSnapshot(
  adapter: PostgresAdapter,
  rawUntrusted: string[],
  nonce: string,
): Promise<{
  recentRuns: { total: number; successful: number; failed: number };
  oldCount: number;
  lastRunMap: Map<number, { status: string; time: string }>;
  failedJobs: CronResourceData["failedJobs"];
  failedJobsTruncated: boolean;
}> {
  const res = await adapter.executeQuery(CRON_RUN_DETAILS_SQL);
  const row = res.rows?.[0];
  const lastRunMap = new Map<number, { status: string; time: string }>();
  for (const r of asRecordArray(row?.["last_runs"])) {
    lastRunMap.set(asNumber(r["jobid"]), {
      status: toStr(r["last_status"]),
      time: toStr(r["last_run_time"]),
    });
  }
  const rawFailedJobs = asRecordArray(row?.["failed_jobs"]);
  const failedJobsTruncated = rawFailedJobs.length > 5;
  const failedJobs = rawFailedJobs.slice(0, 5).map((r) => {
    const cleanCommand = sanitizeLogText(
      redactPgSqlLiterals(toStr(r["command"]).slice(0, 8192)),
    ).substring(0, 100);
    const cleanFailure = sanitizeLogText(
      redactPgSqlLiterals(toStr(r["return_message"]).slice(0, 8192)),
    );
    if (cleanCommand !== "") rawUntrusted.push(cleanCommand);
    if (cleanFailure !== "") rawUntrusted.push(cleanFailure);
    return {
      jobid: asNumber(r["jobid"]),
      command:
        cleanCommand === ""
          ? ""
          : fenceUntrustedContent(cleanCommand, 4096, nonce),
      lastFailure:
        cleanFailure === ""
          ? ""
          : fenceUntrustedContent(cleanFailure, 4096, nonce),
      failureCount: asNumber(r["failure_count"]),
    };
  });
  return {
    recentRuns: {
      total: asNumber(row?.["total_recent"]),
      successful: asNumber(row?.["successful_recent"]),
      failed: asNumber(row?.["failed_recent"]),
    },
    oldCount: asNumber(row?.["old_count"]),
    lastRunMap,
    failedJobs,
    failedJobsTruncated,
  };
}

async function populateCronData(
  adapter: PostgresAdapter,
  result: CronResourceData,
  nonce: string,
): Promise<void> {
  const jobUntrusted: string[] = [];
  const failedUntrusted: string[] = [];
  const [jobSnapshot, runDetails] = await Promise.all([
    fetchCronJobs(adapter, jobUntrusted, nonce),
    fetchCronRunDetailsSnapshot(adapter, failedUntrusted, nonce),
  ]);
  result.jobs = jobSnapshot.jobs;
  result.truncated = jobSnapshot.truncated;
  result.jobCount = jobSnapshot.totalJobs ?? result.jobs.length;
  result.activeJobCount =
    jobSnapshot.activeJobs ?? result.jobs.filter((j) => j.active).length;
  result.recentRuns = runDetails.recentRuns;
  for (const job of result.jobs) {
    const lastRun = runDetails.lastRunMap.get(job.jobid);
    if (lastRun) {
      job.lastRunTime = lastRun.time;
      // [BOUNDARY]: Sanitize and nonce-fence status alongside other cron.* text columns.
      const cleanStatus = sanitizeLogText(lastRun.status.slice(0, 8192));
      job.lastRunStatus =
        cleanStatus === ""
          ? ""
          : fenceUntrustedContent(cleanStatus, 128, nonce);
    }
  }
  result.failedJobs = runDetails.failedJobs;
  result.failedJobsTruncated = runDetails.failedJobsTruncated;

  const untrustedCommands = [...jobUntrusted, ...failedUntrusted];
  if (untrustedCommands.length > 0) {
    result.untrustedCommandDigest = fenceUntrustedContent(
      untrustedCommands.join("\n"),
      4096,
      nonce,
    );
  }

  if (result.jobCount === 0) {
    result.recommendations.push(
      "No cron jobs scheduled. Use pg_cron_schedule to create jobs.",
    );
  }
  if (result.failedJobs.length > 0) {
    const distinctFailedJobs = new Set(result.failedJobs.map((j) => j.jobid)).size;
    result.recommendations.push(
      `${String(distinctFailedJobs)}${runDetails.failedJobsTruncated ? "+" : ""} job(s) (${String(result.recentRuns.failed)} run(s)) have failed recently. Review job_run_details for errors.`,
    );
  } else if (result.recentRuns.failed > 0) {
    result.recommendations.push(
      `${String(result.recentRuns.failed)} recent run(s) failed for unscheduled/deleted cron job(s). Review job_run_details for errors.`,
    );
  }
  const inactiveJobCount = Math.max(0, result.jobCount - result.activeJobCount);
  if (inactiveJobCount > 0) {
    result.recommendations.push(
      `${String(inactiveJobCount)} jobs are inactive. Consider removing them with pg_cron_unschedule.`,
    );
  }
  const oldCount = runDetails.oldCount;
  if (oldCount > 1000) {
    result.recommendations.push(
      `${String(oldCount)} old history records. Use pg_cron_cleanup_history to reduce bloat.`,
    );
  }
}

export function createCronResource(
  adapter: PostgresAdapter,
): ResourceDefinition {
  return {
    uri: "postgres://cron",
    name: "pg_cron Status",
    description:
      "pg_cron job scheduling status, active jobs, and execution history",
    mimeType: "application/json",
    annotations: LOW_PRIORITY,
    ttlMs: 0,
    cacheScope: "private",
    handler: async (): Promise<string> => {
      const result = createEmptyCronData();
      const extCheck = await adapter.executeQuery(
        `SELECT extversion FROM pg_extension WHERE extname = 'pg_cron'`,
      );

      if (!extCheck.rows || extCheck.rows.length === 0) {
        result.recommendations.push(
          "pg_cron is not installed. Installation steps:",
          "1. Add to postgresql.conf: shared_preload_libraries = 'pg_cron'",
          "2. Add to postgresql.conf: cron.database_name = 'your_database'",
          "3. Restart PostgreSQL (required for shared_preload_libraries)",
          "4. Run: CREATE EXTENSION pg_cron;",
          "Note: pg_cron requires superuser privileges and a PostgreSQL restart to enable.",
        );
        return stringifyWithTokenEstimate(result);
      }

      const nonce = createResponseFenceNonce();
      result.extensionInstalled = true;
      const extVersion = extCheck.rows[0]?.["extversion"];
      result.extensionVersion =
        typeof extVersion === "string"
          ? fenceMetadataComment(extVersion, nonce)
          : null;

      try {
        await populateCronData(adapter, result, nonce);
      } catch (err: unknown) {
        const rawMessage = (
          err instanceof Error ? err.message : String(err)
        ).slice(0, MAX_ERROR_SCAN_CHARS);
        result.error = fenceUntrustedContent(
          sanitizeLogText(redactPgSqlLiterals(rawMessage)),
          4096,
          nonce,
        );
        result.recommendations.push(
          "Error querying pg_cron data. Check permissions on cron schema tables.",
        );
      }

      return stringifyWithTokenEstimate(result);
    },
  };
}
