import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { ZodType } from "zod";
import { logger } from "../utils/logger.js";
import { isRecord } from "../utils/type-guards.js";
import type {
  ToolDefinition,
  ResourceDefinition,
  PromptDefinition,
  ToolAnnotations,
  ToolIcon,
} from "../types/index.js";
import { getAuthContext } from "../auth/auth-context.js";
import { getRequiredScope } from "../auth/scope-map.js";
import { requireScope } from "../auth/middleware.js";
import type { DatabaseAdapter } from "./database-adapter.js";

export function registerAdapterTools(
  adapter: DatabaseAdapter,
  server: McpServer,
  enabledTools: Set<string>,
): void {
  const tools = adapter.getToolDefinitions();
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
  const record = isRecord(result) ? result : {};
  const enriched = JSON.stringify({ ...record, _meta: { tokenEstimate: 0 } });
  const tokenEstimate = Math.ceil(Buffer.byteLength(enriched, "utf8") / 4);
  const finalText = enriched.replace(
    '"tokenEstimate":0',
    `"tokenEstimate":${String(tokenEstimate)}`,
  );
  return {
    content: [{ type: "text" as const, text: finalText }],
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
  const enriched = JSON.stringify({
    ...errorResult,
    _meta: { tokenEstimate: 0 },
  });
  const tokenEstimate = Math.ceil(Buffer.byteLength(enriched, "utf8") / 4);
  const finalText = enriched.replace(
    '"tokenEstimate":0',
    `"tokenEstimate":${String(tokenEstimate)}`,
  );
  return {
    content: [{ type: "text" as const, text: finalText }],
    structuredContent: errorResult,
    isError: true,
  };
}

function formatPlainToolResult(result: unknown): {
  content: { type: "text"; text: string }[];
} {
  if (typeof result === "object" && result !== null) {
    const withMeta = JSON.stringify(
      { ...result, _meta: { tokenEstimate: 0 } },
      null,
      2,
    );
    const tokenEstimate = Math.ceil(Buffer.byteLength(withMeta, "utf8") / 4);
    const finalText = withMeta.replace(
      '"tokenEstimate": 0',
      `"tokenEstimate": ${String(tokenEstimate)}`,
    );
    return { content: [{ type: "text" as const, text: finalText }] };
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
          requireScope(authCtx, getRequiredScope(tool.name));
        }

        const context = adapter.createContext(
          undefined,
          server,
          extractProgressToken(extra),
        );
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

export function registerSinglePrompt(
  adapter: DatabaseAdapter,
  server: McpServer,
  prompt: PromptDefinition,
): void {
  server.registerPrompt(
    prompt.name,
    { description: prompt.description },
    async (providedArgs) => {
      const context = adapter.createContext();
      const args = (providedArgs ?? {}) as Record<string, string>;
      const result = await prompt.handler(args, context);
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
    },
  );
}
