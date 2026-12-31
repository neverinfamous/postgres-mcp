/**
 * postgres-mcp - HTTP Transport Server
 *
 * Streamable HTTP transport:
 * - `/mcp` — Streamable HTTP transport (MCP protocol 2025-11-25)
 * - `/metrics` — Prometheus v0.0.4 metrics exposition (when enabled)
 *
 * Transport-specific handlers are in ./streamable.ts and ./stateless.ts.
 * Request guards, metrics, sessions, and bind helpers are in ./request-guards.ts,
 * ./metrics-endpoint.ts, ./session-manager.ts, and ./body-and-bind.ts.
 * Security utilities and endpoint handlers are in ./security.ts and ./handlers.ts.
 * Config types and constants are in ./types.ts.
 */

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { context, propagation, type Context } from "@opentelemetry/api";
import type { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import type { Transport } from "@modelcontextprotocol/server";
import { runWithAuthContext } from "../../auth/auth-context.js";
import { logger } from "../../utils/logger.js";
import { sanitizeLogText } from "../../utils/log-sanitizer.js";
import type { HttpTransportConfig } from "./types.js";
import {
  HTTP_REQUEST_TIMEOUT_MS,
  HTTP_KEEP_ALIVE_TIMEOUT_MS,
  HTTP_HEADERS_TIMEOUT_MS,
} from "./types.js";
import {
  type RateLimitEntry,
  DEFAULTS,
  isPublicPath as matchPublicPath,
  parseStrictPositiveInt,
  setSecurityHeaders,
  setCorsHeaders,
  validateHostHeader,
} from "./security.js";
import {
  checkBearerAuth,
  checkRequestLimits,
  resolveOAuthContext,
  shouldEnforceRequestLimits,
  startRateLimitCleanup,
} from "./request-guards.js";
import {
  handleProtectedResourceMetadata,
  handleHealthCheck,
  handleRootInfo,
} from "./handlers.js";
import { handleStreamableRequest } from "./streamable.js";
import { handleStatelessRequest } from "./stateless.js";
import { StreamableSessionManager } from "./session-manager.js";
import {
  assertHttpBindIsSafe,
  parseRequestUrl,
  parseTransportEnvBoolean,
} from "./body-and-bind.js";
import {
  attachHttpMetricsListener,
  handleAuthenticatedMetricsRequest,
} from "./metrics-endpoint.js";

export type { HttpTransportConfig } from "./types.js";

/**
 * HTTP Transport for MCP
 *
 * Supports Streamable HTTP (2025-11-25) via `/mcp`.
 */
export class HttpTransport {
  private server: ReturnType<typeof createServer> | null = null;
  readonly config: HttpTransportConfig;
  private readonly onConnect?: (transport: Transport) => void | Promise<void>;

  /** Active transports by session ID */
  private readonly transports = new Map<string, NodeStreamableHTTPServerTransport>();
  private readonly sessionManager: StreamableSessionManager;

  private readonly rateLimitMap = new Map<string, RateLimitEntry>();
  private rateLimitCleanupInterval: NodeJS.Timeout | null = null;

  constructor(
    config: HttpTransportConfig,
    onConnect?: (transport: Transport) => void | Promise<void>,
  ) {
    this.sessionManager = new StreamableSessionManager(this.transports);
    this.config = {
      ...config,
      host: config.host ?? "127.0.0.1",
      publicPaths: config.publicPaths ?? ["/", "/health", "/.well-known/*"],
      enableRateLimit: config.enableRateLimit ?? true,
      rateLimitWindowMs:
        config.rateLimitWindowMs ?? DEFAULTS.RATE_LIMIT_WINDOW_MS,
      rateLimitMaxRequests:
        config.rateLimitMaxRequests ??
        parseStrictPositiveInt(
          process.env["MCP_RATE_LIMIT_MAX"],
          DEFAULTS.RATE_LIMIT_MAX_REQUESTS,
        ),
      maxBodySize: config.maxBodySize ?? DEFAULTS.MAX_BODY_SIZE,
      enableHSTS:
        config.enableHSTS ??
        parseTransportEnvBoolean(
          process.env["MCP_ENABLE_HSTS"],
          "MCP_ENABLE_HSTS",
        ),
      hstsMaxAge: config.hstsMaxAge ?? DEFAULTS.HSTS_MAX_AGE,
      trustProxy: config.trustProxy ?? false,
      stateless: config.stateless ?? false,
      headersTimeoutMs:
        config.headersTimeoutMs ??
        (process.env["MCP_HEADERS_TIMEOUT"]
          ? parseStrictPositiveInt(
              process.env["MCP_HEADERS_TIMEOUT"],
              HTTP_HEADERS_TIMEOUT_MS,
            )
          : undefined),
      requestTimeoutMs:
        config.requestTimeoutMs ??
        (process.env["MCP_REQUEST_TIMEOUT"]
          ? parseStrictPositiveInt(
              process.env["MCP_REQUEST_TIMEOUT"],
              HTTP_REQUEST_TIMEOUT_MS,
            )
          : undefined),
    };
    if (onConnect) {
      this.onConnect = onConnect;
    }
  }

  async start(): Promise<void> {
    assertHttpBindIsSafe(this.config);
    return new Promise((resolve, reject) => {
      this.server = createServer((req, res) => {
        this.handleRequest(req, res).catch((error: unknown) => {
          logger.error("HTTP request handler error", {
            error: sanitizeLogText(String(error)),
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
        });
      });

      // Server timeouts — prevent slowloris-style DoS attacks
      this.server.setTimeout(
        this.config.requestTimeoutMs ?? HTTP_REQUEST_TIMEOUT_MS,
      );
      this.server.keepAliveTimeout = HTTP_KEEP_ALIVE_TIMEOUT_MS;
      this.server.headersTimeout =
        this.config.headersTimeoutMs ?? HTTP_HEADERS_TIMEOUT_MS;

      const onStartupError = (err: Error): void => {
        this.server = null;
        reject(err);
      };
      this.server.once("error", onStartupError);

      this.server.listen(this.config.port, this.config.host, () => {
        this.server?.off("error", onStartupError);
        this.server?.on("error", (err: Error) => {
          logger.error(`HTTP transport error: ${sanitizeLogText(err.message)}`, {
            module: "TRANSPORT" as const,
            code: "HTTP_SERVER_ERROR",
          });
        });
        // Start deterministic rate limit cleanup (every 60s)
        if (this.config.enableRateLimit) {
          this.rateLimitCleanupInterval = startRateLimitCleanup(
            this.rateLimitMap,
          );
        }

        if (!this.config.stateless) {
          this.sessionManager.startSweep();
        }

        logger.info(
          `HTTP transport listening on ${this.config.host ?? "127.0.0.1"}:${String(this.config.port)}`,
        );
        resolve();
      });
    });
  }

  async stop(): Promise<void> {
    if (this.rateLimitCleanupInterval) {
      clearInterval(this.rateLimitCleanupInterval);
      this.rateLimitCleanupInterval = null;
    }
    this.rateLimitMap.clear();

    // [INVARIANT]: Stop accepting new TCP connections BEFORE awaiting sessionManager.closeAll()
    // so in-flight /mcp initialize requests cannot register sessions after closeAll() clears them.
    const srv = this.server;
    this.server = null;
    const closePromise = srv
      ? new Promise<void>((resolve) => {
          srv.close(() => {
            logger.info("HTTP transport stopped");
            resolve();
          });
        })
      : Promise.resolve();

    await this.sessionManager.closeAll();
    srv?.closeIdleConnections?.();
    await closePromise;
  }

  private tryHandlePublicUtilityRoute(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    isPublic: boolean,
  ): boolean {
    if (req.method !== "GET" && req.method !== "HEAD") return false;
    const isHead = req.method === "HEAD";
    if (pathname === "/.well-known/oauth-protected-resource") {
      handleProtectedResourceMetadata(res, this.config.resourceServer, isHead);
      return true;
    }
    if (pathname === "/" && isPublic) {
      handleRootInfo(res, this.config.enableMetrics === true, isHead);
      return true;
    }
    return false;
  }

  private isPublicPath(pathname: string): boolean {
    return matchPublicPath(pathname, this.config.publicPaths ?? []);
  }

  private async dispatchAuthenticatedRoute(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
    authCtx?: Parameters<typeof runWithAuthContext>[0],
  ): Promise<void> {
    const dispatch = async (): Promise<void> => {
      if (
        pathname === "/" &&
        (req.method === "GET" || req.method === "HEAD")
      ) {
        handleRootInfo(
          res,
          this.config.enableMetrics === true,
          req.method === "HEAD",
        );
        return;
      }
      if (this.config.enableMetrics === true && pathname === "/metrics") {
        if (
          handleAuthenticatedMetricsRequest(
            req,
            res,
            authCtx,
            this.config.databaseName,
          )
        ) {
          return;
        }
        res.writeHead(405, {
          "Content-Type": "application/json",
          Allow: "GET, HEAD",
        });
        res.end(JSON.stringify({ error: "Method not allowed" }));
        return;
      }
      if (pathname === "/mcp") {
        await this.dispatchMcpRequest(req, res);
        return;
      }
      res.writeHead(404, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ error: "Not found" }));
    };

    if (authCtx) {
      await runWithAuthContext(authCtx, dispatch);
    } else {
      await dispatch();
    }
  }

  // [INVARIANT]: setCorsHeaders precedes validateHostHeader/OPTIONS; validateHostHeader precedes parseRequestUrl (which reads req.headers.host); tryHandlePublicUtilityRoute runs after checkRequestLimits and before auth.
  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    attachHttpMetricsListener(req, res);

    setSecurityHeaders(res, this.config);
    setCorsHeaders(req, res, this.config);

    if (!validateHostHeader(req, res, this.config)) {
      return;
    }

    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = parseRequestUrl(req, res);
    if (url === null) return;
    if (
      url.pathname === "/health" &&
      (req.method === "GET" || req.method === "HEAD")
    ) {
      handleHealthCheck(
        res,
        Boolean(this.config.resourceServer && this.config.tokenValidator),
        req.method === "HEAD",
      );
      return;
    }

    const limitCheck = shouldEnforceRequestLimits(
      req,
      url.pathname,
      this.config,
    );
    if (
      limitCheck.enforce &&
      checkRequestLimits(req, res, this.config, this.rateLimitMap)
    ) {
      return;
    }
    const isPublic = this.isPublicPath(url.pathname);
    if (this.tryHandlePublicUtilityRoute(req, res, url.pathname, isPublic)) {
      return;
    }
    if (
      !limitCheck.staticBearerVerified &&
      checkBearerAuth(req, res, url.pathname, this.config, isPublic)
    ) {
      return;
    }

    const authResult = await resolveOAuthContext(
      req,
      res,
      url.pathname,
      this.config,
      isPublic,
    );
    if (authResult.rejected) return;
    const extractedContext = extractTraceContext(req);
    await context.with(extractedContext, () =>
      this.dispatchAuthenticatedRoute(
        req,
        res,
        url.pathname,
        authResult.authCtx,
      ),
    );
  }

  private async dispatchMcpRequest(
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<void> {
    if (this.config.stateless) {
      await handleStatelessRequest(req, res, this.config, this.onConnect);
      return;
    }
    await handleStreamableRequest(
      req,
      res,
      this.config,
      this.transports,
      this.onConnect,
      this.sessionManager,
    );
  }

  getTransports(): Map<string, NodeStreamableHTTPServerTransport> {
    return this.transports;
  }
}

function extractTraceContext(req: IncomingMessage): Context {
  const traceparent = req.headers["traceparent"];
  const tracestate = req.headers["tracestate"];
  const hasTraceparent =
    typeof traceparent === "string" && traceparent.length <= 256;
  const hasTracestate =
    typeof tracestate === "string" && tracestate.length <= 2048;
  if (!hasTraceparent && !hasTracestate) {
    return context.active();
  }
  const traceCarrier: Record<string, string> = {};
  if (hasTraceparent) {
    traceCarrier["traceparent"] = traceparent;
  }
  if (hasTracestate) {
    traceCarrier["tracestate"] = tracestate;
  }
  return propagation.extract(context.active(), traceCarrier);
}

export function createHttpTransport(
  config: HttpTransportConfig,
  onConnect?: (transport: Transport) => void | Promise<void>,
): HttpTransport {
  return new HttpTransport(config, onConnect);
}
