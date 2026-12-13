/**
 * postgres-mcp - Streamable HTTP Transport Handler
 *
 * Handles Streamable HTTP (MCP protocol 2025-11-25) requests on `/mcp`.
 * Supports GET (SSE stream), POST (initialize + messages), DELETE (terminate).
 */

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import { isInitializeRequest, type Transport } from "@modelcontextprotocol/server";
import { logger } from "../../utils/logger.js";
import { asOptionalString } from "../../utils/type-guards.js";
import { getAuthContext } from "../../auth/auth-context.js";
import { DEFAULTS, readBody } from "./security.js";
import { enforceHttpRpcScopeGuard } from "./rpc-scope-guard.js";
import type { HttpTransportConfig } from "./types.js";

const MAX_STREAMABLE_SESSIONS = 1000;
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

function writeForbiddenSession(res: ServerResponse): void {
  res.writeHead(403, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message: "Forbidden: Session belongs to a different principal",
      },
      id: null,
    }),
  );
}

async function handleExistingStreamableSession(
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
  sessionId: string,
  transports: Map<string, NodeStreamableHTTPServerTransport>,
): Promise<boolean> {
  const existing = transports.get(sessionId);
  if (!existing) return false;
  if (!isSessionOwnerAuthorized(existing)) {
    writeForbiddenSession(res);
    return true;
  }
  await existing.handleRequest(req, res, body);
  return true;
}

async function readPostBody(
  req: IncomingMessage,
  res: ServerResponse,
  maxBodySize: number,
): Promise<{ ok: true; body: unknown } | { ok: false }> {
  try {
    return { ok: true, body: await readBody(req, res, maxBodySize) };
  } catch (readError) {
    if (
      readError instanceof Error &&
      readError.message === "Payload too large"
    ) {
      return { ok: false };
    }
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        error: { code: -32700, message: "Parse error: Invalid JSON" },
        id: null,
      }),
    );
    return { ok: false };
  }
}

async function handleNonPostRequest(
  req: IncomingMessage,
  res: ServerResponse,
  sessionId: string | undefined,
  transports: Map<string, NodeStreamableHTTPServerTransport>,
): Promise<void> {
  if (sessionId) {
    const existing = transports.get(sessionId);
    if (existing) {
      if (!isSessionOwnerAuthorized(existing)) {
        writeForbiddenSession(res);
        return;
      }
      await existing.handleRequest(req, res);
      return;
    }
  }
  res.writeHead(400, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Bad Request: No valid session ID provided",
      },
      id: null,
    }),
  );
}

async function initializeStreamableSession(
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
  transports: Map<string, NodeStreamableHTTPServerTransport>,
  onConnect?: (transport: Transport) => void | Promise<void>,
): Promise<void> {
  if (transports.size >= MAX_STREAMABLE_SESSIONS) {
    res.writeHead(503, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        error: {
          code: -32000,
          message: "Service Unavailable: Maximum active MCP sessions reached",
        },
        id: null,
      }),
    );
    return;
  }
  const creatorPrincipal = currentSessionPrincipal();
  const newTransport = new NodeStreamableHTTPServerTransport({
    sessionIdGenerator: () => randomUUID(),
    onsessioninitialized: (newSessionId: string) => {
      logger.debug("Streamable HTTP session initialized", {
        sessionId: newSessionId,
      });
      sessionOwners.set(newTransport, creatorPrincipal);
      transports.set(newSessionId, newTransport);
    },
  });
  sessionOwners.set(newTransport, creatorPrincipal);
  newTransport.onclose = () => {
    const sid = newTransport.sessionId;
    if (sid && transports.has(sid)) {
      logger.debug("Streamable HTTP transport closed", { sessionId: sid });
      transports.delete(sid);
    }
  };
  if (onConnect) await onConnect(newTransport);
  await newTransport.handleRequest(req, res, body);
}

/**
 * Handle Streamable HTTP requests on `/mcp`.
 *
 * Supports GET (SSE stream), POST (initialize + messages), DELETE (terminate).
 * Session management is handled via the `Mcp-Session-Id` header.
 */
export async function handleStreamableRequest(
  req: IncomingMessage,
  res: ServerResponse,
  config: HttpTransportConfig,
  transports: Map<string, NodeStreamableHTTPServerTransport>,
  onConnect?: (transport: Transport) => void | Promise<void>,
): Promise<void> {
  const sessionId = asOptionalString(req.headers["mcp-session-id"]);

  if (req.method !== "POST") {
    await handleNonPostRequest(req, res, sessionId, transports);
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

  if (
    sessionId &&
    (await handleExistingStreamableSession(
      req,
      res,
      body,
      sessionId,
      transports,
    ))
  ) {
    return;
  }

  if (!sessionId && isInitializeRequest(body)) {
    await initializeStreamableSession(req, res, body, transports, onConnect);
    return;
  }

  // POST without session ID and not an initialization request
  res.writeHead(400, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message: "Bad Request: No valid session ID provided",
      },
      id: null,
    }),
  );
}
