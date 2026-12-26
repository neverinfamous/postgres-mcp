/**
 * [INTENT]: MCP tool/resource registration with pre-dispatch input bounds,
 * OAuth scope enforcement, nonce fencing, and private cache defaults.
 */
import {
  type McpServer,
  type ToolCallback,
} from "@modelcontextprotocol/server";
import { ZodType } from "zod";
import { logger } from "../utils/logger.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  sanitizeLogText,
} from "../utils/log-sanitizer.js";
import { redactPgSqlLiterals } from "../utils/pg-sql-redactor.js";
import { isRecord } from "../utils/type-guards.js";
import { metrics } from "../observability/index.js";
import { executeToolDefinitionWithMetrics } from "./mcp-metrics-helpers.js";
import {
  ErrorCategory,
  PostgresMcpError,
  ValidationError,
  type ToolDefinition,
  type ToolAnnotations,
  type ToolIcon,
  type RequestContext,
} from "../types/index.js";
import { getAuthContext } from "../auth/auth-context.js";
import { registerToolScopeMetadata } from "../auth/scope-map.js";
import { authorizeToolCall } from "../auth/scope-enforcement.js";
import { InsufficientScopeError } from "../auth/errors.js";
import type { DatabaseAdapter } from "./database-adapter.js";
import { serializeWithTokenEstimate } from "./mcp-resource-registry.js";

export {
  registerAdapterPrompts,
  registerSinglePrompt,
} from "./mcp-prompt-registry.js";
export {
  registerAdapterResources,
  registerSingleResource,
  serializeWithTokenEstimate,
} from "./mcp-resource-registry.js";

export const MAX_TOOL_INPUT_ELEMENTS = 25_000;

// [BOUNDARY]: Pre-dispatch DoS bound (25,000 elements) with cycle-safe traversal before Zod parsing.
export function exceedsMaxToolInputElements(
  input: unknown,
  maxElements = MAX_TOOL_INPUT_ELEMENTS,
): boolean {
  if (input === null || typeof input !== "object") {
    return false;
  }
  const seen = new Set<object>();
  const stack: object[] = [input];
  let count = 0;

  while (stack.length > 0) {
    const current = stack.pop();
    if (!current || seen.has(current)) continue;
    seen.add(current);

    if (Array.isArray(current)) {
      count += current.length;
      if (count > maxElements) return true;
      for (const rawItem of current as readonly unknown[]) {
        if (rawItem !== null && typeof rawItem === "object") {
          stack.push(rawItem);
        }
      }
      continue;
    }

    if (!isRecord(current)) continue;
    for (const key in current) {
      if (!Object.hasOwn(current, key)) continue;
      count++;
      if (count > maxElements) return true;
      const val = current[key];
      if (val !== null && typeof val === "object") {
        stack.push(val);
      }
    }
  }

  return false;
}

export function registerAdapterTools(
  adapter: DatabaseAdapter,
  server: McpServer,
  enabledTools: Set<string>,
): void {
  const tools = adapter.getToolDefinitions();
  // [INVARIANT]: Register scope metadata for all adapter tools before enabledTools filtering so indirect/Code Mode dispatch preserves OAuth scope floors.
  registerToolScopeMetadata(tools);
  metrics.preRegisterTools(tools.map((t) => t.name));
  let registered = 0;

  for (const tool of tools) {
    if (enabledTools.has(tool.name)) {
      registerSingleTool(adapter, server, tool);
      registered++;
    }
  }

  logger.info(
    `Registered ${String(registered)}/${String(tools.length)} tools from ${adapter.name}`,
    { module: "SERVER" },
  );
}

function extractProgressToken(extra: unknown): string | number | undefined {
  if (!isRecord(extra)) return undefined;
  const mcpReq = isRecord(extra["mcpReq"]) ? extra["mcpReq"] : undefined;
  const meta = isRecord(mcpReq?.["_meta"])
    ? mcpReq["_meta"]
    : isRecord(extra["_meta"])
      ? extra["_meta"]
      : undefined;
  if (!meta) return undefined;
  const token = meta["progressToken"];
  if (typeof token === "string") {
    return token.length > 0 ? token : undefined;
  }
  if (typeof token === "number") {
    return Number.isFinite(token) ? token : undefined;
  }
  return undefined;
}

function extractAbortSignal(extra: unknown): AbortSignal | undefined {
  if (!isRecord(extra)) return undefined;
  const mcpReq = isRecord(extra["mcpReq"]) ? extra["mcpReq"] : undefined;
  const candidate = mcpReq?.["signal"] ?? extra["signal"];
  return candidate instanceof AbortSignal ? candidate : undefined;
}

function extractSendNotification(
  extra: unknown,
): RequestContext["sendNotification"] | undefined {
  if (!isRecord(extra)) return undefined;
  const mcpReq = isRecord(extra["mcpReq"]) ? extra["mcpReq"] : undefined;
  const notifyFn = mcpReq?.["notify"];
  if (typeof notifyFn === "function") {
    return async (notification) => {
      await Promise.resolve(Reflect.apply(notifyFn, mcpReq, [notification]));
    };
  }
  const fn = extra["sendNotification"];
  if (typeof fn !== "function") return undefined;
  return async (notification) => {
    await Promise.resolve(Reflect.apply(fn, extra, [notification]));
  };
}

function buildToolOptions(tool: ToolDefinition): {
  description: string;
  title?: string;
  inputSchema?: ZodType;
  outputSchema?: ZodType;
  annotations?: ToolAnnotations;
  icons?: ToolIcon[];
} {
  const toolOptions: {
    description: string;
    title?: string;
    inputSchema?: ZodType;
    outputSchema?: ZodType;
    annotations?: ToolAnnotations;
    icons?: ToolIcon[];
  } = { description: tool.description };

  if (tool.annotations?.title) toolOptions.title = tool.annotations.title;
  if (tool.inputSchema instanceof ZodType) {
    toolOptions.inputSchema = tool.inputSchema;
  }
  if (tool.outputSchema instanceof ZodType) {
    toolOptions.outputSchema = tool.outputSchema;
  }
  if (tool.annotations) toolOptions.annotations = tool.annotations;
  if (tool.icons && tool.icons.length > 0) toolOptions.icons = tool.icons;
  return toolOptions;
}

function formatStructuredToolResult(result: unknown): {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
} {
  if (!isRecord(result)) {
    logger.warn("Structured tool returned non-object result; emitting empty object", {
      receivedType: result === null ? "null" : typeof result,
    });
  }
  const record = isRecord(result) ? result : {};
  return {
    content: [
      { type: "text" as const, text: serializeWithTokenEstimate(record) },
    ],
    structuredContent: record,
  };
}

const MAX_ERROR_SCAN_CHARS = 8192;

function formatFencedErrorText(raw: string, nonce?: string): string {
  const bounded =
    raw.length > MAX_ERROR_SCAN_CHARS ? raw.slice(0, MAX_ERROR_SCAN_CHARS) : raw;
  return fenceUntrustedContent(
    sanitizeLogText(redactPgSqlLiterals(bounded)),
    4096,
    nonce,
  );
}

function formatToolErrorResult(
  error: unknown,
  hasOutputSchema: boolean,
): {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError: true;
} {
  const nonce = createResponseFenceNonce();
  const rawMessage = error instanceof Error ? error.message : String(error);
  const errorMessage = formatFencedErrorText(rawMessage, nonce);
  if (!hasOutputSchema) {
    return {
      content: [{ type: "text" as const, text: `Error: ${errorMessage}` }],
      isError: true,
    };
  }
  const errorResult =
    error instanceof InsufficientScopeError
      ? {
          success: false,
          error: errorMessage,
          code: error.code,
          category: ErrorCategory.AUTHORIZATION,
          recoverable: false,
        }
      : error instanceof PostgresMcpError
        ? {
            success: false,
            error: errorMessage,
            code: error.code,
            category: error.category,
            ...(error.suggestion !== undefined
              ? { suggestion: formatFencedErrorText(error.suggestion, nonce) }
              : {}),
            recoverable: error.recoverable,
          }
        : {
            success: false,
            error: errorMessage,
            code: "INTERNAL_ERROR",
            category: "internal",
            recoverable: false,
          };
  return {
    content: [
      { type: "text" as const, text: serializeWithTokenEstimate(errorResult) },
    ],
    structuredContent: errorResult,
    isError: true,
  };
}

function formatPlainToolResult(result: unknown): {
  content: { type: "text"; text: string }[];
} {
  if (isRecord(result)) {
    return {
      content: [
        {
          type: "text" as const,
          text: serializeWithTokenEstimate(result, true),
        },
      ],
    };
  }
  return {
    content: [
      {
        type: "text" as const,
        text:
          typeof result === "string" ? result : (JSON.stringify(result, null, 2) ?? ""),
      },
    ],
  };
}

export function registerSingleTool(
  adapter: DatabaseAdapter,
  server: McpServer,
  tool: ToolDefinition,
): void {
  const toolOptions = buildToolOptions(tool);
  const hasOutputSchema = Boolean(tool.outputSchema);

  const callback: ToolCallback<ZodType | undefined> = async (
    args: unknown,
    extra: unknown,
  ) => {
    try {
      if (exceedsMaxToolInputElements(args)) {
        throw new ValidationError(
          `Tool input exceeds maximum element count (${String(MAX_TOOL_INPUT_ELEMENTS)})`,
        );
      }
      const authCtx = getAuthContext();
      if (authCtx?.authenticated) {
        authorizeToolCall(
          authCtx,
          tool,
          args,
          adapter.getConnectedDatabaseName(),
        );
      }

      const context = adapter.createContext(
        undefined,
        server,
        extractProgressToken(extra),
      );
      const sendNotification = extractSendNotification(extra);
      if (sendNotification !== undefined) {
        context.sendNotification = sendNotification;
      }
      const signal = extractAbortSignal(extra);
      if (signal !== undefined) {
        context.signal = signal;
      }
      const auditInterceptor = adapter.getAuditInterceptor();
      const result = auditInterceptor
        ? await auditInterceptor.around(
            tool.name,
            args,
            context.requestId,
            () => tool.handler(args, context),
          )
        : await executeToolDefinitionWithMetrics(tool, args, context);

      return hasOutputSchema
        ? formatStructuredToolResult(result)
        : formatPlainToolResult(result);
    } catch (error: unknown) {
      return formatToolErrorResult(error, hasOutputSchema);
    }
  };

  server.registerTool(tool.name, toolOptions, callback);
}
