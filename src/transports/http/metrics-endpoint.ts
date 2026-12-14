/**
 * postgres-mcp — Prometheus `/metrics` HTTP Endpoint & Standalone Exporter (`O3`)
 *
 * Serves Prometheus v0.0.4 text exposition on `/metrics` for both Streamable HTTP
 * (`--metrics-export prometheus`) and standalone `stdio` deployments (`--metrics-port`).
 */

import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { metrics } from "../../observability/index.js";
import { logger } from "../../utils/logger.js";
import { handleHealthCheck } from "./handlers.js";
import {
  setSecurityHeaders,
  validateHostHeader,
  verifyBearerTokenConstantTime,
} from "./security.js";
import { assertHttpBindIsSafe, parseRequestUrl } from "./body-and-bind.js";
import {
  HTTP_HEADERS_TIMEOUT_MS,
  HTTP_KEEP_ALIVE_TIMEOUT_MS,
  HTTP_REQUEST_TIMEOUT_MS,
  type HttpTransportConfig,
} from "./types.js";

export const PROMETHEUS_CONTENT_TYPE =
  "text/plain; version=0.0.4; charset=utf-8";

export function attachHttpMetricsListener(
  req: IncomingMessage,
  res: ServerResponse,
): void {
  res.on("finish", () => {
    const rxHeader = req.headers["content-length"];
    const rxBytes =
      typeof rxHeader === "string" && /^\d+$/.test(rxHeader)
        ? Number(rxHeader)
        : 0;
    const txHeader = res.getHeader("content-length");
    const txBytes =
      typeof txHeader === "number"
        ? txHeader
        : typeof txHeader === "string" && /^\d+$/.test(txHeader)
          ? Number(txHeader)
          : 0;
    if (rxBytes > 0 || txBytes > 0) {
      metrics.recordHttpTraffic(rxBytes, txBytes);
    }
    if (res.statusCode >= 400) {
      metrics.recordHttpError(res.statusCode);
    }
  });
}

export function handlePrometheusMetrics(res: ServerResponse): number {
  const body = metrics.toPrometheus();
  const byteLength = Buffer.byteLength(body, "utf8");
  res.writeHead(200, {
    "Content-Type": PROMETHEUS_CONTENT_TYPE,
    "Content-Length": String(byteLength),
    "Cache-Control": "no-store",
  });
  res.end(body);
  return byteLength;
}

export interface StdioMetricsServerOptions {
  port?: number;
  host?: string;
  allowedHosts?: string[];
  authToken?: string;
}

function checkMetricsBearerAuth(
  req: IncomingMessage,
  res: ServerResponse,
  authToken: string | undefined,
): boolean {
  if (!authToken) return false;
  const authHeader = req.headers.authorization;
  if (!authHeader?.startsWith("Bearer ")) {
    res.writeHead(401, {
      "Content-Type": "application/json",
      "WWW-Authenticate": 'Bearer realm="postgres-mcp-metrics"',
    });
    res.end(
      JSON.stringify({
        error: "unauthorized",
        error_description: "Bearer token required",
      }),
    );
    return true;
  }
  if (!verifyBearerTokenConstantTime(authHeader.slice(7), authToken)) {
    res.writeHead(401, {
      "Content-Type": "application/json",
      "WWW-Authenticate":
        'Bearer realm="postgres-mcp-metrics", error="invalid_token"',
    });
    res.end(
      JSON.stringify({
        error: "unauthorized",
        error_description: "Invalid bearer token",
      }),
    );
    return true;
  }
  return false;
}

/**
 * Start a lightweight standalone HTTP server exposing ONLY `/metrics` and `/health`
 * when running `postgres-mcp` over `stdio` with `--metrics-export prometheus`.
 */
export function startStdioMetricsServer(
  options: StdioMetricsServerOptions = {},
): Server {
  const port = options.port ?? 9464;
  const host = options.host ?? "127.0.0.1";
  const hostConfig: HttpTransportConfig = {
    port,
    host,
    ...(options.allowedHosts !== undefined
      ? { allowedHosts: options.allowedHosts }
      : {}),
    ...(options.authToken !== undefined ? { authToken: options.authToken } : {}),
  };
  assertHttpBindIsSafe(hostConfig);

  const server = createServer((req, res) => {
    setSecurityHeaders(res, hostConfig);
    if (!validateHostHeader(req, res, hostConfig)) {
      return;
    }
    const url = parseRequestUrl(req, res);
    if (url === null) {
      return;
    }
    if (
      url.pathname === "/health" &&
      (req.method === "GET" || req.method === "HEAD")
    ) {
      handleHealthCheck(res, false, req.method === "HEAD");
      return;
    }
    if (url.pathname === "/metrics" && req.method === "GET") {
      if (checkMetricsBearerAuth(req, res, options.authToken)) {
        return;
      }
      handlePrometheusMetrics(res);
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  });

  server.setTimeout(HTTP_REQUEST_TIMEOUT_MS);
  server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;

  server.on("error", (err: Error) => {
    logger.error("Standalone Prometheus metrics server error", {
      error: err.message,
    });
  });

  server.listen(port, host, () => {
    logger.info(
      `Standalone Prometheus metrics exporter listening on http://${host}:${String(port)}/metrics`,
    );
  });
  server.unref();
  return server;
}
