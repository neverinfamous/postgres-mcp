/**
 * postgres-mcp - CLI Configuration Builders
 *
 * Fail-closed database and OAuth 2.1 configuration builders with
 * strict integer parsing and secret-redacted error reporting.
 */

import type { DatabaseConfig, OAuthConfig } from "../types/index.js";
import { ValidationError } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { redactInlineSecrets } from "../utils/log-sanitizer.js";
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

export function parseStrictCliInt(
  raw: string,
  label = "integer option",
): number {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new ValidationError(
      `Invalid ${label}: '${redactInlineSecrets(raw)}' (expected positive integer)`,
    );
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num)) {
    throw new ValidationError(`Out-of-range ${label}`);
  }
  return num;
}

/**
 * Fail-closed boolean environment variable parser.
 * Accepts "true"/"1" -> true, "false"/"0"/"" -> false; rejects invalid values.
 */
export function parseStrictEnvBoolean(
  raw: string | undefined,
  envVarName: string,
): boolean | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase();
  if (normalized === "" || normalized === "false" || normalized === "0") {
    return false;
  }
  if (normalized === "true" || normalized === "1") {
    return true;
  }
  throw new ValidationError(
    `Invalid boolean value for ${envVarName}: '${redactInlineSecrets(raw)}' (expected 'true', 'false', '1', or '0')`,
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

  const envUrl = resolveEnvPostgresUrl(options, env);
  const explicitUrl = options.postgres === "" ? undefined : options.postgres;
  const connectionUrl = explicitUrl ?? envUrl;

  if (connectionUrl) {
    const source = explicitUrl === undefined ? " in POSTGRES_URL" : "";
    let url: URL;
    try {
      url = new URL(connectionUrl);
    } catch {
      throw new ValidationError(
        `Invalid PostgreSQL connection URL${source}: ${redactInlineSecrets(connectionUrl)}`,
      );
    }
    config.host = url.hostname || "localhost";
    config.port = parsePortOrDefault(url.port, 5432);
    config.username = decodeURIComponent(url.username);
    config.password = decodeURIComponent(url.password);
    config.database = decodeURIComponent(url.pathname.slice(1)) || "postgres";

    const sslMode = url.searchParams.get("sslmode");
    if (
      url.searchParams.get("ssl") === "true" ||
      sslMode === "require" ||
      sslMode === "verify-ca" ||
      sslMode === "verify-full"
    ) {
      config.options = { ssl: true };
    }
  } else {
    config.host =
      options.host ??
      process.env["PGHOST"] ??
      process.env["POSTGRES_HOST"] ??
      "localhost";
    config.port =
      options.pgPort ??
      parsePortOrDefault(
        process.env["PGPORT"] ?? process.env["POSTGRES_PORT"],
        5432,
      );
    config.username =
      options.user ??
      process.env["PGUSER"] ??
      process.env["POSTGRES_USER"] ??
      "postgres";
    config.password =
      options.password ??
      process.env["PGPASSWORD"] ??
      process.env["POSTGRES_PASSWORD"] ??
      "";
    config.database =
      options.database ??
      process.env["PGDATABASE"] ??
      process.env["POSTGRES_DATABASE"] ??
      "postgres";

    if (options.ssl) {
      config.options = { ssl: true };
    }
  }

  if (options.poolMax !== undefined && options.poolMax > 0) {
    config.pool = { max: options.poolMax };
  }

  return config;
}

/**
 * Build OAuth 2.1 configuration from CLI options and environment.
 *
 * [INVARIANT]: Fails closed whenever `oauthEnabled` is true and `issuer`,
 * `audience`, or `jwksUri` (explicit or RFC 8414 discovered) is missing or unreachable.
 */
export async function buildOAuthConfig(
  options: CliConfigOptions,
): Promise<OAuthConfig | undefined> {
  const oauthEnabled =
    options.oauthEnabled ?? process.env["OAUTH_ENABLED"] === "true";

  if (!oauthEnabled) {
    return undefined;
  }

  const issuer = options.oauthIssuer ?? process.env["OAUTH_ISSUER"];
  const audience = options.oauthAudience ?? process.env["OAUTH_AUDIENCE"];
  let jwksUri = options.oauthJwksUri ?? process.env["OAUTH_JWKS_URI"];
  const resourceUri =
    options.oauthResourceUri ?? process.env["OAUTH_RESOURCE_URI"];
  const rawTolerance = process.env["OAUTH_CLOCK_TOLERANCE"];
  const clockTolerance =
    options.oauthClockTolerance ??
    (rawTolerance ? parseStrictCliInt(rawTolerance, "OAUTH_CLOCK_TOLERANCE") : 60);

  if (!issuer || issuer.trim() === "") {
    throw new ValidationError(
      "OAuth 2.1 is enabled (--oauth-enabled / OAUTH_ENABLED=true) but --oauth-issuer / OAUTH_ISSUER is missing.",
    );
  }
  if (!audience || audience.trim() === "") {
    throw new ValidationError(
      "OAuth 2.1 is enabled (--oauth-enabled / OAUTH_ENABLED=true) but --oauth-audience / OAUTH_AUDIENCE is missing.",
    );
  }

  if (!jwksUri || jwksUri.trim() === "") {
    const discovery = new AuthorizationServerDiscovery({
      authServerUrl: issuer,
    });
    jwksUri = await discovery.getJwksUri();
    logger.debug("JWKS URI discovered from issuer", { jwksUri });
  }

  if (!jwksUri || jwksUri.trim() === "") {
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
    ...(resourceUri !== undefined && resourceUri.trim() !== ""
      ? { resourceUri: resourceUri.trim() }
      : {}),
  };
}
