/**
 * Patroni SSRF-Hardened DNS-Pinned HTTP/HTTPS Client (`patroni` group)
 *
 * [BOUNDARY]: Shares CIDR validators with `src/auth/ip-cidr.ts`, pins DNS
 * lookups to defeat DNS-rebinding TOCTOU, blocks cloud metadata/link-local/
 * unspecified/multicast IPs unconditionally, rejects HTTP 3xx redirects,
 * enforces a 1 MiB response cap, and supports mTLS (`ca`/`cert`/`key`).
 */

import { promises as dns } from "node:dns";
import * as http from "node:http";
import * as https from "node:https";
import { isIP, type LookupFunction } from "node:net";
import {
  isAlwaysBlockedIp,
  isLoopbackHost,
  isLoopbackIp,
  isPrivateClusterIp,
  isPrivateOrReservedIp,
  stripIpv6Brackets,
} from "../../../../auth/ip-cidr.js";
import { ConfigurationError, ConnectionError } from "../../../../types/index.js";
import { redactInlineSecrets } from "../../../../utils/log-sanitizer.js";

export const MAX_PATRONI_RESPONSE_BYTES = 1_048_576; // 1 MiB

export interface PatroniHttpRequestOptions {
  readonly baseUrl: string;
  readonly path: string;
  readonly method: "GET" | "POST" | "PATCH";
  readonly headers?: Record<string, string>;
  readonly body?: string;
  readonly allowHttp: boolean;
  readonly allowPrivateIps: boolean;
  readonly timeoutMs: number;
  readonly tlsCa?: string;
  readonly tlsCert?: string;
  readonly tlsKey?: string;
  readonly lookupFn?: (
    hostname: string,
    options: { all: true },
  ) => Promise<{ address: string; family: number }[]>;
}

export interface PatroniHttpResponse {
  readonly statusCode: number;
  readonly statusText: string;
  readonly bodyText: string;
}

function isAllowedPatroniIp(ip: string, allowPrivateIps: boolean): boolean {
  if (isAlwaysBlockedIp(ip)) return false;
  if (isLoopbackIp(ip)) return true;
  if (!isPrivateOrReservedIp(ip)) return true;
  return allowPrivateIps && isPrivateClusterIp(ip);
}

export async function resolveAndValidatePatroniTarget(
  rawUrl: string,
  allowHttp: boolean,
  allowPrivateIps: boolean,
  lookupFn?: PatroniHttpRequestOptions["lookupFn"],
): Promise<{ url: URL; address: string; family: 4 | 6 }> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new ConfigurationError(
      `Invalid Patroni URL: ${redactInlineSecrets(rawUrl)}`,
    );
  }
  if (url.username !== "" || url.password !== "") {
    throw new ConfigurationError(
      "Patroni URL must not contain embedded credentials",
    );
  }
  const host = stripIpv6Brackets(url.hostname).toLowerCase();
  if (!host) {
    throw new ConfigurationError("Patroni URL is missing a hostname");
  }
  const loopback = isLoopbackHost(host);
  const isAllowedProtocol =
    url.protocol === "https:" ||
    (url.protocol === "http:" && (loopback || allowHttp));
  if (!isAllowedProtocol) {
    throw new ConfigurationError(
      `Disallowed Patroni protocol '${url.protocol}' for non-loopback host (enable --patroni-allow-http for internal plaintext HTTP)`,
    );
  }

  const literalFamily = isIP(host);
  if (literalFamily === 4 || literalFamily === 6) {
    if (!isAllowedPatroniIp(host, allowPrivateIps)) {
      throw new ConfigurationError(
        `Disallowed Patroni IP address: ${host} (enable --patroni-allow-private-ips for RFC1918/ULA cluster IPs; metadata/link-local IPs are always blocked)`,
      );
    }
    return { url, address: host, family: literalFamily };
  }

  if (host === "localhost") {
    return { url, address: "127.0.0.1", family: 4 };
  }

  const lookup = lookupFn ?? dns.lookup;
  const records = await lookup(host, { all: true });
  if (!Array.isArray(records) || records.length === 0) {
    throw new ConnectionError(`DNS resolution returned no addresses for ${host}`);
  }
  for (const rec of records) {
    if (!isAllowedPatroniIp(rec.address, allowPrivateIps)) {
      throw new ConfigurationError(
        `Patroni hostname '${host}' resolved to disallowed IP ${rec.address}`,
      );
    }
  }
  const first = records[0];
  const family: 4 | 6 = first?.family === 6 ? 6 : 4;
  return { url, address: first?.address ?? host, family };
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

function attachBoundedResponseHandler(
  req: http.ClientRequest,
  finishOk: (resp: PatroniHttpResponse) => void,
  finishErr: (err: Error) => void,
): void {
  req.on("response", (res) => {
    const status = res.statusCode ?? 500;
    if (status >= 300 && status < 400) {
      res.destroy();
      req.destroy();
      finishErr(
        new ConnectionError(
          `Disallowed HTTP redirect (${String(status)}) from Patroni REST API`,
        ),
      );
      return;
    }
    const chunks: Buffer[] = [];
    let total = 0;
    res.on("data", (chunk: Buffer) => {
      total += chunk.byteLength;
      if (total > MAX_PATRONI_RESPONSE_BYTES) {
        const sizeErr = new ConnectionError(
          `Patroni response exceeded maximum size (${String(MAX_PATRONI_RESPONSE_BYTES)} bytes)`,
        );
        res.destroy(sizeErr);
        req.destroy(sizeErr);
        finishErr(sizeErr);
        return;
      }
      chunks.push(chunk);
    });
    res.on("error", finishErr);
    res.on("end", () => {
      finishOk({
        statusCode: status,
        statusText: res.statusMessage ?? "",
        bodyText: Buffer.concat(chunks, total).toString("utf8"),
      });
    });
  });
}

const patroniTlsAgentCache = new Map<string, https.Agent>();

/** Destroy and clear all cached keep-alive Patroni TLS agents during shutdown. */
export function closePatroniTlsAgents(): void {
  for (const agent of patroniTlsAgentCache.values()) {
    agent.destroy();
  }
  patroniTlsAgentCache.clear();
}

function getOrCreatePatroniTlsAgent(
  ca: string | Buffer | undefined,
  cert: string | Buffer | undefined,
  key: string | Buffer | undefined,
): https.Agent {
  const keyStr = `${typeof ca === "string" ? ca : (ca?.toString("hex") ?? "")}\0${typeof cert === "string" ? cert : (cert?.toString("hex") ?? "")}\0${typeof key === "string" ? key : (key?.toString("hex") ?? "")}`;
  let agent = patroniTlsAgentCache.get(keyStr);
  if (agent === undefined) {
    if (patroniTlsAgentCache.size >= 16) {
      const oldestKey = patroniTlsAgentCache.keys().next().value;
      if (oldestKey !== undefined) {
        patroniTlsAgentCache.get(oldestKey)?.destroy();
        patroniTlsAgentCache.delete(oldestKey);
      }
    }
    agent = new https.Agent({
      keepAlive: true,
      ...(ca !== undefined ? { ca } : {}),
      ...(cert !== undefined ? { cert } : {}),
      ...(key !== undefined ? { key } : {}),
    });
    patroniTlsAgentCache.set(keyStr, agent);
  }
  return agent;
}

function buildPinnedRequestOptions(
  opts: PatroniHttpRequestOptions,
  url: URL,
  address: string,
  family: 4 | 6,
  bodyBuf: Buffer | undefined,
): { isHttps: boolean; reqOpts: https.RequestOptions } {
  const host = stripIpv6Brackets(url.hostname);
  const isHttps = url.protocol === "https:";
  const headers: Record<string, string> = {
    Accept: "application/json",
    ...(opts.headers ?? {}),
  };
  if (bodyBuf !== undefined) {
    headers["Content-Type"] = "application/json";
    headers["Content-Length"] = String(bodyBuf.byteLength);
  }
  const hasCustomTls =
    isHttps &&
    (opts.tlsCa !== undefined ||
      opts.tlsCert !== undefined ||
      opts.tlsKey !== undefined);
  const reqOpts: https.RequestOptions = {
    hostname: host,
    port: url.port ? Number(url.port) : isHttps ? 443 : 80,
    path: `${url.pathname}${url.search}`,
    method: opts.method,
    headers,
    lookup: createPinnedLookup(address, family),
    ...(isHttps && isIP(host) === 0 ? { servername: host } : {}),
    ...(hasCustomTls
      ? { agent: getOrCreatePatroniTlsAgent(opts.tlsCa, opts.tlsCert, opts.tlsKey) }
      : {}),
  };
  return { isHttps, reqOpts };
}

function stripTrailingSlashes(url: string): string {
  let end = url.length;
  while (end > 0 && url.charCodeAt(end - 1) === 47) {
    end--;
  }
  return url.slice(0, end);
}

export async function executePatroniPinnedRequest(
  opts: PatroniHttpRequestOptions,
): Promise<PatroniHttpResponse> {
  const fullUrl = `${stripTrailingSlashes(opts.baseUrl)}${opts.path}`;
  let dnsTimer: NodeJS.Timeout | undefined;
  let raceSettled = false;
  const dnsPromise = resolveAndValidatePatroniTarget(
    fullUrl,
    opts.allowHttp,
    opts.allowPrivateIps,
    opts.lookupFn,
  ).catch((err: unknown) => {
    // [INTENT]: Swallow late DNS rejections after timeout wins the race to prevent unhandled promise rejections.
    if (raceSettled) {
      return new Promise<never>(() => undefined);
    }
    throw err;
  });
  const { url, address, family } = await Promise.race([
    dnsPromise,
    new Promise<never>((_resolve, reject) => {
      dnsTimer = setTimeout(() => {
        reject(
          new ConnectionError(
            `Patroni DNS lookup timed out after ${String(opts.timeoutMs)}ms`,
          ),
        );
      }, opts.timeoutMs);
      dnsTimer.unref();
    }),
  ]).finally(() => {
    raceSettled = true;
    if (dnsTimer !== undefined) clearTimeout(dnsTimer);
  });
  const signal = AbortSignal.timeout(opts.timeoutMs);
  const bodyBuf =
    opts.body !== undefined ? Buffer.from(opts.body, "utf8") : undefined;
  const { isHttps, reqOpts } = buildPinnedRequestOptions(
    opts,
    url,
    address,
    family,
    bodyBuf,
  );

  return new Promise((resolvePromise, reject) => {
    let settled = false;
    const finishErr = (err: Error): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(err);
    };
    const finishOk = (resp: PatroniHttpResponse): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolvePromise(resp);
    };

    const req = isHttps ? https.request(reqOpts) : http.request(reqOpts);
    const onAbort = (): void => {
      const abortErr = new ConnectionError(
        `Patroni request timed out after ${String(opts.timeoutMs)}ms`,
      );
      req.destroy(abortErr);
      finishErr(abortErr);
    };
    signal.addEventListener("abort", onAbort, { once: true });

    req.on("error", (err) => {
      finishErr(
        new ConnectionError(
          `Patroni REST request failed: ${redactInlineSecrets(err.message)}`,
          undefined,
          { cause: err },
        ),
      );
    });

    attachBoundedResponseHandler(req, finishOk, finishErr);
    if (bodyBuf !== undefined) req.write(bodyBuf);
    req.end();
  });
}
