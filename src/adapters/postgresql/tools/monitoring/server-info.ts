/**
 * PostgreSQL Monitoring Tools - Server Info & Settings
 *
 * Server version, configuration settings, uptime, and recovery status.
 * 4 tools total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { z } from "zod";
import { readOnly } from "../../../../utils/annotations.js";
import { asNumber, asString } from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  ShowSettingsSchemaBase,
  ShowSettingsSchema,
  ServerVersionOutputSchema,
  ShowSettingsOutputSchema,
  UptimeOutputSchema,
  RecoveryStatusOutputSchema,
} from "../../schemas/index.js";

// =============================================================================
// pg_server_version
// =============================================================================

export function createServerVersionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_server_version",
    description: "Get PostgreSQL server version information.",
    group: "monitoring",
    inputSchema: z.object({}).strict(),
    outputSchema: ServerVersionOutputSchema,
    annotations: readOnly("Server Version"),
    icons: getToolIcons("monitoring", readOnly("Server Version")),
    handler: async (_params: unknown, _context: RequestContext) => {
      try {
        const sql = `SELECT version() as full_version,
                          current_setting('server_version') as version,
                          current_setting('server_version_num') as version_num`;
        const result = await adapter.executeQuery(sql);
        const row = result.rows?.[0];
        if (!row) return { success: true };
        return {
          success: true,
          full_version: asString(row["full_version"]),
          version: asString(row["version"]),
          version_num: asNumber(row["version_num"]),
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_server_version" });
      }
    },
  };
}

// =============================================================================
// pg_show_settings
// =============================================================================

export function createShowSettingsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_show_settings",
    description:
      "Show current PostgreSQL configuration settings. Filter by name pattern or exact setting name. Accepts: pattern, setting, or name parameter.",
    group: "monitoring",
    inputSchema: ShowSettingsSchemaBase,
    outputSchema: ShowSettingsOutputSchema,
    annotations: readOnly("Show Settings"),
    icons: getToolIcons("monitoring", readOnly("Show Settings")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const parsed = ShowSettingsSchema.parse(params);
        const pattern = parsed.pattern;
        const limit = parsed.limit;

        let whereClause = "";
        let queryParams: string[] = [];

        if (pattern !== undefined) {
          if (pattern.includes("%") || pattern.includes("_")) {
            whereClause = "WHERE name LIKE $1";
            queryParams = [pattern];
          } else {
            whereClause = "WHERE name = $1 OR name LIKE $2";
            queryParams = [pattern, `%${pattern}%`];
          }
        }

        const maxLimit = 100;
        let appliedLimit = limit !== undefined && limit > 0 ? limit : maxLimit;
        if (appliedLimit > maxLimit) appliedLimit = maxLimit;
        const limitClause = ` LIMIT ${String(appliedLimit)}`;

        const sql = `SELECT name, setting, unit, category, short_desc
                        FROM pg_settings
                        ${whereClause}
                        ORDER BY category, name${limitClause}`;

        const result = await adapter.executeQuery(sql, queryParams);
        const rows = result.rows ?? [];

        if (rows.length === appliedLimit) {
          const countSql = `SELECT count(*) as total FROM pg_settings ${whereClause}`;
          const countResult = await adapter.executeQuery(countSql, queryParams);
          const totalCount = Number(countResult.rows?.[0]?.["total"] ?? 0);

          return {
            success: true,
            settings: rows,
            count: rows.length,
            totalCount,
            truncated: totalCount > rows.length,
          };
        }

        return {
          success: true,
          settings: rows,
          count: rows.length,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_show_settings" });
      }
    },
  };
}

// =============================================================================
// pg_uptime
// =============================================================================

export function createUptimeTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_uptime",
    description: "Get server uptime and startup time.",
    group: "monitoring",
    inputSchema: z.object({}).strict(),
    outputSchema: UptimeOutputSchema,
    annotations: readOnly("Server Uptime"),
    icons: getToolIcons("monitoring", readOnly("Server Uptime")),
    handler: async (_params: unknown, _context: RequestContext) => {
      try {
        const sql = `SELECT
                          pg_postmaster_start_time() as start_time,
                          EXTRACT(EPOCH FROM (now() - pg_postmaster_start_time())) as total_seconds`;
        const result = await adapter.executeQuery(sql);
        const row = result.rows?.[0];
        if (!row) return { success: true };

        const totalSeconds = Number(row["total_seconds"] ?? 0);
        const days = Math.floor(totalSeconds / 86400);
        const hours = Math.floor((totalSeconds % 86400) / 3600);
        const minutes = Math.floor((totalSeconds % 3600) / 60);
        const seconds = Math.floor(totalSeconds % 60);
        const milliseconds = parseFloat(((totalSeconds % 1) * 1000).toFixed(3));

        return {
          success: true,
          start_time: row["start_time"],
          uptime: {
            days,
            hours,
            minutes,
            seconds,
            milliseconds,
          },
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_uptime" });
      }
    },
  };
}

// =============================================================================
// pg_recovery_status
// =============================================================================

export function createRecoveryStatusTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_recovery_status",
    description: "Check if server is in recovery mode (replica).",
    group: "monitoring",
    inputSchema: z.object({}).strict(),
    outputSchema: RecoveryStatusOutputSchema,
    annotations: readOnly("Recovery Status"),
    icons: getToolIcons("monitoring", readOnly("Recovery Status")),
    handler: async (_params: unknown, _context: RequestContext) => {
      try {
        const sql = `SELECT pg_is_in_recovery() as in_recovery,
                          CASE WHEN pg_is_in_recovery()
                              THEN pg_last_xact_replay_timestamp()
                              ELSE NULL
                          END as last_replay_timestamp`;
        const result = await adapter.executeQuery(sql);
        return { success: true, ...result.rows?.[0] };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_recovery_status" });
      }
    },
  };
}
