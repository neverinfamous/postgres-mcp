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
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../utils/log-sanitizer.js";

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
  untrustedCommandDigest?: string;
  error?: string;
  recommendations: string[];
}

function createEmptyCronData(): CronResourceData {
  return {
    extensionInstalled: false,
    extensionVersion: null,
    jobs: [],
    jobCount: 0,
    activeJobCount: 0,
    recentRuns: { total: 0, successful: 0, failed: 0 },
    failedJobs: [],
    recommendations: [],
  };
}

async function fetchCronJobs(
  adapter: PostgresAdapter,
  rawUntrusted: string[],
): Promise<CronJob[]> {
  const jobsResult = await adapter.executeQuery(
    `SELECT jobid, jobname, schedule, command, nodename, nodeport, database, username, active
     FROM cron.job ORDER BY jobid`,
  );
  if (!jobsResult.rows) return [];
  return jobsResult.rows.map((row) => {
    const rawJobname = row["jobname"];
    const cleanJobname =
      typeof rawJobname === "string" ? sanitizeLogText(rawJobname) : null;
    const cleanCommand = sanitizeLogText(
      redactPgSqlLiterals(toStr(row["command"])),
    );
    if (cleanCommand !== "") rawUntrusted.push(cleanCommand);
    return {
      jobid: Number(row["jobid"]),
      jobname:
        cleanJobname !== null && cleanJobname !== ""
          ? fenceUntrustedContent(cleanJobname)
          : cleanJobname,
      schedule: sanitizeLogText(toStr(row["schedule"])),
      command: cleanCommand === "" ? "" : fenceUntrustedContent(cleanCommand),
      nodename: toStr(row["nodename"]),
      nodeport: Number(row["nodeport"]),
      database: toStr(row["database"]),
      username: toStr(row["username"]),
      active: Boolean(row["active"]),
    };
  });
}

async function fetchRunStatsAndOldCount(
  adapter: PostgresAdapter,
): Promise<{
  recentRuns: { total: number; successful: number; failed: number };
  oldCount: number;
}> {
  const runsResult = await adapter.executeQuery(
    `SELECT
       COUNT(*) FILTER (WHERE start_time > NOW() - INTERVAL '7 days')::int as total_recent,
       COUNT(*) FILTER (WHERE start_time > NOW() - INTERVAL '7 days' AND status = 'succeeded')::int as successful_recent,
       COUNT(*) FILTER (WHERE start_time > NOW() - INTERVAL '7 days' AND status = 'failed')::int as failed_recent,
       COUNT(*) FILTER (WHERE start_time < NOW() - INTERVAL '30 days')::int as old_count
     FROM cron.job_run_details`,
  );
  const row = runsResult.rows?.[0];
  return {
    recentRuns: {
      total: Number(row?.["total_recent"] ?? 0),
      successful: Number(row?.["successful_recent"] ?? 0),
      failed: Number(row?.["failed_recent"] ?? 0),
    },
    oldCount: Number(row?.["old_count"] ?? 0),
  };
}

async function fetchLastRunsMap(
  adapter: PostgresAdapter,
): Promise<Map<number, { status: string; time: string }>> {
  const lastRunResult = await adapter.executeQuery(
    `SELECT DISTINCT ON (jobid)
            jobid,
            status as last_status,
            start_time as last_run_time,
            end_time as last_end_time
     FROM cron.job_run_details
     ORDER BY jobid, start_time DESC`,
  );
  const lastRunMap = new Map<number, { status: string; time: string }>();
  for (const row of lastRunResult.rows ?? []) {
    lastRunMap.set(Number(row["jobid"]), {
      status: toStr(row["last_status"]),
      time: toStr(row["last_run_time"]),
    });
  }
  return lastRunMap;
}

function applyLastRuns(
  jobs: CronJob[],
  lastRunMap: ReadonlyMap<number, { status: string; time: string }>,
): void {
  for (const job of jobs) {
    const lastRun = lastRunMap.get(job.jobid);
    if (lastRun) {
      job.lastRunTime = lastRun.time;
      job.lastRunStatus = lastRun.status;
    }
  }
}

async function fetchFailedJobs(
  adapter: PostgresAdapter,
  rawUntrusted: string[],
): Promise<CronResourceData["failedJobs"]> {
  const failedResult = await adapter.executeQuery(
    `SELECT j.jobid, j.command, d.return_message,
            COUNT(*)::int as failure_count
     FROM cron.job j
     JOIN cron.job_run_details d ON j.jobid = d.jobid
     WHERE d.status = 'failed'
       AND d.start_time > NOW() - INTERVAL '7 days'
     GROUP BY j.jobid, j.command, d.return_message
     ORDER BY failure_count DESC
     LIMIT 5`,
  );
  return (failedResult.rows ?? []).map((row) => {
    const cleanCommand = sanitizeLogText(
      redactPgSqlLiterals(toStr(row["command"])).substring(0, 100),
    );
    const cleanFailure = sanitizeLogText(
      redactPgSqlLiterals(toStr(row["return_message"])),
    );
    if (cleanCommand !== "") rawUntrusted.push(cleanCommand);
    if (cleanFailure !== "") rawUntrusted.push(cleanFailure);
    return {
      jobid: Number(row["jobid"]),
      command: cleanCommand === "" ? "" : fenceUntrustedContent(cleanCommand),
      lastFailure:
        cleanFailure === "" ? "" : fenceUntrustedContent(cleanFailure),
      failureCount: Number(row["failure_count"]),
    };
  });
}

async function populateCronData(
  adapter: PostgresAdapter,
  result: CronResourceData,
): Promise<void> {
  const jobUntrusted: string[] = [];
  const failedUntrusted: string[] = [];
  const [jobs, runStats, failedJobs, lastRunMap] = await Promise.all([
    fetchCronJobs(adapter, jobUntrusted),
    fetchRunStatsAndOldCount(adapter),
    fetchFailedJobs(adapter, failedUntrusted),
    fetchLastRunsMap(adapter),
  ]);
  result.jobs = jobs;
  result.jobCount = result.jobs.length;
  result.activeJobCount = result.jobs.filter((j) => j.active).length;
  result.recentRuns = runStats.recentRuns;
  applyLastRuns(result.jobs, lastRunMap);
  result.failedJobs = failedJobs;

  const untrustedCommands = [...jobUntrusted, ...failedUntrusted];
  if (untrustedCommands.length > 0) {
    result.untrustedCommandDigest = fenceUntrustedContent(
      untrustedCommands.join("\n"),
      4096,
    );
  }

  if (result.jobCount === 0) {
    result.recommendations.push(
      "No cron jobs scheduled. Use pg_cron_schedule to create jobs.",
    );
  }
  if (result.failedJobs.length > 0) {
    result.recommendations.push(
      `${String(result.failedJobs.length)} jobs have failed recently. Review job_run_details for errors.`,
    );
  }
  const inactiveJobs = result.jobs.filter((j) => !j.active);
  if (inactiveJobs.length > 0) {
    result.recommendations.push(
      `${String(inactiveJobs.length)} jobs are inactive. Consider removing them with pg_cron_unschedule.`,
    );
  }
  const oldCount = runStats.oldCount;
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

      result.extensionInstalled = true;
      const extVersion = extCheck.rows[0]?.["extversion"];
      result.extensionVersion =
        typeof extVersion === "string" ? extVersion : null;

      try {
        await populateCronData(adapter, result);
      } catch (err: unknown) {
        result.error = fenceUntrustedContent(
          redactPgSqlLiterals(
            sanitizeLogText(err instanceof Error ? err.message : String(err)),
          ),
        );
        result.recommendations.push(
          "Error querying pg_cron data. Check permissions on cron schema tables.",
        );
      }

      return stringifyWithTokenEstimate(result);
    },
  };
}
