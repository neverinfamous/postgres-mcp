/**
 * postgres-mcp - pg_cron Tool Output Schemas
 *
 * Output validation schemas for MCP 2025-11-25 structured content compliance.
 */

import { z } from "zod";
import { ErrorResponseFields } from "./error-response-fields.js";

/**
 * Output schema for pg_cron_create_extension
 */
export const CronCreateExtensionOutputSchema = z
  .object({
    success: z.boolean().describe("Whether extension was enabled"),
    message: z.string().optional().describe("Status message"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("pg_cron extension creation result");

/**
 * Output schema for pg_cron_schedule
 */
export const CronScheduleOutputSchema = z
  .object({
    success: z.boolean().describe("Whether job was scheduled"),
    jobId: z.string().nullable().optional().describe("Assigned job ID"),
    jobName: z.string().nullable().optional().describe("Job name if provided"),
    schedule: z.string().optional().describe("Cron schedule expression"),
    command: z.string().optional().describe("SQL command to execute"),
    message: z.string().optional().describe("Status message"),
    hint: z.string().optional().describe("Usage hint"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Cron job scheduling result");

/**
 * Output schema for pg_cron_schedule_in_database
 */
export const CronScheduleInDatabaseOutputSchema = z
  .object({
    success: z.boolean().describe("Whether job was scheduled"),
    jobId: z.string().nullable().optional().describe("Assigned job ID"),
    jobName: z.string().optional().describe("Job name"),
    schedule: z.string().optional().describe("Cron schedule expression"),
    command: z.string().optional().describe("SQL command to execute"),
    database: z.string().optional().describe("Target database"),
    username: z.string().nullable().optional().describe("Username to run as"),
    active: z.boolean().optional().describe("Whether job is active"),
    message: z.string().optional().describe("Status message"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Cross-database cron job scheduling result");

/**
 * Output schema for pg_cron_unschedule
 */
export const CronUnscheduleOutputSchema = z
  .object({
    success: z.boolean().describe("Whether job was removed"),
    jobId: z.number().nullable().optional().describe("Job ID that was removed"),
    jobName: z
      .string()
      .nullable()
      .optional()
      .describe("Job name that was removed"),
    usedIdentifier: z
      .enum(["jobId", "jobName"])
      .optional()
      .describe("Which identifier was used"),
    warning: z
      .string()
      .optional()
      .describe("Warning if both identifiers given"),
    message: z.string().optional().describe("Status message"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Cron job removal result");

/**
 * Output schema for pg_cron_alter_job
 */
export const CronAlterJobOutputSchema = z
  .object({
    success: z.boolean().describe("Whether job was updated"),
    jobId: z.number().optional().describe("Job ID that was modified"),
    changes: z
      .object({
        schedule: z.string().optional().describe("New schedule if changed"),
        command: z.string().optional().describe("New command if changed"),
        database: z.string().optional().describe("New database if changed"),
        username: z.string().optional().describe("New username if changed"),
        active: z.boolean().optional().describe("New active status if changed"),
      })
      .optional()
      .describe("Changes applied"),
    message: z.string().optional().describe("Status message"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Cron job modification result");

/**
 * Output schema for pg_cron_list_jobs
 */
export const CronListJobsOutputSchema = z
  .object({
    success: z.boolean().describe("Whether the request succeeded"),
    jobs: z
      .array(
        z.object({
          jobid: z.number().nullable().describe("Job ID"),
          jobname: z.string().nullable().describe("Job name"),
          schedule: z.string().describe("Cron schedule"),
          command: z.string().describe("SQL command"),
          nodename: z.string().nullable().describe("Node name"),
          nodeport: z.number().nullable().describe("Node port"),
          database: z.string().describe("Target database"),
          username: z.string().describe("Run as username"),
          active: z.boolean().describe("Whether active"),
        }),
      )
      .optional()
      .describe("Scheduled jobs"),
    count: z.number().optional().describe("Number of jobs returned"),
    truncated: z.boolean().optional().describe("Results were truncated"),
    totalCount: z.number().optional().describe("Total available count"),
    hint: z.string().optional().describe("Hint about unnamed jobs"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Cron job list result");

/**
 * Output schema for pg_cron_job_run_details
 */
export const CronJobRunDetailsOutputSchema = z
  .object({
    success: z.boolean().describe("Whether the query succeeded"),
    runs: z
      .array(
        z.object({
          runid: z.number().nullable().describe("Run ID"),
          jobid: z.number().nullable().describe("Job ID"),
          job_pid: z.number().nullable().describe("Process ID"),
          database: z.string().describe("Database"),
          username: z.string().describe("Username"),
          command: z.string().describe("Command executed"),
          status: z.string().describe("Execution status"),
          return_message: z.string().nullable().describe("Return message"),
          // Use coercion to handle PostgreSQL Date objects → string
          start_time: z.coerce.string().nullable().describe("Start time"),
          end_time: z.coerce.string().nullable().describe("End time"),
        }),
      )
      .optional()
      .describe("Job execution history"),
    count: z.number().optional().describe("Number of records returned"),
    truncated: z.boolean().optional().describe("Results were truncated"),
    totalCount: z.number().optional().describe("Total available count"),
    summary: z
      .object({
        succeeded: z.number().describe("Successful runs"),
        failed: z.number().describe("Failed runs"),
        running: z.number().describe("Currently running"),
      })
      .optional()
      .describe("Execution summary"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Cron job execution history result");

/**
 * Output schema for pg_cron_cleanup_history
 */
export const CronCleanupHistoryOutputSchema = z
  .object({
    success: z.boolean().describe("Whether cleanup succeeded"),
    deletedCount: z.number().optional().describe("Number of records deleted"),
    olderThanDays: z.number().optional().describe("Age threshold in days"),
    jobId: z.number().nullable().optional().describe("Job ID if filtered"),
    message: z.string().optional().describe("Status message"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape)
  .describe("Cron history cleanup result");
