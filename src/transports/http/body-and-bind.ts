/**
 * postgres-mcp — HTTP Bind Safety, Content-Type, URL & Body Parsing
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { isLoopbackHost } from "../../auth/ip-cidr.js";
import { exceedsJsonBracketDepth, isRecord } from "../../utils/type-guards.js";
import type { HttpTransportConfig } from "./types.js";

export const MAX_JSON_NESTING_DEPTH = 32;
export const MAX_JSONRPC_BATCH_SIZE = 16;

/**
 * Strict boolean env parser for programmatic HTTP transport fallbacks.
 * Mirrors CLI `parseStrictEnvBoolean` without importing `src/cli/`.
 */
export function parseTransportEnvBoolean(
  raw: string | undefined,
  envVarName: string,
): boolean {
  if (raw === undefined) return false;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "" || normalized === "false" || normalized === "0") {
    return false;
  }
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  throw new Error(
    `Invalid boolean value for ${envVarName} (expected 'true', 'false', '1', or '0').`,
  );
}

export type BodyReadErrorKind =
  | "payload_too_large"
  | "invalid_request"
  | "parse_error";

/**
 * Typed HTTP request body parsing / shape validation error.
 */
export class BodyReadError extends Error {
  readonly kind: BodyReadErrorKind;

  constructor(kind: BodyReadErrorKind, message: string) {
    super(message);
    this.name = "BodyReadError";
    this.kind = kind;
  }
}

/**
 * [BOUNDARY]: Fail-closed startup validation for HTTP bind host, auth tokens, and CORS.
 * Rejects whitespace-only `authToken` unconditionally before loopback/CORS checks.
 */
export function assertHttpBindIsSafe(
  config: Pick<
    HttpTransportConfig,
    | "host"
    | "resourceServer"
    | "tokenValidator"
    | "authToken"
    | "corsOrigins"
    | "allowUnauthenticatedNetwork"
  >,
): void {
  if (
    typeof config.authToken === "string" &&
    config.authToken.trim().length === 0
  ) {
    throw new Error(
      "Refusing to start HTTP server with an empty or whitespace-only authToken.",
    );
  }

  const bindHost = config.host ?? "127.0.0.1";
  const hasOAuth = Boolean(config.resourceServer && config.tokenValidator);
  const hasBearerToken =
    typeof config.authToken === "string" && config.authToken.trim().length > 0;
  const allowUnauth =
    config.allowUnauthenticatedNetwork ??
    parseTransportEnvBoolean(
      process.env["MCP_ALLOW_UNAUTHENTICATED_NETWORK"],
      "MCP_ALLOW_UNAUTHENTICATED_NETWORK",
    );

  if (
    (config.corsOrigins ?? []).includes("*") &&
    !hasOAuth &&
    !hasBearerToken &&
    !allowUnauth
  ) {
    throw new Error(
      "Refusing to start unauthenticated HTTP server with wildcard CORS origin '*'. " +
        "Configure OAuth (--oauth-enabled), set a bearer token (--auth-token / MCP_AUTH_TOKEN), " +
        "restrict corsOrigins, or explicitly pass --allow-unauthenticated-network.",
    );
  }

  if (isLoopbackHost(bindHost)) {
    return;
  }

  if (!hasOAuth && !hasBearerToken && !allowUnauth) {
    throw new Error(
      `Refusing to bind unauthenticated HTTP server to non-loopback host '${bindHost}'. ` +
        "Configure OAuth (--oauth-enabled), set a bearer token (--auth-token / MCP_AUTH_TOKEN), " +
        "bind to 127.0.0.1, or explicitly pass --allow-unauthenticated-network.",
    );
  }
}

/**
 * Validate `Content-Type` on POST requests. Returns `false` and writes `415`
 * when the header is missing, empty, or not a JSON media type.
 */
export function validatePostContentType(
  req: IncomingMessage,
  res: ServerResponse,
): boolean {
  const rawHeader = req.headers["content-type"];
  if (typeof rawHeader !== "string" || rawHeader.trim() === "") {
    res.writeHead(415, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        jsonrpc: "2.0",
        error: {
          code: -32600,
          message: "Unsupported Media Type: expected application/json",
        },
        id: null,
      }),
    );
    return false;
  }

  const mediaType = (rawHeader.split(";")[0] ?? "").trim().toLowerCase();
  if (
    mediaType === "application/json" ||
    (mediaType.startsWith("application/") && mediaType.endsWith("+json"))
  ) {
    return true;
  }

  res.writeHead(415, { "Content-Type": "application/json" });
  res.end(
    JSON.stringify({
      jsonrpc: "2.0",
      error: {
        code: -32600,
        message: "Unsupported Media Type: expected application/json",
      },
      id: null,
    }),
  );
  return false;
}

/**
 * Parse incoming request URL safely; writes `400` and returns `null` if malformed.
 */
export function parseRequestUrl(
  req: IncomingMessage,
  res: ServerResponse,
): URL | null {
  try {
    return new URL(req.url ?? "/", `http://${req.headers.host ?? "127.0.0.1"}`);
  } catch {
    res.writeHead(400, { "Content-Type": "application/json" });
    res.end(
      JSON.stringify({
        error: "bad_request",
        error_description: "Malformed request URL",
      }),
    );
    return null;
  }
}

const MAX_JSON_TOTAL_ELEMENTS = 25_000;

// [BOUNDARY]: Enforces MAX_JSON_NESTING_DEPTH (32), MAX_JSON_TOTAL_ELEMENTS (25,000), MAX_JSONRPC_BATCH_SIZE (16), and rejects prototype-pollution keys.
export function assertJsonShapeBounds(
  value: unknown,
  depth = 0,
  counter: { count: number } = { count: 0 },
): void {
  if (++counter.count > MAX_JSON_TOTAL_ELEMENTS) {
    throw new BodyReadError(
      "invalid_request",
      `JSON payload element count exceeds maximum allowed (${String(MAX_JSON_TOTAL_ELEMENTS)})`,
    );
  }
  if (depth > MAX_JSON_NESTING_DEPTH) {
    throw new BodyReadError(
      "invalid_request",
      "JSON nesting depth exceeds maximum allowed limit",
    );
  }
  if (
    depth === 0 &&
    Array.isArray(value) &&
    value.length > MAX_JSONRPC_BATCH_SIZE
  ) {
    throw new BodyReadError(
      "invalid_request",
      `JSON-RPC batch size exceeds maximum allowed (${String(MAX_JSONRPC_BATCH_SIZE)})`,
    );
  }
  if (value === null || typeof value !== "object") {
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertJsonShapeBounds(item, depth + 1, counter);
    }
    return;
  }
  if (!isRecord(value)) {
    return;
  }
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue;
    if (
      key === "__proto__" ||
      key === "constructor" ||
      key === "prototype"
    ) {
      throw new BodyReadError(
        "invalid_request",
        `Disallowed property key "${key}" in JSON-RPC body`,
      );
    }
    assertJsonShapeBounds(value[key], depth + 1, counter);
  }
}

function parseAndValidateBody(chunks: readonly Buffer[]): unknown {
  const raw =
    chunks.length === 1
      ? (chunks[0]?.toString("utf-8") ?? "")
      : Buffer.concat(chunks).toString("utf-8");
  if (!raw) return undefined;
  if (exceedsJsonBracketDepth(raw, MAX_JSON_NESTING_DEPTH)) {
    throw new BodyReadError(
      "invalid_request",
      "JSON nesting depth exceeds maximum allowed limit",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new BodyReadError("parse_error", "Invalid JSON in request body");
  }
  assertJsonShapeBounds(parsed);
  return parsed;
}

/**
 * [SIDE-EFFECT]: Writes HTTP 413 with `Connection: close` when headers are
 * unsent/unended, then invokes `onFinished` (or calls `onFinished` immediately
 * when already sent/ended so callers can destroy `req`).
 */
export function writePayloadTooLarge(
  res: ServerResponse,
  maxBodySize: number,
  onFinished?: () => void,
): void {
  if (res.headersSent || res.writableEnded) {
    onFinished?.();
    return;
  }
  res.writeHead(413, {
    "Content-Type": "application/json",
    Connection: "close",
  });
  res.end(
    JSON.stringify({
      error: "payload_too_large",
      error_description: `Request body exceeds maximum size of ${String(maxBodySize)} bytes.`,
    }),
    onFinished,
  );
}

const REJECTED_REQ_LINGER_MS = 100;

/**
 * [SIDE-EFFECT]: Teardown helper for rejected HTTP 413 requests. Destroys
 * socketless mocks immediately; on live sockets, waits up to 100ms (unref'd)
 * before calling `req.destroy()` so `Connection: close` flushes a clean FIN
 * rather than triggering Winsock TCP RST / `ECONNRESET` while unread body bytes
 * remain in the receive buffer (RFC 9112 §9.6 lingering close).
 */
export function teardownRejectedRequest(req: IncomingMessage): void {
  if (req.destroyed) return;
  if ((req.socket as unknown) === undefined || (req.socket as unknown) === null) {
    req.destroy();
    return;
  }
  const timer = setTimeout(() => {
    if (!req.destroyed) {
      req.destroy();
    }
  }, REJECTED_REQ_LINGER_MS);
  timer.unref();
  req.once("close", () => {
    clearTimeout(timer);
  });
}

/**
 * Read and parse JSON body from an incoming request.
 * Returns undefined for GET/HEAD/DELETE/OPTIONS (no body expected).
 * Enforces maxBodySize, pre-`JSON.parse()` nesting depth (`<= 32` via `exceedsJsonBracketDepth`), total elements (`<= 25,000`), prototype-pollution key rejection, and batch array size (`<= 16`) via `assertJsonShapeBounds`. [SIDE-EFFECT]: On `payload_too_large`, pauses `req`, initiates HTTP 413 with `Connection: close` when headers are unsent/unended, and invokes `teardownRejectedRequest(req)` after `res.end` finishes (or immediately if already sent/ended); `parse_error` and `invalid_request` leave `res` unwritten.
 */
export async function readBody(
  req: IncomingMessage,
  res: ServerResponse,
  maxBodySize: number,
): Promise<unknown> {
  if (
    req.method === "GET" ||
    req.method === "HEAD" ||
    req.method === "DELETE" ||
    req.method === "OPTIONS"
  ) {
    return undefined;
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let receivedBytes = 0;
    let limitExceeded = false;
    let settled = false;

    const settleResolve = (value: unknown): void => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    const settleReject = (err: Error): void => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    req.on("data", (chunk: Buffer) => {
      if (limitExceeded || settled) return;
      receivedBytes += chunk.length;
      if (receivedBytes > maxBodySize) {
        limitExceeded = true;
        req.pause();
        writePayloadTooLarge(res, maxBodySize, () => {
          teardownRejectedRequest(req);
        });
        settleReject(new BodyReadError("payload_too_large", "Payload too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      if (limitExceeded || settled) return;
      try {
        settleResolve(parseAndValidateBody(chunks));
      } catch (err: unknown) {
        settleReject(
          err instanceof Error
            ? err
            : new BodyReadError("parse_error", "Invalid JSON in request body"),
        );
      }
    });
    req.on("close", () => {
      if (!settled && !req.complete && !limitExceeded) {
        settleReject(
          new BodyReadError(
            "invalid_request",
            "Request aborted before body completed",
          ),
        );
      }
    });
    req.on("error", settleReject);
  });
}
