/**
 * postgres-mcp - HTTP Transport Utility Handlers
 *
 * Standalone handler functions for utility endpoints (health, root info, OAuth metadata).
 */

import type { ServerResponse } from "node:http";
import type { OAuthResourceServer } from "../../auth/oauth-resource-server.js";

export function handleProtectedResourceMetadata(
  res: ServerResponse,
  resourceServer?: OAuthResourceServer,
  isHead = false,
): void {
  if (!resourceServer) {
    const body = JSON.stringify({ error: "OAuth not configured" });
    res.writeHead(404, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(body, "utf8"),
    });
    res.end(isHead ? undefined : body);
    return;
  }

  const body = JSON.stringify(resourceServer.getMetadata());
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body, "utf8"),
  });
  res.end(isHead ? undefined : body);
}

export function handleHealthCheck(
  res: ServerResponse,
  oauthEnabled: boolean,
  isHead = false,
): void {
  const body = JSON.stringify({
    status: "healthy",
    timestamp: new Date().toISOString(),
    oauthEnabled,
  });
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body, "utf8"),
  });
  res.end(isHead ? undefined : body);
}

/**
 * Handle root info endpoint — helpful for browser visitors and debugging
 */
export function handleRootInfo(
  res: ServerResponse,
  enableMetrics = false,
  isHead = false,
): void {
  const body = JSON.stringify({
    name: "postgres-mcp",
    description: "PostgreSQL MCP Server with Streamable HTTP transport",
    endpoints: {
      "POST /mcp": "JSON-RPC requests (Streamable HTTP, MCP 2025-11-25)",
      "GET /mcp": "SSE stream for server-to-client notifications",
      "DELETE /mcp": "Session termination",
      "GET /health": "Health check",
      ...(enableMetrics
        ? { "GET /metrics": "Prometheus v0.0.4 metrics exposition" }
        : {}),
    },
    documentation: "https://github.com/neverinfamous/postgres-mcp",
  });
  res.writeHead(200, {
    "Content-Type": "application/json",
    "Content-Length": Buffer.byteLength(body),
  });
  if (isHead) {
    res.end();
    return;
  }
  res.end(body);
}
