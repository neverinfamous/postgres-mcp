/**
 * postgres-mcp - CLI Configuration Builders
 *
 * Fail-closed database and OAuth 2.1 configuration builders with
 * strict integer parsing and secret-redacted error reporting.
 */

import type { DatabaseConfig, OAuthConfig } from "../types/index.js";
import { ValidationError } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import {
  TRUST_PROXY_HOPS_BOUNDS,
  nonEmptyEnv,
  parsePortOrDefault,
  parseStrictCliInt,
  parseStrictEnvBoolean,
  rejectBlankCliOption,
} from "./option-parsers.js";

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

export function resolveOAuthClockTolerance(
  explicit: number | undefined,
  env: NodeJS.ProcessEnv,
): number {
  if (explicit !== undefined) {
    return parseStrictCliInt(String(explicit), "--oauth-clock-tolerance", {
      min: 0,
      max: 3600,
    });
  }
  const rawTolerance = nonEmptyEnv(env["OAUTH_CLOCK_TOLERANCE"]);
  if (rawTolerance !== undefined) {
    return parseStrictCliInt(rawTolerance, "OAUTH_CLOCK_TOLERANCE", {
      min: 0,
      max: 3600,
    });
  }
  return 60;
}

const MAX_OAUTH_RESOURCE_URI_LENGTH = 2048;

function trimAsciiSpaces(raw: string): string {
  let start = 0;
  while (start < raw.length && raw.charCodeAt(start) === 0x20) {
    start++;
  }
  let end = raw.length;
  while (end > start && raw.charCodeAt(end - 1) === 0x20) {
    end--;
  }
  return start === 0 && end === raw.length ? raw : raw.slice(start, end);
}

function hasForbiddenResourceUriChar(raw: string): boolean {
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (
      code < 0x21 ||
      code > 0x7e ||
      code === 0x22 || // "
      code === 0x5c // \
    ) {
      return true;
    }
  }
  return false;
}

/**
 * [BOUNDARY]: Validates OAuth 2.1 RFC 9728 `resourceUri` before it is echoed
 * into `WWW-Authenticate: Bearer realm="..."` headers. Trims only ASCII spaces
 * (`0x20`) so leading/trailing CTLs or Unicode separators fail closed, enforces
 * a 2048-char cap, allows only printable visible ASCII (`0x21–0x7e`, excluding
 * `"` and `\`), requires `http:`/`https:`, rejects embedded URL credentials
 * and fragments (RFC 9728 §2), and returns the exact trimmed identifier.
 */
export function validateOAuthResourceUri(raw: string, label: string): string {
  const trimmed = trimAsciiSpaces(raw);
  if (trimmed.length > MAX_OAUTH_RESOURCE_URI_LENGTH) {
    throw new ValidationError(
      `Invalid ${label}: exceeds maximum length of ${String(MAX_OAUTH_RESOURCE_URI_LENGTH)} characters.`,
    );
  }
  if (hasForbiddenResourceUriChar(trimmed)) {
    throw new ValidationError(
      `Invalid ${label}: contains forbidden quote, backslash, control, whitespace, or non-ASCII characters.`,
    );
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError(
      `Invalid ${label}: must be a valid absolute http:// or https:// URI.`,
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new ValidationError(
      `Invalid ${label}: scheme must be http: or https: (got ${sanitizeLogText(parsed.protocol)}).`,
    );
  }
  if (parsed.username !== "" || parsed.password !== "") {
    throw new ValidationError(
      `Invalid ${label}: embedded URL credentials are not allowed.`,
    );
  }
  if (parsed.hash !== "" || trimmed.includes("#")) {
    throw new ValidationError(
      `Invalid ${label}: URL fragments are not allowed.`,
    );
  }
  return trimmed;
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

/**
 * Build OAuth 2.1 configuration from CLI options and environment.
 *
 * [BOUNDARY]: Eagerly rejects blank OAuth CLI flags and validates `oauthClockTolerance`
 * (`--oauth-clock-tolerance` / `OAUTH_CLOCK_TOLERANCE`) and `resourceUri`
 * (`--oauth-resource-uri` / `OAUTH_RESOURCE_URI`) before returning `undefined` when disabled.
 * [SIDE-EFFECT]: Performs outbound RFC 8414 discovery via `AuthorizationServerDiscovery` when `jwksUri` is unset.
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
  const hasExplicitResourceUri =
    rejectBlankCliOption(options.oauthResourceUri, "--oauth-resource-uri") !==
    undefined;

  const oauthEnabled =
    options.oauthEnabled ??
    (parseStrictEnvBoolean(env["OAUTH_ENABLED"], "OAUTH_ENABLED") ?? false);

  const clockTolerance = resolveOAuthClockTolerance(
    options.oauthClockTolerance,
    env,
  );
  const resourceUriSource = hasExplicitResourceUri
    ? "--oauth-resource-uri"
    : "OAUTH_RESOURCE_URI";
  const rawResourceUri = hasExplicitResourceUri
    ? options.oauthResourceUri
    : nonEmptyEnv(env["OAUTH_RESOURCE_URI"]) !== undefined
      ? env["OAUTH_RESOURCE_URI"]
      : undefined;
  const resourceUri =
    rawResourceUri !== undefined
      ? validateOAuthResourceUri(rawResourceUri, resourceUriSource)
      : undefined;

  if (!oauthEnabled) {
    return undefined;
  }

  const issuer = explicitIssuer ?? nonEmptyEnv(env["OAUTH_ISSUER"]);
  const audience = explicitAudience ?? nonEmptyEnv(env["OAUTH_AUDIENCE"]);
  let jwksUri = explicitJwksUri ?? nonEmptyEnv(env["OAUTH_JWKS_URI"]);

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
    // [AGENT-HINT]: Keep dynamic import so OAuth discovery/auth graph stays unloaded on non-OAuth or explicit-JWKS starts.
    const { AuthorizationServerDiscovery } = await import(
      "../auth/authorization-server-discovery.js"
    );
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
