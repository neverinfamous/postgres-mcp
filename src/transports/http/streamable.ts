/**
 * postgres-mcp - Streamable HTTP Transport Handler
 *
 * Handles Streamable HTTP (MCP protocol 2025-11-25) requests on `/mcp`.
 * Supports GET (SSE stream), POST (initialize + messages), DELETE (terminate).
 */

import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { isInitializeRequest } from "@modelcontextprotocol/sdk/types.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { SSEServerTransport } from "@modelcontextprotocol/sdk/server/sse.js";
import { logger } from "../../utils/logger.js";
import { asOptionalString } from "../../utils/type-guards.js";
import { DEFAULTS, readBody } from "./security.js";
import type { HttpTransportConfig } from "./types.js";

async function handleExistingStreamableSession(
  req: IncomingMessage,
  res: ServerResponse,
  body: unknown,
  sessionId: string,
  transports: Map<
    string,
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    StreamableHTTPServerTransport | SSEServerTransport
  >,
): Promise<boolean> {
  if (!transports.has(sessionId)) return false;
  const existing = transports.get(sessionId);
  if (existing instanceof StreamableHTTPServerTransport) {
    await existing.handleRequest(req, res, body);
    return true;
  }
  res.writeHead(400, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32000,
        message:
          "Bad Request: Session exists but uses a different transport protocol",
      },
      id: null,
    }),
  );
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
  transports: Map<
    string,
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    StreamableHTTPServerTransport | SSEServerTransport
  >,
): Promise<void> {
  if (sessionId && transports.has(sessionId)) {
    const existing = transports.get(sessionId);
    if (existing instanceof StreamableHTTPServerTransport) {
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
  transports: Map<
    string,
    // eslint-disable-next-line @typescript-eslint/no-deprecated
    StreamableHTTPServerTransport | SSEServerTransport
  >,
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
    const newTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (newSessionId: string) => {
        logger.debug("Streamable HTTP session initialized", {
          sessionId: newSessionId,
        });
        transports.set(newSessionId, newTransport);
      },
    });
    newTransport.onclose = () => {
      const sid = newTransport.sessionId;
      if (sid && transports.has(sid)) {
        logger.debug("Streamable HTTP transport closed", { sessionId: sid });
        transports.delete(sid);
      }
    };
    if (onConnect) await onConnect(newTransport);
    await newTransport.handleRequest(req, res, body);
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
