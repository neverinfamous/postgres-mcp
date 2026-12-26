/**
 * PostgreSQL Admin Tools — Runtime MCP Server Configuration
 *
 * Allows getting or dynamically updating runtime MCP server settings
 * (currently `logLevel`) without restarting the process.
 */

import type {
  RequestContext,
  ToolAnnotations,
  ToolDefinition,
} from "../../../../types/index.js";
import { ValidationError } from "../../../../types/index.js";
import { getAuthContext } from "../../../../auth/auth-context.js";
import { InsufficientScopeError } from "../../../../auth/errors.js";
import { SCOPES, hasScope } from "../../../../auth/scopes.js";
import { assertWriteAllowedInContext } from "../../../../codemode/readonly-context.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { redactInlineSecrets } from "../../../../utils/log-sanitizer.js";
import { logger, type LogLevel } from "../../../../utils/logger.js";
import {
  ServerConfigOutputSchema,
  ServerConfigSchema,
  ServerConfigSchemaBase,
} from "../../schemas/index.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";

const VALID_LOG_LEVEL_MAP = new Map<string, LogLevel>([
  ["debug", "debug"],
  ["info", "info"],
  ["notice", "notice"],
  ["warning", "warning"],
  ["error", "error"],
  ["critical", "critical"],
  ["alert", "alert"],
  ["emergency", "emergency"],
]);

const SERVER_CONFIG_ANNOTATIONS: ToolAnnotations = {
  title: "Server Configuration",
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
  sensitiveHint: true,
};

function handleServerConfig(params: unknown): Record<string, unknown> {
  const authCtx = getAuthContext();
  // [INVARIANT]: Enforce admin scope before parsing params so both action "get" and "set" reject non-admin callers.
  if (authCtx?.authenticated && !hasScope(authCtx.scopes, SCOPES.ADMIN)) {
    return formatHandlerErrorResponse(
      new InsufficientScopeError([SCOPES.ADMIN]),
      { tool: "pg_server_config" },
    );
  }

  try {
    const parsed = ServerConfigSchema.parse(params ?? {});
    if (parsed.action === "get") {
      return {
        success: true,
        config: {
          logLevel: logger.getLevel(),
        },
      };
    }

    assertWriteAllowedInContext("pg_server_config");

    if (parsed.setting !== "logLevel" || !parsed.value) {
      throw new ValidationError(
        'Missing setting or value for set action. Provide setting: "logLevel" and a valid level.',
      );
    }

    const resolvedLevel = VALID_LOG_LEVEL_MAP.get(
      parsed.value.trim().toLowerCase(),
    );
    if (resolvedLevel === undefined) {
      const safeReflected = redactInlineSecrets(parsed.value).slice(0, 32);
      throw new ValidationError(
        `Invalid log level '${safeReflected}'. Must be one of: ${[...VALID_LOG_LEVEL_MAP.keys()].join(", ")}`,
      );
    }

    logger.setLevel(resolvedLevel);
    logger.info(
      `Runtime log level updated to ${resolvedLevel} via pg_server_config`,
    );

    return {
      success: true,
      config: { logLevel: resolvedLevel },
      message: `Log level successfully updated to ${resolvedLevel}`,
    };
  } catch (err: unknown) {
    return formatHandlerErrorResponse(err, { tool: "pg_server_config" });
  }
}

export function createServerConfigTool(): ToolDefinition {
  return {
    name: "pg_server_config",
    description:
      "Get or update runtime MCP server configuration values without restarting. Currently supports reading and updating logLevel.",
    group: "admin",
    inputSchema: ServerConfigSchemaBase,
    outputSchema: ServerConfigOutputSchema,
    annotations: SERVER_CONFIG_ANNOTATIONS,
    icons: getToolIcons("admin", SERVER_CONFIG_ANNOTATIONS),
    handler: (params: unknown, _context: RequestContext) =>
      Promise.resolve(handleServerConfig(params)),
  };
}
