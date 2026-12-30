/**
 * postgres-mcp - Stateless HTTP Transport Handler
 *
 * [BOUNDARY]: Handles stateless HTTP requests on `/mcp` with RPC scope guarding.
 * Each request creates a fresh transport — no sessions, no SSE stream.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import type { Transport } from "@modelcontextprotocol/server";
import { DEFAULTS, readBody } from "./security.js";
import { BodyReadError, validatePostContentType } from "./body-and-bind.js";
import { enforceHttpRpcScopeGuard } from "./rpc-scope-guard.js";
import type { HttpTransportConfig } from "./types.js";
import { logger } from "../../utils/logger.js";

async function closeStatelessTransport(
  transport: NodeStreamableHTTPServerTransport,
): Promise<void> {
  try {
    await transport.close();
  } catch (closeErr: unknown) {
    logger.debug("Error closing stateless HTTP transport", {
      error: closeErr instanceof Error ? closeErr.message : String(closeErr),
    });
  }
}

async function readStatelessPostBody(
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
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            jsonrpc: "2.0",
            error: { code: -32600, message: `Invalid Request: ${readError.message}` },
            id: null,
          }),
        );
        return { ok: false };
      }
    }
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

/**
 * Handle stateless HTTP requests on `/mcp`.
 *
 * Each request creates a fresh transport — no sessions, no SSE stream.
 * `POST` and `DELETE` (204 no-op) are allowed; `GET` (SSE) and other methods
 * return `405` with `Allow: "POST, DELETE"`.
 */
export async function handleStatelessRequest(
  req: IncomingMessage,
  res: ServerResponse,
  config: HttpTransportConfig,
  onConnect?: (transport: Transport) => void | Promise<void>,
): Promise<void> {
  if (req.method === "GET") {
    res.writeHead(405, {
      "Content-Type": "application/json",
      Allow: "POST, DELETE",
    });
    res.end(
      JSON.stringify({
        error: {
          message: "SSE connections not available in stateless mode",
        },
      }),
    );
    return;
  }

  if (req.method === "DELETE") {
    // No-op in stateless mode — nothing to terminate
    res.writeHead(204);
    res.end();
    return;
  }

  if (req.method !== "POST") {
    res.writeHead(405, {
      "Content-Type": "application/json",
      Allow: "POST, DELETE",
    });
    res.end(JSON.stringify({ error: { message: "Method not allowed" } }));
    return;
  }

  if (!validatePostContentType(req, res)) {
    return;
  }

  const maxBodySize = config.maxBodySize ?? DEFAULTS.MAX_BODY_SIZE;
  const parsed = await readStatelessPostBody(req, res, maxBodySize);
  if (!parsed.ok) {
    return;
  }
  const { body } = parsed;

  if (!enforceHttpRpcScopeGuard(body, res, config.databaseName)) {
    return;
  }

  // Omitting sessionIdGenerator tells the SDK to run in stateless mode
  const transport = new NodeStreamableHTTPServerTransport({});

  try {
    if (onConnect) {
      await onConnect(transport);
    }
    await transport.handleRequest(req, res, body);
  } finally {
    await closeStatelessTransport(transport);
  }
}
