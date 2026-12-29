/**
 * postgres-mcp - MCP SDK v2.5.0 Server Options & Sanitized Diagnostics Logger
 *
 * [INTENT]: Centralizes `McpServer` construction options across primary (stdio)
 * and per-session/stateless HTTP servers, routing internal `@modelcontextprotocol/server`
 * diagnostics through `postgres-mcp`'s secret-redacted stderr logger.
 */

import type { McpServerOptions, SdkLogger } from "@modelcontextprotocol/server";
import type { SkillCatalog } from "@modelcontextprotocol/server/ext/skills";
import { MAX_TOOL_INPUT_ELEMENTS } from "../adapters/mcp-registry.js";
import { logger } from "../utils/logger.js";
import {
  redactSensitiveValue,
  sanitizeLogText,
} from "../utils/log-sanitizer.js";

/** Maximum number of variadic SDK diagnostic arguments formatted per call. */
export const MAX_SDK_LOG_ARGS = 16;

/** Maximum character length of a formatted SDK diagnostic message. */
export const MAX_SDK_LOG_CHARS = 4096;

const TRUNCATED_SUFFIX = "...[truncated]";

function safeSanitizedStringify(value: unknown): string {
  try {
    const redacted = redactSensitiveValue(value);
    const json = JSON.stringify(redacted);
    return typeof json === "string" ? sanitizeLogText(json) : String(redacted);
  } catch {
    return "[Unserializable]";
  }
}

function formatSdkArg(arg: unknown): string {
  if (typeof arg === "string") return sanitizeLogText(arg);
  if (arg instanceof Error) {
    const msg = arg.message ? `${arg.name}: ${arg.message}` : arg.name;
    return sanitizeLogText(msg);
  }
  if (
    typeof arg === "number" ||
    typeof arg === "boolean" ||
    typeof arg === "bigint" ||
    typeof arg === "symbol" ||
    arg === null ||
    arg === undefined
  ) {
    return String(arg);
  }
  return safeSanitizedStringify(arg);
}

function formatSdkArgs(args: readonly unknown[]): string {
  if (args.length === 0) return "";
  const limit = Math.min(args.length, MAX_SDK_LOG_ARGS);
  const parts: string[] = [];
  for (let i = 0; i < limit; i++) {
    parts.push(formatSdkArg(args[i]));
  }
  if (args.length > MAX_SDK_LOG_ARGS) {
    parts.push(`[+${String(args.length - MAX_SDK_LOG_ARGS)} more args]`);
  }
  const joined = parts.join(" ");
  if (joined.length <= MAX_SDK_LOG_CHARS) {
    return joined;
  }
  return `${joined.slice(0, MAX_SDK_LOG_CHARS - TRUNCATED_SUFFIX.length)}${TRUNCATED_SUFFIX}`;
}

/**
 * [INVARIANT]: Frozen module-level singleton avoids per-request closure allocation
 * in stateless HTTP requests while routing all SDK warnings/debug logs exclusively
 * through sanitized stderr output.
 */
export const SDK_LOGGER: SdkLogger = Object.freeze({
  debug(...args: unknown[]): void {
    if (!logger.isLevelEnabled("debug")) return;
    logger.debug(formatSdkArgs(args), {
      module: "SERVER",
      code: "MCP_SDK",
    });
  },
  warn(...args: unknown[]): void {
    if (!logger.isLevelEnabled("warning")) return;
    logger.warning(formatSdkArgs(args), {
      module: "SERVER",
      code: "MCP_SDK",
    });
  },
});

export interface BuildSdkServerOptionsParams {
  instructions: string;
  stateless?: boolean | undefined;
  openTelemetry?: boolean | undefined;
  skillCatalog?: SkillCatalog | null | undefined;
}

/**
 * Build `McpServer` constructor options shared by stdio and HTTP session servers.
 */
export function buildSdkServerOptions(
  params: BuildSdkServerOptionsParams,
): McpServerOptions {
  const stateless = params.stateless === true;
  return {
    capabilities: {
      logging: {},
      prompts: {},
      resources: stateless ? {} : { subscribe: true },
    },
    instructions: params.instructions,
    logger: SDK_LOGGER,
    cacheHints: {
      "tools/list": { ttlMs: 300_000, cacheScope: "private" },
      "prompts/list": { ttlMs: 300_000, cacheScope: "private" },
      "resources/list": { ttlMs: 300_000, cacheScope: "private" },
      "resources/templates/list": { ttlMs: 300_000, cacheScope: "private" },
      "server/discover": { ttlMs: 300_000, cacheScope: "private" },
    },
    maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS,
    ...(params.openTelemetry === true ? { openTelemetry: true } : {}),
    ...(params.skillCatalog != null
      ? { extensions: [params.skillCatalog] }
      : {}),
  };
}
