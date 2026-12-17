/**
 * postgres-mcp - CLI Ecosystem Configuration Builder & Option Wiring (`E1`)
 *
 * Opt-in configuration builders for PgBouncer, Patroni, and pgBackRest.
 * [INVARIANT]: Never connects at startup and never assumes hardcoded default
 * credentials; returns `undefined` per integration when unconfigured.
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { resolve } from "node:path";
import type { Command } from "commander";
import type {
  EcosystemConfig,
  PatroniConfig,
  PgBackRestConfig,
  PgBouncerConfig,
} from "../types/index.js";
import { ConfigurationError, ValidationError } from "../types/index.js";
import { redactInlineSecrets } from "../utils/log-sanitizer.js";
import {
  parseStrictCliInt,
  parseStrictEnvBoolean,
  type IntBounds,
} from "./config.js";

const MAX_TLS_FILE_BYTES = 1_048_576; // 1 MiB
const CONTAINER_OR_STANZA_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;

export interface CliEcosystemOptions {
  // PgBouncer
  pgbouncer?: string;
  pgbouncerHost?: string;
  pgbouncerPort?: number;
  pgbouncerUser?: string;
  pgbouncerPassword?: string;
  pgbouncerDatabase?: string;
  pgbouncerSsl?: boolean;
  pgbouncerTimeout?: number;
  // Patroni
  patroniUrl?: string;
  patroniUrls?: string;
  patroniAuthToken?: string;
  patroniUsername?: string;
  patroniPassword?: string;
  patroniTlsCa?: string;
  patroniTlsCert?: string;
  patroniTlsKey?: string;
  patroniAllowHttp?: boolean;
  patroniAllowPrivateIps?: boolean;
  patroniTimeout?: number;
  // pgBackRest
  pgbackrestPath?: string;
  pgbackrestConfig?: string;
  pgbackrestStanza?: string;
  pgbackrestRepoPath?: string;
  pgbackrestDockerContainer?: string;
  pgbackrestTimeout?: number;
  allowPgbackrestRestore?: boolean;
}

function nonEmpty(val: string | undefined): string | undefined {
  const trimmed = val?.trim();
  return trimmed !== undefined && trimmed !== "" ? trimmed : undefined;
}

function resolveIntOption(
  explicit: number | undefined,
  rawEnv: string | undefined,
  label: string,
  bounds: IntBounds,
  fallback: number,
): number {
  if (explicit !== undefined) {
    const min = bounds.min ?? 0;
    if (
      !Number.isSafeInteger(explicit) ||
      explicit < min ||
      (bounds.max !== undefined && explicit > bounds.max)
    ) {
      throw new ValidationError(`Out-of-range ${label}: ${String(explicit)}`);
    }
    return explicit;
  }
  const envVal = nonEmpty(rawEnv);
  if (envVal !== undefined) {
    return parseStrictCliInt(envVal, label, bounds);
  }
  return fallback;
}

// [BOUNDARY]: Reads mTLS PEM files via O_NOFOLLOW (+ Windows lstatSync check),
// fstatSync regular-file verification, and 1 MiB cap; never follows symlinks.
function readRegularTlsFile(filePath: string, label: string): string {
  const trimmed = filePath.trim();
  if (trimmed === "" || trimmed.includes("\x00")) {
    throw new ConfigurationError(`Invalid ${label}: empty or null byte`);
  }
  const resolved = resolve(trimmed);
  if ((constants.O_NOFOLLOW ?? 0) === 0) {
    const st = lstatSync(resolved, { throwIfNoEntry: false });
    if (!st) {
      throw new ConfigurationError(`${label} file not found: ${trimmed}`);
    }
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new ConfigurationError(
        `${label} must be a regular non-symlink file: ${trimmed}`,
      );
    }
  }
  let fd: number | undefined;
  try {
    fd = openSync(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new ConfigurationError(
        `${label} must be a regular non-symlink file: ${trimmed}`,
      );
    }
    if (st.size > MAX_TLS_FILE_BYTES) {
      throw new ConfigurationError(
        `${label} exceeds 1 MiB limit (${String(st.size)} bytes)`,
      );
    }
    return readFileSync(fd, "utf8");
  } catch (err: unknown) {
    if (err instanceof ConfigurationError) throw err;
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConfigurationError(
      `Failed to read ${label}: ${redactInlineSecrets(msg)}`,
    );
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
  }
}

function parsePgBouncerUrl(
  connectionUrl: string,
  options: CliEcosystemOptions,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
): PgBouncerConfig {
  let parsed: URL;
  try {
    parsed = new URL(connectionUrl);
  } catch {
    throw new ValidationError(`Invalid PgBouncer URL: ${redactInlineSecrets(connectionUrl)}`);
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new ValidationError(
      `Invalid PgBouncer URL protocol '${parsed.protocol}' (expected postgres: or postgresql:)`,
    );
  }
  const port =
    parsed.port !== ""
      ? parseStrictCliInt(parsed.port, "PgBouncer port", { min: 1, max: 65535 })
      : 6432;
  const sslMode = parsed.searchParams.get("sslmode");
  const sslFromUrl =
    parsed.searchParams.get("ssl") === "true" ||
    sslMode === "require" ||
    sslMode === "verify-ca" ||
    sslMode === "verify-full";
  const ssl =
    options.pgbouncerSsl ??
    parseStrictEnvBoolean(env["PGBOUNCER_SSL"], "PGBOUNCER_SSL") ??
    sslFromUrl;
  let user: string;
  let password: string;
  let database: string;
  try {
    user = decodeURIComponent(parsed.username) || "pgbouncer";
    password = decodeURIComponent(parsed.password);
    database = decodeURIComponent(parsed.pathname.slice(1)) || "pgbouncer";
  } catch {
    throw new ValidationError("Invalid percent-encoding in PgBouncer URL");
  }
  return {
    host: parsed.hostname || "localhost",
    port,
    user,
    ...(password !== "" ? { password } : {}),
    database,
    ...(ssl ? { ssl: true } : {}),
    timeoutMs,
  };
}

export function buildPgBouncerConfig(
  options: CliEcosystemOptions,
  env: NodeJS.ProcessEnv = process.env,
): PgBouncerConfig | undefined {
  const explicitUrl = nonEmpty(options.pgbouncer);
  const hasExplicitField =
    nonEmpty(options.pgbouncerHost) !== undefined ||
    options.pgbouncerPort !== undefined ||
    nonEmpty(options.pgbouncerUser) !== undefined ||
    nonEmpty(options.pgbouncerPassword) !== undefined ||
    nonEmpty(options.pgbouncerDatabase) !== undefined;
  const connectionUrl = explicitUrl ?? (hasExplicitField ? undefined : nonEmpty(env["PGBOUNCER_URL"]));
  const timeoutMs = resolveIntOption(
    options.pgbouncerTimeout,
    env["PGBOUNCER_TIMEOUT_MS"],
    "PGBOUNCER_TIMEOUT_MS",
    { min: 1000, max: 60000 },
    5000,
  );
  if (connectionUrl !== undefined) {
    return parsePgBouncerUrl(connectionUrl, options, env, timeoutMs);
  }
  const host = nonEmpty(options.pgbouncerHost) ?? nonEmpty(env["PGBOUNCER_HOST"]);
  if (host === undefined) return undefined;
  const port = resolveIntOption(
    options.pgbouncerPort, env["PGBOUNCER_PORT"], "PGBOUNCER_PORT", { min: 1, max: 65535 }, 6432,
  );
  const user = nonEmpty(options.pgbouncerUser) ?? nonEmpty(env["PGBOUNCER_USER"]) ?? "pgbouncer";
  const password = options.pgbouncerPassword ?? env["PGBOUNCER_PASSWORD"];
  const database = nonEmpty(options.pgbouncerDatabase) ?? nonEmpty(env["PGBOUNCER_DATABASE"]) ?? "pgbouncer";
  const ssl = options.pgbouncerSsl ?? (parseStrictEnvBoolean(env["PGBOUNCER_SSL"], "PGBOUNCER_SSL") ?? false);
  return {
    host, port, user,
    ...(password !== undefined && password !== "" ? { password } : {}),
    database,
    ...(ssl ? { ssl: true } : {}),
    timeoutMs,
  };
}

// [INVARIANT]: Rejects embedded credentials and normalizes each Patroni URL to
// `url.origin` so paths/queries cannot escape operator-configured base endpoints.
function parsePatroniUrls(raw: string): string[] {
  const parts = raw
    .split(",")
    .map((u) => u.trim())
    .filter((u) => u.length > 0);
  const validated: string[] = [];
  for (const item of parts) {
    let url: URL;
    try {
      url = new URL(item);
    } catch {
      throw new ValidationError(
        `Invalid Patroni URL: ${redactInlineSecrets(item)}`,
      );
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new ValidationError(
        `Invalid Patroni URL protocol '${url.protocol}' (expected https: or http:)`,
      );
    }
    if (url.username !== "" || url.password !== "") {
      throw new ValidationError(
        "Patroni URL must not contain embedded credentials; use --patroni-auth-token or --patroni-username/--patroni-password",
      );
    }
    validated.push(url.origin);
  }
  return validated;
}

export function buildPatroniConfig(
  options: CliEcosystemOptions,
  env: NodeJS.ProcessEnv = process.env,
  loadTlsFiles = true,
): PatroniConfig | undefined {
  const rawUrls =
    nonEmpty(options.patroniUrls) ??
    nonEmpty(options.patroniUrl) ??
    nonEmpty(env["PATRONI_URLS"]) ??
    nonEmpty(env["PATRONI_URL"]);
  if (rawUrls === undefined) return undefined;

  const urls = parsePatroniUrls(rawUrls);
  if (urls.length === 0) return undefined;

  const authToken = nonEmpty(options.patroniAuthToken) ?? nonEmpty(env["PATRONI_AUTH_TOKEN"]);
  const username = nonEmpty(options.patroniUsername) ?? nonEmpty(env["PATRONI_USERNAME"]);
  const password = options.patroniPassword ?? env["PATRONI_PASSWORD"];
  const allowHttp =
    options.patroniAllowHttp ??
    (parseStrictEnvBoolean(env["PATRONI_ALLOW_HTTP"], "PATRONI_ALLOW_HTTP") ?? false);
  const allowPrivateIps =
    options.patroniAllowPrivateIps ??
    (parseStrictEnvBoolean(
      env["PATRONI_ALLOW_PRIVATE_IPS"],
      "PATRONI_ALLOW_PRIVATE_IPS",
    ) ?? false);
  const timeoutMs = resolveIntOption(
    options.patroniTimeout,
    env["PATRONI_TIMEOUT_MS"],
    "PATRONI_TIMEOUT_MS",
    { min: 1000, max: 60000 },
    10000,
  );

  const caFile = nonEmpty(options.patroniTlsCa) ?? nonEmpty(env["PATRONI_TLS_CA_FILE"]);
  const certFile = nonEmpty(options.patroniTlsCert) ?? nonEmpty(env["PATRONI_TLS_CERT_FILE"]);
  const keyFile = nonEmpty(options.patroniTlsKey) ?? nonEmpty(env["PATRONI_TLS_KEY_FILE"]);

  const tlsCa = loadTlsFiles && caFile ? readRegularTlsFile(caFile, "PATRONI_TLS_CA_FILE") : undefined;
  const tlsCert = loadTlsFiles && certFile ? readRegularTlsFile(certFile, "PATRONI_TLS_CERT_FILE") : undefined;
  const tlsKey = loadTlsFiles && keyFile ? readRegularTlsFile(keyFile, "PATRONI_TLS_KEY_FILE") : undefined;

  return {
    urls,
    ...(authToken !== undefined ? { authToken } : {}),
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined && password !== "" ? { password } : {}),
    ...(tlsCa !== undefined ? { tlsCa } : {}),
    ...(tlsCert !== undefined ? { tlsCert } : {}),
    ...(tlsKey !== undefined ? { tlsKey } : {}),
    allowHttp,
    allowPrivateIps,
    timeoutMs,
  };
}

export function buildPgBackRestConfig(
  options: CliEcosystemOptions,
  env: NodeJS.ProcessEnv = process.env,
): PgBackRestConfig | undefined {
  const binPath = nonEmpty(options.pgbackrestPath) ?? nonEmpty(env["PGBACKREST_PATH"]);
  const configPath = nonEmpty(options.pgbackrestConfig) ?? nonEmpty(env["PGBACKREST_CONFIG"]);
  const stanza = nonEmpty(options.pgbackrestStanza) ?? nonEmpty(env["PGBACKREST_STANZA"]);
  const repoPath = nonEmpty(options.pgbackrestRepoPath) ?? nonEmpty(env["PGBACKREST_REPO_PATH"]);
  const dockerContainer =
    nonEmpty(options.pgbackrestDockerContainer) ??
    nonEmpty(env["PGBACKREST_DOCKER_CONTAINER"]);

  if (
    binPath === undefined &&
    configPath === undefined &&
    stanza === undefined &&
    repoPath === undefined &&
    dockerContainer === undefined
  ) {
    return undefined;
  }

  if (stanza !== undefined && !CONTAINER_OR_STANZA_RE.test(stanza)) {
    throw new ValidationError(
      `Invalid pgBackRest stanza name: '${redactInlineSecrets(stanza)}'`,
    );
  }
  if (dockerContainer !== undefined && !CONTAINER_OR_STANZA_RE.test(dockerContainer)) {
    throw new ValidationError(
      `Invalid pgBackRest Docker container name: '${redactInlineSecrets(dockerContainer)}'`,
    );
  }

  const timeoutMs = resolveIntOption(
    options.pgbackrestTimeout,
    env["PGBACKREST_TIMEOUT_MS"],
    "PGBACKREST_TIMEOUT_MS",
    { min: 1000, max: 600000 },
    60000,
  );
  const allowRestore =
    options.allowPgbackrestRestore ??
    (parseStrictEnvBoolean(
      env["ALLOW_PGBACKREST_RESTORE"],
      "ALLOW_PGBACKREST_RESTORE",
    ) ?? false);

  return {
    binPath: binPath ?? "pgbackrest",
    ...(configPath !== undefined ? { configPath } : {}),
    ...(stanza !== undefined ? { stanza } : {}),
    ...(repoPath !== undefined ? { repoPath } : {}),
    ...(dockerContainer !== undefined ? { dockerContainer } : {}),
    timeoutMs,
    allowRestore,
  };
}

export function buildEcosystemConfig(
  options: CliEcosystemOptions,
  env: NodeJS.ProcessEnv = process.env,
  loadTlsFiles = true,
): EcosystemConfig {
  const pgbouncer = buildPgBouncerConfig(options, env);
  const patroni = buildPatroniConfig(options, env, loadTlsFiles);
  const pgbackrest = buildPgBackRestConfig(options, env);
  return {
    ...(pgbouncer !== undefined ? { pgbouncer } : {}),
    ...(patroni !== undefined ? { patroni } : {}),
    ...(pgbackrest !== undefined ? { pgbackrest } : {}),
  };
}

// [INVARIANT]: Passes loadTlsFiles = false so `--dump-config` never reads PEM files from disk.
export function buildRedactedEcosystemDump(
  options: CliEcosystemOptions,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const cfg = buildEcosystemConfig(options, env, false);
  return {
    pgbouncer: cfg.pgbouncer
      ? {
          configured: true,
          host: cfg.pgbouncer.host,
          port: cfg.pgbouncer.port,
          user: cfg.pgbouncer.user,
          password: cfg.pgbouncer.password ? "***REDACTED***" : "",
          database: cfg.pgbouncer.database,
          ssl: Boolean(cfg.pgbouncer.ssl),
          timeoutMs: cfg.pgbouncer.timeoutMs,
        }
      : { configured: false },
    patroni: cfg.patroni
      ? {
          configured: true,
          urls: cfg.patroni.urls,
          authToken: cfg.patroni.authToken ? "***REDACTED***" : null,
          username: cfg.patroni.username ?? null,
          password: cfg.patroni.password ? "***REDACTED***" : "",
          allowHttp: cfg.patroni.allowHttp,
          allowPrivateIps: cfg.patroni.allowPrivateIps,
          timeoutMs: cfg.patroni.timeoutMs,
        }
      : { configured: false },
    pgbackrest: cfg.pgbackrest
      ? {
          configured: true,
          binPath: cfg.pgbackrest.binPath,
          configPath: cfg.pgbackrest.configPath ?? null,
          stanza: cfg.pgbackrest.stanza ?? null,
          repoPath: cfg.pgbackrest.repoPath ?? null,
          dockerContainer: cfg.pgbackrest.dockerContainer ?? null,
          timeoutMs: cfg.pgbackrest.timeoutMs,
          allowRestore: cfg.pgbackrest.allowRestore,
        }
      : { configured: false },
  };
}

export function registerEcosystemCliOptions(
  program: Command,
  makeIntParser: (label: string, bounds: IntBounds) => (value: string) => number,
): Command {
  return program
    .option("--pgbouncer <url>", "PgBouncer admin console URL (env: PGBOUNCER_URL)")
    .option("--pgbouncer-host <host>", "PgBouncer admin host (env: PGBOUNCER_HOST)")
    .option(
      "--pgbouncer-port <port>",
      "PgBouncer admin port (default: 6432, env: PGBOUNCER_PORT)",
      makeIntParser("--pgbouncer-port", { min: 1, max: 65535 }),
    )
    .option("--pgbouncer-user <user>", "PgBouncer admin username (env: PGBOUNCER_USER)")
    .option("--pgbouncer-password <pass>", "PgBouncer admin password (env: PGBOUNCER_PASSWORD)")
    .option("--pgbouncer-database <db>", "PgBouncer admin virtual DB (default: pgbouncer, env: PGBOUNCER_DATABASE)")
    .option("--pgbouncer-ssl", "Enable TLS for PgBouncer admin pool (env: PGBOUNCER_SSL)")
    .option(
      "--pgbouncer-timeout <ms>",
      "PgBouncer query timeout in ms (default: 5000, env: PGBOUNCER_TIMEOUT_MS)",
      makeIntParser("--pgbouncer-timeout", { min: 1000, max: 60000 }),
    )
    .option("--patroni-url <url>", "Patroni REST API base URL (env: PATRONI_URL)")
    .option("--patroni-urls <csv>", "Comma-separated Patroni cluster REST API URLs (env: PATRONI_URLS)")
    .option("--patroni-auth-token <token>", "Bearer token for Patroni REST API (env: PATRONI_AUTH_TOKEN)")
    .option("--patroni-username <user>", "Basic auth username for Patroni REST API (env: PATRONI_USERNAME)")
    .option("--patroni-password <pass>", "Basic auth password for Patroni REST API (env: PATRONI_PASSWORD)")
    .option("--patroni-tls-ca <path>", "CA certificate PEM file for Patroni mTLS (env: PATRONI_TLS_CA_FILE)")
    .option("--patroni-tls-cert <path>", "Client certificate PEM file for Patroni mTLS (env: PATRONI_TLS_CERT_FILE)")
    .option("--patroni-tls-key <path>", "Client private key PEM file for Patroni mTLS (env: PATRONI_TLS_KEY_FILE)")
    .option("--patroni-allow-http", "Permit plaintext HTTP for non-loopback Patroni URLs (env: PATRONI_ALLOW_HTTP)")
    .option("--patroni-allow-private-ips", "Permit RFC1918/ULA private cluster IPs for Patroni REST API (env: PATRONI_ALLOW_PRIVATE_IPS)")
    .option(
      "--patroni-timeout <ms>",
      "Patroni REST API timeout in ms (default: 10000, env: PATRONI_TIMEOUT_MS)",
      makeIntParser("--patroni-timeout", { min: 1000, max: 60000 }),
    )
    .option("--pgbackrest-path <bin>", "Path to pgbackrest binary (default: pgbackrest, env: PGBACKREST_PATH)")
    .option("--pgbackrest-config <path>", "Path to pgbackrest.conf (env: PGBACKREST_CONFIG)")
    .option("--pgbackrest-stanza <name>", "Default pgBackRest stanza name (env: PGBACKREST_STANZA)")
    .option("--pgbackrest-repo-path <dir>", "pgBackRest repository path (env: PGBACKREST_REPO_PATH)")
    .option("--pgbackrest-docker-container <name>", "Execute pgbackrest inside a Docker container (env: PGBACKREST_DOCKER_CONTAINER)")
    .option(
      "--pgbackrest-timeout <ms>",
      "pgBackRest subprocess timeout in ms (default: 60000, env: PGBACKREST_TIMEOUT_MS)",
      makeIntParser("--pgbackrest-timeout", { min: 1000, max: 600000 }),
    )
    .option(
      "--allow-pgbackrest-restore",
      "Explicitly permit live (dryRun: false) pg_backrest_restore execution (env: ALLOW_PGBACKREST_RESTORE)",
    );
}
