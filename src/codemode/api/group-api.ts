/**
 * postgres-mcp - Code Mode Group API Generator
 *
 * Dynamic API generator for tool groups. Creates methods for each tool
 * in the group, wires up method aliases, and adds special wrapper
 * functions for text (soundex/metaphone) and performance groups.
 * [BOUNDARY]: Every inner `pg.*` call enforces per-tool `authorizeToolCall` +
 * `isCodeMode: true` context; `analyzeTable` enforces `assertWriteAllowedInContext` and 63-byte `PG_IDENT_RE`.
 */

import type { PostgresAdapter } from "../../adapters/postgresql/postgres-adapter.js";
import type { RequestContext, ToolDefinition } from "../../types/index.js";
import type { AuditInterceptor } from "../../audit/index.js";
import { getAuthContext } from "../../auth/auth-context.js";
import { authorizeToolCall } from "../../auth/scope-enforcement.js";
import {
  exceedsMaxToolInputElements,
  MAX_TOOL_INPUT_ELEMENTS,
} from "../../adapters/mcp-registry.js";
import { ValidationError } from "../../types/index.js";
import { assertWriteAllowedInContext } from "../readonly-context.js";
import { getCodeModeProgressContext } from "../progress-context.js";
import { METHOD_ALIASES } from "./maps.js";
import { normalizeParams, hasAliasSpecificMapping } from "./normalize.js";
import {
  asOptionalString,
  asRecordArray,
  isRecord,
} from "../../utils/type-guards.js";
import { executeWithToolMetrics } from "../../adapters/mcp-metrics-helpers.js";
import { formatHandlerErrorResponse } from "../../adapters/postgresql/tools/core/error-helpers.js";
import { sanitizeLogText } from "../../utils/log-sanitizer.js";

function buildCodeModeContext(adapter: PostgresAdapter): RequestContext {
  const cmProgress = getCodeModeProgressContext();
  const context = adapter.createContext(
    undefined,
    cmProgress?.server,
    cmProgress?.progressToken,
  );
  if (cmProgress?.sendNotification !== undefined) {
    context.sendNotification = cmProgress.sendNotification;
  }
  if (cmProgress?.signal !== undefined) {
    context.signal = cmProgress.signal;
  }
  context.isCodeMode = true;
  return context;
}

function registerTextWrappers(
  api: Record<string, (...args: unknown[]) => Promise<unknown>>,
): void {
  const fuzzyMatchFn = api["fuzzyMatch"];
  if (fuzzyMatchFn === undefined) return;
  api["soundex"] = async (...args: unknown[]) => {
    if (exceedsMaxToolInputElements(args, MAX_TOOL_INPUT_ELEMENTS)) {
      throw new ValidationError(
        `Tool input for soundex exceeds maximum element count (${String(MAX_TOOL_INPUT_ELEMENTS)})`,
      );
    }
    const normalized = normalizeParams("soundex", args);
    const params = isRecord(normalized) ? normalized : {};
    return fuzzyMatchFn({ ...params, method: "soundex" });
  };
  api["metaphone"] = async (...args: unknown[]) => {
    if (exceedsMaxToolInputElements(args, MAX_TOOL_INPUT_ELEMENTS)) {
      throw new ValidationError(
        `Tool input for metaphone exceeds maximum element count (${String(MAX_TOOL_INPUT_ELEMENTS)})`,
      );
    }
    const normalized = normalizeParams("metaphone", args);
    const params = isRecord(normalized) ? normalized : {};
    return fuzzyMatchFn({ ...params, method: "metaphone" });
  };
}

function parseTableAndSchema(arg0: unknown): {
  tableName: string;
  schemaName: string;
  error?: string;
} {
  let tableName = "";
  let schemaName = "public";

  if (typeof arg0 === "string") {
    if (arg0.includes(".")) {
      const parts = arg0.split(".", 3);
      if (parts.length !== 2 || !parts[0] || !parts[1]) {
        return {
          tableName: "",
          schemaName: "public",
          error: `Invalid schema-qualified table name '${sanitizeLogText(arg0.slice(0, 128))}'. Expected 'schema.table' with non-empty segments.`,
        };
      }
      schemaName = parts[0];
      tableName = parts[1];
    } else {
      tableName = arg0;
    }
    return { tableName, schemaName };
  }

  if (isRecord(arg0)) {
    const tableVal = arg0["table"] ?? arg0["name"];
    if (typeof tableVal === "string") {
      if (tableVal.includes(".")) {
        const parts = tableVal.split(".", 3);
        if (parts.length !== 2 || !parts[0] || !parts[1]) {
          return {
            tableName: "",
            schemaName: "public",
            error: `Invalid schema-qualified table name '${sanitizeLogText(tableVal.slice(0, 128))}'. Expected 'schema.table' with non-empty segments.`,
          };
        }
        schemaName = parts[0];
        tableName = parts[1];
      } else {
        tableName = tableVal;
      }
    }
    if (arg0["schema"] !== undefined && typeof arg0["schema"] !== "string") {
      return { tableName: "", schemaName: "", error: "Validation error: schema must be a string." };
    }
    const schemaVal = asOptionalString(arg0["schema"]);
    if (schemaVal !== undefined) {
      if (typeof tableVal === "string" && tableVal.includes(".")) {
        const parts = tableVal.split(".", 3);
        if (parts.length !== 2 || parts[0] !== schemaVal) {
          return {
            tableName: "",
            schemaName: "",
            error: `Conflicting schema '${sanitizeLogText(schemaVal.slice(0, 64))}' and qualified table '${sanitizeLogText(tableVal.slice(0, 128))}'.`,
          };
        }
      } else {
        schemaName = schemaVal;
      }
    }
  }
  return { tableName, schemaName };
}

const DAY_DURATION_RE = /^(\d+)\s+days?\s+(.+)$/i;
const PG_IDENT_RE = /^[a-zA-Z_][a-zA-Z0-9_$]*$/;
const PG_PREFIX_RE = /^pg_/;
const HYPHEN_RE = /-/g;
const SNAKE_CAMEL_RE = /_([a-z])/g;

function parseMinSecondsArg(
  args: unknown[],
): { ok: true; minSeconds: number } | { ok: false; error: string } {
  if (args.length === 0 || args[0] === undefined) {
    return { ok: true, minSeconds: 5 };
  }
  const arg0 = args[0];
  if (typeof arg0 === "number") {
    return Number.isFinite(arg0) && arg0 >= 0
      ? { ok: true, minSeconds: arg0 }
      : { ok: false, error: "Threshold seconds must be a finite number >= 0" };
  }
  if (isRecord(arg0)) {
    const rawKey =
      arg0["seconds"] !== undefined
        ? arg0["seconds"]
        : arg0["threshold"] !== undefined
          ? arg0["threshold"]
          : arg0["minSeconds"] !== undefined
            ? arg0["minSeconds"]
            : arg0["minDuration"];
    if (rawKey === undefined) return { ok: true, minSeconds: 5 };
    return typeof rawKey === "number" && Number.isFinite(rawKey) && rawKey >= 0
      ? { ok: true, minSeconds: rawKey }
      : { ok: false, error: "Threshold seconds must be a finite number >= 0" };
  }
  return { ok: false, error: "Threshold seconds must be a finite number >= 0" };
}

function registerLongRunningQueriesWrapper(
  api: Record<string, (...args: unknown[]) => Promise<unknown>>,
  statActivityFn: (...args: unknown[]) => Promise<unknown>,
): void {
  api["longRunningQueries"] = async (...args: unknown[]) => {
    const parsed = parseMinSecondsArg(args);
    if (!parsed.ok) {
      return {
        success: false,
        error: parsed.error,
        code: "VALIDATION_ERROR",
        category: "validation",
        suggestion:
          "Provide a finite non-negative number (e.g., 5 or { seconds: 5 })",
        recoverable: false,
      };
    }
    const threshold = parsed.minSeconds;

    const rawResult = await statActivityFn({ includeIdle: false });
    if (isRecord(rawResult) && rawResult["success"] === false) {
      return rawResult;
    }
    const connections = isRecord(rawResult)
      ? asRecordArray(rawResult["connections"])
      : [];
    const longRunning = connections.filter((conn) => {
      const duration = conn["duration"];
      if (typeof duration !== "string") return false;
      const trimmed = duration.trim();
      const isNeg = trimmed.startsWith("-");
      const unsigned = isNeg ? trimmed.slice(1) : trimmed;
      const dayMatch = DAY_DURATION_RE.exec(unsigned);
      const days = dayMatch ? Number.parseInt(dayMatch[1] ?? "0", 10) : 0;
      const timePart = dayMatch ? (dayMatch[2] ?? "") : unsigned;
      const parts = timePart.split(":");
      if (parts.length < 3) return false;
      const absSeconds =
        days * 86400 +
        Number.parseInt(parts[0] ?? "0", 10) * 3600 +
        Number.parseInt(parts[1] ?? "0", 10) * 60 +
        Number.parseFloat(parts[2] ?? "0");
      return (isNeg ? -absSeconds : absSeconds) >= threshold;
    });
    return {
      longRunningQueries: longRunning,
      count: longRunning.length,
      threshold: `${String(threshold)} seconds`,
    };
  };
  api["runningQueries"] = api["longRunningQueries"];
}

function validateAnalyzeTarget(
  schemaName: string,
  tableName: string,
): Record<string, unknown> | null {
  if (tableName === "") {
    return {
      success: false,
      error: "Table name required",
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion:
        'Call pg.performance.analyzeTable("table_name") or pg.performance.analyzeTable({ table: "name", schema: "public" })',
      recoverable: false,
      usage:
        'pg.performance.analyzeTable("table_name") or pg.performance.analyzeTable({ table: "name", schema: "public" })',
    };
  }
  if (
    !PG_IDENT_RE.test(schemaName) ||
    !PG_IDENT_RE.test(tableName) ||
    Buffer.byteLength(schemaName, "utf8") > 63 ||
    Buffer.byteLength(tableName, "utf8") > 63
  ) {
    return {
      success: false,
      error: `Invalid schema or table identifier: ${sanitizeLogText(`${schemaName}.${tableName}`.slice(0, 128))}`,
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion:
        "Use valid PostgreSQL identifiers (letters, digits, underscores, max 63 bytes)",
      recoverable: false,
    };
  }
  return null;
}

function createAnalyzeTableMethod(
  adapter: PostgresAdapter,
  auditInterceptor?: AuditInterceptor | null,
): (...args: unknown[]) => Promise<unknown> {
  return async (...args: unknown[]): Promise<unknown> => {
    assertWriteAllowedInContext("analyzeTable");
    if (exceedsMaxToolInputElements(args, MAX_TOOL_INPUT_ELEMENTS)) {
      throw new ValidationError(
        `Tool input for analyzeTable exceeds maximum element count (${String(MAX_TOOL_INPUT_ELEMENTS)})`,
      );
    }
    const { tableName, schemaName, error: parseError } = parseTableAndSchema(args[0]);
    if (parseError !== undefined) {
      return {
        success: false,
        error: parseError,
        code: "VALIDATION_ERROR",
        category: "validation",
        suggestion:
          'Call pg.performance.analyzeTable("table_name") or pg.performance.analyzeTable({ table: "name", schema: "public" })',
        recoverable: false,
      };
    }
    const authCtx = getAuthContext();
    if (authCtx?.authenticated) {
      authorizeToolCall(
        authCtx,
        "pg_analyze",
        { table: tableName, schema: schemaName },
        typeof adapter.getConnectedDatabaseName === "function"
          ? adapter.getConnectedDatabaseName()
          : "postgres",
      );
    }
    const validationErr = validateAnalyzeTarget(schemaName, tableName);
    if (validationErr !== null) return validationErr;

    const qualifiedName = `"${schemaName}"."${tableName}"`;
    const runAnalyze = async (): Promise<Record<string, unknown>> => {
      await adapter.executeQuery(`ANALYZE ${qualifiedName}`);
      return {
        success: true,
        message: `ANALYZE completed on ${qualifiedName}`,
        hint: "Table statistics updated for query planner optimization.",
      };
    };

    try {
      if (auditInterceptor) {
        const context = buildCodeModeContext(adapter);
        return await auditInterceptor.around(
          "pg_analyze",
          { table: tableName, schema: schemaName },
          context.requestId,
          runAnalyze,
          { logAs: "pg_execute_code" },
        );
      }
      return await executeWithToolMetrics(
        "pg_analyze",
        { table: tableName, schema: schemaName },
        runAnalyze,
      );
    } catch (error: unknown) {
      return formatHandlerErrorResponse(error, {
        tool: "pg_analyze",
        table: tableName,
        schema: schemaName,
      });
    }
  };
}

function registerPerformanceWrappers(
  adapter: PostgresAdapter,
  api: Record<string, (...args: unknown[]) => Promise<unknown>>,
  auditInterceptor?: AuditInterceptor | null,
  allowedTools?: ReadonlySet<string> | null,
): void {
  const locksFn = api["locks"];
  if (locksFn !== undefined) {
    api["blockingQueries"] = async () => locksFn({ showBlocked: true });
  }

  const statActivityFn = api["statActivity"];
  if (statActivityFn !== undefined) {
    registerLongRunningQueriesWrapper(api, statActivityFn);
  }

  if (allowedTools !== null && allowedTools !== undefined && !allowedTools.has("pg_analyze")) {
    return;
  }

  api["analyzeTable"] = createAnalyzeTableMethod(adapter, auditInterceptor);
}

async function invokeGroupTool(
  adapter: PostgresAdapter,
  groupName: string,
  tool: ToolDefinition,
  normMethodName: string,
  args: unknown[],
  auditInterceptor?: AuditInterceptor | null,
  defaultOverrides?: Record<string, unknown>,
): Promise<unknown> {
  if (exceedsMaxToolInputElements(args, MAX_TOOL_INPUT_ELEMENTS)) {
    throw new ValidationError(
      `Tool input for ${tool.name} exceeds maximum element count (${String(MAX_TOOL_INPUT_ELEMENTS)})`,
    );
  }
  const rawNormalized = normalizeParams(normMethodName, args, groupName) ?? {};
  const normalizedParams =
    defaultOverrides !== undefined && isRecord(rawNormalized)
      ? { ...defaultOverrides, ...rawNormalized }
      : rawNormalized;
  if (
    (defaultOverrides !== undefined || args.length > 1) &&
    exceedsMaxToolInputElements(normalizedParams, MAX_TOOL_INPUT_ELEMENTS)
  ) {
    throw new ValidationError(
      `Tool input for ${tool.name} exceeds maximum element count (${String(MAX_TOOL_INPUT_ELEMENTS)})`,
    );
  }
  const authCtx = getAuthContext();
  if (authCtx?.authenticated) {
    authorizeToolCall(
      authCtx,
      tool,
      normalizedParams,
      typeof adapter.getConnectedDatabaseName === "function"
        ? adapter.getConnectedDatabaseName()
        : "postgres",
    );
  }
  const context = buildCodeModeContext(adapter);

  if (auditInterceptor) {
    return auditInterceptor.around(
      tool.name,
      normalizedParams,
      context.requestId,
      () => tool.handler(normalizedParams, context),
      { logAs: "pg_execute_code" },
    );
  }
  return executeWithToolMetrics(tool.name, normalizedParams, () =>
    tool.handler(normalizedParams, context),
  );
}

export function createGroupApi(
  adapter: PostgresAdapter,
  groupName: string,
  tools: ToolDefinition[],
  auditInterceptor?: AuditInterceptor | null,
  allowedTools?: ReadonlySet<string> | null,
): Record<string, (...args: unknown[]) => Promise<unknown>> {
  const api: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
  const toolByMethod = new Map<string, ToolDefinition>();

  for (const tool of tools) {
    const methodName = toolNameToMethodName(tool.name, groupName);
    toolByMethod.set(methodName, tool);
    api[methodName] = async (...args: unknown[]) =>
      invokeGroupTool(adapter, groupName, tool, methodName, args, auditInterceptor);
  }

  const aliases = METHOD_ALIASES[groupName];
  if (aliases !== undefined) {
    for (const [aliasName, canonicalName] of Object.entries(aliases)) {
      const targetTool = toolByMethod.get(canonicalName);
      if (targetTool === undefined) continue;
      const directionOverride =
        groupName === "stats" && (aliasName === "lag" || aliasName === "lead")
          ? { direction: aliasName }
          : undefined;
      const hasAliasMap = hasAliasSpecificMapping(
        aliasName,
        canonicalName,
        groupName,
      );
      if (directionOverride !== undefined || hasAliasMap) {
        const normMethodName = hasAliasMap ? aliasName : canonicalName;
        api[aliasName] = async (...args: unknown[]) =>
          invokeGroupTool(
            adapter,
            groupName,
            targetTool,
            normMethodName,
            args,
            auditInterceptor,
            directionOverride,
          );
      } else if (api[canonicalName] !== undefined) {
        api[aliasName] = api[canonicalName];
      }
    }
  }

  if (groupName === "text") registerTextWrappers(api);
  if (groupName === "performance") {
    registerPerformanceWrappers(adapter, api, auditInterceptor, allowedTools);
  }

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
  let name = toolName.replace(PG_PREFIX_RE, "");

  const groupPrefix = groupName.replace(HYPHEN_RE, "_") + "_";
  if (name.startsWith(groupPrefix)) {
    name = name.substring(groupPrefix.length);
  }

  return name.replace(SNAKE_CAMEL_RE, (_, letter: string) =>
    letter.toUpperCase(),
  );
}
