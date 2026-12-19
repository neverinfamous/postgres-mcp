/**
 * postgres-mcp - CLI Configuration Builders
 *
 * Fail-closed database and OAuth 2.1 configuration builders with
 * strict integer parsing and secret-redacted error reporting.
 */

import type { DatabaseConfig, OAuthConfig, TransportType } from "../types/index.js";
import { ValidationError } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { AuthorizationServerDiscovery } from "../auth/index.js";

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

export type CliLogLevel =
  | "debug"
  | "info"
  | "notice"
  | "warning"
  | "error"
  | "critical"
  | "alert"
  | "emergency";

export const VALID_LOG_LEVELS: ReadonlySet<string> = new Set([
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
]);

export const VALID_TRANSPORTS: ReadonlySet<string> = new Set(["stdio", "http"]);

function isCliLogLevel(val: string): val is CliLogLevel {
  return VALID_LOG_LEVELS.has(val);
}

function isTransportType(val: string): val is TransportType {
  return VALID_TRANSPORTS.has(val);
}

export interface IntBounds {
  min?: number;
  max?: number;
}

export function parseStrictCliInt(
  raw: string,
  label = "integer option",
  bounds?: IntBounds,
): number {
  const min = bounds?.min ?? 0;
  const max = bounds?.max;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    const kind = min >= 1 ? "positive integer" : "non-negative integer";
    throw new ValidationError(
      `Invalid ${label}: '${sanitizeLogText(raw)}' (expected ${kind})`,
    );
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num)) {
    throw new ValidationError(`Out-of-range ${label}`);
  }
  if (num < min || (max !== undefined && num > max)) {
    const rangeMsg =
      max !== undefined
        ? `expected integer between ${String(min)} and ${String(max)}`
        : `expected integer >= ${String(min)}`;
    throw new ValidationError(`Out-of-range ${label}: ${String(num)} (${rangeMsg})`);
  }
  return num;
}

export function rejectBlankCliOption(
  value: string | undefined,
  flagName: string,
): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === "") {
    throw new ValidationError(
      `Invalid ${flagName}: must be a non-empty value`,
    );
  }
  return trimmed;
}

export function nonEmptyEnv(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed !== "" ? trimmed : undefined;
}

/**
 * Resolve and validate log level from CLI flag or `LOG_LEVEL` env var (fail-closed).
 */
export function resolveLogLevelOption(
  raw: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): CliLogLevel | undefined {
  const candidate = raw ?? env["LOG_LEVEL"];
  if (candidate === undefined) return undefined;
  const normalized = candidate.trim().toLowerCase();
  if (normalized === "" && raw === undefined) return undefined;
  if (!isCliLogLevel(normalized)) {
    throw new ValidationError(
      `Invalid log level: '${sanitizeLogText(candidate)}' (expected one of: ${[...VALID_LOG_LEVELS].join(", ")})`,
    );
  }
  return normalized;
}

/**
 * Resolve and validate transport type from CLI flag or `MCP_TRANSPORT` env var (fail-closed).
 */
export function resolveTransportOption(
  raw: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): TransportType {
  const candidate = raw ?? env["MCP_TRANSPORT"];
  if (candidate === undefined) return "stdio";
  const normalized = candidate.trim().toLowerCase();
  if (normalized === "" && raw === undefined) return "stdio";
  if (!isTransportType(normalized)) {
    throw new ValidationError(
      `Invalid transport: '${sanitizeLogText(candidate)}' (expected 'stdio' or 'http')`,
    );
  }
  return normalized;
}

/**
 * Resolve and validate `--metrics-export` / `MCP_METRICS_EXPORT` (fail-closed).
 */
export function resolveMetricsExportOption(
  raw: boolean | string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): "prometheus" | undefined {
  if (typeof raw === "string" && raw.trim() === "") {
    throw new ValidationError(
      "Invalid --metrics-export: must be 'prometheus', 'true', 'false', '1', or '0'",
    );
  }
  const candidate = raw ?? env["MCP_METRICS_EXPORT"];
  if (candidate === undefined || candidate === false) return undefined;
  if (candidate === true) return "prometheus";
  const normalized = candidate.trim().toLowerCase();
  if (normalized === "" || normalized === "false" || normalized === "0") {
    return undefined;
  }
  if (
    normalized === "prometheus" ||
    normalized === "true" ||
    normalized === "1"
  ) {
    return "prometheus";
  }
  throw new ValidationError(
    `Invalid metrics export format: '${sanitizeLogText(candidate)}' (expected 'prometheus', 'true', 'false', '1', or '0')`,
  );
}

/**
 * Fail-closed boolean environment variable parser.
 * Accepts "true"/"1" -> true, "false"/"0" -> false, "" -> undefined; rejects invalid values.
 */
export function parseStrictEnvBoolean(
  raw: string | undefined,
  envVarName: string,
): boolean | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "") {
    return undefined;
  }
  if (normalized === "false" || normalized === "0") {
    return false;
  }
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  throw new ValidationError(
    `Invalid boolean value for ${envVarName}: '${sanitizeLogText(raw)}' (expected 'true', 'false', '1', or '0')`,
  );
}

function parsePortOrDefault(raw: string | undefined, fallback: number): number {
  if (!raw || raw.trim() === "") return fallback;
  const port = parseStrictCliInt(raw, "port");
  if (port < 1 || port > 65535) {
    throw new ValidationError(`Port out of valid range (1-65535): ${String(port)}`);
  }
  return port;
}

/** Connection-related options considered when deciding whether `POSTGRES_URL` applies. */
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
 * Resolve the `POSTGRES_URL` environment connection string, honoring
 * explicit CLI flags > environment variables > config file > defaults.
 *
 * [INVARIANT]: Returns `undefined` when an explicit `--postgres` URL or any explicit
 * individual connection flag (`--host`, `--pg-port`, `--user`, `--password`,
 * `--database`, `--ssl`) was supplied, so CLI flags always beat the environment.
 * Blank/whitespace values are treated as unset. When it returns a URL, that URL
 * overrides the individual `PG*` / `POSTGRES_*` environment variables.
 */
export function resolveEnvPostgresUrl(
  options: EnvUrlResolutionOptions,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (options.postgres) return undefined;
  const raw = env["POSTGRES_URL"];
  if (raw === undefined || raw.trim() === "") return undefined;
  const hasExplicitConnectionFlag =
    options.host !== undefined ||
    options.pgPort !== undefined ||
    options.user !== undefined ||
    options.password !== undefined ||
    options.database !== undefined ||
    options.ssl === true;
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
  config.port = parsePortOrDefault(url.port, 5432);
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

function populateDatabaseFromFields(
  config: DatabaseConfig,
  options: CliConfigOptions,
  env: NodeJS.ProcessEnv,
): void {
  config.host =
    rejectBlankCliOption(options.host, "--host") ??
    nonEmptyEnv(env["PGHOST"]) ??
    nonEmptyEnv(env["POSTGRES_HOST"]) ??
    "localhost";
  if (options.pgPort !== undefined) {
    if (
      !Number.isSafeInteger(options.pgPort) ||
      options.pgPort < 1 ||
      options.pgPort > 65535
    ) {
      throw new ValidationError(
        `Port out of valid range (1-65535): ${String(options.pgPort)}`,
      );
    }
    config.port = options.pgPort;
  } else {
    config.port = parsePortOrDefault(
      nonEmptyEnv(env["PGPORT"]) ?? nonEmptyEnv(env["POSTGRES_PORT"]),
      5432,
    );
  }
  config.username =
    rejectBlankCliOption(options.user, "--user") ??
    nonEmptyEnv(env["PGUSER"]) ??
    nonEmptyEnv(env["POSTGRES_USER"]) ??
    "postgres";
  config.password =
    options.password ?? env["PGPASSWORD"] ?? env["POSTGRES_PASSWORD"] ?? "";
  config.database =
    rejectBlankCliOption(options.database, "--database") ??
    nonEmptyEnv(env["PGDATABASE"]) ??
    nonEmptyEnv(env["POSTGRES_DATABASE"]) ??
    "postgres";

  if (options.ssl) {
    config.options = { ssl: true };
  }
}

/**
 * Build database configuration from CLI options and environment.
 * Redacts raw connection strings on URL parse errors so credentials never leak to stderr.
 */
export function buildDatabaseConfig(
  options: CliConfigOptions,
  env: NodeJS.ProcessEnv = process.env,
): DatabaseConfig {
  const config: DatabaseConfig = {
    type: "postgresql",
  };

  const explicitUrl = rejectBlankCliOption(options.postgres, "--postgres");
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
    populateDatabaseFromFields(config, options, env);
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

function resolveOAuthClockTolerance(
  explicit: number | undefined,
  env: NodeJS.ProcessEnv,
): number {
  if (explicit !== undefined) {
    return parseStrictCliInt(String(explicit), "--oauth-clock-tolerance", {
      min: 0,
      max: 3600,
    });
  }
  const rawTolerance = env["OAUTH_CLOCK_TOLERANCE"];
  if (rawTolerance !== undefined && rawTolerance.trim() !== "") {
    return parseStrictCliInt(rawTolerance, "OAUTH_CLOCK_TOLERANCE", {
      min: 0,
      max: 3600,
    });
  }
  return 60;
}

/**
 * Build OAuth 2.1 configuration from CLI options and environment.
 *
 * [INVARIANT]: Fails closed whenever `oauthEnabled` is true and `issuer`,
 * `audience`, or `jwksUri` (explicit or RFC 8414 discovered) is missing or unreachable.
 */
export async function buildOAuthConfig(
  options: CliConfigOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OAuthConfig | undefined> {
  const explicitIssuer = rejectBlankCliOption(
    options.oauthIssuer,
    "--oauth-issuer",
  );
  const explicitAudience = rejectBlankCliOption(
    options.oauthAudience,
    "--oauth-audience",
  );
  const explicitJwksUri = rejectBlankCliOption(
    options.oauthJwksUri,
    "--oauth-jwks-uri",
  );
  const explicitResourceUri = rejectBlankCliOption(
    options.oauthResourceUri,
    "--oauth-resource-uri",
  );

  const oauthEnabled =
    options.oauthEnabled ??
    (parseStrictEnvBoolean(env["OAUTH_ENABLED"], "OAUTH_ENABLED") ?? false);

  if (!oauthEnabled) {
    return undefined;
  }

  const issuer = explicitIssuer ?? nonEmptyEnv(env["OAUTH_ISSUER"]);
  const audience = explicitAudience ?? nonEmptyEnv(env["OAUTH_AUDIENCE"]);
  let jwksUri = explicitJwksUri ?? nonEmptyEnv(env["OAUTH_JWKS_URI"]);
  const resourceUri =
    explicitResourceUri ?? nonEmptyEnv(env["OAUTH_RESOURCE_URI"]);
  const clockTolerance = resolveOAuthClockTolerance(
    options.oauthClockTolerance,
    env,
  );

  if (!issuer) {
    throw new ValidationError(
      "OAuth 2.1 is enabled (--oauth-enabled / OAUTH_ENABLED=true) but --oauth-issuer / OAUTH_ISSUER is missing.",
    );
  }
  if (!audience) {
    throw new ValidationError(
      "OAuth 2.1 is enabled (--oauth-enabled / OAUTH_ENABLED=true) but --oauth-audience / OAUTH_AUDIENCE is missing.",
    );
  }

  if (!jwksUri) {
    const discovery = new AuthorizationServerDiscovery({
      authServerUrl: issuer,
    });
    jwksUri = await discovery.getJwksUri();
    logger.debug("JWKS URI discovered from issuer", { jwksUri });
  }

  if (!jwksUri) {
    throw new ValidationError(
      "OAuth 2.1 is enabled but JWKS URI could not be resolved. Provide --oauth-jwks-uri / OAUTH_JWKS_URI.",
    );
  }

  return {
    enabled: true,
    authorizationServerUrl: issuer,
    issuer,
    audience,
    jwksUri,
    clockTolerance,
    ...(resourceUri !== undefined ? { resourceUri } : {}),
  };
}
