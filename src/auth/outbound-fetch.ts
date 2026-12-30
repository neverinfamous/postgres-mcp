/**
 * postgres-mcp - Guarded Outbound Fetch & URL Validation
 *
 * [BOUNDARY]: Enforces HTTPS (with explicit loopback support for local dev),
 * DNS-pinned private/reserved IP blocking (SSRF + DNS-rebinding TOCTOU protection),
 * redirect rejection, and bounded 64 KB JSON reading for RFC 8414 discovery & JWKS.
 */

import { promises as dns } from "node:dns";
import * as http from "node:http";
import * as https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import type * as jose from "jose";
import {
  isLoopbackHost,
  isPrivateOrReservedIp,
  stripIpv6Brackets,
  validateIpLiteral,
} from "./ip-cidr.js";
import { exceedsJsonBracketDepth } from "../utils/type-guards.js";

export { isLoopbackHost, isPrivateOrReservedIp };

export const MAX_OAUTH_RESPONSE_BYTES = 65_536;
const MAX_OAUTH_JSON_DEPTH = 32;
export const DEFAULT_OUTBOUND_REQUEST_TIMEOUT_MS = 10_000;

export const ALLOWED_JWT_TYPS: ReadonlySet<string> = new Set([
  "jwt",
  "at+jwt",
  "application/at+jwt",
]);

export interface OutboundUrlOptions {
  allowLoopback?: boolean;
  lookupFn?: (
    hostname: string,
    options: { all: true },
  ) => Promise<{ address: string; family: number }[]>;
}

export interface PinnedOutboundTarget {
  url: URL;
  address: string;
  family: 4 | 6;
}

export function validateOutboundUrlSyntax(
  rawUrl: string,
  allowLoopback = false,
): URL {
  const url = new URL(rawUrl);
  if (url.username !== "" || url.password !== "") {
    throw new Error("Outbound auth URL must not contain embedded credentials");
  }
  const host = stripIpv6Brackets(url.hostname).toLowerCase();
  if (!host) {
    throw new Error("Outbound auth URL is missing a hostname");
  }
  const loopback = isLoopbackHost(host);
  if (url.protocol === "https:") {
    // Allowed
  } else if (url.protocol === "http:" && allowLoopback && loopback) {
    // Plaintext HTTP allowed only for local loopback dev
  } else {
    throw new Error(`Disallowed outbound URL protocol: ${url.protocol}`);
  }
  if (isIP(host) !== 0 && !validateIpLiteral(host, allowLoopback)) {
    throw new Error(`Disallowed private or reserved IP address: ${host}`);
  }
  return url;
}

export async function resolveAndValidateOutboundUrl(
  rawUrl: string,
  options?: OutboundUrlOptions,
): Promise<PinnedOutboundTarget> {
  const allowLoopback = options?.allowLoopback === true;
  const url = validateOutboundUrlSyntax(rawUrl, allowLoopback);
  const host = stripIpv6Brackets(url.hostname).toLowerCase();
  const literalFamily = isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    return { url, address: host, family: literalFamily };
  }
  if (allowLoopback && host === "localhost") {
    return { url, address: "127.0.0.1", family: 4 };
  }
  const lookup = options?.lookupFn ?? dns.lookup;
  const records = await lookup(host, { all: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new Error(`DNS resolution returned no addresses for ${host}`);
  }
  for (const rec of records) {
    if (!validateIpLiteral(rec.address, allowLoopback)) {
      throw new Error(
        `Outbound URL hostname ${host} resolved to disallowed IP ${rec.address}`,
      );
    }
  }
  const first = records[0];
  const family: 4 | 6 = first?.family === 6 ? 6 : 4;
  return { url, address: first?.address ?? host, family };
}

export async function validateOutboundUrl(
  rawUrl: string,
  options?: OutboundUrlOptions,
): Promise<URL> {
  const resolved = await resolveAndValidateOutboundUrl(rawUrl, options);
  return resolved.url;
}

function checkContentLengthHeader(response: Response, maxBytes: number): void {
  const rawLen = response.headers.get("content-length");
  if (rawLen === null || rawLen === "") return;
  if (!/^\d+$/.test(rawLen.trim())) {
    throw new Error("Invalid Content-Length header on auth response");
  }
  const declared = Number(rawLen.trim());
  if (!Number.isSafeInteger(declared) || declared > maxBytes) {
    throw new Error(
      `Auth response exceeds maximum allowed size (${String(maxBytes)} bytes)`,
    );
  }
}

async function readBoundedStream(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  maxBytes: number,
): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;

  const pump = async (): Promise<void> => {
    const { done, value } = await reader.read();
    if (done) return;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel("Response size limit exceeded");
      throw new Error(
        `Auth response exceeds maximum allowed size (${String(maxBytes)} bytes)`,
      );
    }
    chunks.push(value);
    return pump();
  };

  try {
    await pump();
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString("utf8");
}

export async function readBoundedText(
  response: Response,
  maxBytes = MAX_OAUTH_RESPONSE_BYTES,
): Promise<string> {
  checkContentLengthHeader(response, maxBytes);

  if (response.body && typeof response.body.getReader === "function") {
    return readBoundedStream(response.body.getReader(), maxBytes);
  }

  if (typeof response.text === "function") {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new Error(
        `Auth response exceeds maximum allowed size (${String(maxBytes)} bytes)`,
      );
    }
    return text;
  }

  const rawJson: unknown = await response.json();
  const serialized = JSON.stringify(rawJson);
  if (Buffer.byteLength(serialized, "utf8") > maxBytes) {
    throw new Error(
      `Auth response exceeds maximum allowed size (${String(maxBytes)} bytes)`,
    );
  }
  return serialized;
}

export async function readBoundedJson(
  response: Response,
  maxBytes = MAX_OAUTH_RESPONSE_BYTES,
): Promise<unknown> {
  const text = await readBoundedText(response, maxBytes);
  if (exceedsJsonBracketDepth(text, MAX_OAUTH_JSON_DEPTH)) {
    throw new Error(
      `Auth response exceeds maximum JSON nesting depth (${String(MAX_OAUTH_JSON_DEPTH)})`,
    );
  }
  return JSON.parse(text) as unknown;
}

function createPinnedLookup(address: string, family: 4 | 6): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all === true) {
      callback(null, [{ address, family }]);
    } else {
      callback(null, address, family);
    }
  };
}

type PinnedHeadersInput = Headers | Record<string, string> | [string, string][];

function toNodeHeaders(raw?: PinnedHeadersInput): Record<string, string> {
  const out = new Map<string, string>();
  if (raw === undefined) return Object.fromEntries(out);
  if (raw instanceof Headers) {
    for (const [k, v] of raw.entries()) out.set(k, v);
    return Object.fromEntries(out);
  }
  if (Array.isArray(raw)) {
    for (const [k, v] of raw) out.set(k, v);
    return Object.fromEntries(out);
  }
  for (const [k, v] of Object.entries(raw)) out.set(k, v);
  return Object.fromEntries(out);
}

function toFetchHeaders(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  for (const [k, val] of Object.entries(raw)) {
    if (typeof val === "string") {
      headers.set(k, val);
    } else if (Array.isArray(val)) {
      for (const v of val) headers.append(k, v);
    }
  }
  return headers;
}

function attachBoundedResponseReader(
  req: http.ClientRequest,
  res: http.IncomingMessage,
  maxBytes: number,
  finishErr: (err: Error) => void,
  finishOk: (response: Response) => void,
): void {
  const status = res.statusCode ?? 500;
  // [INVARIANT]: Attach error listener before early destroys and omit the error arg on res.destroy() so redirects/oversized bodies cannot emit ERR_UNHANDLED_ERROR.
  res.on("error", (err) => {
    finishErr(err);
  });
  if (status >= 300 && status < 400) {
    const redirectErr = new Error(
      `Disallowed HTTP redirect (${String(status)}) on auth fetch`,
    );
    res.destroy();
    req.destroy(redirectErr);
    finishErr(redirectErr);
    return;
  }
  const chunks: Buffer[] = [];
  let total = 0;
  res.on("data", (chunk: Buffer) => {
    total += chunk.byteLength;
    if (total > maxBytes) {
      const sizeErr = new Error(
        `Auth response exceeds maximum allowed size (${String(maxBytes)} bytes)`,
      );
      res.destroy();
      req.destroy(sizeErr);
      finishErr(sizeErr);
      return;
    }
    chunks.push(chunk);
  });
  res.on("close", () => {
    if (!res.complete) {
      finishErr(new Error("Outbound auth response closed prematurely"));
    }
  });
  res.on("end", () => {
    try {
      const isNullBodyStatus = status === 204 || status === 205 || status === 304;
      const body = isNullBodyStatus ? null : Buffer.concat(chunks, total);
      finishOk(
        new Response(body, {
          status,
          statusText: res.statusMessage ?? "",
          headers: toFetchHeaders(res.headers),
        }),
      );
    } catch (err: unknown) {
      finishErr(err instanceof Error ? err : new Error(String(err)));
    }
  });
}

// [INVARIANT]: Keep node:http(s) + pinned lookup (not fetch) with hostname/SNI preserved (omitting servername for IP literals) so DNS rebinding cannot bypass SSRF checks.
function executePinnedRequest(
  target: PinnedOutboundTarget,
  init:
    | { method?: string; headers?: PinnedHeadersInput; signal?: AbortSignal }
    | undefined,
  maxBytes: number,
  explicitTimeoutMs?: number,
): Promise<Response> {
  const { url, address, family } = target;
  if (init?.signal?.aborted) {
    return Promise.reject(new Error("Outbound auth request aborted"));
  }
  const effectiveTimeoutMs =
    explicitTimeoutMs !== undefined
      ? resolveRequestTimeoutMs(explicitTimeoutMs)
      : init?.signal === undefined
        ? DEFAULT_OUTBOUND_REQUEST_TIMEOUT_MS
        : undefined;

  return new Promise((resolve, reject) => {
    const host = stripIpv6Brackets(url.hostname);
    const isHttps = url.protocol === "https:";
    const defaultPort = isHttps ? 443 : 80;
    const port = url.port ? Number(url.port) : defaultPort;
    const reqOpts: https.RequestOptions = {
      hostname: host,
      port,
      path: `${url.pathname}${url.search}`,
      method: init?.method ?? "GET",
      headers: toNodeHeaders(init?.headers),
      lookup: createPinnedLookup(address, family),
      ...(isHttps && isIP(host) === 0 ? { servername: host } : {}),
    };

    let settled = false;
    let timeoutTimer: ReturnType<typeof setTimeout> | undefined;
    const clearTimer = (): void => {
      if (timeoutTimer !== undefined) {
        clearTimeout(timeoutTimer);
        timeoutTimer = undefined;
      }
    };
    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      clearTimer();
      init?.signal?.removeEventListener("abort", onAbort);
      reject(err);
    };
    const finishOk = (resp: Response): void => {
      if (settled) return;
      settled = true;
      clearTimer();
      init?.signal?.removeEventListener("abort", onAbort);
      resolve(resp);
    };

    const req = isHttps ? https.request(reqOpts) : http.request(reqOpts);
    const onAbort = (): void => {
      const abortErr = new Error("Outbound auth request aborted");
      req.destroy(abortErr);
      finishErr(abortErr);
    };
    init?.signal?.addEventListener("abort", onAbort, { once: true });

    if (effectiveTimeoutMs !== undefined) {
      timeoutTimer = setTimeout(() => {
        const timeoutErr = new Error(
          `Outbound auth request timed out after ${String(effectiveTimeoutMs)}ms`,
        );
        req.destroy(timeoutErr);
        finishErr(timeoutErr);
      }, effectiveTimeoutMs);
      timeoutTimer.unref();
    }

    req.on("error", (err) => {
      finishErr(err);
    });
    req.on("response", (res) => {
      attachBoundedResponseReader(req, res, maxBytes, finishErr, finishOk);
    });
    req.end();
  });
}

function resolveRequestTimeoutMs(raw: number | undefined): number {
  return raw !== undefined && Number.isSafeInteger(raw) && raw > 0
    ? raw
    : DEFAULT_OUTBOUND_REQUEST_TIMEOUT_MS;
}

function resolveMaxResponseBytes(raw: number | undefined): number {
  return raw !== undefined && Number.isSafeInteger(raw) && raw > 0
    ? raw
    : MAX_OAUTH_RESPONSE_BYTES;
}

export async function pinnedFetch(
  rawUrl: string,
  init?: { method?: string; headers?: PinnedHeadersInput; signal?: AbortSignal },
  options?: OutboundUrlOptions & { maxBytes?: number; timeoutMs?: number },
): Promise<Response> {
  const target = await resolveAndValidateOutboundUrl(rawUrl, options);
  const maxBytes = resolveMaxResponseBytes(options?.maxBytes);
  return executePinnedRequest(target, init, maxBytes, options?.timeoutMs);
}

export function createGuardedFetch(options?: {
  allowLoopback?: boolean;
  maxBytes?: number;
  timeoutMs?: number;
  lookupFn?: OutboundUrlOptions["lookupFn"];
}): jose.FetchImplementation {
  const allowLoopback = options?.allowLoopback === true;
  const maxBytes = resolveMaxResponseBytes(options?.maxBytes);

  return async (url, init) => {
    return pinnedFetch(url, init, {
      allowLoopback,
      maxBytes,
      ...(options?.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
      ...(options?.lookupFn !== undefined ? { lookupFn: options.lookupFn } : {}),
    });
  };
}
