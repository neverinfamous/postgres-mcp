/**
 * [INTENT]: MCP tool/resource registration with pre-dispatch input bounds,
 * OAuth scope enforcement, nonce fencing, and private cache defaults.
 */
import {
  ProtocolError,
  ProtocolErrorCode,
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
import { getResourceIcons } from "../utils/icons.js";
import { isRecord } from "../utils/type-guards.js";
import { estimateTokens } from "../utils/tokens.js";
import { metrics } from "../observability/index.js";
import {
  executeToolDefinitionWithMetrics,
  normalizeResourceMetricUri,
} from "./mcp-metrics-helpers.js";
import {
  ErrorCategory,
  PostgresMcpError,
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
import { InsufficientScopeError, isOAuthError } from "../auth/errors.js";
import type { DatabaseAdapter } from "./database-adapter.js";

export {
  registerAdapterPrompts,
  registerSinglePrompt,
} from "./mcp-prompt-registry.js";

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

export function serializeWithTokenEstimate(
  payload: Record<string, unknown>,
  pretty = false,
): string {
  // [INVARIANT]: Append _meta last so lastIndexOf() splices the outer envelope field in one pass.
  let envelope: Record<string, unknown>;
  if (Object.hasOwn(payload, "_meta")) {
    const { _meta: _ignored, ...rest } = payload;
    envelope = { ...rest, _meta: { tokenEstimate: 0 } };
  } else {
    envelope = { ...payload, _meta: { tokenEstimate: 0 } };
  }
  const placeholderJson = pretty
    ? JSON.stringify(envelope, null, 2)
    : JSON.stringify(envelope);
  const tokenEstimate = estimateTokens(placeholderJson, "json");
  const needle = pretty ? '"tokenEstimate": 0' : '"tokenEstimate":0';
  const idx = placeholderJson.lastIndexOf(needle);
  if (idx === -1) return placeholderJson;
  const replacement = pretty
    ? `"tokenEstimate": ${String(tokenEstimate)}`
    : `"tokenEstimate":${String(tokenEstimate)}`;
  return `${placeholderJson.slice(0, idx)}${replacement}${placeholderJson.slice(idx + needle.length)}`;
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

export function registerAdapterResources(
  adapter: DatabaseAdapter,
  server: McpServer,
): void {
  const resources = adapter.getResourceDefinitions();
  metrics.preRegisterResources(resources.map((r) => normalizeResourceMetricUri(r.uri)));
  for (const resource of resources) {
    registerSingleResource(adapter, server, resource);
  }
  logger.info(
    `Registered ${String(resources.length)} resources from ${adapter.name}`,
    { module: "SERVER" },
  );
}

async function invokeResourceSafely(
  adapter: DatabaseAdapter,
  resource: ResourceDefinition,
  uriStr: string,
): Promise<string> {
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
  let result: unknown;
  try {
    result = await resource.handler(uriStr, context);
  } catch (err: unknown) {
    if (err instanceof ProtocolError) {
      throw err;
    }
    if (isOAuthError(err)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        `Forbidden: ${sanitizeLogText(err.message)}`,
      );
    }
    const msg = err instanceof Error ? err.message : String(err);
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      `Resource read failed: ${formatFencedErrorText(msg)}`,
    );
  }
  return typeof result === "string"
    ? result
    : isRecord(result)
      ? serializeWithTokenEstimate(result, true)
      : (JSON.stringify(result, null, 2) ?? "");
}

export function registerSingleResource(
  adapter: DatabaseAdapter,
  server: McpServer,
  resource: ResourceDefinition,
): void {
  // [BOUNDARY]: Fail-closed "private" + explicit ttlMs=0 defaults prevent shared intermediary caching of DB/audit resources.
  const cacheScope = resource.cacheScope ?? "private";
  const ttlMs = resource.ttlMs ?? 0;
  const cacheHint = {
    ttlMs,
    cacheScope,
  };

  server.registerResource(
    resource.name,
    resource.uri,
    {
      description: resource.description,
      mimeType: resource.mimeType ?? "application/json",
      icons: getResourceIcons(resource.uri),
      ...(resource.annotations && { annotations: resource.annotations }),
      cacheHint,
    },
    async (uri: URL) => {
      const uriStr = uri.toString();
      const text = await invokeResourceSafely(adapter, resource, uriStr);
      metrics.recordResourceRead(
        normalizeResourceMetricUri(uriStr),
        Buffer.byteLength(text, "utf8"),
      );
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
        ttlMs,
        cacheScope,
      };
    },
  );
}
