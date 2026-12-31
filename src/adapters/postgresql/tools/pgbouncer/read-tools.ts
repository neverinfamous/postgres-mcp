/**
 * PgBouncer Read-Only Inspection Tools (`pgbouncer` group)
 *
 * 7 tools: pools, stats, clients, servers, databases, lists, config.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly, readOnlySensitive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  createResponseFenceNonce,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { logger } from "../../../../utils/logger.js";
import {
  PgBouncerEmptySchemaBase,
  PgBouncerStatsSchemaBase,
  PgBouncerStatsSchema,
  PgBouncerClientsSchemaBase,
  PgBouncerClientsSchema,
  PgBouncerServersSchemaBase,
  PgBouncerServersSchema,
  PgBouncerConfigSchemaBase,
  PgBouncerConfigSchema,
  PgBouncerRowsOutputSchema,
  PgBouncerListsOutputSchema,
} from "../../schemas/index.js";
import {
  executePgBouncerCommand,
  redactPgBouncerConfigRows,
  sanitizePgBouncerRow,
  type PgBouncerReadVerb,
} from "./client.js";

function cellToString(val: unknown): string {
  if (typeof val === "string") return val;
  if (typeof val === "number" || typeof val === "boolean") return String(val);
  return "";
}

function filterAndLimitRows(
  rows: Record<string, unknown>[],
  filters: Record<string, string | undefined>,
  limit: number,
): { rows: Record<string, unknown>[]; count: number; totalCount: number; truncated: boolean } {
  const activeFilters: [string, string][] = [];
  for (const [col, expected] of Object.entries(filters)) {
    if (expected !== undefined) {
      activeFilters.push([col, expected.toLowerCase()]);
    }
  }
  const filtered =
    activeFilters.length === 0
      ? rows
      : rows.filter((row) =>
          activeFilters.every(
            ([col, expectedLower]) =>
              cellToString(row[col]).toLowerCase() === expectedLower,
          ),
        );
  const sliced = filtered.slice(0, limit);
  return {
    rows: sliced,
    count: sliced.length,
    totalCount: filtered.length,
    truncated: filtered.length > sliced.length,
  };
}

export function createPgBouncerPoolsTool(adapter: PostgresAdapter): ToolDefinition {
  const annotations = readOnly("PgBouncer Pools");
  return {
    name: "pg_bouncer_pools",
    description:
      "Inspect PgBouncer active/waiting clients, active/idle/used servers, and maxwait per pool (SHOW POOLS).",
    group: "pgbouncer",
    inputSchema: PgBouncerEmptySchemaBase,
    outputSchema: PgBouncerRowsOutputSchema,
    annotations,
    icons: getToolIcons("pgbouncer", annotations),
    handler: async (_params: unknown, _context: RequestContext) => {
      try {
        const rows = await executePgBouncerCommand(adapter, "SHOW POOLS");
        return { success: true, rows, count: rows.length };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_bouncer_pools" });
      }
    },
  };
}

export function createPgBouncerStatsTool(adapter: PostgresAdapter): ToolDefinition {
  const annotations = readOnly("PgBouncer Stats");
  return {
    name: "pg_bouncer_stats",
    description:
      "Inspect PgBouncer throughput, query/transaction counters, and wait time stats (SHOW STATS / STATS_TOTALS / STATS_AVERAGES).",
    group: "pgbouncer",
    inputSchema: PgBouncerStatsSchemaBase,
    outputSchema: PgBouncerRowsOutputSchema,
    annotations,
    icons: getToolIcons("pgbouncer", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { mode = "all" } = PgBouncerStatsSchema.parse(params);
        const verb: PgBouncerReadVerb =
          mode === "totals"
            ? "SHOW STATS_TOTALS"
            : mode === "averages"
              ? "SHOW STATS_AVERAGES"
              : "SHOW STATS";
        const rows = await executePgBouncerCommand(adapter, verb);
        return { success: true, rows, count: rows.length };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_bouncer_stats" });
      }
    },
  };
}

export function createPgBouncerClientsTool(adapter: PostgresAdapter): ToolDefinition {
  const annotations = readOnly("PgBouncer Clients");
  return {
    name: "pg_bouncer_clients",
    description:
      "List connected PgBouncer client sessions with optional database/user/state filters and row cap (SHOW CLIENTS).",
    group: "pgbouncer",
    inputSchema: PgBouncerClientsSchemaBase,
    outputSchema: PgBouncerRowsOutputSchema,
    annotations,
    icons: getToolIcons("pgbouncer", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { database, user, state, limit = 50 } =
          PgBouncerClientsSchema.parse(params);
        // [BOUNDARY]: Fetch unfenced rows so filtering runs before single-nonce response fencing.
        const rawRows = await executePgBouncerCommand(
          adapter,
          "SHOW CLIENTS",
          undefined,
          { fence: false },
        );
        const result = filterAndLimitRows(
          rawRows,
          { database, user, state },
          limit,
        );
        const nonce = createResponseFenceNonce();
        return {
          success: true,
          ...result,
          rows: result.rows.map((r) => sanitizePgBouncerRow(r, nonce)),
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_bouncer_clients" });
      }
    },
  };
}

export function createPgBouncerServersTool(adapter: PostgresAdapter): ToolDefinition {
  const annotations = readOnly("PgBouncer Servers");
  return {
    name: "pg_bouncer_servers",
    description:
      "List PgBouncer backend PostgreSQL server connections with optional database/state filters (SHOW SERVERS).",
    group: "pgbouncer",
    inputSchema: PgBouncerServersSchemaBase,
    outputSchema: PgBouncerRowsOutputSchema,
    annotations,
    icons: getToolIcons("pgbouncer", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { database, state, limit = 50 } =
          PgBouncerServersSchema.parse(params);
        const rawRows = await executePgBouncerCommand(
          adapter,
          "SHOW SERVERS",
          undefined,
          { fence: false },
        );
        const result = filterAndLimitRows(
          rawRows,
          { database, state },
          limit,
        );
        const nonce = createResponseFenceNonce();
        return {
          success: true,
          ...result,
          rows: result.rows.map((r) => sanitizePgBouncerRow(r, nonce)),
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_bouncer_servers" });
      }
    },
  };
}

export function createPgBouncerDatabasesTool(adapter: PostgresAdapter): ToolDefinition {
  const annotations = readOnly("PgBouncer Databases");
  return {
    name: "pg_bouncer_databases",
    description:
      "Inspect PgBouncer configured database pools, sizes, reserve pools, and paused/disabled state (SHOW DATABASES).",
    group: "pgbouncer",
    inputSchema: PgBouncerEmptySchemaBase,
    outputSchema: PgBouncerRowsOutputSchema,
    annotations,
    icons: getToolIcons("pgbouncer", annotations),
    handler: async (_params: unknown, _context: RequestContext) => {
      try {
        const rows = await executePgBouncerCommand(adapter, "SHOW DATABASES");
        return { success: true, rows, count: rows.length };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_bouncer_databases" });
      }
    },
  };
}

export function createPgBouncerListsTool(adapter: PostgresAdapter): ToolDefinition {
  const annotations = readOnly("PgBouncer Lists & Memory");
  return {
    name: "pg_bouncer_lists",
    description:
      "Inspect PgBouncer internal summary lists, slab memory allocators, and version (SHOW LISTS / MEM / VERSION).",
    group: "pgbouncer",
    inputSchema: PgBouncerEmptySchemaBase,
    outputSchema: PgBouncerListsOutputSchema,
    annotations,
    icons: getToolIcons("pgbouncer", annotations),
    handler: async (_params: unknown, _context: RequestContext) => {
      try {
        // [INVARIANT]: `SHOW LISTS` rejection fails closed; `SHOW MEM` and `SHOW VERSION` degrade to `[]`/`null`.
        const [listsRes, memRes, verRes] = await Promise.allSettled([
          executePgBouncerCommand(adapter, "SHOW LISTS", undefined, {
            fence: false,
          }),
          executePgBouncerCommand(adapter, "SHOW MEM", undefined, {
            fence: false,
          }),
          executePgBouncerCommand(adapter, "SHOW VERSION", undefined, {
            fence: false,
          }),
        ]);
        if (listsRes.status === "rejected") {
          throw listsRes.reason;
        }
        if (memRes.status === "rejected") {
          logger.debug("PgBouncer SHOW MEM unavailable during pg_bouncer_lists", {
            error: sanitizeLogText(
              memRes.reason instanceof Error
                ? memRes.reason.message
                : String(memRes.reason),
            ),
          });
        }
        if (verRes.status === "rejected") {
          logger.debug("PgBouncer SHOW VERSION unavailable during pg_bouncer_lists", {
            error: sanitizeLogText(
              verRes.reason instanceof Error
                ? verRes.reason.message
                : String(verRes.reason),
            ),
          });
        }
        const nonce = createResponseFenceNonce();
        const versionRow =
          verRes.status === "fulfilled" && verRes.value[0] !== undefined
            ? sanitizePgBouncerRow(verRes.value[0], nonce)
            : undefined;
        const versionVal =
          versionRow !== undefined
            ? Object.values(versionRow).find((v) => typeof v === "string") ?? null
            : null;
        return {
          success: true,
          version: versionVal,
          lists: listsRes.value.map((r) => sanitizePgBouncerRow(r, nonce)),
          memory:
            memRes.status === "fulfilled"
              ? memRes.value.map((r) => sanitizePgBouncerRow(r, nonce))
              : [],
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_bouncer_lists" });
      }
    },
  };
}

export function createPgBouncerConfigTool(adapter: PostgresAdapter): ToolDefinition {
  const annotations = readOnlySensitive("PgBouncer Config");
  return {
    name: "pg_bouncer_config",
    description:
      "Inspect active PgBouncer configuration settings with sensitive auth/key values redacted (SHOW CONFIG). Pass pattern to filter by key substring and reduce payload size (~15K tokens unfiltered).",
    group: "pgbouncer",
    inputSchema: PgBouncerConfigSchemaBase,
    outputSchema: PgBouncerRowsOutputSchema,
    annotations,
    icons: getToolIcons("pgbouncer", annotations),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { pattern } = PgBouncerConfigSchema.parse(params);
        const rawRows = await executePgBouncerCommand(
          adapter,
          "SHOW CONFIG",
          undefined,
          { fence: false },
        );
        const redacted = redactPgBouncerConfigRows(rawRows);
        const needle = pattern?.trim().toLowerCase() ?? "";
        const filtered =
          needle !== ""
            ? redacted.filter((r) =>
                cellToString(r["key"]).toLowerCase().includes(needle),
              )
            : redacted;
        const nonce = createResponseFenceNonce();
        return {
          success: true,
          rows: filtered.map((r) => sanitizePgBouncerRow(r, nonce)),
          count: filtered.length,
        };
      } catch (err) {
        return formatHandlerErrorResponse(err, { tool: "pg_bouncer_config" });
      }
    },
  };
}
