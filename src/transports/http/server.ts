/**
 * postgres-mcp - HTTP Transport Server
 *
 * Streamable HTTP transport:
 * - `/mcp` — Streamable HTTP transport (MCP protocol 2025-11-25)
 *
 * Transport-specific handlers are in ./streamable.ts and ./stateless.ts.
 * Security utilities and endpoint handlers are in ./security.ts and ./handlers.ts.
 * Config types and constants are in ./types.ts.
 */

import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import type { NodeStreamableHTTPServerTransport } from "@modelcontextprotocol/node";
import type { Transport } from "@modelcontextprotocol/server";
import {
  validateAuth,
  formatOAuthError,
  type AuthenticatedContext,
} from "../../auth/middleware.js";
import { isOAuthError } from "../../auth/errors.js";
import { runWithAuthContext } from "../../auth/auth-context.js";
import { logger } from "../../utils/logger.js";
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
  checkRateLimit,
  parseStrictPositiveInt,
  setSecurityHeaders,
  setCorsHeaders,
  validateHostHeader,
  verifyBearerTokenConstantTime,
} from "./security.js";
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
  isRateLimitExemptMetricsRequest,
} from "./metrics-endpoint.js";

export type { HttpTransportConfig } from "./types.js";

const DIGITS_ONLY_RE = /^\d+$/;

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

  // Rate limiting state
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
          logger.error("HTTP request handler error", { error: String(error) });
          if (!res.headersSent) {
            res.writeHead(500, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Internal server error" }));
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
          logger.error(`HTTP transport error: ${err.message}`, {
            module: "TRANSPORT" as const,
            code: "HTTP_SERVER_ERROR",
          });
        });
        // Start deterministic rate limit cleanup (every 60s)
        if (this.config.enableRateLimit) {
          this.rateLimitCleanupInterval = setInterval(() => {
            const now = Date.now();
            for (const [ip, entry] of this.rateLimitMap) {
              if (now > entry.resetTime) {
                this.rateLimitMap.delete(ip);
              }
            }
          }, 60_000);
          this.rateLimitCleanupInterval.unref();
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

    // Close all active transports and stop idle/TTL sweep
    await this.sessionManager.closeAll();

    return new Promise((resolve) => {
      const srv = this.server;
      this.server = null;
      if (srv) {
        srv.close(() => {
          logger.info("HTTP transport stopped");
          resolve();
        });
        srv.closeIdleConnections?.();
      } else {
        resolve();
      }
    });
  }

  /**
   * Check if a path is public (bypasses authentication)
   */
  private isPublicPath(pathname: string): boolean {
    return matchPublicPath(pathname, this.config.publicPaths ?? []);
  }

  /** Validate bearer token auth when configured. Returns true if request was rejected. */
  private checkBearerAuth(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): boolean {
    if (!this.config.authToken || (this.config.resourceServer && this.config.tokenValidator)) return false;
    if (this.isPublicPath(pathname)) return false;
    const authHeader = req.headers.authorization;
    if (!authHeader?.startsWith("Bearer ")) {
      res.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate": 'Bearer realm="postgres-mcp"',
      });
      res.end(
        JSON.stringify({
          error: "unauthorized",
          error_description: "Bearer token required",
        }),
      );
      return true;
    }
    if (
      !verifyBearerTokenConstantTime(
        authHeader.slice(7),
        this.config.authToken,
      )
    ) {
      res.writeHead(401, {
        "Content-Type": "application/json",
        "WWW-Authenticate":
          'Bearer realm="postgres-mcp", error="invalid_token"',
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

  // [INVARIANT]: Exempt /metrics from rate limits only when unauthenticated or carrying a valid static bearer token so OAuth JWKS verification stays rate-limited.
  private shouldEnforceRequestLimits(
    req: IncomingMessage,
    pathname: string,
  ): { enforce: boolean; staticBearerVerified: boolean } {
    const exemptFromRateLimit = isRateLimitExemptMetricsRequest(
      req,
      pathname,
      this.config.enableMetrics === true,
    );
    if (!exemptFromRateLimit) {
      return { enforce: true, staticBearerVerified: false };
    }
    const hasAuth =
      this.config.authToken !== undefined ||
      this.config.resourceServer !== undefined;
    if (!hasAuth) {
      return { enforce: false, staticBearerVerified: false };
    }
    const hasValidStaticBearer =
      this.config.authToken !== undefined &&
      this.config.resourceServer === undefined &&
      req.headers.authorization?.startsWith("Bearer ") === true &&
      verifyBearerTokenConstantTime(
        req.headers.authorization.slice(7),
        this.config.authToken,
      );
    return {
      enforce: !hasValidStaticBearer,
      staticBearerVerified: hasValidStaticBearer,
    };
  }

  /** Reject requests that exceed rate limit or Content-Length ceiling. */
  private checkRequestLimits(
    req: IncomingMessage,
    res: ServerResponse,
  ): boolean {
    const rateLimitResult = checkRateLimit(req, this.config, this.rateLimitMap);
    if (!rateLimitResult.allowed) {
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
      };
      if (rateLimitResult.retryAfterSeconds !== undefined) {
        headers["Retry-After"] = String(rateLimitResult.retryAfterSeconds);
      }
      res.writeHead(429, headers);
      res.end(
        JSON.stringify({
          error: "rate_limit_exceeded",
          error_description: "Too many requests. Please try again later.",
        }),
      );
      return true;
    }
    const maxBodySize = this.config.maxBodySize ?? DEFAULTS.MAX_BODY_SIZE;
    const rawContentLength = req.headers["content-length"];
    if (rawContentLength !== undefined && rawContentLength !== "") {
      const trimmed = rawContentLength.trim();
      if (!DIGITS_ONLY_RE.test(trimmed)) {
        res.writeHead(400, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "invalid_content_length" }));
        return true;
      }
      const contentLength = Number(trimmed);
      if (!Number.isSafeInteger(contentLength) || contentLength > maxBodySize) {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            error: "payload_too_large",
            error_description: `Request body exceeds maximum size of ${String(maxBodySize)} bytes.`,
          }),
        );
        return true;
      }
    }
    return false;
  }

  /** Validate OAuth bearer token when configured. Returns `{ rejected, authCtx }`. */
  private async resolveOAuthContext(
    req: IncomingMessage,
    res: ServerResponse,
    pathname: string,
  ): Promise<{ rejected: boolean; authCtx?: AuthenticatedContext | undefined }> {
    if (
      !this.config.resourceServer ||
      !this.config.tokenValidator ||
      this.isPublicPath(pathname)
    ) {
      return { rejected: false };
    }
    try {
      const authCtx = await validateAuth(req.headers.authorization, {
        tokenValidator: this.config.tokenValidator,
        required: true,
      });
      return { rejected: false, authCtx };
    } catch (error: unknown) {
      const { status, body } = formatOAuthError(error);
      const wwwAuth = isOAuthError(error) ? error.wwwAuthenticate : "Bearer";
      res.writeHead(status, {
        "Content-Type": "application/json",
        "WWW-Authenticate": wwwAuth,
      });
      res.end(JSON.stringify(body));
      return { rejected: true };
    }
  }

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
        !!this.config.resourceServer,
        req.method === "HEAD",
      );
      return;
    }

    const limitCheck = this.shouldEnforceRequestLimits(req, url.pathname);
    if (limitCheck.enforce && this.checkRequestLimits(req, res)) {
      return;
    }
    if (url.pathname === "/.well-known/oauth-protected-resource" && (req.method === "GET" || req.method === "HEAD")) {
      handleProtectedResourceMetadata(res, this.config.resourceServer);
      return;
    }
    if (url.pathname === "/" && req.method === "GET") {
      handleRootInfo(res, this.config.enableMetrics === true);
      return;
    }
    if (
      !limitCheck.staticBearerVerified &&
      this.checkBearerAuth(req, res, url.pathname)
    ) {
      return;
    }

    const authResult = await this.resolveOAuthContext(req, res, url.pathname);
    if (authResult.rejected) return;
    const authCtx = authResult.authCtx;

    const dispatch = async (): Promise<void> => {
      if (
        this.config.enableMetrics === true &&
        url.pathname === "/metrics" &&
        handleAuthenticatedMetricsRequest(
          req,
          res,
          authCtx,
          this.config.databaseName,
        )
      ) {
        return;
      }
      if (url.pathname === "/mcp") {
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

  /**
   * Get all active transports (for testing/introspection)
   */
  getTransports(): Map<string, NodeStreamableHTTPServerTransport> {
    return this.transports;
  }
}

/**
 * Create an HTTP transport instance
 */
export function createHttpTransport(
  config: HttpTransportConfig,
  onConnect?: (transport: Transport) => void | Promise<void>,
): HttpTransport {
  return new HttpTransport(config, onConnect);
}
