/**
 * postgres-mcp - MCP Prompt Registration Helpers
 *
 * Wraps `server.registerPrompt` with WeakMap-memoized Zod 4 `z.strictObject()`
 * `argsSchema`s, null-prototype argument maps, and OAuth `read` scope checks.
 */

import {
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
} from "@modelcontextprotocol/server";
import { z } from "zod";
import { logger } from "../utils/logger.js";
import {
  fenceUntrustedContent,
  MAX_ERROR_SCAN_CHARS,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../utils/log-sanitizer.js";
import { ValidationError } from "../types/errors.js";
import type { PromptDefinition } from "../types/index.js";
import { getAuthContext } from "../auth/auth-context.js";
import { authorizePromptRead } from "../auth/scope-enforcement.js";
import { isOAuthError } from "../auth/errors.js";
import type { DatabaseAdapter } from "./database-adapter.js";

const MAX_PROMPT_ARG_CHARS = 16_384;
const FORBIDDEN_PROMPT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

type PromptArgsZodSchema = z.ZodObject<
  Record<string, z.ZodString | z.ZodOptional<z.ZodString>>
>;
const promptArgsSchemaCache = new WeakMap<
  PromptDefinition,
  PromptArgsZodSchema
>();

function createNullProtoShape(): Record<
  string,
  z.ZodString | z.ZodOptional<z.ZodString>
> {
  // [BOUNDARY]: Null-prototype shape blocks prototype-key pollution when building Zod strictObject schemas without `any` assertions.
  const shape: Record<string, z.ZodString | z.ZodOptional<z.ZodString>> = {};
  Object.setPrototypeOf(shape, null);
  return shape;
}

function buildPromptArgsSchema(
  prompt: PromptDefinition,
  promptArgs: NonNullable<PromptDefinition["arguments"]>,
): PromptArgsZodSchema {
  const cached = promptArgsSchemaCache.get(prompt);
  if (cached !== undefined) {
    return cached;
  }
  const shape = createNullProtoShape();
  for (const arg of promptArgs) {
    if (FORBIDDEN_PROMPT_KEYS.has(arg.name)) {
      continue;
    }
    shape[arg.name] = arg.required
      ? z.string().max(MAX_PROMPT_ARG_CHARS).describe(arg.description)
      : z
          .string()
          .max(MAX_PROMPT_ARG_CHARS)
          .optional()
          .describe(arg.description);
  }
  const built = z.strictObject(shape);
  promptArgsSchemaCache.set(prompt, built);
  return built;
}

function createNullProtoArgs(): Record<string, string> {
  // [BOUNDARY]: Null-prototype map blocks prototype pollution from untrusted MCP prompt args without `any` assertions.
  const args: Record<string, string> = {};
  Object.setPrototypeOf(args, null);
  return args;
}

function normalizePromptArgs(
  providedArgs: Record<string, unknown> | undefined,
): Record<string, string> {
  const args = createNullProtoArgs();
  if (!providedArgs) {
    return args;
  }
  for (const [key, value] of Object.entries(providedArgs)) {
    if (!FORBIDDEN_PROMPT_KEYS.has(key) && typeof value === "string") {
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
              : (JSON.stringify(result, null, 2) ?? ""),
        },
      },
    ],
  };
}

function enforcePromptScope(): void {
  const authCtx = getAuthContext();
  if (!authCtx?.authenticated) return;
  try {
    authorizePromptRead(authCtx);
  } catch (err: unknown) {
    if (isOAuthError(err)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        `Forbidden: ${sanitizeLogText(err.message).slice(0, 4096)}`,
      );
    }
    throw err;
  }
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

async function invokePromptSafely(
  prompt: PromptDefinition,
  args: Record<string, string>,
  adapter: DatabaseAdapter,
): Promise<{
  messages: {
    role: "user";
    content: { type: "text"; text: string };
  }[];
}> {
  enforcePromptScope();
  const context = adapter.createContext();
  try {
    const result = await prompt.handler(args, context);
    return formatPromptResult(result);
  } catch (err: unknown) {
    if (err instanceof ProtocolError) {
      throw err;
    }
    if (isOAuthError(err)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidRequest,
        `Forbidden: ${sanitizeLogText(err.message).slice(0, 4096)}`,
      );
    }
    if (err instanceof ValidationError) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        sanitizeLogText(err.message.slice(0, MAX_ERROR_SCAN_CHARS)).slice(
          0,
          4096,
        ),
      );
    }
    const msg = (err instanceof Error ? err.message : String(err)).slice(
      0,
      MAX_ERROR_SCAN_CHARS,
    );
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      `Prompt execution failed: ${fenceUntrustedContent(sanitizeLogText(redactPgSqlLiterals(msg)), 4096)}`,
    );
  }
}

export function registerSinglePrompt(
  adapter: DatabaseAdapter,
  server: McpServer,
  prompt: PromptDefinition,
): void {
  if (prompt.arguments && prompt.arguments.length > 0) {
    const argsSchema = buildPromptArgsSchema(prompt, prompt.arguments);
    server.registerPrompt(
      prompt.name,
      { description: prompt.description, argsSchema },
      async (providedArgs) =>
        invokePromptSafely(prompt, normalizePromptArgs(providedArgs), adapter),
    );
    return;
  }

  server.registerPrompt(
    prompt.name,
    { description: prompt.description },
    async () => invokePromptSafely(prompt, createNullProtoArgs(), adapter),
  );
}
