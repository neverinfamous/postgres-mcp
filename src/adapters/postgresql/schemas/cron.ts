/**
 * postgres-mcp - pg_cron Tool Schemas
 *
 * Input validation schemas for scheduled job management.
 */

import { z } from "zod";
import { isRecord } from "../../../utils/type-guards.js";
import { coerceStrictNumber } from "../../../utils/query-helpers.js";

/**
 * Validate pg_cron interval schedule format.
 * pg_cron only accepts intervals from 1-59 seconds.
 * For 60+ seconds, standard cron syntax must be used.
 *
 * Valid interval examples: "1 second", "5 seconds", "30 seconds", "59 seconds"
 * Invalid: "0 seconds", "60 seconds" (non-second formats pass through to pg_cron)
 *
 * @returns Error message if invalid, undefined if valid
 */
function validateIntervalSchedule(schedule: string): string | undefined {
  // Match interval patterns like "N second", "N seconds"
  const intervalRegex = /^(\d+)\s+seconds?$/i;
  const intervalMatch = intervalRegex.exec(schedule);
  if (!intervalMatch?.[1]) {
    return undefined; // Not an interval format, let pg_cron handle validation
  }

  const seconds = parseInt(intervalMatch[1], 10);
  if (seconds < 1 || seconds > 59) {
    const minuteEquivalent =
      seconds >= 60
        ? `${String(Math.floor(seconds / 60))} minute(s)`
        : "less than 1 second";
    return `Invalid interval schedule: "${schedule}". pg_cron interval syntax only supports 1-59 seconds. For ${minuteEquivalent}, use standard cron syntax instead (e.g., "* * * * *" for every minute, "*/5 * * * *" for every 5 minutes).`;
  }

  return undefined;
}

/**
 * Preprocess cron parameters to normalize common input patterns
 */
function preprocessCronParams(input: unknown): unknown {
  if (!isRecord(input)) {
    return input;
  }

  const result: Record<string, unknown> = { ...input };

  // Alias: sql/query → command
  if (result["command"] === undefined || result["command"] === "") {
    if (input["sql"] !== undefined) {
      result["command"] = input["sql"];
    } else if (input["query"] !== undefined) {
      result["command"] = input["query"];
    }
  }

  // Alias: db → database
  if (
    input["db"] !== undefined &&
    (result["database"] === undefined || result["database"] === "")
  ) {
    result["database"] = input["db"];
  }

  // Alias: days → olderThanDays
  if (input["days"] !== undefined && result["olderThanDays"] === undefined) {
    result["olderThanDays"] = input["days"];
  }

  return result;
}

function parseStrictJobId(
  v: number | string,
  ctx: z.RefinementCtx,
): number {
  if (typeof v === "number") {
    if (Number.isSafeInteger(v) && v > 0) return v;
    ctx.addIssue({
      code: "custom",
      message: "jobId must be a positive safe integer",
      path: ["jobId"],
    });
    return z.NEVER;
  }
  const trimmed = v.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) {
    ctx.addIssue({
      code: "custom",
      message: "jobId must be a positive integer",
      path: ["jobId"],
    });
    return z.NEVER;
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed)) {
    ctx.addIssue({
      code: "custom",
      message: "jobId exceeds safe integer range",
      path: ["jobId"],
    });
    return z.NEVER;
  }
  return parsed;
}

/**
 * Coercible job ID schema that accepts both numbers and numeric strings.
 * Handles PostgreSQL BIGINT values that may be returned as strings.
 */
const CoercibleJobId = z
  .union([z.number(), z.string()])
  .transform((v, ctx) => parseStrictJobId(v, ctx))
  .describe("Job ID (accepts number or numeric string)");

export const CronCreateExtensionSchemaBase = z.object({});

export const CronCreateExtensionSchema = z.preprocess(
  (input) => (typeof input === "object" && input !== null ? input : {}),
  z.object({}).strict(),
);

/**
 * Schedule for cron jobs. Supports:
 * - Standard cron: "0 10 * * *" (daily at 10:00)
 * - Interval: "30 seconds" (every 30 seconds)
 * - Special: "0 12 $ * *" (noon on last day of month)
 *
 * Accepts 'name' as alias for 'jobName'.
 * Accepts 'sql' or 'query' as alias for 'command'.
 * Uses base schema for MCP exposure and transform schema for validation.
 */
export const CronScheduleSchemaBase = z.object({
  schedule: z
    .string()
    .optional()
    .describe(
      'Cron schedule expression (e.g., "0 10 * * *") or interval ("1-59 seconds")',
    ),
  command: z.string().optional().describe("SQL command to execute"),
  sql: z.string().optional().describe("Alias for command"),
  query: z.string().optional().describe("Alias for command"),
  jobName: z.string().optional().describe("Optional unique name for the job"),
  name: z.string().optional().describe("Alias for jobName"),
});

export const CronScheduleSchema = z.preprocess(
  preprocessCronParams,
  CronScheduleSchemaBase.refine((data) => data.schedule !== undefined, {
    error: "schedule is required",
  })
    .refine(
      (data) =>
        (typeof data.command === "string" && data.command.trim() !== "") ||
        (typeof data.sql === "string" && data.sql.trim() !== "") ||
        (typeof data.query === "string" && data.query.trim() !== ""),
      {
        error: "Either command, sql, or query must be provided",
      },
    )
    .refine(
      (data) => {
        const error = validateIntervalSchedule(String(data.schedule));
        return error === undefined;
      },
      {
        error:
          "pg_cron interval syntax only supports 1-59 seconds. For 60+ seconds, use standard cron syntax.",
      },
    )
    .transform((data) => {
      // Handle alias: name -> jobName
      const resolvedJobName = data.jobName ?? data.name;
      return {
        schedule: String(data.schedule),
        command: data.command ?? "", // Guaranteed by refine + preprocessing
        jobName: resolvedJobName,
      };
    }),
);

/**
 * Schedule for cross-database cron jobs.
 * Accepts 'name' as alias for 'jobName'.
 * Accepts 'sql'/'query' as alias for 'command'.
 * Accepts 'db' as alias for 'database'.
 * Uses base schema for MCP exposure and transform schema for validation.
 */
export const CronScheduleInDatabaseSchemaBase = z.object({
  jobName: z.string().optional().describe("Unique name for the job"),
  name: z.string().optional().describe("Alias for jobName"),
  schedule: z
    .string()
    .optional()
    .describe(
      'Cron schedule expression (e.g., "0 10 * * *") or interval ("1-59 seconds")',
    ),
  command: z.string().optional().describe("SQL command to execute"),
  sql: z.string().optional().describe("Alias for command"),
  query: z.string().optional().describe("Alias for command"),
  database: z.string().optional().describe("Target database name"),
  db: z.string().optional().describe("Alias for database"),
  username: z.string().optional().describe("User to run the job as"),
  active: z
    .boolean()
    .optional()
    .describe("Whether the job is active (default: true)"),
});

export const CronScheduleInDatabaseSchema = z.preprocess(
  preprocessCronParams,
  CronScheduleInDatabaseSchemaBase.refine(
    (data) => data.schedule !== undefined,
    { error: "schedule is required" },
  )
    .refine(
      (data) =>
        (typeof data.command === "string" && data.command.trim() !== "") ||
        (typeof data.sql === "string" && data.sql.trim() !== "") ||
        (typeof data.query === "string" && data.query.trim() !== ""),
      {
        error: "Either command, sql, or query must be provided",
      },
    )
    .refine(
      (data) =>
        (typeof data.database === "string" && data.database.trim() !== "") ||
        (typeof data.db === "string" && data.db.trim() !== ""),
      {
        error: "Either database or db must be provided",
      },
    )
    .refine(
      (data) => {
        const error = validateIntervalSchedule(String(data.schedule));
        return error === undefined;
      },
      {
        error:
          "pg_cron interval syntax only supports 1-59 seconds. For 60+ seconds, use standard cron syntax.",
      },
    )
    .transform((data) => {
      // Handle alias: name -> jobName
      const resolvedJobName = data.jobName ?? data.name;
      return {
        jobName: resolvedJobName,
        schedule: String(data.schedule),
        command: data.command ?? "", // Guaranteed by refine + preprocessing
        database: data.database ?? "", // Guaranteed by refine + preprocessing
        username: data.username,
        active: data.active,
      };
    })
    .refine((data) => data.jobName !== undefined, {
      error: "jobName (or name alias) is required",
    }),
);

export const CronUnscheduleSchemaBase = z.object({
  jobId: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Job ID to remove"),
  jobName: z.string().optional().describe("Job name to remove"),
  name: z.string().optional().describe("Alias for jobName"),
});

export const CronUnscheduleSchema = CronUnscheduleSchemaBase.refine(
  (data) =>
    data.jobId !== undefined ||
    data.jobName !== undefined ||
    data.name !== undefined,
  {
    error: "Either jobId or jobName (or name alias) must be provided",
  },
).transform((data, ctx) => ({
  jobId:
    data.jobId !== undefined && data.jobId !== null
      ? parseStrictJobId(data.jobId, ctx)
      : undefined,
  jobName: data.jobName ?? data.name,
}));

export const CronAlterJobSchemaBase = z.object({
  jobId: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Job ID to modify"),
  jobName: z.string().optional().describe("Job name to modify"),
  name: z.string().optional().describe("Alias for jobName"),
  schedule: z
    .string()
    .optional()
    .describe(
      'New cron schedule (e.g., "0 10 * * *") or interval ("1-59 seconds")',
    ),
  command: z.string().optional().describe("New SQL command"),
  database: z.string().optional().describe("New target database"),
  username: z.string().optional().describe("New username"),
  active: z.boolean().optional().describe("Enable/disable the job"),
});

export const CronAlterJobSchema = z
  .object({
    jobId: z
      .union([z.number(), z.string()])
      .optional()
      .describe("Job ID to modify"),
    jobName: z.string().optional().describe("Job name to modify"),
    name: z.string().optional().describe("Alias for jobName"),
    schedule: z
      .string()
      .optional()
      .describe(
        'New cron schedule (e.g., "0 10 * * *") or interval ("1-59 seconds")',
      ),
    command: z.string().optional().describe("New SQL command"),
    database: z.string().optional().describe("New target database"),
    username: z.string().optional().describe("New username"),
    active: z.boolean().optional().describe("Enable/disable the job"),
  })
  .refine(
    (data) => {
      if (data.schedule === undefined) return true;
      const error = validateIntervalSchedule(data.schedule);
      return error === undefined;
    },
    {
      error:
        "pg_cron interval syntax only supports 1-59 seconds. For 60+ seconds, use standard cron syntax.",
    },
  )
  .refine(
    (data) =>
      data.jobId !== undefined ||
      data.jobName !== undefined ||
      data.name !== undefined,
    { error: "Either jobId or jobName (or name alias) must be provided" },
  )
  .transform((data, ctx) => ({
    ...data,
    jobId:
      data.jobId !== undefined && data.jobId !== null
        ? parseStrictJobId(data.jobId, ctx)
        : undefined,
    jobName: data.jobName ?? data.name,
  }));

export const CronListJobsSchemaBase = z.object({
  active: z.boolean().optional().describe("Filter by active status"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum jobs to return (default: 50, max: 10000)"),
  compact: z
    .boolean()
    .optional()
    .describe(
      "Whether to truncate long text fields like command (default: true)",
    ),
});

export const CronListJobsSchema = z
  .object({
    active: z.boolean().optional().describe("Filter by active status"),
    limit: z
      .preprocess(
        coerceStrictNumber,
        z.number().int().min(1).max(10_000).refine(Number.isSafeInteger).optional(),
      )
      .optional()
      .describe("Maximum jobs to return (default: 50, max: 10000)"),
    compact: z
      .boolean()
      .optional()
      .default(true)
      .describe("Whether to truncate long text fields"),
  })
  .default({ compact: true });

export const CronJobRunDetailsSchemaBase = z.object({
  jobId: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Filter by job ID"),
  jobName: z.string().optional().describe("Filter by job name"),
  status: z
    .string()
    .optional()
    .describe("Filter by status (running, succeeded, failed)"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum records to return (default: 10, max: 10000)"),
  compact: z
    .boolean()
    .optional()
    .describe(
      "Whether to truncate long text fields like command and return_message (default: true)",
    ),
});

export const CronJobRunDetailsSchema = z
  .object({
    jobId: z
      .union([z.number(), z.string()])
      .optional()
      .describe("Filter by job ID"),
    jobName: z.string().optional().describe("Filter by job name"),
    status: z
      .string()
      .optional()
      .describe("Filter by status (running, succeeded, failed)"),
    limit: z
      .preprocess(
        coerceStrictNumber,
        z.number().int().min(1).max(10_000).refine(Number.isSafeInteger).optional(),
      )
      .optional()
      .describe("Maximum records to return (default: 10, max: 10000)"),
    compact: z
      .boolean()
      .optional()
      .default(true)
      .describe("Whether to truncate long text fields"),
  })
  .default({ compact: true })
  .transform((data, ctx) => ({
    ...data,
    jobId:
      data.jobId !== undefined && data.jobId !== null
        ? parseStrictJobId(data.jobId, ctx)
        : undefined,
  }));

export const CronCleanupHistorySchemaBase = z.object({
  olderThanDays: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Delete records older than N days (default: 7)"),
  days: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Alias for olderThanDays"),
  jobId: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Clean up only for specific job"),
});

export const CronCleanupHistorySchema = z.preprocess(
  (input) => preprocessCronParams(input ?? {}),
  z
    .object({
      olderThanDays: z
        .preprocess(
          coerceStrictNumber,
          z.number().int().min(1).max(36_500).refine(Number.isSafeInteger).optional(),
        )
        .optional(),
      days: z
        .preprocess(
          coerceStrictNumber,
          z.number().int().min(1).max(36_500).refine(Number.isSafeInteger).optional(),
        )
        .optional(),
      jobId: z.unknown().optional(),
    })
    .transform((data, ctx) => {
      const rawJobId = data.jobId;
      let parsedJobId: number | undefined;
      if (rawJobId !== undefined && rawJobId !== null) {
        const coerced = CoercibleJobId.safeParse(rawJobId);
        if (coerced.success) {
          parsedJobId = coerced.data;
        } else {
          for (const issue of coerced.error.issues) {
            ctx.addIssue({
              code: "custom",
              message: issue.message,
              path: ["jobId", ...issue.path],
            });
          }
          return z.NEVER;
        }
      }

      return {
        olderThanDays: data.olderThanDays,
        jobId: parsedJobId,
      };
    }),
);

export * from "./cron-output.js";
