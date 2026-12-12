/**
 * postgres-mcp - Code Mode Group API Generator
 *
 * Dynamic API generator for tool groups. Creates methods for each tool
 * in the group, wires up method aliases, and adds special wrapper
 * functions for text (soundex/metaphone) and performance groups.
 */

import type { PostgresAdapter } from "../../adapters/postgresql/postgres-adapter.js";
import type { ToolDefinition } from "../../types/index.js";
import type { AuditInterceptor } from "../../audit/index.js";
import { METHOD_ALIASES } from "./maps.js";
import { normalizeParams } from "./normalize.js";
import {
  asOptionalString,
  asRecordArray,
  isRecord,
} from "../../utils/type-guards.js";

function registerTextWrappers(
  api: Record<string, (...args: unknown[]) => Promise<unknown>>,
): void {
  const fuzzyMatchFn = api["fuzzyMatch"];
  if (fuzzyMatchFn === undefined) return;
  api["soundex"] = async (...args: unknown[]) => {
    const normalized = normalizeParams("soundex", args);
    const params = isRecord(normalized) ? normalized : {};
    return fuzzyMatchFn({ ...params, method: "soundex" });
  };
  api["metaphone"] = async (...args: unknown[]) => {
    const normalized = normalizeParams("metaphone", args);
    const params = isRecord(normalized) ? normalized : {};
    return fuzzyMatchFn({ ...params, method: "metaphone" });
  };
}

function parseTableAndSchema(arg0: unknown): {
  tableName: string;
  schemaName: string;
} {
  let tableName = "";
  let schemaName = "public";

  if (typeof arg0 === "string") {
    if (arg0.includes(".")) {
      const parts = arg0.split(".");
      schemaName = parts[0] ?? "public";
      tableName = parts[1] ?? "";
    } else {
      tableName = arg0;
    }
    return { tableName, schemaName };
  }

  if (isRecord(arg0)) {
    const tableVal = arg0["table"] ?? arg0["name"];
    if (typeof tableVal === "string") {
      if (tableVal.includes(".")) {
        const parts = tableVal.split(".");
        schemaName = parts[0] ?? "public";
        tableName = parts[1] ?? "";
      } else {
        tableName = tableVal;
      }
    }
    const schemaVal = asOptionalString(arg0["schema"]);
    if (
      schemaVal !== undefined &&
      !(typeof tableVal === "string" && tableVal.includes("."))
    ) {
      schemaName = schemaVal;
    }
  }
  return { tableName, schemaName };
}

function registerPerformanceWrappers(
  adapter: PostgresAdapter,
  api: Record<string, (...args: unknown[]) => Promise<unknown>>,
): void {
  const locksFn = api["locks"];
  if (locksFn !== undefined) {
    api["blockingQueries"] = async () => locksFn({ showBlocked: true });
  }

  const statActivityFn = api["statActivity"];
  if (statActivityFn !== undefined) {
    api["longRunningQueries"] = async (...args: unknown[]) => {
      let minSeconds: number | undefined;
      const arg0 = args[0];
      if (typeof arg0 === "number") {
        minSeconds = arg0;
      } else if (isRecord(arg0)) {
        const secVal =
          arg0["seconds"] ??
          arg0["threshold"] ??
          arg0["minSeconds"] ??
          arg0["minDuration"];
        if (typeof secVal === "number") minSeconds = secVal;
      }

      const rawResult = await statActivityFn({ includeIdle: false });
      const connections = isRecord(rawResult)
        ? asRecordArray(rawResult["connections"])
        : [];
      const threshold = minSeconds ?? 5;
      const longRunning = connections.filter((conn) => {
        const duration = conn["duration"];
        if (typeof duration !== "string") return false;
        const parts = duration.split(":");
        if (parts.length < 3) return false;
        const totalSeconds =
          parseInt(parts[0] ?? "0", 10) * 3600 +
          parseInt(parts[1] ?? "0", 10) * 60 +
          parseFloat(parts[2] ?? "0");
        return totalSeconds >= threshold;
      });
      return {
        longRunningQueries: longRunning,
        count: longRunning.length,
        threshold: `${String(threshold)} seconds`,
      };
    };
    api["runningQueries"] = api["longRunningQueries"];
  }

  api["analyzeTable"] = async (...args: unknown[]): Promise<unknown> => {
    const { tableName, schemaName } = parseTableAndSchema(args[0]);
    if (tableName === "") {
      return {
        error: "Table name required",
        usage:
          'pg.performance.analyzeTable("table_name") or pg.performance.analyzeTable({ table: "name", schema: "public" })',
      };
    }
    const PG_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_$]*$/;
    if (!PG_IDENT_RE.test(schemaName) || !PG_IDENT_RE.test(tableName)) {
      return {
        success: false,
        error: `Invalid schema or table identifier: ${schemaName}.${tableName}`,
        code: "VALIDATION_ERROR",
      };
    }
    const qualifiedName = `"${schemaName}"."${tableName}"`;
    await adapter.executeQuery(`ANALYZE ${qualifiedName}`);
    return {
      success: true,
      message: `ANALYZE completed on ${qualifiedName}`,
      hint: "Table statistics updated for query planner optimization.",
    };
  };
}

/**
 * Dynamic API generator for tool groups.
 * Creates methods for each tool in the group.
 *
 * §1: When an auditInterceptor is provided, all handler calls are wrapped
 * with audit logging + pre-mutation snapshots. This closes the Code Mode
 * blindspot where sandbox tool calls previously bypassed the audit trail.
 * Each auditInterceptor.around() adds ~2ms latency per inner tool call.
 */
export function createGroupApi(
  adapter: PostgresAdapter,
  groupName: string,
  tools: ToolDefinition[],
  auditInterceptor?: AuditInterceptor | null,
): Record<string, (...args: unknown[]) => Promise<unknown>> {
  const api: Record<string, (...args: unknown[]) => Promise<unknown>> = {};

  for (const tool of tools) {
    // Convert tool name to method name
    // e.g., pg_read_query -> readQuery, pg_jsonb_extract -> extract
    const methodName = toolNameToMethodName(tool.name, groupName);

    api[methodName] = async (...args: unknown[]) => {
      // Normalize positional arguments to object parameters
      // Use empty object when no args provided to match direct tool call behavior
      const normalizedParams = normalizeParams(methodName, args) ?? {};
      const context = adapter.createContext();

      // §1: Wrap with audit interceptor when available
      if (auditInterceptor) {
        return auditInterceptor.around(
          tool.name,
          normalizedParams,
          context.requestId,
          () => tool.handler(normalizedParams, context),
          { logAs: "pg_execute_code" },
        );
      }
      return tool.handler(normalizedParams, context);
    };
  }

  // Add method aliases for this group
  const aliases = METHOD_ALIASES[groupName];
  if (aliases !== undefined) {
    for (const [aliasName, canonicalName] of Object.entries(aliases)) {
      if (api[canonicalName] !== undefined) {
        api[aliasName] = api[canonicalName];
      }
    }
  }

  // Add special wrapper functions for text & performance groups
  if (groupName === "text") registerTextWrappers(api);
  if (groupName === "performance") registerPerformanceWrappers(adapter, api);

  return api;
}

/**
 * Convert tool name to camelCase method name
 * Examples:
 *   pg_read_query (core) -> readQuery
 *   pg_jsonb_extract (jsonb) -> extract
 *   pg_vector_search (vector) -> search
 */
export function toolNameToMethodName(
  toolName: string,
  groupName: string,
): string {
  // Remove pg_ prefix
  let name = toolName.replace(/^pg_/, "");

  // Remove group prefix if present
  const groupPrefix = groupName.replace(/-/g, "_") + "_";
  if (name.startsWith(groupPrefix)) {
    name = name.substring(groupPrefix.length);
  }

  // Convert snake_case to camelCase
  return name.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase());
}
