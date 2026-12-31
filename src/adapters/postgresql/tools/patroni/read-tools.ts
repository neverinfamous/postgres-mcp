/**
 * Patroni Read-Only REST Tools (`patroni` group)
 *
 * 5 tools: status, cluster, health, config, history.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnlyOpenWorld } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { isRecord } from "../../../../utils/type-guards.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  PatroniNodeSelectSchemaBase,
  PatroniNodeSelectSchema,
  PatroniHealthSchemaBase,
  PatroniHealthSchema,
  PatroniStatusOutputSchema,
  PatroniClusterOutputSchema,
  PatroniHealthOutputSchema,
  PatroniConfigOutputSchema,
  PatroniHistoryOutputSchema,
} from "../../schemas/index.js";
import { patroniRequest, redactPatroniPayload } from "./client.js";

const HEALTH_ENDPOINTS: Record<
  "health" | "primary" | "replica" | "readiness" | "liveness",
  string
> = {
  health: "/health",
  primary: "/primary",
  replica: "/replica",
  readiness: "/readiness",
  liveness: "/liveness",
};

export function createPatroniStatusTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnlyOpenWorld("Patroni Node Status");
  return {
    name: "pg_patroni_status",
    description:
      "Get local Patroni node role, state, timeline, WAL LSN, pause mode, and PostgreSQL version (GET /patroni).",
    group: "patroni",
    inputSchema: PatroniNodeSelectSchemaBase,
    outputSchema: PatroniStatusOutputSchema,
    annotations,
    icons: getToolIcons("patroni", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { memberIndex } = PatroniNodeSelectSchema.parse(params);
        const res = await patroniRequest(adapter, {
          path: "/patroni",
          method: "GET",
          memberIndex,
        });
        const clean = redactPatroniPayload(res.data);
        return {
          success: true,
          statusCode: res.statusCode,
          node: isRecord(clean) ? clean : { raw: clean },
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_patroni_status" });
      }
    },
  };
}

export function createPatroniClusterTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnlyOpenWorld("Patroni Cluster Topology");
  return {
    name: "pg_patroni_cluster",
    description:
      "List all Patroni HA cluster members, leader, sync standby, timelines, and lag bytes (GET /cluster).",
    group: "patroni",
    inputSchema: PatroniNodeSelectSchemaBase,
    outputSchema: PatroniClusterOutputSchema,
    annotations,
    icons: getToolIcons("patroni", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { memberIndex } = PatroniNodeSelectSchema.parse(params);
        const res = await patroniRequest(adapter, {
          path: "/cluster",
          method: "GET",
          memberIndex,
        });
        const nonce = createResponseFenceNonce();
        // [INVARIANT]: Extract raw leader before redactPatroniPayload fences string fields (m["role"] will not match "leader" after fencing); reuse nonce across response.
        const rawDataMembers =
          isRecord(res.data) && Array.isArray(res.data["members"])
            ? res.data["members"].filter(isRecord)
            : [];
        const rawLeaderMember = rawDataMembers.find(
          (m) => m["role"] === "leader",
        );
        const rawLeaderName =
          rawLeaderMember && typeof rawLeaderMember["name"] === "string"
            ? rawLeaderMember["name"]
            : null;
        const clean = redactPatroniPayload(res.data, 0, nonce);
        const rawMembers =
          isRecord(clean) && Array.isArray(clean["members"])
            ? clean["members"].filter(isRecord)
            : [];
        const scope =
          isRecord(clean) && typeof clean["scope"] === "string"
            ? clean["scope"]
            : null;
        return {
          success: true,
          members: rawMembers,
          count: rawMembers.length,
          leader:
            rawLeaderName !== null
              ? fenceUntrustedContent(sanitizeLogText(rawLeaderName), 4096, nonce)
              : null,
          scope,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_patroni_cluster" });
      }
    },
  };
}

export function createPatroniHealthTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnlyOpenWorld("Patroni Health Check");
  return {
    name: "pg_patroni_health",
    description:
      "Probe Patroni health endpoints (/health, /primary, /replica, /readiness, /liveness); interprets HTTP 200 vs 503 as structured health.",
    group: "patroni",
    inputSchema: PatroniHealthSchemaBase,
    outputSchema: PatroniHealthOutputSchema,
    annotations,
    icons: getToolIcons("patroni", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { check = "health", memberIndex } =
          PatroniHealthSchema.parse(params);
        const res = await patroniRequest(adapter, {
          path: HEALTH_ENDPOINTS[check],
          method: "GET",
          memberIndex,
          allowUnhealthy503: true,
        });
        const clean = redactPatroniPayload(res.data);
        return {
          success: true,
          check,
          healthy: res.statusCode >= 200 && res.statusCode < 300,
          statusCode: res.statusCode,
          details: isRecord(clean) ? clean : null,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_patroni_health" });
      }
    },
  };
}

export function createPatroniConfigTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnlyOpenWorld("Patroni Dynamic Config");
  return {
    name: "pg_patroni_config",
    description:
      "Retrieve Patroni dynamic DCS configuration with authentication and password sections redacted (GET /config).",
    group: "patroni",
    inputSchema: PatroniNodeSelectSchemaBase,
    outputSchema: PatroniConfigOutputSchema,
    annotations,
    icons: getToolIcons("patroni", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { memberIndex } = PatroniNodeSelectSchema.parse(params);
        const res = await patroniRequest(adapter, {
          path: "/config",
          method: "GET",
          memberIndex,
        });
        const clean = redactPatroniPayload(res.data);
        return {
          success: true,
          config: isRecord(clean) ? clean : {},
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_patroni_config" });
      }
    },
  };
}

export function createPatroniHistoryTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  const annotations = readOnlyOpenWorld("Patroni Timeline History");
  return {
    name: "pg_patroni_history",
    description:
      "Retrieve Patroni cluster timeline switchover and failover history from DCS (GET /history).",
    group: "patroni",
    inputSchema: PatroniNodeSelectSchemaBase,
    outputSchema: PatroniHistoryOutputSchema,
    annotations,
    icons: getToolIcons("patroni", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { memberIndex } = PatroniNodeSelectSchema.parse(params);
        const res = await patroniRequest(adapter, {
          path: "/history",
          method: "GET",
          memberIndex,
        });
        const clean = redactPatroniPayload(res.data);
        const history = Array.isArray(clean) ? clean : [];
        return {
          success: true,
          history,
          count: history.length,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_patroni_history" });
      }
    },
  };
}
