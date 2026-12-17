/**
 * PgBouncer Admin Control Tools (`pgbouncer` group)
 *
 * 4 tools: reload, pause, resume, reconnect (admin scope, readonly-blocked).
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { adminIdempotent, destructive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { assertWriteAllowedInContext } from "../../../../codemode/readonly-context.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  PgBouncerEmptySchemaBase,
  PgBouncerDatabaseTargetSchemaBase,
  PgBouncerDatabaseTargetSchema,
  PgBouncerCommandOutputSchema,
} from "../../schemas/index.js";
import { executePgBouncerCommand } from "./client.js";

export function createPgBouncerReloadTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = adminIdempotent("PgBouncer Reload");
  return {
    name: "pg_bouncer_reload",
    description: "Reload PgBouncer configuration from disk without dropping connections (RELOAD).",
    group: "pgbouncer",
    inputSchema: PgBouncerEmptySchemaBase,
    outputSchema: PgBouncerCommandOutputSchema,
    requiredScopes: ["admin"],
    annotations,
    icons: getToolIcons("pgbouncer", annotations),
    handler: async (_params: unknown, _context: RequestContext) => {
      try {
        assertWriteAllowedInContext("pg_bouncer_reload");
        await executePgBouncerCommand(adapter, "RELOAD");
        return {
          success: true,
          command: "RELOAD",
          database: null,
          message: "PgBouncer configuration reloaded.",
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_bouncer_reload" });
      }
    },
  };
}

export function createPgBouncerPauseTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = destructive("PgBouncer Pause");
  return {
    name: "pg_bouncer_pause",
    description:
      "Gracefully pause PgBouncer traffic for a specific database or all pools (PAUSE [db]).",
    group: "pgbouncer",
    inputSchema: PgBouncerDatabaseTargetSchemaBase,
    outputSchema: PgBouncerCommandOutputSchema,
    requiredScopes: ["admin"],
    annotations,
    icons: getToolIcons("pgbouncer", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        assertWriteAllowedInContext("pg_bouncer_pause");
        const { database } = PgBouncerDatabaseTargetSchema.parse(params);
        await executePgBouncerCommand(adapter, "PAUSE", database);
        return {
          success: true,
          command: database ? `PAUSE ${database}` : "PAUSE",
          database: database ?? null,
          message: database
            ? `PgBouncer pool '${database}' paused.`
            : "All PgBouncer pools paused.",
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_bouncer_pause" });
      }
    },
  };
}

export function createPgBouncerResumeTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = adminIdempotent("PgBouncer Resume");
  return {
    name: "pg_bouncer_resume",
    description:
      "Resume previously paused PgBouncer traffic for a specific database or all pools (RESUME [db]).",
    group: "pgbouncer",
    inputSchema: PgBouncerDatabaseTargetSchemaBase,
    outputSchema: PgBouncerCommandOutputSchema,
    requiredScopes: ["admin"],
    annotations,
    icons: getToolIcons("pgbouncer", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        assertWriteAllowedInContext("pg_bouncer_resume");
        const { database } = PgBouncerDatabaseTargetSchema.parse(params);
        await executePgBouncerCommand(adapter, "RESUME", database);
        return {
          success: true,
          command: database ? `RESUME ${database}` : "RESUME",
          database: database ?? null,
          message: database
            ? `PgBouncer pool '${database}' resumed.`
            : "All PgBouncer pools resumed.",
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_bouncer_resume" });
      }
    },
  };
}

export function createPgBouncerReconnectTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = destructive("PgBouncer Reconnect");
  return {
    name: "pg_bouncer_reconnect",
    description:
      "Gracefully cycle PgBouncer server connections after a PostgreSQL switchover or failover (RECONNECT [db]).",
    group: "pgbouncer",
    inputSchema: PgBouncerDatabaseTargetSchemaBase,
    outputSchema: PgBouncerCommandOutputSchema,
    requiredScopes: ["admin"],
    annotations,
    icons: getToolIcons("pgbouncer", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        assertWriteAllowedInContext("pg_bouncer_reconnect");
        const { database } = PgBouncerDatabaseTargetSchema.parse(params);
        await executePgBouncerCommand(adapter, "RECONNECT", database);
        return {
          success: true,
          command: database ? `RECONNECT ${database}` : "RECONNECT",
          database: database ?? null,
          message: database
            ? `PgBouncer server connections for '${database}' scheduled for reconnect.`
            : "All PgBouncer server connections scheduled for reconnect.",
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_bouncer_reconnect" });
      }
    },
  };
}
