/**
 * postgres-mcp - CLI Configuration Builders
 *
 * Fail-closed database and OAuth 2.1 configuration builders with
 * strict integer parsing and secret-redacted error reporting.
 */

import type { DatabaseConfig } from "../types/index.js";
import { ValidationError } from "../types/index.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import {
  TRUST_PROXY_HOPS_BOUNDS,
  nonEmptyEnv,
  parsePortOrDefault,
  parseStrictCliInt,
  rejectBlankCliOption,
} from "./option-parsers.js";

export {
  buildOAuthConfig,
  resolveOAuthClockTolerance,
  validateOAuthResourceUri,
} from "./oauth-options.js";

export type { CliLogLevel, IntBounds } from "./option-parsers.js";
export {
  TRUST_PROXY_HOPS_BOUNDS,
  VALID_LOG_LEVELS,
  VALID_TRANSPORTS,
  nonEmptyEnv,
  parsePortOrDefault,
  parseStrictCliInt,
  parseStrictEnvBoolean,
  rejectBlankCliOption,
  resolveLogLevelOption,
  resolveMetricsExportOption,
  resolveTransportOption,
} from "./option-parsers.js";

export interface CliConfigOptions {
  postgres?: string;
  host?: string;
  pgPort?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: boolean;
  poolMax?: number;
  oauthEnabled?: boolean;
  oauthIssuer?: string;
  oauthAudience?: string;
  oauthJwksUri?: string;
  oauthResourceUri?: string;
  oauthClockTolerance?: number;
}

/**
 * Connection-related options considered when deciding whether `POSTGRES_URL` applies.
 * Note: `ssl` is not consulted by `resolveEnvPostgresUrl` — it layers additively
 * on top of `POSTGRES_URL` rather than disabling it.
 */
export interface EnvUrlResolutionOptions {
  postgres?: string | undefined;
  host?: string | undefined;
  pgPort?: number | undefined;
  user?: string | undefined;
  password?: string | undefined;
  database?: string | undefined;
  ssl?: boolean | undefined;
}

/**
 * Resolve the `POSTGRES_URL` environment connection string unless an explicit
 * `--postgres` URL or individual connection flag is set.
 *
 * [INVARIANT]: Returns `undefined` when an explicit `--postgres` URL or any explicit
 * individual connection flag (`--host`, `--pg-port`, `--user`, `--password`,
 * `--database`) was supplied, so CLI flags always beat the environment.
 * `--ssl` layers additively on top of `POSTGRES_URL` just as it does on `--postgres`.
 * Blank/whitespace values are treated as unset. When it returns a URL, that URL
 * overrides the individual `PG*` / `POSTGRES_*` environment variables.
 */
export function resolveEnvPostgresUrl(
  options: EnvUrlResolutionOptions,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (options.postgres !== undefined) return undefined;
  const raw = env["POSTGRES_URL"];
  if (raw === undefined || raw.trim() === "") return undefined;
  const hasExplicitConnectionFlag =
    options.host !== undefined ||
    options.pgPort !== undefined ||
    options.user !== undefined ||
    options.password !== undefined ||
    options.database !== undefined;
  return hasExplicitConnectionFlag ? undefined : raw;
}

function populateDatabaseFromUrl(
  config: DatabaseConfig,
  connectionUrl: string,
  fromEnv: boolean,
): void {
  const source = fromEnv ? " in POSTGRES_URL" : "";
  let url: URL;
  try {
    url = new URL(connectionUrl);
  } catch {
    throw new ValidationError(
      `Invalid PostgreSQL connection URL${source} (expected postgres://user:pass@host:port/db)`,
    );
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new ValidationError(
      `Unsupported protocol in PostgreSQL connection URL${source}: ${sanitizeLogText(url.protocol)} (expected postgres: or postgresql:)`,
    );
  }
  config.host = url.hostname || "localhost";
  config.port = parsePortOrDefault(
    url.port,
    5432,
    fromEnv ? "POSTGRES_URL port" : "--postgres port",
  );
  try {
    config.username = decodeURIComponent(url.username) || "postgres";
    config.password = decodeURIComponent(url.password);
    config.database = decodeURIComponent(url.pathname.slice(1)) || "postgres";
  } catch {
    throw new ValidationError(
      `Invalid percent-encoding in PostgreSQL connection URL${source}`,
    );
  }

  const sslMode = url.searchParams.get("sslmode");
  if (
    url.searchParams.get("ssl") === "true" ||
    sslMode === "require" ||
    sslMode === "verify-ca" ||
    sslMode === "verify-full"
  ) {
    config.options = { ssl: true };
  }
}

interface ValidatedDbFieldOptions {
  host: string | undefined;
  user: string | undefined;
  database: string | undefined;
  pgPort: number | undefined;
}

function populateDatabaseFromFields(
  config: DatabaseConfig,
  options: CliConfigOptions,
  env: NodeJS.ProcessEnv,
  validated: ValidatedDbFieldOptions,
): void {
  config.host =
    validated.host ??
    nonEmptyEnv(env["PGHOST"]) ??
    nonEmptyEnv(env["POSTGRES_HOST"]) ??
    "localhost";
  if (validated.pgPort !== undefined) {
    config.port = validated.pgPort;
  } else {
    const pgPort = nonEmptyEnv(env["PGPORT"]);
    const portSource = pgPort !== undefined ? "PGPORT" : "POSTGRES_PORT";
    config.port = parsePortOrDefault(
      pgPort ?? nonEmptyEnv(env["POSTGRES_PORT"]),
      5432,
      portSource,
    );
  }
  config.username =
    validated.user ??
    nonEmptyEnv(env["PGUSER"]) ??
    nonEmptyEnv(env["POSTGRES_USER"]) ??
    "postgres";
  config.password =
    options.password ?? env["PGPASSWORD"] ?? env["POSTGRES_PASSWORD"] ?? "";
  config.database =
    validated.database ??
    nonEmptyEnv(env["PGDATABASE"]) ??
    nonEmptyEnv(env["POSTGRES_DATABASE"]) ??
    "postgres";

  if (options.ssl) {
    config.options = { ssl: true };
  }
}

/**
 * Build database configuration from CLI options and environment.
 * [BOUNDARY]: Eagerly rejects blank `--postgres`/`--host`/`--user`/`--database` flags, forbids combining `--postgres` with individual connection flags (`--host`, `--pg-port`, `--user`, `--password`, `--database`), and redacts raw URLs on parse errors.
 * [INVARIANT]: Layers `--ssl` additively over connection URLs.
 */
export function buildDatabaseConfig(
  options: CliConfigOptions,
  env: NodeJS.ProcessEnv = process.env,
): DatabaseConfig {
  const config: DatabaseConfig = {
    type: "postgresql",
  };

  const explicitUrl = rejectBlankCliOption(options.postgres, "--postgres");
  const validated: ValidatedDbFieldOptions = {
    host: rejectBlankCliOption(options.host, "--host"),
    user: rejectBlankCliOption(options.user, "--user"),
    database: rejectBlankCliOption(options.database, "--database"),
    pgPort:
      options.pgPort !== undefined
        ? parseStrictCliInt(String(options.pgPort), "--pg-port", {
            min: 1,
            max: 65535,
          })
        : undefined,
  };
  if (
    explicitUrl !== undefined &&
    (validated.host !== undefined ||
      validated.pgPort !== undefined ||
      validated.user !== undefined ||
      options.password !== undefined ||
      validated.database !== undefined)
  ) {
    throw new ValidationError(
      "Cannot combine --postgres with individual connection flags (--host, --pg-port, --user, --password, --database).",
    );
  }
  const envUrl = resolveEnvPostgresUrl(options, env);
  const connectionUrl = explicitUrl ?? envUrl;

  if (connectionUrl) {
    populateDatabaseFromUrl(
      config,
      connectionUrl,
      explicitUrl === undefined,
    );
    if (options.ssl === true) {
      config.options = { ssl: true };
    }
  } else {
    populateDatabaseFromFields(config, options, env, validated);
  }

  if (options.poolMax !== undefined) {
    if (
      !Number.isSafeInteger(options.poolMax) ||
      options.poolMax < 1 ||
      options.poolMax > 1000
    ) {
      throw new ValidationError(
        `Out-of-range poolMax: ${String(options.poolMax)} (expected integer between 1 and 1000)`,
      );
    }
    config.pool = { max: options.poolMax };
  }

  return config;
}

/**
 * [BOUNDARY]: Resolves optional `--trust-proxy-hops` / `TRUST_PROXY_HOPS` (1-100)
 * for exact right-to-left `X-Forwarded-For` clamping behind reverse proxies.
 */
export function resolveTrustProxyHopsOption(
  explicit: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  if (explicit !== undefined) {
    return parseStrictCliInt(
      String(explicit),
      "--trust-proxy-hops",
      TRUST_PROXY_HOPS_BOUNDS,
    );
  }
  const envVal = nonEmptyEnv(env["TRUST_PROXY_HOPS"]);
  if (envVal !== undefined) {
    return parseStrictCliInt(envVal, "TRUST_PROXY_HOPS", TRUST_PROXY_HOPS_BOUNDS);
  }
  return undefined;
}
