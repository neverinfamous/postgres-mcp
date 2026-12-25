/**
 * postgres-mcp - HTTP Transport Request Guards
 *
 * [INTENT]: Standalone auth, rate-limit, and body-length guard helpers extracted
 * from HttpTransport (`./server.ts`) to keep the transport class concise and
 * maintain shallow control-flow nesting.
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import {
  validateAuth,
  formatOAuthError,
  type AuthenticatedContext,
} from "../../auth/middleware.js";
import { isOAuthError } from "../../auth/errors.js";
import type { HttpTransportConfig } from "./types.js";
import {
  type RateLimitEntry,
  DEFAULTS,
  isPublicPath as matchPublicPath,
  checkRateLimit,
  verifyBearerTokenConstantTime,
} from "./security.js";
import { isRateLimitExemptMetricsRequest } from "./metrics-endpoint.js";

const DIGITS_ONLY_RE = /^\d+$/;

/**
 * Start a periodic sweep timer removing expired rate-limit entries.
 */
export function startRateLimitCleanup(
  rateLimitMap: Map<string, RateLimitEntry>,
): NodeJS.Timeout {
  const interval = setInterval(() => {
    const now = Date.now();
    for (const [ip, entry] of rateLimitMap) {
      if (now >= entry.resetTime) {
        rateLimitMap.delete(ip);
      }
    }
  }, 60_000);
  interval.unref();
  return interval;
}

/**
 * Validate static bearer token auth when configured. Returns true if rejected.
 */
export function checkBearerAuth(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  config: HttpTransportConfig,
  isPublic?: boolean,
): boolean {
  if (!config.authToken || (config.resourceServer && config.tokenValidator)) {
    return false;
  }
  if (isPublic ?? matchPublicPath(pathname, config.publicPaths ?? [])) return false;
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
  if (!verifyBearerTokenConstantTime(authHeader.slice(7), config.authToken)) {
    res.writeHead(401, {
      "Content-Type": "application/json",
      "WWW-Authenticate": 'Bearer realm="postgres-mcp", error="invalid_token"',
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
 * [INVARIANT]: Exempt `/health` and `/metrics` (GET/HEAD) from rate limits only
 * when unauthenticated or carrying a valid static bearer token so OAuth JWKS
 * verification stays rate-limited (`HttpTransport.handleRequest` currently
 * short-circuits `/health` earlier).
 */
export function shouldEnforceRequestLimits(
  req: IncomingMessage,
  pathname: string,
  config: HttpTransportConfig,
): { enforce: boolean; staticBearerVerified: boolean } {
  const exemptFromRateLimit = isRateLimitExemptMetricsRequest(
    req,
    pathname,
    config.enableMetrics === true,
  );
  if (!exemptFromRateLimit) {
    return { enforce: true, staticBearerVerified: false };
  }
  const hasAuth =
    config.authToken !== undefined || config.resourceServer !== undefined;
  if (!hasAuth) {
    return { enforce: false, staticBearerVerified: false };
  }
  const hasValidStaticBearer =
    config.authToken !== undefined &&
    config.resourceServer === undefined &&
    req.headers.authorization?.startsWith("Bearer ") === true &&
    verifyBearerTokenConstantTime(
      req.headers.authorization.slice(7),
      config.authToken,
    );
  return {
    enforce: !hasValidStaticBearer,
    staticBearerVerified: hasValidStaticBearer,
  };
}

/**
 * Reject requests that exceed rate limit or Content-Length ceiling.
 */
export function checkRequestLimits(
  req: IncomingMessage,
  res: ServerResponse,
  config: HttpTransportConfig,
  rateLimitMap: Map<string, RateLimitEntry>,
): boolean {
  const rateLimitResult = checkRateLimit(req, config, rateLimitMap);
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
  const maxBodySize = config.maxBodySize ?? DEFAULTS.MAX_BODY_SIZE;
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

/**
 * Validate OAuth bearer token when configured. Returns `{ rejected, authCtx }`.
 */
export async function resolveOAuthContext(
  req: IncomingMessage,
  res: ServerResponse,
  pathname: string,
  config: HttpTransportConfig,
  isPublic?: boolean,
): Promise<{ rejected: boolean; authCtx?: AuthenticatedContext | undefined }> {
  if (
    !config.resourceServer ||
    !config.tokenValidator ||
    (isPublic ?? matchPublicPath(pathname, config.publicPaths ?? []))
  ) {
    return { rejected: false };
  }
  try {
    const authCtx = await validateAuth(req.headers.authorization, {
      tokenValidator: config.tokenValidator,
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
