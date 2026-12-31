/**
 * PgBouncer Admin Console Client (`pgbouncer` group)
 *
 * [BOUNDARY]: Dedicated lazy `pg.Pool` (`max: 2`) executing Simple Query protocol
 * commands (`pool.query({ text })` with no parameter binds) against the virtual
 * `pgbouncer` admin database. Fails closed when unconfigured.
 */

import pg from "pg";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type { PgBouncerConfig } from "../../../../types/index.js";
import {
  ConfigurationError,
  ConnectionError,
  ValidationError,
} from "../../../../types/index.js";
import {
  createResponseFenceNonce,
  fenceUntrustedContent,
  redactInlineSecrets,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { asRecordArray } from "../../../../utils/type-guards.js";

const { Pool } = pg;

export type PgBouncerReadVerb =
  | "SHOW POOLS"
  | "SHOW STATS"
  | "SHOW STATS_TOTALS"
  | "SHOW STATS_AVERAGES"
  | "SHOW CLIENTS"
  | "SHOW SERVERS"
  | "SHOW DATABASES"
  | "SHOW LISTS"
  | "SHOW MEM"
  | "SHOW VERSION"
  | "SHOW CONFIG";

export type PgBouncerAdminVerb = "RELOAD" | "PAUSE" | "RESUME" | "RECONNECT";

const PGBOUNCER_DB_RE = /^[a-zA-Z0-9_$-]{1,63}$/;
const SENSITIVE_CONFIG_KEY_RE =
  /password|passwd|pwd|secret|token|auth_query|auth_file|key/i;

const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ETIMEDOUT",
  "ECONNRESET",
  "ENOTFOUND",
  "EHOSTUNREACH",
  "ENETUNREACH",
]);

const adapterPools = new WeakMap<PostgresAdapter, pg.Pool>();

export function getPgBouncerConfigOrThrow(
  adapter: PostgresAdapter,
): PgBouncerConfig {
  const cfg = adapter.getEcosystemConfig?.()?.pgbouncer;
  if (!cfg) {
    throw new ConfigurationError(
      "PgBouncer integration is not configured.",
      undefined,
      {
        code: "PGBOUNCER_NOT_CONFIGURED",
        suggestion:
          "Configure --pgbouncer <url> (PGBOUNCER_URL) or --pgbouncer-host <host> (PGBOUNCER_HOST) to enable PgBouncer tools.",
      },
    );
  }
  return cfg;
}

export function buildPgBouncerCommand(
  verb: PgBouncerReadVerb | PgBouncerAdminVerb,
  database?: string,
): string {
  if (database === undefined) {
    return verb;
  }
  if (!PGBOUNCER_DB_RE.test(database)) {
    throw new ValidationError(
      `Invalid PgBouncer database name: '${sanitizeLogText(database)}'`,
    );
  }
  return `${verb} ${database}`;
}

function getOrCreatePool(adapter: PostgresAdapter, cfg: PgBouncerConfig): pg.Pool {
  const existing = adapterPools.get(adapter);
  if (existing) return existing;

  const pool = new Pool({
    host: cfg.host,
    port: cfg.port,
    user: cfg.user,
    ...(cfg.password !== undefined ? { password: cfg.password } : {}),
    database: cfg.database,
    max: 2,
    idleTimeoutMillis: 15_000,
    allowExitOnIdle: true,
    connectionTimeoutMillis: cfg.timeoutMs,
    query_timeout: cfg.timeoutMs,
    application_name: "postgres-mcp-pgbouncer",
    ...(cfg.ssl ? { ssl: { rejectUnauthorized: true } } : {}),
  });
  pool.on("error", () => {
    // Evict and close unhealthy pool immediately so the next call recreates it; suppress unhandled EventEmitter crash
    if (adapterPools.get(adapter) === pool) {
      adapterPools.delete(adapter);
      void pool.end().catch(() => undefined);
    }
  });
  adapterPools.set(adapter, pool);
  return pool;
}

function isNetworkError(err: unknown): boolean {
  if (err === null || typeof err !== "object") return false;
  const code = "code" in err && typeof err.code === "string" ? err.code : "";
  return NETWORK_ERROR_CODES.has(code);
}

/**
 * Execute an allowlisted PgBouncer admin command using the Simple Query protocol.
 */
export async function executePgBouncerCommand(
  adapter: PostgresAdapter,
  verb: PgBouncerReadVerb | PgBouncerAdminVerb,
  database?: string,
  options?: { fence?: boolean },
): Promise<Record<string, unknown>[]> {
  const cfg = getPgBouncerConfigOrThrow(adapter);
  const command = buildPgBouncerCommand(verb, database);
  const pool = getOrCreatePool(adapter, cfg);

  try {
    // [INVARIANT]: Omit `values` so node-postgres uses the Simple Query protocol
    // required by PgBouncer's virtual admin console.
    const result = await pool.query({ text: command });
    const rawRows = asRecordArray(result.rows);
    if (options?.fence === false) {
      return rawRows;
    }
    const nonce = createResponseFenceNonce();
    return rawRows.map((r) => sanitizePgBouncerRow(r, nonce));
  } catch (err: unknown) {
    if (isNetworkError(err)) {
      await closePgBouncerPool(adapter);
    }
    const rawMsg = err instanceof Error ? err.message : String(err);
    throw new ConnectionError(
      `PgBouncer command '${verb}' failed: ${redactInlineSecrets(rawMsg)}`,
      undefined,
      err instanceof Error ? { cause: err } : undefined,
    );
  }
}

export function sanitizePgBouncerRow(
  row: Record<string, unknown>,
  nonce = createResponseFenceNonce(),
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") {
      continue;
    }
    out[k] =
      typeof v === "string"
        ? fenceUntrustedContent(sanitizeLogText(v), 1024, nonce)
        : v;
  }
  return out;
}

export function redactPgBouncerConfigRows(
  rows: readonly Record<string, unknown>[],
): Record<string, unknown>[] {
  return rows.map((row) => {
    const key = typeof row["key"] === "string" ? row["key"] : "";
    if (SENSITIVE_CONFIG_KEY_RE.test(key)) {
      return { ...row, value: "********" };
    }
    return { ...row };
  });
}

/**
 * [SIDE-EFFECT]: Drain and close any lazy PgBouncer admin pool on adapter shutdown.
 */
export async function closePgBouncerPool(
  adapter: PostgresAdapter,
): Promise<void> {
  const pool = adapterPools.get(adapter);
  if (!pool) return;
  adapterPools.delete(adapter);
  try {
    await pool.end();
  } catch {
    // Best-effort teardown
  }
}
