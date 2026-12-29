/**
 * postgres-mcp — Prometheus `/metrics` HTTP Endpoint & Standalone Exporter
 *
 * Serves Prometheus v0.0.4 text exposition on `/metrics` for both Streamable HTTP
 * (`--metrics-export prometheus`) and standalone `stdio` deployments (`--metrics-port`).
 */

import {
  createServer,
  ServerResponse,
  type IncomingMessage,
  type Server,
} from "node:http";
import { isUint8Array } from "node:util/types";
import { metrics } from "../../observability/index.js";
import { logger } from "../../utils/logger.js";
import { isOAuthError } from "../../auth/errors.js";
import { extractBearerToken } from "../../auth/helpers.js";
import { formatOAuthError, type AuthenticatedContext } from "../../auth/middleware.js";
import { authorizeResourceRead } from "../../auth/scope-enforcement.js";
import { isRecord, asOptionalString } from "../../utils/type-guards.js";
import { sanitizeLogText } from "../../utils/log-sanitizer.js";
import { handleHealthCheck } from "./handlers.js";
import {
  checkRateLimit,
  setSecurityHeaders,
  validateHostHeader,
  verifyBearerTokenConstantTime,
  type RateLimitEntry,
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

function measureChunkBytes(chunk: unknown, encoding?: unknown): number {
  if (chunk === null || chunk === undefined) return 0;
  if (typeof chunk === "string") {
    return typeof encoding === "string" && Buffer.isEncoding(encoding)
      ? Buffer.byteLength(chunk, encoding)
      : Buffer.byteLength(chunk, "utf8");
  }
  if (Buffer.isBuffer(chunk) || isUint8Array(chunk)) {
    return chunk.byteLength;
  }
  return 0;
}

function parseSafeContentLength(header: unknown): number {
  if (typeof header === "number" && Number.isFinite(header) && header >= 0) {
    return header;
  }
  if (typeof header === "string" && /^\d{1,16}$/.test(header)) {
    const parsed = Number(header);
    if (Number.isSafeInteger(parsed)) {
      return parsed;
    }
  }
  return 0;
}

/**
 * Attach non-destructive wire-byte and HTTP error telemetry hooks to a request/response pair.
 * [INVARIANT]: Wraps `res.write` and `res.end` + tracks `req.socket.bytesRead` delta so
 * chunked/SSE `/mcp` responses and `writeHead`-only payloads are accurately counted.
 */
export function attachHttpMetricsListener(
  req: IncomingMessage,
  res: ServerResponse,
): void {
  const startSocketRx = req.socket?.bytesRead ?? 0;
  let txBytes = 0;

  const isHead = req.method === "HEAD";
  const isRealResponse = res instanceof ServerResponse;
  if (isRealResponse) {
    const origWrite = res.write.bind(res);
    const wrappedWrite = (...args: unknown[]): boolean => {
      if (!isHead) {
        txBytes += measureChunkBytes(args[0], args[1]);
      }
      return Boolean(Reflect.apply(origWrite, res, args));
    };
    Reflect.set(res, "write", wrappedWrite);

    const origEnd = res.end.bind(res);
    const wrappedEnd = (...args: unknown[]): ServerResponse => {
      if (
        !isHead &&
        typeof args[0] !== "function" &&
        res.getHeader?.("content-length") === undefined
      ) {
        txBytes += measureChunkBytes(args[0], args[1]);
      }
      Reflect.apply(origEnd, res, args);
      return res;
    };
    Reflect.set(res, "end", wrappedEnd);
  }

  let recorded = false;
  const recordOnce = (): void => {
    if (recorded) return;
    recorded = true;
    const socketDelta = Math.max(0, (req.socket?.bytesRead ?? 0) - startSocketRx);
    const method = (req.method ?? "").toUpperCase();
    const isBodylessMethod =
      method === "GET" ||
      method === "HEAD" ||
      method === "DELETE" ||
      method === "OPTIONS";
    const safeHeaderRx =
      !isBodylessMethod && res.statusCode < 400
        ? parseSafeContentLength(req.headers["content-length"])
        : 0;
    const rxBytes = socketDelta > 0 ? socketDelta : safeHeaderRx;

    let finalTxBytes = 0;
    if (!isHead) {
      const headerTx = parseSafeContentLength(
        res.getHeader?.("content-length"),
      );
      finalTxBytes = Math.max(txBytes, headerTx);
    }

    if (rxBytes > 0 || finalTxBytes > 0) {
      metrics.recordHttpTraffic(rxBytes, finalTxBytes);
    }
    if (res.statusCode >= 400) {
      metrics.recordHttpError(res.statusCode);
    }
  };
  if (typeof res.once === "function") {
    res.once("finish", recordOnce);
    res.once("close", recordOnce);
  } else {
    res.on("finish", recordOnce);
    res.on("close", recordOnce);
  }
}

/**
 * Return true for read-only `/health` and `/metrics` scrapes (`GET`/`HEAD`)
 * by method and path only; auth/static-Bearer gating is enforced by `shouldEnforceRequestLimits`.
 */
export function isRateLimitExemptMetricsRequest(
  req: IncomingMessage,
  pathname: string,
  enableMetrics: boolean,
): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  return pathname === "/health" || (enableMetrics && pathname === "/metrics");
}

export function handlePrometheusMetrics(
  res: ServerResponse,
  isHead = false,
): number {
  const body = metrics.toPrometheus();
  const bodyBuf = Buffer.from(body, "utf8");
  const byteLength = bodyBuf.length;
  res.writeHead(200, {
    "Content-Type": PROMETHEUS_CONTENT_TYPE,
    "Content-Length": String(byteLength),
    "Cache-Control": "no-store",
  });
  if (isHead) {
    res.end();
  } else {
    res.end(bodyBuf);
  }
  return byteLength;
}

/**
 * Authorize (when OAuth 2.1 is active) and serve HTTP `GET|HEAD /metrics`.
 * Returns `true` when the request was handled.
 */
export function handleAuthenticatedMetricsRequest(
  req: IncomingMessage,
  res: ServerResponse,
  authCtx: AuthenticatedContext | undefined,
  databaseName?: string,
): boolean {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  if (authCtx?.authenticated) {
    try {
      authorizeResourceRead(authCtx, "postgres://metrics", databaseName);
    } catch (error: unknown) {
      const { status, body } = formatOAuthError(error);
      const wwwAuth =
        isOAuthError(error) && error.wwwAuthenticate
          ? error.wwwAuthenticate
          : "Bearer";
      res.writeHead(status, {
        "Content-Type": "application/json",
        "WWW-Authenticate": wwwAuth,
      });
      res.end(JSON.stringify(body));
      return true;
    }
  }
  handlePrometheusMetrics(res, req.method === "HEAD");
  return true;
}

export interface StdioMetricsServerOptions {
  port?: number;
  host?: string;
  allowedHosts?: string[];
  authToken?: string;
  allowUnauthenticatedNetwork?: boolean;
}

function checkMetricsBearerAuth(
  req: IncomingMessage,
  res: ServerResponse,
  authToken: string | undefined,
): boolean {
  if (!authToken) return false;
  const token = extractBearerToken(req.headers.authorization);
  if (!token) {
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
  if (!verifyBearerTokenConstantTime(token, authToken)) {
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

function createMetricsRateLimiter(hostConfig: HttpTransportConfig): {
  enforce: (req: IncomingMessage, res: ServerResponse, authToken?: string) => boolean;
  close: () => void;
} {
  const rateLimitConfig: HttpTransportConfig = { ...hostConfig, enableRateLimit: true };
  const rateLimitMap = new Map<string, RateLimitEntry>();
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of rateLimitMap) {
      if (now >= entry.resetTime) rateLimitMap.delete(ip);
    }
  }, 60_000);
  timer.unref();
  return {
    enforce(req, res, authToken) {
      const bearerToken = extractBearerToken(req.headers.authorization);
      const hasValidBearer =
        authToken !== undefined &&
        verifyBearerTokenConstantTime(bearerToken ?? "", authToken) &&
        bearerToken !== null;
      if (hasValidBearer) return true;
      const limit = checkRateLimit(req, rateLimitConfig, rateLimitMap);
      if (limit.allowed) return true;
      res.writeHead(429, {
        "Content-Type": "application/json",
        "Retry-After": String(limit.retryAfterSeconds ?? 60),
      });
      res.end(JSON.stringify({ error: "Too many requests", retryAfter: limit.retryAfterSeconds }));
      return false;
    },
    close() {
      clearInterval(timer);
      rateLimitMap.clear();
    },
  };
}

function handleStdioMetricsRequest(
  req: IncomingMessage,
  res: ServerResponse,
  hostConfig: HttpTransportConfig,
  limiter: ReturnType<typeof createMetricsRateLimiter>,
  authToken?: string,
): void {
  try {
    attachHttpMetricsListener(req, res);
    setSecurityHeaders(res, hostConfig);
    if (!validateHostHeader(req, res, hostConfig)) return;
    const url = parseRequestUrl(req, res);
    if (url === null) return;
    if (url.pathname === "/health" && (req.method === "GET" || req.method === "HEAD")) {
      handleHealthCheck(res, false, req.method === "HEAD");
      return;
    }
    if (url.pathname === "/metrics") {
      if (!limiter.enforce(req, res, authToken)) return;
      if (checkMetricsBearerAuth(req, res, authToken)) return;
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405, {
          "Content-Type": "application/json",
          Allow: "GET, HEAD",
        });
        res.end(JSON.stringify({ error: "Method not allowed" }));
        return;
      }
      handlePrometheusMetrics(res, req.method === "HEAD");
      return;
    }
    res.writeHead(404, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ error: "Not found" }));
  } catch (error: unknown) {
    logger.error("Standalone Prometheus metrics request error", {
      error: sanitizeLogText(
        error instanceof Error ? error.message : String(error),
      ),
    });
    if (!res.headersSent) {
      res.writeHead(500, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Internal server error" }));
    } else if (!res.writableEnded && !res.destroyed) {
      try {
        res.end();
      } catch {
        if (!res.destroyed) res.destroy();
      }
    }
  }
}

/**
 * Start a lightweight standalone HTTP server exposing ONLY `/metrics` and `/health`
 * when running `postgres-mcp` over `stdio` with `--metrics-export prometheus`.
 * [INVARIANT]: Degrades gracefully on `EADDRINUSE` so concurrent stdio sessions
 * never fail startup if another instance already holds the metrics port.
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
    ...(options.allowUnauthenticatedNetwork !== undefined
      ? { allowUnauthenticatedNetwork: options.allowUnauthenticatedNetwork }
      : {}),
  };
  assertHttpBindIsSafe(hostConfig);

  const limiter = createMetricsRateLimiter(hostConfig);
  const server = createServer((req, res) => {
    handleStdioMetricsRequest(req, res, hostConfig, limiter, options.authToken);
  });
  server.on("close", () => {
    limiter.close();
  });

  server.setTimeout(HTTP_REQUEST_TIMEOUT_MS);
  server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
  server.headersTimeout = HTTP_HEADERS_TIMEOUT_MS;

  const urlHost =
    host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  server.on("error", (err: Error) => {
    if (!server.listening) {
      limiter.close();
    }
    const code = isRecord(err) ? asOptionalString(err["code"]) : undefined;
    if (code === "EADDRINUSE") {
      logger.warn(
        `Standalone Prometheus metrics port ${urlHost}:${String(port)} already in use; continuing stdio MCP without local /metrics listener`,
      );
      return;
    }
    logger.error("Standalone Prometheus metrics server error", {
      error: sanitizeLogText(err.message),
    });
  });

  server.listen(port, host, () => {
    logger.info(
      `Standalone Prometheus metrics exporter listening on http://${urlHost}:${String(port)}/metrics`,
    );
  });
  server.unref();
  return server;
}
