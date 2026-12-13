/**
 * postgres-mcp - MCP `resources/subscribe` & `resources/unsubscribe` Handlers
 */

import {
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
} from "@modelcontextprotocol/server";
import type { SubscriptionManager } from "./subscription-manager.js";
import { isRecord } from "../utils/type-guards.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { getAuthContext } from "../auth/auth-context.js";
import {
  authorizeResourceRead,
  authorizeToolCall,
} from "../auth/scope-enforcement.js";
import { isOAuthError } from "../auth/errors.js";

const VALID_TABLE_URI_RE =
  /^postgres:\/\/table\/(?:([a-zA-Z_][a-zA-Z0-9_$]{0,62})\.)?([a-zA-Z_][a-zA-Z0-9_$]{0,62})$/;

function extractSessionId(ctx: {
  sessionId?: string;
  http?: { req?: { headers?: unknown } };
}): string {
  if (ctx.sessionId !== undefined && ctx.sessionId !== "") {
    return ctx.sessionId;
  }
  const headers = ctx.http?.req?.headers;
  if (isRecord(headers)) {
    const getter = headers["get"];
    if (typeof getter === "function") {
      const val: unknown = Reflect.apply(getter, headers, ["mcp-session-id"]);
      if (typeof val === "string" && val !== "") {
        return val;
      }
    } else {
      const val = headers["mcp-session-id"];
      if (typeof val === "string" && val !== "") {
        return val;
      }
    }
  }
  return "default";
}

export function parseTableResourceTarget(
  uri: string,
): { schema?: string; table: string } | null {
  const match = VALID_TABLE_URI_RE.exec(uri);
  if (!match) return null;
  const schema = match[1];
  const table = match[2];
  if (!table) return null;
  return schema !== undefined ? { schema, table } : { table };
}

export function isSubscribableUri(uri: string): boolean {
  if (
    uri === "postgres://schema" ||
    uri === "postgres://tables" ||
    uri === "postgres://health"
  ) {
    return true;
  }
  return VALID_TABLE_URI_RE.test(uri);
}

function enforceSubscriptionScope(
  uri: string,
  getConnectedDatabase?: () => string | undefined,
): void {
  const authCtx = getAuthContext();
  if (!authCtx?.authenticated) return;
  try {
    const tableTarget = parseTableResourceTarget(uri);
    if (tableTarget !== null) {
      authorizeToolCall(
        authCtx,
        "pg_describe_table",
        {
          table: tableTarget.table,
          ...(tableTarget.schema !== undefined
            ? { schema: tableTarget.schema }
            : {}),
        },
        getConnectedDatabase?.(),
      );
      return;
    }
    authorizeResourceRead(authCtx, uri, getConnectedDatabase?.());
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

export function setupSubscriptions(
  server: McpServer,
  subscriptionManager: SubscriptionManager,
  getConnectedDatabase?: () => string | undefined,
): void {
  server.server.setRequestHandler("resources/subscribe", (request, ctx) => {
    const uri = request.params.uri;
    const sessionId = extractSessionId(ctx);

    if (!isSubscribableUri(uri)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Resource ${sanitizeLogText(uri)} is not subscribable`,
      );
    }

    enforceSubscriptionScope(uri, getConnectedDatabase);

    subscriptionManager.registerSessionServer(sessionId, server);
    subscriptionManager.subscribe(uri, sessionId);
    return {};
  });

  server.server.setRequestHandler("resources/unsubscribe", (request, ctx) => {
    const uri = request.params.uri;
    const sessionId = extractSessionId(ctx);

    enforceSubscriptionScope(uri, getConnectedDatabase);

    subscriptionManager.unsubscribe(uri, sessionId);
    return {};
  });
}
