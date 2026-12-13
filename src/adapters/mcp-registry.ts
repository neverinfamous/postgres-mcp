import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z, ZodType } from "zod";
import { logger } from "../utils/logger.js";
import { isRecord } from "../utils/type-guards.js";
import type {
  ToolDefinition,
  ResourceDefinition,
  PromptDefinition,
  ToolAnnotations,
  ToolIcon,
  RequestContext,
} from "../types/index.js";
import { getAuthContext } from "../auth/auth-context.js";
import { registerToolScopeMetadata } from "../auth/scope-map.js";
import {
  authorizePromptRead,
  authorizeResourceRead,
  authorizeToolCall,
} from "../auth/scope-enforcement.js";
import type { DatabaseAdapter } from "./database-adapter.js";

export function registerAdapterTools(
  adapter: DatabaseAdapter,
  server: McpServer,
  enabledTools: Set<string>,
): void {
  const tools = adapter.getToolDefinitions();
  registerToolScopeMetadata(tools);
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
  const meta = extra["_meta"];
  if (!isRecord(meta)) return undefined;
  const token = meta["progressToken"];
  return typeof token === "string" || typeof token === "number"
    ? token
    : undefined;
}

function extractSendNotification(
  extra: unknown,
): RequestContext["sendNotification"] | undefined {
  if (!isRecord(extra)) return undefined;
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
  const tokenEstimate = Math.ceil(
    Buffer.byteLength(placeholderJson, "utf8") / 4,
  );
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

export function registerSingleTool(
  adapter: DatabaseAdapter,
  server: McpServer,
  tool: ToolDefinition,
): void {
  const toolOptions = buildToolOptions(tool);
  const hasOutputSchema = Boolean(tool.outputSchema);

  server.registerTool(
    tool.name,
    toolOptions,
    async (args: unknown, extra: unknown) => {
      try {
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
        const auditInterceptor = adapter.getAuditInterceptor();
        const result = auditInterceptor
          ? await auditInterceptor.around(
              tool.name,
              args,
              context.requestId,
              () => tool.handler(args, context),
            )
          : await tool.handler(args, context);

        return hasOutputSchema
          ? formatStructuredToolResult(result)
          : formatPlainToolResult(result);
      } catch (error: unknown) {
        return formatToolErrorResult(error, hasOutputSchema);
      }
    },
  );
}

export function registerAdapterResources(
  adapter: DatabaseAdapter,
  server: McpServer,
): void {
  const resources = adapter.getResourceDefinitions();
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
  server.registerResource(
    resource.name,
    resource.uri,
    {
      description: resource.description,
      mimeType: resource.mimeType ?? "application/json",
      ...(resource.annotations && { annotations: resource.annotations }),
    },
    async (uri: URL) => {
      const authCtx = getAuthContext();
      if (authCtx?.authenticated) {
        authorizeResourceRead(
          authCtx,
          uri.toString(),
          adapter.getConnectedDatabaseName(),
        );
      }
      const context = adapter.createContext();
      const result = await resource.handler(uri.toString(), context);
      return {
        contents: [
          {
            uri: uri.toString(),
            mimeType: resource.mimeType ?? "application/json",
            text:
              typeof result === "string"
                ? result
                : JSON.stringify(result, null, 2),
            ...(resource.annotations && {
              annotations: resource.annotations,
            }),
          },
        ],
      };
    },
  );
}

export function registerAdapterPrompts(
  adapter: DatabaseAdapter,
  server: McpServer,
): void {
  const prompts = adapter.getPromptDefinitions();
  for (const prompt of prompts) {
    registerSinglePrompt(adapter, server, prompt);
  }
  logger.info(
    `Registered ${String(prompts.length)} prompts from ${adapter.name}`,
    { module: "SERVER" },
  );
}

function buildPromptArgsSchema(
  promptArgs: NonNullable<PromptDefinition["arguments"]>,
): Record<string, z.ZodString | z.ZodOptional<z.ZodString>> {
  const schema: Record<string, z.ZodString | z.ZodOptional<z.ZodString>> = {};
  for (const arg of promptArgs) {
    schema[arg.name] = arg.required
      ? z.string().describe(arg.description)
      : z.string().optional().describe(arg.description);
  }
  return schema;
}

function normalizePromptArgs(
  providedArgs: Record<string, unknown> | undefined,
): Record<string, string> {
  const args: Record<string, string> = {};
  if (!providedArgs) {
    return args;
  }
  for (const [key, value] of Object.entries(providedArgs)) {
    if (typeof value === "string") {
      args[key] = value;
    }
  }
  return args;
}

function formatPromptResult(result: unknown): {
  messages: {
    role: "user";
    content: { type: "text"; text: string };
  }[];
} {
  return {
    messages: [
      {
        role: "user" as const,
        content: {
          type: "text" as const,
          text:
            typeof result === "string"
              ? result
              : JSON.stringify(result, null, 2),
        },
      },
    ],
  };
}

export function registerSinglePrompt(
  adapter: DatabaseAdapter,
  server: McpServer,
  prompt: PromptDefinition,
): void {
  if (prompt.arguments && prompt.arguments.length > 0) {
    const argsSchema = buildPromptArgsSchema(prompt.arguments);
    server.registerPrompt(
      prompt.name,
      { description: prompt.description, argsSchema },
      async (providedArgs) => {
        const authCtx = getAuthContext();
        if (authCtx?.authenticated) {
          authorizePromptRead(authCtx);
        }
        const context = adapter.createContext();
        const result = await prompt.handler(
          normalizePromptArgs(providedArgs),
          context,
        );
        return formatPromptResult(result);
      },
    );
    return;
  }

  server.registerPrompt(
    prompt.name,
    { description: prompt.description },
    async () => {
      const authCtx = getAuthContext();
      if (authCtx?.authenticated) {
        authorizePromptRead(authCtx);
      }
      const context = adapter.createContext();
      const result = await prompt.handler({}, context);
      return formatPromptResult(result);
    },
  );
}
