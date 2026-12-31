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
import { getCodeModeProgressContext } from "../progress-context.js";
import { METHOD_ALIASES } from "./maps.js";
import { normalizeParams, hasAliasSpecificMapping } from "./normalize.js";
import { registerPerformanceWrappers } from "./performance-wrappers.js";
import { isRecord } from "../../utils/type-guards.js";
import { executeWithToolMetrics } from "../../adapters/mcp-metrics-helpers.js";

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

const PG_PREFIX_RE = /^pg_/;
const HYPHEN_RE = /-/g;
const SNAKE_CAMEL_RE = /_([a-z])/g;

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
      ? { ...rawNormalized, ...defaultOverrides }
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
    registerPerformanceWrappers(
      adapter,
      api,
      buildCodeModeContext,
      auditInterceptor,
      allowedTools,
    );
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
