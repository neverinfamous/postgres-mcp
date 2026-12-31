/**
 * Patroni High-Level REST Client (`patroni` group)
 *
 * Resolves operator-configured cluster endpoints (`memberIndex`), attaches
 * Bearer/Basic authentication, parses bounded JSON, and redacts DCS secrets.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type { PatroniConfig } from "../../../../types/index.js";
import {
  AuthenticationError,
  ConfigurationError,
  ConnectionError,
  ValidationError,
} from "../../../../types/index.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactSensitiveValue,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import {
  asNullableIsoString,
  exceedsJsonBracketDepth,
  isRecord,
} from "../../../../utils/type-guards.js";
import {
  executePatroniPinnedRequest,
  type PatroniHttpRequestOptions,
  type PatroniHttpResponse,
} from "./pinned-http.js";

const PATRONI_SECRET_KEYS = new Set([
  "authentication",
  "superuser",
  "replication",
  "rewind",
  "passfile",
  "password",
  "token",
]);

export type PatroniHttpExecutor = (
  opts: PatroniHttpRequestOptions,
) => Promise<PatroniHttpResponse>;

let customExecutor: PatroniHttpExecutor | null = null;

/** Test hook for deterministic Patroni HTTP mocking without live sockets. */
export function setPatroniHttpExecutorForTesting(
  fn: PatroniHttpExecutor | null,
): void {
  customExecutor = fn;
}

export function getPatroniConfigOrThrow(
  adapter: PostgresAdapter,
): PatroniConfig {
  const cfg = adapter.getEcosystemConfig?.()?.patroni;
  if (!cfg || cfg.urls.length === 0) {
    throw new ConfigurationError(
      "Patroni integration is not configured.",
      undefined,
      {
        code: "PATRONI_NOT_CONFIGURED",
        suggestion:
          "Configure --patroni-url <url> (PATRONI_URL) or --patroni-urls <csv> (PATRONI_URLS) to enable Patroni tools.",
      },
    );
  }
  return cfg;
}

function buildAuthHeaders(cfg: PatroniConfig): Record<string, string> {
  const headers: Record<string, string> = {};
  if (cfg.authToken !== undefined && cfg.authToken !== "") {
    headers["Authorization"] = `Bearer ${cfg.authToken}`;
  } else if (cfg.username !== undefined && cfg.username !== "") {
    const basic = Buffer.from(
      `${cfg.username}:${cfg.password ?? ""}`,
      "utf8",
    ).toString("base64");
    headers["Authorization"] = `Basic ${basic}`;
  }
  return headers;
}

/**
 * [BOUNDARY]: Recursively redacts Patroni DCS credentials (`PATRONI_SECRET_KEYS`),
 * enforces a depth cap (`> 16`), strips prototype-pollution keys, and applies
 * `redactSensitiveValue` once at the root (`depth === 0`) to avoid O(D * N) re-cloning.
 */
export function redactPatroniPayload(
  value: unknown,
  depth = 0,
  nonce: string = createResponseFenceNonce(),
): unknown {
  if (depth > 16) return "[MAX_DEPTH]";
  // [INVARIANT]: Run redactSensitiveValue once at the root BEFORE leaf slicing/fencing so SQL literals past char 4096 are redacted and fence tags are not re-scanned.
  const source = depth === 0 ? redactSensitiveValue(value) : value;
  if (source instanceof Date) return asNullableIsoString(source);
  if (Array.isArray(source)) {
    return source.map((item) => redactPatroniPayload(item, depth + 1, nonce));
  }
  if (!isRecord(source)) {
    return typeof source === "string"
      ? fenceUntrustedContent(sanitizeLogText(source), 4096, nonce)
      : source;
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(source)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    if (PATRONI_SECRET_KEYS.has(k.toLowerCase())) {
      out[k] = "[REDACTED]";
    } else {
      out[k] = redactPatroniPayload(v, depth + 1, nonce);
    }
  }
  return out;
}

/**
 * [BOUNDARY]: Returns unredacted/unfenced `data` and `rawText`; callers must pass `data` through `redactPatroniPayload()` before returning MCP responses.
 */
export async function patroniRequest(
  adapter: PostgresAdapter,
  params: {
    path: string;
    method: "GET" | "POST" | "PATCH";
    body?: Record<string, unknown>;
    memberIndex?: number | undefined;
    allowUnhealthy503?: boolean;
    minTimeoutMs?: number | undefined;
  },
): Promise<{ statusCode: number; data: unknown; rawText: string }> {
  const cfg = getPatroniConfigOrThrow(adapter);
  const idx = params.memberIndex ?? 0;
  const baseUrl = cfg.urls[idx];
  if (baseUrl === undefined) {
    throw new ValidationError(
      `Invalid memberIndex ${String(idx)}: only ${String(cfg.urls.length)} Patroni endpoint(s) configured.`,
    );
  }

  const executor = customExecutor ?? executePatroniPinnedRequest;
  const resp = await executor({
    baseUrl,
    path: params.path,
    method: params.method,
    headers: buildAuthHeaders(cfg),
    ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
    allowHttp: cfg.allowHttp,
    allowPrivateIps: cfg.allowPrivateIps,
    timeoutMs:
      params.minTimeoutMs !== undefined
        ? Math.max(cfg.timeoutMs, params.minTimeoutMs)
        : cfg.timeoutMs,
    ...(cfg.tlsCa !== undefined ? { tlsCa: cfg.tlsCa } : {}),
    ...(cfg.tlsCert !== undefined ? { tlsCert: cfg.tlsCert } : {}),
    ...(cfg.tlsKey !== undefined ? { tlsKey: cfg.tlsKey } : {}),
  });

  if (resp.statusCode === 401 || resp.statusCode === 403) {
    throw new AuthenticationError(
      `Patroni REST API authentication failed (HTTP ${String(resp.statusCode)}). Verify PATRONI_AUTH_TOKEN or PATRONI_USERNAME/PATRONI_PASSWORD.`,
    );
  }

  let parsed: unknown = null;
  if (resp.bodyText.trim() !== "") {
    // [BOUNDARY]: Pre-JSON.parse bracket depth cap (64) prevents stack exhaustion from deeply nested Patroni responses.
    if (exceedsJsonBracketDepth(resp.bodyText, 64)) {
      throw new ConnectionError(
        `Patroni API ${params.method} ${params.path} returned JSON exceeding maximum nesting depth (64).`,
      );
    }
    try {
      parsed = JSON.parse(resp.bodyText) as unknown;
    } catch {
      parsed = sanitizeLogText(resp.bodyText.slice(0, 4096)).slice(0, 512);
    }
  }

  if (
    resp.statusCode >= 200 &&
    resp.statusCode < 300
  ) {
    return { statusCode: resp.statusCode, data: parsed, rawText: resp.bodyText };
  }

  // [INTENT]: Patroni health probes (/primary, /replica, /health) return HTTP 503
  // to signal an unhealthy or non-matching role; treat as structured health data.
  if (params.allowUnhealthy503 === true && resp.statusCode === 503) {
    return { statusCode: resp.statusCode, data: parsed, rawText: resp.bodyText };
  }

  const rawText = resp.bodyText || resp.statusText;
  // Redact a bounded 4096-char window before capping to 256 so tokens straddling index 256 are not bypassed.
  const detail = sanitizeLogText(rawText.slice(0, 4096)).slice(0, 256);
  throw new ConnectionError(
    `Patroni API ${params.method} ${params.path} returned HTTP ${String(resp.statusCode)}: ${detail}`,
  );
}
