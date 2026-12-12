/**
 * postgres-mcp - HTTP Transport Security Utilities
 *
 * Standalone security functions extracted from the HttpTransport class.
 * These handle security headers, CORS headers, rate limiting, DNS rebinding
 * protection, and body parsing.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isPrivateOrReservedIp, stripIpv6Brackets } from "../../auth/ip-cidr.js";
import type { HttpTransportConfig } from "./types.js";

const DEFAULT_ALLOWED_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);
const MAX_RATE_LIMIT_IPS = 10_000;
const MAX_JSON_NESTING_DEPTH = 32;
const MAX_JSONRPC_BATCH_SIZE = 16;

export function parseStrictPositiveInt(
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined || raw === "") return fallback;
  const trimmed = raw.trim();
  if (!/^[1-9]\d*$/.test(trimmed)) return fallback;
  const parsed = Number(trimmed);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export function verifyBearerTokenConstantTime(
  providedToken: string,
  expectedToken: string,
): boolean {
  const providedDigest = createHash("sha256")
    .update(providedToken, "utf8")
    .digest();
  const expectedDigest = createHash("sha256")
    .update(expectedToken, "utf8")
    .digest();
  return timingSafeEqual(providedDigest, expectedDigest);
}

function parseStrictHostHeader(hostHeader: string): string | null {
  const trimmed = hostHeader.trim();
  if (trimmed === "" || trimmed.length > 255) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const c = trimmed.charCodeAt(i);
    if (c <= 0x20 || c >= 0x7f) return null;
  }
  if (/[@/\\?#]/.test(trimmed)) return null;

  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx <= 1) return null;
    const ipv6Host = trimmed.slice(1, closeIdx).toLowerCase();
    const rest = trimmed.slice(closeIdx + 1);
    if (rest !== "" && !/^:\d{1,5}$/.test(rest)) return null;
    return ipv6Host;
  }

  const colonIdx = trimmed.indexOf(":");
  if (colonIdx !== -1) {
    if (trimmed.includes(":", colonIdx + 1)) return null;
    const portStr = trimmed.slice(colonIdx + 1);
    if (!/^\d{1,5}$/.test(portStr)) return null;
    const portNum = Number(portStr);
    if (portNum < 1 || portNum > 65535) return null;
    const hostPart = trimmed.slice(0, colonIdx).toLowerCase();
    return hostPart !== "" ? hostPart : null;
  }

  return trimmed.toLowerCase();
}

function writeForbiddenHost(res: ServerResponse, message: string): false {
  res.writeHead(403, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: { code: -32000, message },
      id: null,
    }),
  );
  return false;
}

/**
 * Validate the Host header to prevent DNS rebinding and userinfo (`evil@127.0.0.1`) attacks.
 */
export function validateHostHeader(
  req: IncomingMessage,
  res: ServerResponse,
  config?: Pick<HttpTransportConfig, "host" | "allowedHosts">,
): boolean {
  const hostHeader = req.headers.host;
  if (!hostHeader) {
    return writeForbiddenHost(res, "Missing Host header");
  }

  const hostname = parseStrictHostHeader(hostHeader);
  if (hostname === null) {
    return writeForbiddenHost(res, "Invalid Host header");
  }

  if (DEFAULT_ALLOWED_HOSTNAMES.has(hostname)) {
    return true;
  }

  const bindHost = config?.host
    ? stripIpv6Brackets(config.host).toLowerCase()
    : undefined;
  if (
    bindHost !== undefined &&
    bindHost !== "0.0.0.0" &&
    bindHost !== "::" &&
    hostname === bindHost
  ) {
    return true;
  }

  if (config?.allowedHosts) {
    for (const allowed of config.allowedHosts) {
      if (stripIpv6Brackets(allowed).trim().toLowerCase() === hostname) {
        return true;
      }
    }
  }

  return writeForbiddenHost(res, `Invalid Host: ${hostname}`);
}

/**
 * Rate limit entry for tracking request counts per IP
 */
export interface RateLimitEntry {
  count: number;
  resetTime: number;
}

/** Default configuration values */
export const DEFAULTS = {
  RATE_LIMIT_WINDOW_MS: 60000, // 1 minute
  RATE_LIMIT_MAX_REQUESTS: 100,
  MAX_BODY_SIZE: 1048576, // 1MB
  HSTS_MAX_AGE: 31536000, // 1 year
} as const;

/**
 * Extract the client IP address from the request.
 * When `trustProxy` is enabled, walks `X-Forwarded-For` right-to-left to select
 * the rightmost non-private/non-loopback IP (falling back to rightmost valid IP),
 * preventing attacker-prepended `X-Forwarded-For` spoofing.
 */
export function getClientIp(
  req: IncomingMessage,
  trustProxyOrConfig: boolean | Pick<HttpTransportConfig, "trustProxy">,
): string {
  const trustProxy =
    typeof trustProxyOrConfig === "boolean"
      ? trustProxyOrConfig
      : (trustProxyOrConfig.trustProxy ?? false);
  if (trustProxy) {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string") {
      const candidates = forwarded
        .split(",")
        .map((s) => s.trim())
        .filter((s) => s.length > 0);
      for (let i = candidates.length - 1; i >= 0; i--) {
        const candidate = candidates[i];
        if (candidate !== undefined && !isPrivateOrReservedIp(candidate)) {
          return candidate;
        }
      }
      const rightmost = candidates[candidates.length - 1];
      if (rightmost !== undefined) {
        return rightmost;
      }
    }
  }
  return req.socket.remoteAddress ?? "unknown";
}

/**
 * Check rate limit for a request (capped at 10,000 tracked IPs).
 */
export function checkRateLimit(
  req: IncomingMessage,
  config: HttpTransportConfig,
  rateLimitMap: Map<string, RateLimitEntry>,
): { allowed: boolean; retryAfterSeconds?: number } {
  if (!config.enableRateLimit) {
    return { allowed: true };
  }

  const clientIp = getClientIp(req, config.trustProxy ?? false);
  const now = Date.now();
  const windowMs = config.rateLimitWindowMs ?? DEFAULTS.RATE_LIMIT_WINDOW_MS;
  const maxRequests =
    config.rateLimitMaxRequests ??
    parseStrictPositiveInt(
      process.env["MCP_RATE_LIMIT_MAX"],
      DEFAULTS.RATE_LIMIT_MAX_REQUESTS,
    );

  const entry = rateLimitMap.get(clientIp);

  if (!entry || now > entry.resetTime) {
    if (!rateLimitMap.has(clientIp) && rateLimitMap.size >= MAX_RATE_LIMIT_IPS) {
      for (const [ip, existing] of rateLimitMap) {
        if (now > existing.resetTime) rateLimitMap.delete(ip);
      }
      if (rateLimitMap.size >= MAX_RATE_LIMIT_IPS) {
        const oldestIp = rateLimitMap.keys().next().value;
        if (oldestIp !== undefined) rateLimitMap.delete(oldestIp);
      }
    }
    rateLimitMap.set(clientIp, { count: 1, resetTime: now + windowMs });
    return { allowed: true };
  }

  if (entry.count >= maxRequests) {
    const retryAfterSeconds = Math.ceil((entry.resetTime - now) / 1000);
    return { allowed: false, retryAfterSeconds };
  }

  entry.count++;
  return { allowed: true };
}

// =============================================================================
// Security Headers
// =============================================================================

/**
 * Set security headers for all responses
 */
export function setSecurityHeaders(
  res: ServerResponse,
  config: HttpTransportConfig,
): void {
  // Prevent MIME type sniffing
  res.setHeader("X-Content-Type-Options", "nosniff");
  // Prevent clickjacking
  res.setHeader("X-Frame-Options", "DENY");
  // Prevent caching
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  // Referrer policy
  res.setHeader("Referrer-Policy", "no-referrer");
  // Permissions policy (restrict browser features)
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=()",
  );
  // Content Security Policy (restrict origins)
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; frame-ancestors 'none'",
  );

  // HSTS header — only set if explicitly enabled (requires HTTPS)
  if (config.enableHSTS) {
    const maxAge = config.hstsMaxAge ?? DEFAULTS.HSTS_MAX_AGE;
    res.setHeader(
      "Strict-Transport-Security",
      `max-age=${String(maxAge)}; includeSubDomains`,
    );
  }
}

/**
 * Set CORS headers based on configuration.
 *
 * Two distinct paths:
 *
 * 1. CREDENTIAL PATH (corsAllowCredentials=true): only exact allowlist matches
 *    are accepted. The ACAO header is set to the value from the allowlist array
 *    (config-sourced, not user-input-sourced), satisfying CodeQL's taint analysis.
 *
 * 2. NO-CREDENTIAL PATH: wildcards and subdomain patterns are permitted.
 *    Reflecting the request origin is safe here because ACAC is never set.
 */
export function setCorsHeaders(
  req: IncomingMessage,
  res: ServerResponse,
  config: HttpTransportConfig,
): void {
  const origins = config.corsOrigins;
  if (!origins || origins.length === 0) return;

  const requestOrigin = req.headers.origin;
  if (!requestOrigin) return;

  if (config.corsAllowCredentials) {
    // --- CREDENTIAL PATH ---
    // Only exact string matches are safe for credential-bearing cross-origin requests.
    // Wildcards and subdomain patterns are explicitly rejected here to prevent
    // credential leakage to untrusted origins.
    //
    // IMPORTANT: we use `allowlistedOrigin` (a value from the config array, a
    // trusted source) as the ACAO header value — NOT `requestOrigin` (user input).
    // This severs the taint chain that CodeQL's js/cors-misconfiguration-for-credentials
    // rule tracks from req.headers.origin → Access-Control-Allow-Origin.
    const allowlistedOrigin = origins.find(
      (o) => o !== "*" && !o.startsWith("*.") && o === requestOrigin,
    );
    if (allowlistedOrigin !== undefined) {
      res.setHeader("Access-Control-Allow-Origin", allowlistedOrigin);
      res.setHeader(
        "Access-Control-Allow-Methods",
        "GET, POST, DELETE, OPTIONS",
      );
      res.setHeader(
        "Access-Control-Allow-Headers",
        "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
      );
      res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
      res.setHeader("Access-Control-Max-Age", "86400");
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Credentials", "true");
    }
    return;
  }

  // --- NO-CREDENTIAL PATH ---
  // No Access-Control-Allow-Credentials header is emitted here, so reflecting
  // the request origin (even for wildcard/subdomain matches) is safe per spec.
  const isAllowed =
    origins.includes("*") ||
    origins.some((allowed) => {
      if (allowed === "*") return true;
      if (allowed.startsWith("*.")) {
        // Wildcard subdomain matching: "*.example.com" → ".example.com"
        const domain = allowed.slice(1);
        return (
          requestOrigin.endsWith(domain) && requestOrigin.length > domain.length
        );
      }
      return requestOrigin === allowed;
    });

  if (isAllowed) {
    res.setHeader("Access-Control-Allow-Origin", requestOrigin);
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID",
    );
    res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
    res.setHeader("Access-Control-Max-Age", "86400");
    res.setHeader("Vary", "Origin");
  }
}

// =============================================================================
// Body Parsing
// =============================================================================

function assertJsonShapeBounds(value: unknown, depth = 0): void {
  if (depth > MAX_JSON_NESTING_DEPTH) {
    throw new Error("JSON nesting depth exceeds maximum allowed limit");
  }
  if (depth === 0 && Array.isArray(value) && value.length > MAX_JSONRPC_BATCH_SIZE) {
    throw new Error(
      `JSON-RPC batch size exceeds maximum allowed (${String(MAX_JSONRPC_BATCH_SIZE)})`,
    );
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertJsonShapeBounds(item, depth + 1);
    }
    return;
  }
  for (const val of Object.values(value)) {
    assertJsonShapeBounds(val, depth + 1);
  }
}

/**
 * Read and parse JSON body from an incoming request.
 * Returns undefined for GET/DELETE/OPTIONS (no body expected).
 * Enforces maxBodySize, JSON nesting depth (`<= 32`), and batch array size (`<= 16`).
 */
export async function readBody(
  req: IncomingMessage,
  res: ServerResponse,
  maxBodySize: number,
): Promise<unknown> {
  if (
    req.method === "GET" ||
    req.method === "DELETE" ||
    req.method === "OPTIONS"
  ) {
    return undefined;
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    let limitExceeded = false;

    req.on("data", (chunk: Buffer) => {
      if (limitExceeded) return;
      receivedBytes += chunk.length;
      if (receivedBytes > maxBodySize) {
        limitExceeded = true;
        req.destroy();
        if (!res.headersSent) {
          res.writeHead(413, { "Content-Type": "application/json" });
          res.end(
            JSON.stringify({
              error: "payload_too_large",
              error_description: `Request body exceeds maximum size of ${String(maxBodySize)} bytes.`,
            }),
          );
        }
        reject(new Error("Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (limitExceeded) return;
      const raw = Buffer.concat(chunks).toString("utf-8");
      if (!raw) {
        resolve(undefined);
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        reject(new Error("Invalid JSON in request body"));
        return;
      }
      try {
        assertJsonShapeBounds(parsed);
        resolve(parsed);
      } catch (err: unknown) {
        reject(
          err instanceof Error
            ? err
            : new Error("Invalid JSON in request body"),
        );
      }
    });
    req.on("error", reject);
  });
}
