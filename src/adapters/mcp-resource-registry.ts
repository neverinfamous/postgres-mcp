/**
 * postgres-mcp - MCP Resource Registration Helpers
 *
 * [INTENT]: Wraps `server.registerResource` with OAuth scope enforcement,
 * bounded SQL-redacted nonce-fenced errors, `_meta.tokenEstimate` serialization,
 * and fail-closed `cacheScope: "private"` + `ttlMs: 0` defaults.
 */

import {
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
} from "@modelcontextprotocol/server";
import { logger } from "../utils/logger.js";
import {
  fenceUntrustedContent,
  sanitizeLogText,
} from "../utils/log-sanitizer.js";
import { redactPgSqlLiterals } from "../utils/pg-sql-redactor.js";
import { getResourceIcons } from "../utils/icons.js";
import { isRecord } from "../utils/type-guards.js";
import { estimateTokens } from "../utils/tokens.js";
import { metrics } from "../observability/index.js";
import { normalizeResourceMetricUri } from "./mcp-metrics-helpers.js";
import type { ResourceDefinition } from "../types/index.js";
import { getAuthContext } from "../auth/auth-context.js";
import { authorizeResourceRead } from "../auth/scope-enforcement.js";
import { isOAuthError } from "../auth/errors.js";
import type { DatabaseAdapter } from "./database-adapter.js";

const MAX_ERROR_SCAN_CHARS = 8192;

function formatFencedErrorText(raw: string): string {
  const bounded =
    raw.length > MAX_ERROR_SCAN_CHARS ? raw.slice(0, MAX_ERROR_SCAN_CHARS) : raw;
  return fenceUntrustedContent(
    sanitizeLogText(redactPgSqlLiterals(bounded)),
    4096,
  );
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

export function registerAdapterResources(
  adapter: DatabaseAdapter,
  server: McpServer,
): void {
  const resources = adapter.getResourceDefinitions();
  metrics.preRegisterResources(
    resources.map((r) => normalizeResourceMetricUri(r.uri)),
  );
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
          `Forbidden: ${sanitizeLogText(err.message).slice(0, 4096)}`,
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
        `Forbidden: ${sanitizeLogText(err.message).slice(0, 4096)}`,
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
