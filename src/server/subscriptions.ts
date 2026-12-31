/**
 * postgres-mcp - MCP `resources/subscribe` & `resources/unsubscribe` Handlers
 */

import {
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
} from "@modelcontextprotocol/server";
import type { DatabaseAdapter } from "../adapters/database-adapter.js";
import {
  parseTableResourceTarget,
  type SubscriptionManager,
} from "./subscription-manager.js";
import { isRecord } from "../utils/type-guards.js";
import {
  MAX_ERROR_SCAN_CHARS,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../utils/log-sanitizer.js";
import { logger } from "../utils/logger.js";
import { getAuthContext } from "../auth/auth-context.js";
import {
  authorizeResourceRead,
  authorizeToolCall,
} from "../auth/scope-enforcement.js";
import { isOAuthError } from "../auth/errors.js";

export { parseTableResourceTarget };

export const MAX_SUBSCRIBE_REQUEST_URI_LENGTH = 512;

export interface SetupSubscriptionsOptions {
  requireSessionId?: boolean | undefined;
}

function extractSessionId(
  ctx: {
    sessionId?: string;
    http?: { req?: { headers?: unknown } };
  },
  requireSessionId = false,
): string {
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
  if (requireSessionId) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidRequest,
      "Session ID required for resource subscriptions",
    );
  }
  return "default";
}

export function isSubscribableUri(uri: string): boolean {
  // [BOUNDARY]: `postgres://insights` is strictly pull-only (per-principal
  // `cacheScope: "private"`) so `resources/subscribe` never leaks activity across tenants.
  if (
    uri === "postgres://schema" ||
    uri === "postgres://tables" ||
    uri === "postgres://health"
  ) {
    return true;
  }
  return parseTableResourceTarget(uri) !== null;
}

// [BOUNDARY]: Delegate postgres://table/* to pg_describe_table so granular schema/table tokens succeed; run before isSubscribableUri to block unauthorized URI probing.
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

function hasUnsafeUriChars(uri: string): boolean {
  for (let i = 0; i < uri.length; i++) {
    const code = uri.charCodeAt(i);
    if (code <= 0x20 || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return /\s/.test(uri);
}

/**
 * Validate raw resource subscription URIs before authz or handler logic so
 * empty, overlong, whitespace/control-char, fragment, or malformed URIs
 * consistently return `InvalidParams` instead of `Forbidden` or silent no-ops.
 */
// [BOUNDARY]: Run ahead of `enforceSubscriptionScope` on both subscribe and unsubscribe.
export function rejectInvalidResourceUri(uri: string): void {
  if (
    uri.length === 0 ||
    uri.length > MAX_SUBSCRIBE_REQUEST_URI_LENGTH ||
    hasUnsafeUriChars(uri) ||
    uri.includes("#")
  ) {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Invalid resource URI",
    );
  }
  try {
    new URL(uri);
  } catch {
    throw new ProtocolError(
      ProtocolErrorCode.InvalidParams,
      "Invalid resource URI",
    );
  }
}

export function setupSubscriptions(
  server: McpServer,
  subscriptionManager: SubscriptionManager,
  getConnectedDatabase?: () => string | undefined,
  options?: SetupSubscriptionsOptions,
): void {
  const requireSessionId = options?.requireSessionId === true;

  server.server.setRequestHandler("resources/subscribe", (request, ctx) => {
    const uri = request.params.uri;
    rejectInvalidResourceUri(uri);

    enforceSubscriptionScope(uri, getConnectedDatabase);

    if (!isSubscribableUri(uri)) {
      throw new ProtocolError(
        ProtocolErrorCode.InvalidParams,
        `Resource ${sanitizeLogText(uri)} is not subscribable`,
      );
    }

    const sessionId = extractSessionId(ctx, requireSessionId);
    subscriptionManager.subscribe(uri, sessionId);
    subscriptionManager.registerSessionServer(sessionId, server);
    return {};
  });

  server.server.setRequestHandler("resources/unsubscribe", (request, ctx) => {
    const uri = request.params.uri;
    rejectInvalidResourceUri(uri);

    enforceSubscriptionScope(uri, getConnectedDatabase);

    const sessionId = extractSessionId(ctx, requireSessionId);
    subscriptionManager.unsubscribe(uri, sessionId);
    return {};
  });
}

// [INVARIANT]: Joins only `connected | error | version | database` (excluding volatile metrics) so `resources/updated` fires only on health/connection transitions.
async function computeHealthFingerprint(
  adapter: DatabaseAdapter,
): Promise<string> {
  const health = adapter.isConnected()
    ? await adapter.getHealth()
    : { connected: false, error: "Not connected" };
  const dbName =
    typeof health.details?.["database"] === "string"
      ? health.details["database"]
      : "";
  return `${String(health.connected)}|${health.error ?? ""}|${health.version ?? ""}|${dbName}`;
}

// [BOUNDARY]: Redact SQL literals over a +512 lookahead window before capping to 8192 chars.
function logHealthPollFailure(error: unknown): void {
  const rawError = (
    error instanceof Error ? error.message : String(error)
  ).slice(0, MAX_ERROR_SCAN_CHARS);
  logger.warn("Health subscription poll failed", {
    module: "RESOURCES",
    error: sanitizeLogText(redactPgSqlLiterals(rawError)).slice(0, 8192),
  });
}

/**
 * Poll `postgres://health` only when at least one subscriber is active,
 * emitting notifications only when connection/health status changes after
 * the initial baseline tick of each subscription cycle.
 *
 * [SIDE-EFFECT]: Registers an `onSubscriptionChange` listener and an unref'd
 * `setInterval` timer while subscribers are present.
 * @returns Disposer that removes the subscription listener and stops polling.
 */
export function startHealthSubscriptionPoller(
  adapter: DatabaseAdapter,
  subscriptionManager: SubscriptionManager,
  intervalMs = 60_000,
): () => void {
  let lastFingerprint: string | null = null;
  let inFlight = false;
  let timer: NodeJS.Timeout | null = null;
  // [INVARIANT]: Incremented in `stopTimer()` so an in-flight poll started in an
  // earlier cycle is ignored even if a rapid unsubscribe/re-subscribe restarts
  // `timer` before `computeHealthFingerprint()` resolves.
  let pollGeneration = 0;

  const stopTimer = (): void => {
    if (timer !== null) {
      clearInterval(timer);
      timer = null;
    }
    pollGeneration += 1;
    lastFingerprint = null;
  };

  const pollOnce = (): void => {
    if (!subscriptionManager.hasSubscribers("postgres://health")) {
      stopTimer();
      return;
    }
    if (inFlight) return;
    inFlight = true;
    const generation = pollGeneration;

    void (async () => {
      try {
        const fp = await computeHealthFingerprint(adapter);
        if (timer === null || generation !== pollGeneration) {
          return;
        }
        if (lastFingerprint === null) {
          lastFingerprint = fp;
          return;
        }
        if (fp !== lastFingerprint) {
          lastFingerprint = fp;
          await subscriptionManager.notifyResourceUpdated("postgres://health");
        }
      } catch (error: unknown) {
        logHealthPollFailure(error);
      } finally {
        inFlight = false;
      }
    })();
  };

  const startTimer = (): void => {
    if (timer !== null) return;
    timer = setInterval(pollOnce, intervalMs);
    timer.unref();
  };

  if (subscriptionManager.hasSubscribers("postgres://health")) {
    startTimer();
  }

  const unsubscribeListener = subscriptionManager.onSubscriptionChange(
    (uri, hasSubscribers) => {
      if (uri !== "postgres://health") return;
      if (hasSubscribers) {
        startTimer();
      } else {
        stopTimer();
      }
    },
  );

  return () => {
    unsubscribeListener();
    stopTimer();
  };
}
