/**
 * postgres-mcp - HTTP Transport Security Utilities
 *
 * Standalone HTTP transport security functions.
 * These handle security headers, CORS headers, rate limiting, DNS rebinding
 * protection, and re-exports body parsing from ./body-and-bind.ts.
 */

import { createHash, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { isPrivateOrReservedIp, stripIpv6Brackets } from "../../auth/ip-cidr.js";
import type { HttpTransportConfig } from "./types.js";

const DEFAULT_ALLOWED_HOSTNAMES = new Set(["localhost", "127.0.0.1", "::1"]);
const MAX_RATE_LIMIT_IPS = 10_000;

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

// [INVARIANT]: SHA-256 pre-hashing equalizes digest lengths so timingSafeEqual never throws or leaks length.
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
    if (rest !== "") {
      if (!/^:\d{1,5}$/.test(rest)) return null;
      const portNum = Number(rest.slice(1));
      if (portNum < 1 || portNum > 65535) return null;
    }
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
      if (stripIpv6Brackets(allowed.trim()).toLowerCase() === hostname) {
        return true;
      }
    }
  }

  return writeForbiddenHost(res, "Invalid Host header");
}

export interface RateLimitEntry {
  count: number;
  resetTime: number;
}

export const DEFAULTS = {
  RATE_LIMIT_WINDOW_MS: 60000, // 1 minute
  RATE_LIMIT_MAX_REQUESTS: 100,
  MAX_BODY_SIZE: 1048576, // 1MB
  HSTS_MAX_AGE: 31536000, // 1 year
} as const;

function extractForwardedClientIp(
  forwarded: string,
  trustProxyHops: number | undefined,
): string | undefined {
  const hasHopCount =
    trustProxyHops !== undefined &&
    Number.isSafeInteger(trustProxyHops) &&
    trustProxyHops >= 1;
  let end = forwarded.length;
  let seen = 0;
  let lastNonEmpty: string | undefined;
  let leftmostNonEmpty: string | undefined;
  while (end > 0) {
    const commaIdx = forwarded.lastIndexOf(",", end - 1);
    const candidate = forwarded.slice(commaIdx + 1, end).trim();
    end = commaIdx;
    if (candidate.length === 0) continue;
    seen++;
    lastNonEmpty ??= candidate;
    leftmostNonEmpty = candidate;
    if (hasHopCount && seen === trustProxyHops) return candidate;
    if (!hasHopCount && !isPrivateOrReservedIp(candidate)) return candidate;
  }
  return hasHopCount ? leftmostNonEmpty : lastNonEmpty;
}

/**
 * Extract the client IP address from the request.
 * [BOUNDARY]: Honors `X-Forwarded-For` only when `trustProxy` is enabled AND
 * the direct TCP peer (`req.socket?.remoteAddress`) is defined and matches
 * `isPrivateOrReservedIp(peer)` — non-private direct peers cannot spoof
 * forwarded headers even when `trustProxy` is true. When `trustProxyHops` is a
 * positive safe integer `N`, selects the entry `N` hops from the right
 * (clamping to the leftmost non-empty entry when fewer than `N` entries are
 * present) so private-network clients behind internal proxies cannot spoof public
 * IPs to rotate rate-limit keys. Otherwise walks right-to-left for the rightmost
 * non-private IP, falling back to the rightmost entry when all candidates are
 * private/reserved.
 */
export function getClientIp(
  req: IncomingMessage,
  trustProxyOrConfig:
    | boolean
    | Pick<HttpTransportConfig, "trustProxy" | "trustProxyHops">,
): string {
  const trustProxy =
    typeof trustProxyOrConfig === "boolean"
      ? trustProxyOrConfig
      : (trustProxyOrConfig.trustProxy ?? false);
  const trustProxyHops =
    typeof trustProxyOrConfig === "boolean"
      ? undefined
      : trustProxyOrConfig.trustProxyHops;
  const peer = req.socket?.remoteAddress;
  if (trustProxy && peer !== undefined && isPrivateOrReservedIp(peer)) {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string") {
      const resolved = extractForwardedClientIp(forwarded, trustProxyHops);
      if (resolved !== undefined) {
        return resolved;
      }
    }
  }
  return peer ?? "unknown";
}

let cachedRateLimitEnvRaw: string | undefined;
let cachedRateLimitMax: number = DEFAULTS.RATE_LIMIT_MAX_REQUESTS;

function getDefaultRateLimitMax(): number {
  const raw = process.env["MCP_RATE_LIMIT_MAX"];
  if (raw !== cachedRateLimitEnvRaw) {
    cachedRateLimitEnvRaw = raw;
    cachedRateLimitMax = parseStrictPositiveInt(
      raw,
      DEFAULTS.RATE_LIMIT_MAX_REQUESTS,
    );
  }
  return cachedRateLimitMax;
}

function evictRateLimitCapacity(
  rateLimitMap: Map<string, RateLimitEntry>,
  now: number,
): void {
  for (const [ip, existing] of rateLimitMap) {
    if (now >= existing.resetTime) {
      rateLimitMap.delete(ip);
    } else {
      break;
    }
  }
  if (rateLimitMap.size >= MAX_RATE_LIMIT_IPS) {
    const oldestIp = rateLimitMap.keys().next().value;
    if (oldestIp !== undefined) rateLimitMap.delete(oldestIp);
  }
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

  const clientIp = getClientIp(req, config);
  const now = Date.now();
  const rawWindowMs = config.rateLimitWindowMs;
  const windowMs =
    rawWindowMs !== undefined &&
    Number.isSafeInteger(rawWindowMs) &&
    rawWindowMs > 0
      ? rawWindowMs
      : DEFAULTS.RATE_LIMIT_WINDOW_MS;
  const rawMaxRequests = config.rateLimitMaxRequests;
  const maxRequests =
    rawMaxRequests !== undefined &&
    Number.isSafeInteger(rawMaxRequests) &&
    rawMaxRequests > 0
      ? rawMaxRequests
      : getDefaultRateLimitMax();

  const entry = rateLimitMap.get(clientIp);

  if (!entry || now >= entry.resetTime) {
    if (entry) {
      // Delete before re-insert so Map insertion order stays monotonic with resetTime.
      rateLimitMap.delete(clientIp);
    } else if (rateLimitMap.size >= MAX_RATE_LIMIT_IPS) {
      evictRateLimitCapacity(rateLimitMap, now);
    }
    rateLimitMap.set(clientIp, { count: 1, resetTime: now + windowMs });
    return { allowed: true };
  }

  if (entry.count >= maxRequests) {
    const retryAfterSeconds = Math.max(1, Math.ceil((entry.resetTime - now) / 1000));
    return { allowed: false, retryAfterSeconds };
  }

  entry.count++;
  return { allowed: true };
}

export function setSecurityHeaders(
  res: ServerResponse,
  config: HttpTransportConfig,
): void {
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("Cache-Control", "no-store, no-cache, must-revalidate");
  res.setHeader("Referrer-Policy", "no-referrer");
  res.setHeader(
    "Permissions-Policy",
    "camera=(), microphone=(), geolocation=()",
  );
  res.setHeader(
    "Content-Security-Policy",
    "default-src 'none'; frame-ancestors 'none'",
  );

  // HSTS header — only set if explicitly enabled (requires HTTPS)
  if (config.enableHSTS) {
    const rawMaxAge = config.hstsMaxAge;
    const maxAge =
      rawMaxAge !== undefined && Number.isSafeInteger(rawMaxAge) && rawMaxAge >= 0
        ? rawMaxAge
        : DEFAULTS.HSTS_MAX_AGE;
    res.setHeader(
      "Strict-Transport-Security",
      `max-age=${String(maxAge)}; includeSubDomains`,
    );
  }
}

function applyCommonCorsHeaders(res: ServerResponse): void {
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
  res.setHeader(
    "Access-Control-Allow-Headers",
    "Content-Type, Authorization, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID, traceparent, tracestate",
  );
  res.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id");
  res.setHeader("Access-Control-Max-Age", "86400");
  res.setHeader("Vary", "Origin");
}

function parseCanonicalHttpOrigin(
  requestOrigin: string,
): { readonly reconstructed: string; readonly hostname: string } | undefined {
  const parsedOrigin = URL.parse(requestOrigin);
  if (
    parsedOrigin === null ||
    (parsedOrigin.protocol !== "http:" && parsedOrigin.protocol !== "https:") ||
    parsedOrigin.origin !== requestOrigin
  ) {
    return undefined;
  }
  return {
    // Reconstruct from validated URL components rather than echoing raw requestOrigin.
    reconstructed: `${parsedOrigin.protocol}//${parsedOrigin.host}`,
    hostname: parsedOrigin.hostname.toLowerCase(),
  };
}

function matchWildcardSubdomainOrigin(
  allowed: string,
  parsed: { readonly reconstructed: string; readonly hostname: string },
): string | undefined {
  // Reject degenerate "*." patterns with no domain suffix.
  if (allowed.length <= 2) return undefined;
  const domain = allowed.slice(1).toLowerCase();
  if (
    domain.startsWith("..") ||
    domain.endsWith(".") ||
    !domain.includes(".", 1)
  ) {
    return undefined;
  }
  if (parsed.hostname.endsWith(domain) && parsed.hostname.length > domain.length) {
    return parsed.reconstructed;
  }
  return undefined;
}

function resolveNonCredentialOrigin(
  origins: readonly string[],
  requestOrigin: string,
): string | undefined {
  let parsed:
    | { readonly reconstructed: string; readonly hostname: string }
    | null
    | undefined;
  for (const allowed of origins) {
    if (allowed.startsWith("*.")) {
      if (parsed === undefined) {
        parsed = parseCanonicalHttpOrigin(requestOrigin) ?? null;
      }
      if (parsed === null) continue;
      const matched = matchWildcardSubdomainOrigin(allowed, parsed);
      if (matched !== undefined) return matched;
    } else if (requestOrigin === allowed) {
      return allowed;
    }
  }
  return undefined;
}

function setCredentialCorsHeaders(
  res: ServerResponse,
  origins: readonly string[],
  requestOrigin: string,
): void {
  // [INVARIANT]: Emit config-sourced allowlistedOrigin (not requestOrigin) to sever CodeQL CORS credential taint.
  const allowlistedOrigin = origins.find(
    (o) => o !== "*" && !o.startsWith("*.") && o === requestOrigin,
  );
  if (allowlistedOrigin !== undefined) {
    res.setHeader("Access-Control-Allow-Origin", allowlistedOrigin);
    applyCommonCorsHeaders(res);
    res.setHeader("Access-Control-Allow-Credentials", "true");
  }
}

function setNonCredentialCorsHeaders(
  res: ServerResponse,
  origins: readonly string[],
  requestOrigin: string,
): void {
  if (origins.includes("*")) {
    res.setHeader("Access-Control-Allow-Origin", "*");
    applyCommonCorsHeaders(res);
    return;
  }
  const matchedOrigin = resolveNonCredentialOrigin(origins, requestOrigin);
  if (matchedOrigin !== undefined) {
    res.setHeader("Access-Control-Allow-Origin", matchedOrigin);
    applyCommonCorsHeaders(res);
  }
}

/**
 * Set CORS headers based on configuration.
 *
 * Two distinct paths kept in separate helpers so CodeQL's path-insensitive
 * credential analysis does not merge them:
 *
 * 1. CREDENTIAL PATH (corsAllowCredentials=true): only exact allowlist matches
 *    are accepted, emitting the config-sourced allowlist value.
 *
 * 2. NO-CREDENTIAL PATH: wildcards (`*` emits `"*"`), exact matches (config-sourced),
 *    and subdomain patterns (reconstructed from validated `URL` components) are
 *    permitted; ACAC is never set.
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
    setCredentialCorsHeaders(res, origins, requestOrigin);
    return;
  }
  setNonCredentialCorsHeaders(res, origins, requestOrigin);
}

/**
 * Check if a URL pathname matches a configured public path pattern.
 * Wildcard patterns ending with `/*` match the exact prefix or paths after a `/` boundary (preventing `/prefix2` collisions).
 */
export function isPublicPath(
  pathname: string,
  publicPaths: readonly string[],
): boolean {
  for (const pattern of publicPaths) {
    if (pattern.endsWith("/*")) {
      const prefix = pattern.slice(0, -2);
      if (pathname === prefix || pathname.startsWith(`${prefix}/`)) {
        return true;
      }
    } else if (pattern === pathname) {
      return true;
    }
  }
  return false;
}

export {
  BodyReadError,
  MAX_JSON_NESTING_DEPTH,
  MAX_JSONRPC_BATCH_SIZE,
  readBody,
} from "./body-and-bind.js";
