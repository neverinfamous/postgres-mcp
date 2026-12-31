/**
 * Patroni HA Cluster Control Tools (`patroni` group)
 *
 * 5 tools: switchover, failover, reinitialize, pause, resume (admin scope,
 * readonly-blocked, explicit `confirm: true` on failover & reinitialize).
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import {
  adminIdempotentOpenWorld,
  destructiveOpenWorld,
} from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { assertWriteAllowedInContext } from "../../../../codemode/readonly-context.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  PatroniNodeSelectSchemaBase,
  PatroniNodeSelectSchema,
  PatroniSwitchoverSchemaBase,
  PatroniSwitchoverSchema,
  PatroniFailoverSchemaBase,
  PatroniFailoverSchema,
  PatroniReinitializeSchemaBase,
  PatroniReinitializeSchema,
  PatroniActionOutputSchema,
} from "../../schemas/index.js";
import { patroniRequest, redactPatroniPayload } from "./client.js";

/**
 * [INTENT]: Patroni `POST /switchover` blocks across a full leader step-down
 * and replica promotion cycle (often exceeding a 10s `loop_wait`). Floor the
 * HTTP timeout at 30s unless the operator configured a higher `PATRONI_TIMEOUT_MS`.
 */
const PATRONI_SWITCHOVER_MIN_TIMEOUT_MS = 30_000;

export function createPatroniSwitchoverTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = destructiveOpenWorld("Patroni Planned Switchover");
  return {
    name: "pg_patroni_switchover",
    description:
      "Trigger a planned zero-data-loss leader switchover to a healthy replica (POST /switchover).",
    group: "patroni",
    inputSchema: PatroniSwitchoverSchemaBase,
    outputSchema: PatroniActionOutputSchema,
    requiredScopes: ["admin"],
    annotations,
    icons: getToolIcons("patroni", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        assertWriteAllowedInContext("pg_patroni_switchover");
        const { leader, candidate, scheduledAt, memberIndex } =
          PatroniSwitchoverSchema.parse(params);
        const body: Record<string, unknown> = { leader };
        if (candidate !== undefined) body["candidate"] = candidate;
        if (scheduledAt !== undefined) body["scheduled_at"] = scheduledAt;
        const res = await patroniRequest(adapter, {
          path: "/switchover",
          method: "POST",
          body,
          memberIndex,
          minTimeoutMs: PATRONI_SWITCHOVER_MIN_TIMEOUT_MS,
        });
        return {
          success: true,
          action: "switchover",
          statusCode: res.statusCode,
          message: `Switchover requested from leader '${leader}'${candidate ? ` to '${candidate}'` : ""}.`,
          result: redactPatroniPayload(res.data),
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_patroni_switchover" });
      }
    },
  };
}

export function createPatroniFailoverTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = destructiveOpenWorld("Patroni Emergency Failover");
  return {
    name: "pg_patroni_failover",
    description:
      "Trigger an emergency failover to a candidate replica (POST /failover). Requires explicit confirm: true.",
    group: "patroni",
    inputSchema: PatroniFailoverSchemaBase,
    outputSchema: PatroniActionOutputSchema,
    requiredScopes: ["admin"],
    annotations,
    icons: getToolIcons("patroni", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        assertWriteAllowedInContext("pg_patroni_failover");
        const { candidate, memberIndex } = PatroniFailoverSchema.parse(params);
        const res = await patroniRequest(adapter, {
          path: "/failover",
          method: "POST",
          body: { candidate },
          memberIndex,
          minTimeoutMs: PATRONI_SWITCHOVER_MIN_TIMEOUT_MS,
        });
        return {
          success: true,
          action: "failover",
          statusCode: res.statusCode,
          message: `Emergency failover requested to candidate '${candidate}'.`,
          result: redactPatroniPayload(res.data),
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_patroni_failover" });
      }
    },
  };
}

export function createPatroniReinitializeTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = destructiveOpenWorld("Patroni Reinitialize Replica");
  return {
    name: "pg_patroni_reinitialize",
    description:
      "Re-clone a Patroni replica from the current leader (POST /reinitialize). Destructive; requires explicit confirm: true.",
    group: "patroni",
    inputSchema: PatroniReinitializeSchemaBase,
    outputSchema: PatroniActionOutputSchema,
    requiredScopes: ["admin"],
    annotations,
    icons: getToolIcons("patroni", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        assertWriteAllowedInContext("pg_patroni_reinitialize");
        const { force = false, memberIndex } =
          PatroniReinitializeSchema.parse(params);
        const res = await patroniRequest(adapter, {
          path: "/reinitialize",
          method: "POST",
          body: { force },
          memberIndex,
        });
        return {
          success: true,
          action: "reinitialize",
          statusCode: res.statusCode,
          message: "Patroni replica reinitialization requested.",
          result: redactPatroniPayload(res.data),
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, {
          tool: "pg_patroni_reinitialize",
        });
      }
    },
  };
}

export function createPatroniPauseTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = destructiveOpenWorld("Patroni Maintenance Pause");
  return {
    name: "pg_patroni_pause",
    description:
      "Enable Patroni maintenance mode (disables automatic failover via PATCH /config { pause: true }).",
    group: "patroni",
    inputSchema: PatroniNodeSelectSchemaBase,
    outputSchema: PatroniActionOutputSchema,
    requiredScopes: ["admin"],
    annotations,
    icons: getToolIcons("patroni", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        assertWriteAllowedInContext("pg_patroni_pause");
        const { memberIndex } = PatroniNodeSelectSchema.parse(params);
        const res = await patroniRequest(adapter, {
          path: "/config",
          method: "PATCH",
          body: { pause: true },
          memberIndex,
        });
        return {
          success: true,
          action: "pause",
          statusCode: res.statusCode,
          message: "Patroni automatic failover paused (maintenance mode enabled).",
          result: redactPatroniPayload(res.data),
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_patroni_pause" });
      }
    },
  };
}

export function createPatroniResumeTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = adminIdempotentOpenWorld("Patroni Maintenance Resume");
  return {
    name: "pg_patroni_resume",
    description:
      "Exit Patroni maintenance mode and re-enable automatic failover (PATCH /config { pause: false }).",
    group: "patroni",
    inputSchema: PatroniNodeSelectSchemaBase,
    outputSchema: PatroniActionOutputSchema,
    requiredScopes: ["admin"],
    annotations,
    icons: getToolIcons("patroni", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        assertWriteAllowedInContext("pg_patroni_resume");
        const { memberIndex } = PatroniNodeSelectSchema.parse(params);
        const res = await patroniRequest(adapter, {
          path: "/config",
          method: "PATCH",
          body: { pause: false },
          memberIndex,
        });
        return {
          success: true,
          action: "resume",
          statusCode: res.statusCode,
          message: "Patroni automatic failover resumed (maintenance mode disabled).",
          result: redactPatroniPayload(res.data),
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_patroni_resume" });
      }
    },
  };
}
