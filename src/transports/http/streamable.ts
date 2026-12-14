/**
 * postgres-mcp - Streamable HTTP Transport Handler
 *
 * Handles Streamable HTTP (MCP protocol 2025-11-25) requests on `/mcp`.
 * Supports GET (SSE stream), POST (initialize + messages), DELETE (terminate),
 * with principal ownership verification, per-principal quotas, 30m idle timeout,
 * 24h absolute TTL, and in-flight request tracking (`S2`).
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
  MAX_STREAMABLE_SESSIONS,
  type StreamableSessionManager,
} from "./session-manager.js";
import type { HttpTransportConfig } from "./types.js";

const sessionOwners = new WeakMap<
  NodeStreamableHTTPServerTransport,
  string | null
>();

function currentSessionPrincipal(): string | null {
  const authCtx = getAuthContext();
  if (!authCtx?.authenticated) {
    return null;
  }
  const sub = authCtx.claims?.sub;
  if (typeof sub === "string" && sub.length > 0) {
    return `sub:${sub}`;
  }
  const clientId = authCtx.claims?.client_id;
  if (typeof clientId === "string" && clientId.length > 0) {
    return `client:${clientId}`;
  }
  return "authenticated:unknown";
}

function isSessionOwnerAuthorized(
  transport: NodeStreamableHTTPServerTransport,
): boolean {
  const owner = sessionOwners.get(transport);
  if (owner === undefined) {
    return true;
  }
  return owner === currentSessionPrincipal();
}

function writeJsonRpcError(
  res: ServerResponse,
  statusCode: number,
  code: number,
  message: string,
): void {
  res.writeHead(statusCode, { "Content-Type": "application/json" });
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

async function initializeStreamableSession(
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
  transports: Map<string, NodeStreamableHTTPServerTransport>,
  onConnect: ((transport: Transport) => void | Promise<void>) | undefined,
  sessionManager: StreamableSessionManager | undefined,
): Promise<void> {
  const creatorPrincipal = currentSessionPrincipal();
  if (
    transports.size >= MAX_STREAMABLE_SESSIONS ||
    sessionManager?.isFull() === true
  ) {
    writeJsonRpcError(
      res,
      503,
      -32000,
      "Service Unavailable: Maximum active MCP sessions reached",
    );
    return;
  }
  if (sessionManager?.isPrincipalFull(creatorPrincipal) === true) {
    writeJsonRpcError(
      res,
      429,
      -32000,
      "Too Many Requests: Maximum active MCP sessions for principal reached",
    );
    return;
  }

  let initializedSessionId: string | undefined;
  const newTransport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (newSessionId: string) => {
      initializedSessionId = newSessionId;
      logger.debug("Streamable HTTP session initialized", {
        sessionId: newSessionId,
      });
      sessionOwners.set(newTransport, creatorPrincipal);
      if (sessionManager) {
        sessionManager.register(newSessionId, newTransport, creatorPrincipal);
      } else {
        transports.set(newSessionId, newTransport);
      }
    },
  });
  sessionOwners.set(newTransport, creatorPrincipal);
  newTransport.onclose = () => {
    const sid = newTransport.sessionId ?? initializedSessionId;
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
  try {
    if (onConnect) await onConnect(newTransport);
    await newTransport.handleRequest(req, res, body);
    if (initializedSessionId && sessionManager) {
      sessionManager.touch(initializedSessionId);
    }
  } catch (err: unknown) {
    await closeUninitializedTransport(
      newTransport,
      initializedSessionId,
      "Failed to close aborted initialize transport",
    );
    throw err;
  }
  await closeUninitializedTransport(
    newTransport,
    initializedSessionId,
    "Failed to close uninitialized transport",
  );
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
  const sessionId = asOptionalString(req.headers["mcp-session-id"]);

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

  if (!enforceHttpRpcScopeGuard(body, res)) {
    return;
  }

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
