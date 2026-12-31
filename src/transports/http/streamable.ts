/**
 * postgres-mcp - Streamable HTTP Transport Handler
 *
 * Handles Streamable HTTP (MCP protocol 2025-11-25) requests on `/mcp`.
 * Supports GET (SSE stream), POST (initialize + messages), DELETE (terminate),
 * with principal ownership verification, per-principal quotas, 30m idle timeout,
 * 24h absolute TTL, and in-flight request tracking.
 */

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { isInitializeRequest, type Transport } from "@modelcontextprotocol/server";
import { logger } from "../../utils/logger.js";
import { asOptionalString } from "../../utils/type-guards.js";
import { getAuthContext } from "../../auth/auth-context.js";
import { DEFAULTS, readBody } from "./security.js";
import { BodyReadError, validatePostContentType } from "./body-and-bind.js";
import { enforceHttpRpcScopeGuard } from "./rpc-scope-guard.js";
import {
  MAX_SESSIONS_PER_PRINCIPAL,
  MAX_STREAMABLE_SESSIONS,
  type StreamableSessionManager,
} from "./session-manager.js";
import type { HttpTransportConfig } from "./types.js";

const sessionOwners = new WeakMap<
  NodeStreamableHTTPServerTransport,
  string | null
>();
interface InFlightQuotaState {
  count: number;
  byPrincipal: Map<string, number>;
}
// [INVARIANT]: Scope in-flight session quotas per `transports` Map via WeakMap so concurrent instances never share quotas and Maps remain GC-eligible.
const inFlightByTransports = new WeakMap<
  Map<string, NodeStreamableHTTPServerTransport>,
  InFlightQuotaState
>();
function getInFlightState(
  transports: Map<string, NodeStreamableHTTPServerTransport>,
): InFlightQuotaState {
  let state = inFlightByTransports.get(transports);
  if (!state) {
    state = { count: 0, byPrincipal: new Map<string, number>() };
    inFlightByTransports.set(transports, state);
  }
  return state;
}

// [INVARIANT]: Encode principals with JSON.stringify([iss, kind, value]) and trimmed claims to prevent delimiter-collision spoofing across iss/sub/client_id and keep ownership/quota keys canonical.
function currentSessionPrincipal(): string | null {
  const authCtx = getAuthContext();
  if (!authCtx?.authenticated) {
    return null;
  }
  const iss =
    typeof authCtx.claims?.iss === "string" ? authCtx.claims.iss.trim() : "";
  const sub =
    typeof authCtx.claims?.sub === "string" ? authCtx.claims.sub.trim() : "";
  if (sub.length > 0) {
    return JSON.stringify([iss, "sub", sub]);
  }
  const clientId =
    typeof authCtx.claims?.client_id === "string"
      ? authCtx.claims.client_id.trim()
      : "";
  if (clientId.length > 0) {
    return JSON.stringify([iss, "client", clientId]);
  }
  return JSON.stringify([iss, "unknown"]);
}

function isSessionOwnerAuthorized(
  transport: NodeStreamableHTTPServerTransport,
): boolean {
  const owner = sessionOwners.get(transport);
  if (owner === undefined) {
    // Fail closed for authenticated callers; allow unauthenticated unit-test mocks injected via getTransports().
    return currentSessionPrincipal() === null;
  }
  return owner === currentSessionPrincipal();
}

function writeJsonRpcError(
  res: ServerResponse,
  statusCode: number,
  code: number,
  message: string,
  extraHeaders?: Record<string, string>,
): void {
  res.writeHead(statusCode, { "Content-Type": "application/json", ...extraHeaders });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code, message },
      id: null,
    }),
  );
}

async function dispatchTrackedSessionRequest(
  sessionId: string,
  transport: NodeStreamableHTTPServerTransport,
  req: IncomingMessage,
  res: ServerResponse,
  sessionManager: StreamableSessionManager | undefined,
  body?: unknown,
): Promise<void> {
  if (!isSessionOwnerAuthorized(transport)) {
    writeJsonRpcError(
      res,
      403,
      -32001,
      "Forbidden: Session belongs to a different principal",
    );
    return;
  }
  if (sessionManager?.isAbsoluteTtlExpired(sessionId)) {
    await sessionManager.evict(sessionId, "ttl");
    writeJsonRpcError(
      res,
      401,
      -32000,
      "Unauthorized: Session absolute TTL expired",
    );
    return;
  }
  const invoke = async (): Promise<void> => {
    // [INTENT]: Disable HTTP request/response timeouts on GET SSE streams so HTTP_REQUEST_TIMEOUT_MS does not sever long-lived connections (absolute TTL still applies).
    if (req.method === "GET") {
      req.setTimeout?.(0);
      res.setTimeout?.(0);
    }
    if (body !== undefined) {
      await transport.handleRequest(req, res, body);
    } else {
      await transport.handleRequest(req, res);
    }
  };
  if (sessionManager) {
    await sessionManager.runInFlight(sessionId, invoke);
  } else {
    await invoke();
  }
}

async function readPostBody(
  req: IncomingMessage,
  res: ServerResponse,
  maxBodySize: number,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    return { ok: true, body: await readBody(req, res, maxBodySize) };
  } catch (readError) {
    if (readError instanceof BodyReadError) {
      if (readError.kind === "payload_too_large") {
        return { ok: false };
      }
      if (readError.kind === "invalid_request") {
        writeJsonRpcError(res, 400, -32600, `Invalid Request: ${readError.message}`);
        return { ok: false };
      }
      writeJsonRpcError(res, 400, -32700, "Parse error: Invalid JSON");
      return { ok: false };
    }
    if (
      readError instanceof Error &&
      readError.message === "Payload too large"
    ) {
      return { ok: false };
    }
    writeJsonRpcError(res, 400, -32700, "Parse error: Invalid JSON");
    return { ok: false };
  }
}

async function handleNonPostRequest(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string | undefined,
  transports: Map<string, NodeStreamableHTTPServerTransport>,
  sessionManager: StreamableSessionManager | undefined,
): Promise<void> {
  if (sessionId) {
    const existing = transports.get(sessionId);
    if (existing) {
      await dispatchTrackedSessionRequest(
        sessionId,
        existing,
        req,
        res,
        sessionManager,
      );
      return;
    }
  }
  writeJsonRpcError(res, 400, -32000, "Bad Request: No valid session ID provided");
}

async function closeUninitializedTransport(
  transport: NodeStreamableHTTPServerTransport,
  initializedSessionId: string | undefined,
  reason: string,
): Promise<void> {
  if (initializedSessionId) return;
  await transport.close().catch((closeErr: unknown) => {
    logger.debug(reason, {
      error: closeErr instanceof Error ? closeErr.message : String(closeErr),
    });
  });
}

// [INVARIANT]: Reserve global and per-principal session slots synchronously before async initialize awaits to prevent concurrent quota bypass; pair with releaseInFlightSession in finally.
function tryReserveInFlightSession(
  res: ServerResponse,
  creatorPrincipal: string | null,
  transports: Map<string, NodeStreamableHTTPServerTransport>,
  sessionManager: StreamableSessionManager | undefined,
): boolean {
  const state = getInFlightState(transports);
  if (
    transports.size + state.count >= MAX_STREAMABLE_SESSIONS ||
    sessionManager?.isFull() === true
  ) {
    writeJsonRpcError(
      res,
      503,
      -32000,
      "Service Unavailable: Maximum active MCP sessions reached",
    );
    return false;
  }
  const activeForPrincipal =
    sessionManager?.getPrincipalCount(creatorPrincipal) ?? 0;
  const inFlightForPrincipal =
    creatorPrincipal !== null ? (state.byPrincipal.get(creatorPrincipal) ?? 0) : 0;
  if (activeForPrincipal + inFlightForPrincipal >= MAX_SESSIONS_PER_PRINCIPAL) {
    writeJsonRpcError(
      res,
      429,
      -32000,
      "Too Many Requests: Maximum active MCP sessions for principal reached",
    );
    return false;
  }
  state.count += 1;
  if (creatorPrincipal !== null) {
    state.byPrincipal.set(creatorPrincipal, inFlightForPrincipal + 1);
  }
  return true;
}

function releaseInFlightSession(
  transports: Map<string, NodeStreamableHTTPServerTransport>,
  creatorPrincipal: string | null,
): void {
  const state = getInFlightState(transports);
  state.count = Math.max(0, state.count - 1);
  if (creatorPrincipal !== null) {
    const remaining = (state.byPrincipal.get(creatorPrincipal) ?? 1) - 1;
    if (remaining <= 0) state.byPrincipal.delete(creatorPrincipal);
    else state.byPrincipal.set(creatorPrincipal, remaining);
  }
}

async function closeAbortedSessionTransport(
  transport: NodeStreamableHTTPServerTransport,
  initializedSessionId: string | undefined,
  transports: Map<string, NodeStreamableHTTPServerTransport>,
  sessionManager: StreamableSessionManager | undefined,
): Promise<void> {
  if (!initializedSessionId) {
    await closeUninitializedTransport(
      transport,
      initializedSessionId,
      "Failed to close aborted initialize transport",
    );
    return;
  }
  if (sessionManager) {
    sessionManager.remove(initializedSessionId);
  } else {
    transports.delete(initializedSessionId);
  }
  await transport.close().catch((closeErr: unknown) => {
    logger.debug("Failed to close aborted initialized transport", {
      error: closeErr instanceof Error ? closeErr.message : String(closeErr),
    });
  });
}

async function initializeStreamableSession(
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
  transports: Map<string, NodeStreamableHTTPServerTransport>,
  onConnect: ((transport: Transport) => void | Promise<void>) | undefined,
  sessionManager: StreamableSessionManager | undefined,
): Promise<void> {
  const creatorPrincipal = currentSessionPrincipal();
  if (!tryReserveInFlightSession(res, creatorPrincipal, transports, sessionManager)) {
    return;
  }

  let initializedSessionId: string | undefined;
  let newTransport: NodeStreamableHTTPServerTransport | undefined;
  try {
    const transport = new NodeStreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (newSessionId: string) => {
        initializedSessionId = newSessionId;
        logger.debug("Streamable HTTP session initialized", {
          sessionId: newSessionId,
        });
        sessionOwners.set(transport, creatorPrincipal);
        if (sessionManager) {
          sessionManager.register(newSessionId, transport, creatorPrincipal);
        } else {
          transports.set(newSessionId, transport);
        }
      },
    });
    newTransport = transport;
    sessionOwners.set(transport, creatorPrincipal);
    transport.onclose = () => {
      const sid = transport.sessionId ?? initializedSessionId;
      if (!sid) return;
      if (sessionManager) {
        if (transports.has(sid)) {
          logger.debug("Streamable HTTP transport closed", { sessionId: sid });
          sessionManager.remove(sid);
        }
      } else if (transports.has(sid)) {
        logger.debug("Streamable HTTP transport closed", { sessionId: sid });
        transports.delete(sid);
      }
    };
    if (onConnect) await onConnect(transport);
    await transport.handleRequest(req, res, body);
    if (initializedSessionId && sessionManager) {
      sessionManager.touch(initializedSessionId);
    }
  } catch (err: unknown) {
    if (newTransport) {
      await closeAbortedSessionTransport(
        newTransport,
        initializedSessionId,
        transports,
        sessionManager,
      );
    }
    throw err;
  } finally {
    releaseInFlightSession(transports, creatorPrincipal);
  }
  await closeUninitializedTransport(
    newTransport,
    initializedSessionId,
    "Failed to close uninitialized transport",
  );
}

async function dispatchPostSessionRequest(
  sessionId: string | undefined,
  body: unknown,
  req: IncomingMessage,
  res: ServerResponse,
  transports: Map<string, NodeStreamableHTTPServerTransport>,
  onConnect?: (transport: Transport) => void | Promise<void>,
  sessionManager?: StreamableSessionManager,
): Promise<void> {
  if (sessionId) {
    const existing = transports.get(sessionId);
    if (existing) {
      await dispatchTrackedSessionRequest(
        sessionId,
        existing,
        req,
        res,
        sessionManager,
        body,
      );
      return;
    }
  }

  if (!sessionId && isInitializeRequest(body)) {
    await initializeStreamableSession(
      req,
      res,
      body,
      transports,
      onConnect,
      sessionManager,
    );
    return;
  }

  writeJsonRpcError(res, 400, -32000, "Bad Request: No valid session ID provided");
}

/**
 * Handle Streamable HTTP requests on `/mcp`.
 */
export async function handleStreamableRequest(
  req: IncomingMessage,
  res: ServerResponse,
  config: HttpTransportConfig,
  transports: Map<string, NodeStreamableHTTPServerTransport>,
  onConnect?: (transport: Transport) => void | Promise<void>,
  sessionManager?: StreamableSessionManager,
): Promise<void> {
  const rawSessionId = req.headers["mcp-session-id"];
  if (Array.isArray(rawSessionId)) {
    writeJsonRpcError(res, 400, -32000, "Bad Request: Duplicate Mcp-Session-Id header");
    return;
  }
  if (rawSessionId?.trim() === "") {
    writeJsonRpcError(res, 400, -32000, "Bad Request: Empty Mcp-Session-Id header");
    return;
  }
  const sessionId = asOptionalString(rawSessionId);

  if (req.method !== "POST" && req.method !== "GET" && req.method !== "DELETE") {
    writeJsonRpcError(
      res,
      405,
      -32000,
      "Method Not Allowed: Only GET, POST, and DELETE are supported",
      { Allow: "GET, POST, DELETE" },
    );
    return;
  }

  if (req.method !== "POST") {
    await handleNonPostRequest(req, res, sessionId, transports, sessionManager);
    return;
  }

  if (!validatePostContentType(req, res)) {
    return;
  }

  const parsed = await readPostBody(
    req,
    res,
    config.maxBodySize ?? DEFAULTS.MAX_BODY_SIZE,
  );
  if (!parsed.ok) return;
  const { body } = parsed;

  if (!enforceHttpRpcScopeGuard(body, res, config.databaseName)) {
    return;
  }

  await dispatchPostSessionRequest(
    sessionId,
    body,
    req,
    res,
    transports,
    onConnect,
    sessionManager,
  );
}
