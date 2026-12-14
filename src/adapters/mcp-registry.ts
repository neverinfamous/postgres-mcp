import {
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
  type ToolCallback,
} from "@modelcontextprotocol/server";
import { performance } from "node:perf_hooks";
import { ZodType } from "zod";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { isRecord } from "../utils/type-guards.js";
import {
  estimateJsonTokens,
  estimatePayloadTokens,
  estimateTokens,
} from "../utils/tokens.js";
import { metrics } from "../observability/index.js";
import {
  ValidationError,
  type ToolDefinition,
  type ResourceDefinition,
  type ToolAnnotations,
  type ToolIcon,
  type RequestContext,
} from "../types/index.js";
import { getAuthContext } from "../auth/auth-context.js";
import { registerToolScopeMetadata } from "../auth/scope-map.js";
import {
  authorizeResourceRead,
  authorizeToolCall,
} from "../auth/scope-enforcement.js";
import { isOAuthError } from "../auth/errors.js";
import type { DatabaseAdapter } from "./database-adapter.js";

export {
  registerAdapterPrompts,
  registerSinglePrompt,
} from "./mcp-prompt-registry.js";

export const MAX_TOOL_INPUT_ELEMENTS = 25_000;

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
    const values = Object.values(current);
    count += values.length;
    if (count > maxElements) return true;
    for (const val of values) {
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
  registerToolScopeMetadata(tools);
  let registered = 0;

  const registeredNames: string[] = [];
  for (const tool of tools) {
    if (enabledTools.has(tool.name)) {
      registerSingleTool(adapter, server, tool);
      registeredNames.push(tool.name);
      registered++;
    }
  }
  metrics.preRegisterTools(registeredNames);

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

function serializeWithTokenEstimate(
  payload: Record<string, unknown>,
  pretty = false,
): string {
  const placeholderJson = pretty
    ? JSON.stringify({ ...payload, _meta: { tokenEstimate: 0 } }, null, 2)
    : JSON.stringify({ ...payload, _meta: { tokenEstimate: 0 } });
  const tokenEstimate = estimateTokens(placeholderJson, "json");
  return pretty
    ? JSON.stringify({ ...payload, _meta: { tokenEstimate } }, null, 2)
    : JSON.stringify({ ...payload, _meta: { tokenEstimate } });
}

function formatStructuredToolResult(result: unknown): {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
} {
  const record = isRecord(result) ? result : {};
  return {
    content: [
      { type: "text" as const, text: serializeWithTokenEstimate(record) },
    ],
    structuredContent: record,
  };
}

function formatToolErrorResult(
  error: unknown,
  hasOutputSchema: boolean,
): {
  content: { type: "text"; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError: true;
} {
  const errorMessage = error instanceof Error ? error.message : String(error);
  if (!hasOutputSchema) {
    return {
      content: [{ type: "text" as const, text: `Error: ${errorMessage}` }],
      isError: true,
    };
  }
  const errorResult = {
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
          typeof result === "string" ? result : JSON.stringify(result, null, 2),
      },
    ],
  };
}

async function executeWithFallbackMetrics(
  tool: ToolDefinition,
  args: unknown,
  context: RequestContext,
): Promise<unknown> {
  const start = performance.now();
  const inputTokens =
    args !== undefined && args !== null ? estimateJsonTokens(args) : 0;
  try {
    const result = await tool.handler(args, context);
    const failed = isRecord(result) && result["success"] === false;
    const errCat =
      failed && typeof result["category"] === "string"
        ? result["category"]
        : undefined;
    metrics.recordToolCall(
      tool.name,
      Math.round(performance.now() - start),
      !failed,
      inputTokens,
      estimatePayloadTokens(result),
      errCat,
    );
    return result;
  } catch (err: unknown) {
    metrics.recordToolCall(
      tool.name,
      Math.round(performance.now() - start),
      false,
      inputTokens,
      0,
    );
    throw err;
  }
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
        : await executeWithFallbackMetrics(tool, args, context);

      return hasOutputSchema
        ? formatStructuredToolResult(result)
        : formatPlainToolResult(result);
    } catch (error: unknown) {
      return formatToolErrorResult(error, hasOutputSchema);
    }
  };

  server.registerTool(tool.name, toolOptions, callback);
}

export function registerAdapterResources(
  adapter: DatabaseAdapter,
  server: McpServer,
): void {
  const resources = adapter.getResourceDefinitions();
  metrics.preRegisterResources(resources.map((r) => r.uri));
  for (const resource of resources) {
    registerSingleResource(adapter, server, resource);
  }
  logger.info(
    `Registered ${String(resources.length)} resources from ${adapter.name}`,
    { module: "SERVER" },
  );
}

export function registerSingleResource(
  adapter: DatabaseAdapter,
  server: McpServer,
  resource: ResourceDefinition,
): void {
  // [BOUNDARY]: Fail-closed "private" default prevents shared intermediary caching of DB/audit resources.
  const cacheScope = resource.cacheScope ?? "private";
  const cacheHint = {
    ...(resource.ttlMs !== undefined ? { ttlMs: resource.ttlMs } : {}),
    cacheScope,
  };

  server.registerResource(
    resource.name,
    resource.uri,
    {
      description: resource.description,
      mimeType: resource.mimeType ?? "application/json",
      ...(resource.annotations && { annotations: resource.annotations }),
      cacheHint,
    },
    async (uri: URL) => {
      const uriStr = uri.toString();
      const authCtx = getAuthContext();
      if (authCtx?.authenticated) {
        try {
          authorizeResourceRead(
            authCtx,
            uriStr,
            adapter.getConnectedDatabaseName(),
          );
        } catch (err: unknown) {
          if (isOAuthError(err)) {
            throw new ProtocolError(
              ProtocolErrorCode.InvalidRequest,
              `Forbidden: ${sanitizeLogText(err.message)}`,
            );
          }
          throw err;
        }
      }
      const context = adapter.createContext();
      const result = await resource.handler(uriStr, context);
      const text =
        typeof result === "string" ? result : JSON.stringify(result, null, 2);
      metrics.recordResourceRead(uriStr, Buffer.byteLength(text, "utf8"));
      return {
        contents: [
          {
            uri: uriStr,
            mimeType: resource.mimeType ?? "application/json",
            text,
            ...(resource.annotations && {
              annotations: resource.annotations,
            }),
          },
        ],
        ...(resource.ttlMs !== undefined ? { ttlMs: resource.ttlMs } : {}),
        cacheScope,
      };
    },
  );
}
