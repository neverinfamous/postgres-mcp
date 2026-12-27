/**
 * PostgreSQL Monitoring Tools - Server Info & Settings
 *
 * Server version, configuration settings, and uptime.
 * 3 tools total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { z } from "zod";
import { readOnly } from "../../../../utils/annotations.js";
import { asNumber, asOptionalString, asString } from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactPgSettingValue,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import {
  ShowSettingsSchemaBase,
  ShowSettingsSchema,
  ServerVersionOutputSchema,
  ShowSettingsOutputSchema,
  UptimeOutputSchema,
} from "../../schemas/index.js";

// =============================================================================
// pg_server_version
// =============================================================================

const EMPTY_STRICT_SCHEMA = z.object({}).strict();

export function createServerVersionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_server_version",
    description: "Get PostgreSQL server version information.",
    group: "monitoring",
    inputSchema: z.object({}),
    outputSchema: ServerVersionOutputSchema,
    annotations: readOnly("Server Version"),
    icons: getToolIcons("monitoring", readOnly("Server Version")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        EMPTY_STRICT_SCHEMA.parse(params ?? {});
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

function fenceSettingRow(
  row: Record<string, unknown>,
  nonce: string,
): Record<string, unknown> {
  const { total_count: _tc, ...rest } = row;
  const rawName = asString(row["name"]);
  const next: Record<string, unknown> = { ...rest };
  const nameVal = asOptionalString(row["name"]);
  if (nameVal !== undefined) {
    const bounded = nameVal.length > 8192 ? nameVal.slice(0, 8192) : nameVal;
    next["name"] = fenceUntrustedContent(sanitizeLogText(bounded), 4096, nonce);
  }
  const setting = asOptionalString(row["setting"]);
  if (setting !== undefined) {
    const bounded = setting.length > 8192 ? setting.slice(0, 8192) : setting;
    next["setting"] = fenceUntrustedContent(
      redactPgSettingValue(rawName, bounded),
      4096,
      nonce,
    );
  }
  for (const field of ["category", "short_desc"] as const) {
    const val = asOptionalString(row[field]);
    if (val !== undefined) {
      const bounded = val.length > 8192 ? val.slice(0, 8192) : val;
      next[field] = fenceUntrustedContent(sanitizeLogText(bounded), 4096, nonce);
    }
  }
  return next;
}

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

        const sql = `SELECT name, LEFT(setting, 8193) AS setting, unit,
                        LEFT(category, 8193) AS category,
                        LEFT(short_desc, 8193) AS short_desc,
                        COUNT(*) OVER() as total_count
                        FROM pg_settings
                        ${whereClause}
                        ORDER BY category, name${limitClause}`;

        const result = await adapter.executeQuery(sql, queryParams);
        const rowTotal = result.rows?.[0]?.["total_count"];
        const nonce = createResponseFenceNonce();
        const rows = (result.rows ?? []).map((row) => fenceSettingRow(row, nonce));

        if (rows.length === appliedLimit) {
          let totalCount: number;
          if (rowTotal !== undefined && rowTotal !== null) {
            totalCount = Number(rowTotal);
          } else {
            const countSql = `SELECT count(*) as total FROM pg_settings ${whereClause}`;
            const countResult = await adapter.executeQuery(countSql, queryParams);
            totalCount = Number(countResult.rows?.[0]?.["total"] ?? 0);
          }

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
    inputSchema: z.object({}),
    outputSchema: UptimeOutputSchema,
    annotations: readOnly("Server Uptime"),
    icons: getToolIcons("monitoring", readOnly("Server Uptime")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        EMPTY_STRICT_SCHEMA.parse(params ?? {});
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
