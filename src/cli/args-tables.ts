/**
 * postgres-mcp — CLI Argument Tables & Help Text
 * [AGENT-HINT]: Backs the test-only args.ts parser; mirror flag/bounds changes with cli.ts, audit-options.ts, ecosystem-options.ts, ecosystem-options-cli.ts, pgbackrest-options.ts, and config-file-schema.ts.
 */

import type {
  DatabaseConfig,
  EcosystemConfig,
  OAuthConfig,
} from "../types/index.js";
import { ValidationError } from "../types/errors.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { VERSION } from "../utils/version.js";
import {
  TRUST_PROXY_HOPS_BOUNDS,
  nonEmptyEnv,
  parseStrictCliInt,
  parseStrictEnvBoolean,
  validateOAuthResourceUri,
  type IntBounds,
} from "./config.js";
import { buildEcosystemConfig } from "./ecosystem-options.js";

export interface IntFlagSpec<K extends string> {
  key: K;
  bounds: IntBounds;
}

export interface ArgAccumulator {
  oauthEnabled: boolean;
  oauthIssuer?: string | undefined;
  oauthAudience?: string | undefined;
  oauthJwksUri?: string | undefined;
  oauthResourceUri?: string | undefined;
  oauthClockTolerance?: number | undefined;
  pgConnectionString?: string | undefined;
  pgHost?: string | undefined;
  pgPort?: number | undefined;
  pgUser?: string | undefined;
  pgPassword?: string | undefined;
  pgDatabase?: string | undefined;
  pgSsl: boolean;
  poolMax?: number | undefined;
  pgbouncer?: string | undefined;
  pgbouncerHost?: string | undefined;
  pgbouncerPort?: number | undefined;
  pgbouncerUser?: string | undefined;
  pgbouncerPassword?: string | undefined;
  pgbouncerDatabase?: string | undefined;
  pgbouncerSsl: boolean;
  pgbouncerTimeout?: number | undefined;
  patroniUrl?: string | undefined;
  patroniUrls?: string | undefined;
  patroniAuthToken?: string | undefined;
  patroniUsername?: string | undefined;
  patroniPassword?: string | undefined;
  patroniTlsCa?: string | undefined;
  patroniTlsCert?: string | undefined;
  patroniTlsKey?: string | undefined;
  patroniAllowHttp: boolean;
  patroniAllowPrivateIps: boolean;
  patroniTimeout?: number | undefined;
  pgbackrestPath?: string | undefined;
  pgbackrestConfig?: string | undefined;
  pgbackrestStanza?: string | undefined;
  pgbackrestRepoPath?: string | undefined;
  pgbackrestDockerContainer?: string | undefined;
  pgbackrestDockerUser?: string | undefined;
  pgbackrestTimeout?: number | undefined;
  allowPgbackrestRestore: boolean;
  transportExplicit?: boolean;
  metricsExportExplicit?: boolean;
}

export const STRING_RESULT_FLAGS: ReadonlyMap<
  string,
  | "serverHost"
  | "auditLogPath"
  | "auditReadPath"
  | "configPath"
  | "authToken"
  | "allowedHosts"
> = new Map([
  ["--server-host", "serverHost"],
  ["--audit-log", "auditLogPath"],
  ["--audit-read-path", "auditReadPath"],
  ["--config", "configPath"],
  ["--auth-token", "authToken"],
  ["--allowed-hosts", "allowedHosts"],
]);

export const INT_RESULT_FLAGS: ReadonlyMap<
  string,
  IntFlagSpec<
    | "port"
    | "auditLogMaxSize"
    | "auditBackupMaxAge"
    | "auditBackupMaxCount"
    | "auditBackupMaxDataSize"
    | "metricsPort"
    | "trustProxyHops"
  >
> = new Map([
  ["--port", { key: "port", bounds: { min: 1, max: 65535 } }],
  ["-p", { key: "port", bounds: { min: 1, max: 65535 } }],
  ["--audit-log-max-size", { key: "auditLogMaxSize", bounds: { min: 1, max: 1_073_741_824 } }],
  ["--audit-backup-max-age", { key: "auditBackupMaxAge", bounds: { min: 1, max: 3650 } }],
  ["--audit-backup-max-count", { key: "auditBackupMaxCount", bounds: { min: 1, max: 100_000 } }],
  ["--audit-backup-max-data-size", { key: "auditBackupMaxDataSize", bounds: { min: 1, max: 1_073_741_824 } }],
  ["--metrics-port", { key: "metricsPort", bounds: { min: 1, max: 65535 } }],
  ["--trust-proxy-hops", { key: "trustProxyHops", bounds: TRUST_PROXY_HOPS_BOUNDS }],
]);

export const STRING_ACC_FLAGS: ReadonlyMap<
  string,
  | "pgConnectionString"
  | "pgHost"
  | "pgUser"
  | "pgPassword"
  | "pgDatabase"
  | "oauthIssuer"
  | "oauthAudience"
  | "oauthJwksUri"
  | "oauthResourceUri"
  | "pgbouncer"
  | "pgbouncerHost"
  | "pgbouncerUser"
  | "pgbouncerPassword"
  | "pgbouncerDatabase"
  | "patroniUrl"
  | "patroniUrls"
  | "patroniAuthToken"
  | "patroniUsername"
  | "patroniPassword"
  | "patroniTlsCa"
  | "patroniTlsCert"
  | "patroniTlsKey"
  | "pgbackrestPath"
  | "pgbackrestConfig"
  | "pgbackrestStanza"
  | "pgbackrestRepoPath"
  | "pgbackrestDockerContainer"
  | "pgbackrestDockerUser"
> = new Map([
  ["--postgres", "pgConnectionString"],
  ["--host", "pgHost"],
  ["--user", "pgUser"],
  ["--password", "pgPassword"],
  ["--database", "pgDatabase"],
  ["--oauth-issuer", "oauthIssuer"],
  ["--oauth-audience", "oauthAudience"],
  ["--oauth-jwks-uri", "oauthJwksUri"],
  ["--oauth-resource-uri", "oauthResourceUri"],
  ["--pgbouncer", "pgbouncer"],
  ["--pgbouncer-host", "pgbouncerHost"],
  ["--pgbouncer-user", "pgbouncerUser"],
  ["--pgbouncer-password", "pgbouncerPassword"],
  ["--pgbouncer-database", "pgbouncerDatabase"],
  ["--patroni-url", "patroniUrl"],
  ["--patroni-urls", "patroniUrls"],
  ["--patroni-auth-token", "patroniAuthToken"],
  ["--patroni-username", "patroniUsername"],
  ["--patroni-password", "patroniPassword"],
  ["--patroni-tls-ca", "patroniTlsCa"],
  ["--patroni-tls-cert", "patroniTlsCert"],
  ["--patroni-tls-key", "patroniTlsKey"],
  ["--pgbackrest-path", "pgbackrestPath"],
  ["--pgbackrest-config", "pgbackrestConfig"],
  ["--pgbackrest-stanza", "pgbackrestStanza"],
  ["--pgbackrest-repo-path", "pgbackrestRepoPath"],
  ["--pgbackrest-docker-container", "pgbackrestDockerContainer"],
  ["--pgbackrest-docker-user", "pgbackrestDockerUser"],
]);

export const INT_ACC_FLAGS: ReadonlyMap<
  string,
  IntFlagSpec<
    | "pgPort"
    | "poolMax"
    | "oauthClockTolerance"
    | "pgbouncerPort"
    | "pgbouncerTimeout"
    | "patroniTimeout"
    | "pgbackrestTimeout"
  >
> = new Map([
  ["--pg-port", { key: "pgPort", bounds: { min: 1, max: 65535 } }],
  ["--pool-max", { key: "poolMax", bounds: { min: 1, max: 1000 } }],
  ["--oauth-clock-tolerance", { key: "oauthClockTolerance", bounds: { min: 0, max: 3600 } }],
  ["--pgbouncer-port", { key: "pgbouncerPort", bounds: { min: 1, max: 65535 } }],
  ["--pgbouncer-timeout", { key: "pgbouncerTimeout", bounds: { min: 1000, max: 60000 } }],
  ["--patroni-timeout", { key: "patroniTimeout", bounds: { min: 1000, max: 60000 } }],
  ["--pgbackrest-timeout", { key: "pgbackrestTimeout", bounds: { min: 1000, max: 600000 } }],
]);

export function printVersion(stream: NodeJS.WriteStream = process.stdout): void {
  stream.write(`postgres-mcp version ${VERSION}\n`);
}

const HELP_TEXT = `
postgres-mcp - PostgreSQL MCP Server

Usage: postgres-mcp [options]

Connection Options:
  --postgres <url>          PostgreSQL connection string
                            (postgres://user:pass@host:port/database)
  --host <host>             PostgreSQL host (default: localhost)
  --pg-port <port>          PostgreSQL port (default: 5432)
  --user <user>             PostgreSQL username (default: postgres)
  --password <pass>         PostgreSQL password
  --database <db>           PostgreSQL database name (default: postgres)
  --ssl                     Enable SSL connection
  --pool-max <n>            Maximum pool connections (default: 10)

Server Options:
  --config <path>           Load server configuration from YAML or JSON file (env: MCP_CONFIG_FILE)
  --dump-config             Print effective secret-redacted configuration as JSON and exit
  --transport, -t <type>    Transport type: stdio, http (default: stdio)
  --port, -p <port>         HTTP port for http transport (default: 3000)
  --server-host <host>      Server bind host for http transport and stdio /metrics (default: 127.0.0.1)
  --allowed-hosts <hosts>   Comma-separated allowed Host headers for HTTP (env: MCP_ALLOWED_HOSTS)
  --allowed-io-roots <str>  Comma-separated or JSON array of allowed filesystem roots (env: ALLOWED_IO_ROOTS)
  --allow-unauthenticated-network
                            Permit non-loopback HTTP (without OAuth or --auth-token) or stdio /metrics (without --auth-token) bind
  --allow-copy-program      Permit PostgreSQL COPY ... TO/FROM PROGRAM statements (default: off)
  --tool-filter <str>       Tool filter string (e.g., "readonly", "starter", "-vector,-postgis")
  --log-level <level>       Log level: debug, info, notice, warning, error, critical, alert, emergency
  --opentelemetry           Enable MCP SDK OpenTelemetry spans and metrics (env: MCP_OPENTELEMETRY)
  --metrics-export [fmt]    Expose Prometheus /metrics endpoint (format: prometheus, env: MCP_METRICS_EXPORT)
  --metrics-port <port>     Standalone Prometheus HTTP port in stdio mode (default: 9464, env: MCP_METRICS_PORT)
  --trust-proxy             Trust X-Forwarded-For header for client IP (behind reverse proxy)
  --trust-proxy-hops <hops> Trusted reverse-proxy hop count for X-Forwarded-For clamping (1-100, env: TRUST_PROXY_HOPS)
  --auth-token <token>      Simple bearer token for HTTP and stdio /metrics authentication (env: MCP_AUTH_TOKEN)
  --stateless               Enable stateless HTTP mode (no sessions, no SSE)
  --enable-hsts             Enable HSTS header for HTTP transport (env: MCP_ENABLE_HSTS)

OAuth Options:
  --oauth-enabled, -o       Enable OAuth 2.1 authentication
  --oauth-issuer <url>      Authorization server URL (issuer)
  --oauth-audience <aud>    Expected token audience
  --oauth-jwks-uri <url>    JWKS URI (auto-discovered from issuer if not set)
  --oauth-resource-uri <url> Public RFC 9728 resource identifier URI (env: OAUTH_RESOURCE_URI)
  --oauth-clock-tolerance <seconds>  Clock tolerance in seconds (default: 60)

Audit Options:
  --audit-log <path>        Enable JSONL audit trail for write/admin tool calls (env: AUDIT_LOG_PATH)
  --audit-read-path <path>  Separate read-only JSONL path for Split-Path tailing (env: AUDIT_READ_PATH)
  --audit-redact            Omit tool arguments from audit entries (env: AUDIT_REDACT)
  --audit-backup            Enable pre-mutation snapshots for destructive ops (env: AUDIT_BACKUP)
  --audit-backup-data       Include sample data rows in backup snapshots (env: AUDIT_BACKUP_DATA)
  --audit-backup-max-age <days>   Max snapshot age in days (default: 30, env: AUDIT_BACKUP_MAX_AGE)
  --audit-backup-max-count <count>  Max snapshots to retain (default: 1000, env: AUDIT_BACKUP_MAX_COUNT)
  --audit-backup-max-data-size <bytes>  Max table size for snapshot data (default: 52428800, env: AUDIT_BACKUP_MAX_DATA_SIZE)
  --audit-reads             Enable audit logging for read-scoped tool calls (default: off, env: AUDIT_READS)
  --audit-log-max-size <bytes>    Max log file size before rotation (default: 10485760, env: AUDIT_LOG_MAX_SIZE)

Ecosystem Options (opt-in):
  --pgbouncer <url>               PgBouncer admin connection URL
  --pgbouncer-host <host>         PgBouncer admin host
  --pgbouncer-port <port>         PgBouncer admin port (default: 6432)
  --pgbouncer-user <user>         PgBouncer admin username
  --pgbouncer-password <pass>     PgBouncer admin password
  --pgbouncer-database <db>       PgBouncer admin database (default: pgbouncer)
  --pgbouncer-ssl                 Enable SSL for PgBouncer connection
  --pgbouncer-timeout <ms>        PgBouncer query timeout in ms (1000-60000)
  --patroni-url <url>             Patroni REST API base URL
  --patroni-urls <urls>           Comma-separated Patroni REST API URLs
  --patroni-auth-token <token>    Patroni bearer auth token
  --patroni-username <user>       Patroni Basic auth username
  --patroni-password <pass>       Patroni Basic auth password
  --patroni-tls-ca <path>         Patroni TLS CA certificate path
  --patroni-tls-cert <path>       Patroni TLS client certificate path
  --patroni-tls-key <path>        Patroni TLS client private key path
  --patroni-allow-http            Allow plain HTTP Patroni URLs
  --patroni-allow-private-ips     Allow RFC 1918 / loopback Patroni targets
  --patroni-timeout <ms>          Patroni request timeout in ms (1000-60000)
  --pgbackrest-path <path>        Path to pgbackrest binary
  --pgbackrest-config <path>      Path to pgbackrest.conf
  --pgbackrest-stanza <name>      Default pgBackRest stanza name
  --pgbackrest-repo-path <path>   pgBackRest repository path
  --pgbackrest-docker-container <name>  Run pgbackrest inside a Docker container
  --pgbackrest-docker-user <user>       User for Docker exec when running pgbackrest
  --pgbackrest-timeout <ms>       pgBackRest command timeout in ms (1000-600000)
  --allow-pgbackrest-restore      Permit live PITR restores via pgBackRest

Other:
  --version, -V             Show version
  --help, -h                Show this help
\n`;

export function printHelp(stream: NodeJS.WriteStream = process.stdout): void {
  stream.write(HELP_TEXT);
}

export function buildOAuthFromEnv(
  acc: ArgAccumulator,
  env: NodeJS.ProcessEnv,
): OAuthConfig | undefined {
  const enabled =
    acc.oauthEnabled ||
    (parseStrictEnvBoolean(env["OAUTH_ENABLED"], "OAUTH_ENABLED") ?? false);
  const rawTolerance = nonEmptyEnv(env["OAUTH_CLOCK_TOLERANCE"]);
  const clockTolerance =
    acc.oauthClockTolerance ??
    (rawTolerance !== undefined
      ? parseStrictCliInt(rawTolerance, "OAUTH_CLOCK_TOLERANCE", {
          min: 0,
          max: 3600,
        })
      : 60);
  const hasExplicitResourceUri = acc.oauthResourceUri !== undefined;
  const resourceUriSource = hasExplicitResourceUri
    ? "--oauth-resource-uri"
    : "OAUTH_RESOURCE_URI";
  const rawResourceUri = hasExplicitResourceUri
    ? acc.oauthResourceUri
    : nonEmptyEnv(env["OAUTH_RESOURCE_URI"]) !== undefined
      ? env["OAUTH_RESOURCE_URI"]
      : undefined;
  const resourceUri =
    rawResourceUri !== undefined
      ? validateOAuthResourceUri(rawResourceUri, resourceUriSource)
      : undefined;
  // [INVARIANT]: Validate clockTolerance and resourceUri eagerly above before the disabled early return to match buildOAuthConfig.
  if (!enabled) return undefined;
  const issuer = acc.oauthIssuer ?? nonEmptyEnv(env["OAUTH_ISSUER"]);
  const audience = acc.oauthAudience ?? nonEmptyEnv(env["OAUTH_AUDIENCE"]);
  const jwksUri = acc.oauthJwksUri ?? nonEmptyEnv(env["OAUTH_JWKS_URI"]);

  const oauth: OAuthConfig = { enabled: true };
  if (issuer) {
    oauth.authorizationServerUrl = issuer;
    oauth.issuer = issuer;
  }
  if (audience) oauth.audience = audience;
  if (jwksUri) oauth.jwksUri = jwksUri;
  if (resourceUri) oauth.resourceUri = resourceUri;
  oauth.clockTolerance = clockTolerance;
  return oauth;
}

export function parseConnectionString(
  connectionString: string,
  poolMax?: number,
  fromEnv = false,
): DatabaseConfig {
  const source = fromEnv ? " in POSTGRES_URL" : "";
  const portLabel = fromEnv ? "POSTGRES_URL port" : "--postgres port";
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new ValidationError(
      `Invalid PostgreSQL connection URL${source} (expected postgres://user:pass@host:port/db)`,
    );
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new ValidationError(
      `Unsupported protocol in PostgreSQL connection URL${source}: ${sanitizeLogText(url.protocol)}`,
    );
  }
  let username: string;
  let password: string;
  let database: string;
  try {
    username = decodeURIComponent(url.username) || "postgres";
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.slice(1)) || "postgres";
  } catch {
    throw new ValidationError(
      `Invalid percent-encoding in PostgreSQL connection URL${source}`,
    );
  }
  const config: DatabaseConfig = {
    type: "postgresql",
    host: url.hostname || "localhost",
    port:
      url.port !== ""
        ? parseStrictCliInt(url.port, portLabel, { min: 1, max: 65535 })
        : 5432,
    username,
    // [INVARIANT]: Assign empty password (`""`) unconditionally to match `src/cli/config.ts` URL parsing.
    password,
    database,
  };
  const sslMode = url.searchParams.get("sslmode");
  if (
    url.searchParams.get("ssl") === "true" ||
    sslMode === "require" ||
    sslMode === "verify-ca" ||
    sslMode === "verify-full"
  ) {
    config.options = { ssl: true };
  }
  if (poolMax !== undefined && poolMax > 0) {
    config.pool = { max: poolMax };
  }
  return config;
}

export function buildEcosystemFromAcc(
  acc: ArgAccumulator,
  env: NodeJS.ProcessEnv,
): EcosystemConfig | undefined {
  const ecosystem = buildEcosystemConfig(
    {
      ...(acc.pgbouncer !== undefined ? { pgbouncer: acc.pgbouncer } : {}),
      ...(acc.pgbouncerHost !== undefined ? { pgbouncerHost: acc.pgbouncerHost } : {}),
      ...(acc.pgbouncerPort !== undefined ? { pgbouncerPort: acc.pgbouncerPort } : {}),
      ...(acc.pgbouncerUser !== undefined ? { pgbouncerUser: acc.pgbouncerUser } : {}),
      ...(acc.pgbouncerPassword !== undefined ? { pgbouncerPassword: acc.pgbouncerPassword } : {}),
      ...(acc.pgbouncerDatabase !== undefined ? { pgbouncerDatabase: acc.pgbouncerDatabase } : {}),
      ...(acc.pgbouncerSsl ? { pgbouncerSsl: true } : {}),
      ...(acc.pgbouncerTimeout !== undefined ? { pgbouncerTimeout: acc.pgbouncerTimeout } : {}),
      ...(acc.patroniUrl !== undefined ? { patroniUrl: acc.patroniUrl } : {}),
      ...(acc.patroniUrls !== undefined ? { patroniUrls: acc.patroniUrls } : {}),
      ...(acc.patroniAuthToken !== undefined ? { patroniAuthToken: acc.patroniAuthToken } : {}),
      ...(acc.patroniUsername !== undefined ? { patroniUsername: acc.patroniUsername } : {}),
      ...(acc.patroniPassword !== undefined ? { patroniPassword: acc.patroniPassword } : {}),
      ...(acc.patroniTlsCa !== undefined ? { patroniTlsCa: acc.patroniTlsCa } : {}),
      ...(acc.patroniTlsCert !== undefined ? { patroniTlsCert: acc.patroniTlsCert } : {}),
      ...(acc.patroniTlsKey !== undefined ? { patroniTlsKey: acc.patroniTlsKey } : {}),
      ...(acc.patroniAllowHttp ? { patroniAllowHttp: true } : {}),
      ...(acc.patroniAllowPrivateIps ? { patroniAllowPrivateIps: true } : {}),
      ...(acc.patroniTimeout !== undefined ? { patroniTimeout: acc.patroniTimeout } : {}),
      ...(acc.pgbackrestPath !== undefined ? { pgbackrestPath: acc.pgbackrestPath } : {}),
      ...(acc.pgbackrestConfig !== undefined ? { pgbackrestConfig: acc.pgbackrestConfig } : {}),
      ...(acc.pgbackrestStanza !== undefined ? { pgbackrestStanza: acc.pgbackrestStanza } : {}),
      ...(acc.pgbackrestRepoPath !== undefined ? { pgbackrestRepoPath: acc.pgbackrestRepoPath } : {}),
      ...(acc.pgbackrestDockerContainer !== undefined ? { pgbackrestDockerContainer: acc.pgbackrestDockerContainer } : {}),
      ...(acc.pgbackrestDockerUser !== undefined ? { pgbackrestDockerUser: acc.pgbackrestDockerUser } : {}),
      ...(acc.pgbackrestTimeout !== undefined ? { pgbackrestTimeout: acc.pgbackrestTimeout } : {}),
      ...(acc.allowPgbackrestRestore ? { allowPgbackrestRestore: true } : {}),
    },
    env,
    false,
  );
  if (ecosystem.pgbouncer || ecosystem.patroni || ecosystem.pgbackrest) {
    return ecosystem;
  }
  return undefined;
}
