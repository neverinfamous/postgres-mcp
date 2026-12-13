/**
 * postgres-mcp - CLI Arguments Parser (Test-Only)
 *
 * Standalone (non-Commander) argument parser used exclusively by unit tests.
 * The production entry point is `cli.ts` which uses Commander.js.
 */

import type {
  TransportType,
  DatabaseConfig,
  OAuthConfig,
} from "../types/index.js";
import { parseStrictEnvBoolean } from "./config.js";

/**
 * Parsed CLI configuration
 */
export interface ParsedArgs {
  /** Server transport type */
  transport: TransportType;

  /** HTTP port (for http transport) */
  port?: number;

  /** Server bind host (for http transport) */
  serverHost?: string;

  /** Opt-in MCP SDK OpenTelemetry instrumentation */
  openTelemetry?: boolean;

  /** Database configuration */
  database?: DatabaseConfig;

  /** OAuth configuration */
  oauth?: OAuthConfig;

  /** Tool filter string */
  toolFilter?: string;

  /** Log level */
  logLevel?:
    | "debug"
    | "info"
    | "notice"
    | "warning"
    | "error"
    | "critical"
    | "alert"
    | "emergency";

  /** Whether to exit after printing help/version */
  shouldExit: boolean;

  /** Audit log file path (enables audit logging when set) */
  auditLogPath?: string;

  /** Whether to redact tool arguments from audit entries */
  auditRedact?: boolean;

  /** Whether to log read-scoped tools */
  auditReads?: boolean;

  /** Maximum audit log file size in bytes before rotation */
  auditLogMaxSize?: number;
}

import { VERSION } from "../utils/version.js";

function buildOAuthFromEnv(acc: ArgAccumulator): OAuthConfig | undefined {
  const enabled = acc.oauthEnabled || process.env["OAUTH_ENABLED"] === "true";
  if (!enabled) return undefined;
  const issuer = acc.oauthIssuer ?? process.env["OAUTH_ISSUER"];
  const audience = acc.oauthAudience ?? process.env["OAUTH_AUDIENCE"];
  const jwksUri = acc.oauthJwksUri ?? process.env["OAUTH_JWKS_URI"];
  const clockTolerance =
    acc.oauthClockTolerance ??
    (process.env["OAUTH_CLOCK_TOLERANCE"]
      ? Number.parseInt(process.env["OAUTH_CLOCK_TOLERANCE"], 10)
      : undefined);

  const oauth: OAuthConfig = { enabled: true };
  if (issuer) {
    oauth.authorizationServerUrl = issuer;
    oauth.issuer = issuer;
  }
  if (audience) oauth.audience = audience;
  if (jwksUri) oauth.jwksUri = jwksUri;
  if (clockTolerance !== undefined) oauth.clockTolerance = clockTolerance;
  return oauth;
}

function buildDatabaseFromAcc(acc: ArgAccumulator): DatabaseConfig | undefined {
  if (acc.pgConnectionString) {
    return parseConnectionString(acc.pgConnectionString, acc.poolMax);
  }
  const host =
    acc.pgHost ?? process.env["PGHOST"] ?? process.env["POSTGRES_HOST"];
  const port =
    acc.pgPort ??
    Number.parseInt(
      process.env["PGPORT"] ?? process.env["POSTGRES_PORT"] ?? "5432",
      10,
    );
  const user =
    acc.pgUser ?? process.env["PGUSER"] ?? process.env["POSTGRES_USER"];
  const password =
    acc.pgPassword ??
    process.env["PGPASSWORD"] ??
    process.env["POSTGRES_PASSWORD"];
  const database =
    acc.pgDatabase ??
    process.env["PGDATABASE"] ??
    process.env["POSTGRES_DATABASE"];

  if (!host && !user && !database) return undefined;
  const dbConfig: DatabaseConfig = {
    type: "postgresql",
    host: host ?? "localhost",
    port,
    username: user ?? "postgres",
    database: database ?? "postgres",
  };
  if (password) dbConfig.password = password;
  if (acc.poolMax !== undefined && acc.poolMax > 0) {
    dbConfig.pool = { max: acc.poolMax };
  }
  if (acc.pgSsl) dbConfig.options = { ssl: true };
  return dbConfig;
}

interface ArgAccumulator {
  oauthEnabled: boolean;
  oauthIssuer?: string | undefined;
  oauthAudience?: string | undefined;
  oauthJwksUri?: string | undefined;
  oauthClockTolerance?: number | undefined;
  pgConnectionString?: string | undefined;
  pgHost?: string | undefined;
  pgPort?: number | undefined;
  pgUser?: string | undefined;
  pgPassword?: string | undefined;
  pgDatabase?: string | undefined;
  pgSsl: boolean;
  poolMax?: number | undefined;
}

type CliLogLevel = NonNullable<ParsedArgs["logLevel"]>;
const VALID_TRANSPORTS = new Set<string>(["stdio", "http"]);
const VALID_LOG_LEVELS = new Set<string>([
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
]);

function isTransportType(v: string): v is TransportType {
  return VALID_TRANSPORTS.has(v);
}

function isLogLevel(v: string): v is CliLogLevel {
  return VALID_LOG_LEVELS.has(v);
}

function hasValue(nextArg: string | undefined): nextArg is string {
  return nextArg !== undefined && !nextArg.startsWith("-");
}

const STRING_RESULT_FLAGS: ReadonlyMap<
  string,
  "serverHost" | "auditLogPath"
> = new Map([
  ["--server-host", "serverHost"],
  ["--audit-log", "auditLogPath"],
]);

const INT_RESULT_FLAGS: ReadonlyMap<string, "port" | "auditLogMaxSize"> =
  new Map([
    ["--port", "port"],
    ["-p", "port"],
    ["--audit-log-max-size", "auditLogMaxSize"],
  ]);

const STRING_ACC_FLAGS: ReadonlyMap<
  string,
  | "pgConnectionString"
  | "pgHost"
  | "pgUser"
  | "pgPassword"
  | "pgDatabase"
  | "oauthIssuer"
  | "oauthAudience"
  | "oauthJwksUri"
> = new Map([
  ["--postgres", "pgConnectionString"],
  ["--host", "pgHost"],
  ["--user", "pgUser"],
  ["--password", "pgPassword"],
  ["--database", "pgDatabase"],
  ["--oauth-issuer", "oauthIssuer"],
  ["--oauth-audience", "oauthAudience"],
  ["--oauth-jwks-uri", "oauthJwksUri"],
]);

const INT_ACC_FLAGS: ReadonlyMap<
  string,
  "pgPort" | "poolMax" | "oauthClockTolerance"
> = new Map([
  ["--pg-port", "pgPort"],
  ["--pool-max", "poolMax"],
  ["--oauth-clock-tolerance", "oauthClockTolerance"],
]);

function applyMappedFlag(
  arg: string,
  nextArg: string | undefined,
  result: ParsedArgs,
  acc: ArgAccumulator,
): number | null {
  const srKey = STRING_RESULT_FLAGS.get(arg);
  if (srKey) {
    if (!hasValue(nextArg)) return 0;
    result[srKey] = nextArg;
    return 1;
  }
  const irKey = INT_RESULT_FLAGS.get(arg);
  if (irKey) {
    if (!hasValue(nextArg)) return 0;
    result[irKey] = Number.parseInt(nextArg, 10);
    return 1;
  }
  const saKey = STRING_ACC_FLAGS.get(arg);
  if (saKey) {
    if (!hasValue(nextArg)) return 0;
    acc[saKey] = nextArg;
    return 1;
  }
  const iaKey = INT_ACC_FLAGS.get(arg);
  if (iaKey) {
    if (!hasValue(nextArg)) return 0;
    acc[iaKey] = Number.parseInt(nextArg, 10);
    return 1;
  }
  return null;
}

function processArg(
  arg: string,
  nextArg: string | undefined,
  result: ParsedArgs,
  acc: ArgAccumulator,
): { consumed: number; exit: boolean } {
  const mapped = applyMappedFlag(arg, nextArg, result, acc);
  if (mapped !== null) return { consumed: mapped, exit: false };

  switch (arg) {
    case "--transport":
    case "-t":
      if (hasValue(nextArg)) {
        if (isTransportType(nextArg)) result.transport = nextArg;
        return { consumed: 1, exit: false };
      }
      return { consumed: 0, exit: false };
    case "--tool-filter":
    case "-f":
      if (nextArg !== undefined) {
        result.toolFilter = nextArg;
        return { consumed: 1, exit: false };
      }
      return { consumed: 0, exit: false };
    case "--log-level":
      if (hasValue(nextArg)) {
        if (isLogLevel(nextArg)) result.logLevel = nextArg;
        return { consumed: 1, exit: false };
      }
      return { consumed: 0, exit: false };
    case "--ssl":
      acc.pgSsl = true;
      return { consumed: 0, exit: false };
    case "--oauth-enabled":
    case "-o":
      acc.oauthEnabled = true;
      return { consumed: 0, exit: false };
    case "--audit-redact":
      result.auditRedact = true;
      return { consumed: 0, exit: false };
    case "--audit-reads":
      result.auditReads = true;
      return { consumed: 0, exit: false };
    case "--opentelemetry":
      result.openTelemetry = true;
      return { consumed: 0, exit: false };
    case "--version":
    case "-v":
      console.error(`postgres-mcp version ${VERSION}`);
      result.shouldExit = true;
      return { consumed: 0, exit: true };
    case "--help":
    case "-h":
      printHelp();
      result.shouldExit = true;
      return { consumed: 0, exit: true };
    default:
      if (arg.startsWith("-")) {
        console.error(`Unknown option: ${arg}`);
        printHelp();
        process.exit(1);
      }
      return { consumed: 0, exit: false };
  }
}

/**
 * Parse command line arguments
 */
export function parseArgs(argv: string[] = process.argv.slice(2)): ParsedArgs {
  const result: ParsedArgs = { transport: "stdio", shouldExit: false };
  const acc: ArgAccumulator = { oauthEnabled: false, pgSsl: false };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const step = processArg(arg, argv[i + 1], result, acc);
    if (step.exit) return result;
    i += step.consumed;
  }

  const dbConfig = buildDatabaseFromAcc(acc);
  if (dbConfig) result.database = dbConfig;

  const envToolFilter =
    process.env["POSTGRES_TOOL_FILTER"] ?? process.env["MCP_TOOL_FILTER"];
  if (envToolFilter) result.toolFilter ??= envToolFilter;

  const envLogLevel = process.env["LOG_LEVEL"];
  if (!result.logLevel && envLogLevel && isLogLevel(envLogLevel)) {
    result.logLevel = envLogLevel;
  }

  if (!result.serverHost) {
    const envHost = process.env["MCP_HOST"] ?? process.env["HOST"];
    if (envHost) result.serverHost = envHost;
  }

  const oauth = buildOAuthFromEnv(acc);
  if (oauth) result.oauth = oauth;

  if (result.openTelemetry === undefined) {
    const envOtel = parseStrictEnvBoolean(
      process.env["MCP_OPENTELEMETRY"],
      "MCP_OPENTELEMETRY",
    );
    if (envOtel !== undefined) {
      result.openTelemetry = envOtel;
    }
  }

  return result;
}

/**
 * Parse PostgreSQL connection string
 */
function parseConnectionString(
  connectionString: string,
  poolMax?: number,
): DatabaseConfig {
  const url = new URL(connectionString);

  const config: DatabaseConfig = {
    type: "postgresql",
    host: url.hostname || "localhost",
    port: Number.parseInt(url.port, 10) || 5432,
    username: url.username || "postgres",
    database: url.pathname.slice(1) || "postgres",
  };
  if (url.password) config.password = url.password;

  // Check for SSL in query params
  if (
    url.searchParams.get("ssl") === "true" ||
    url.searchParams.get("sslmode") === "require"
  ) {
    config.options = { ssl: true };
  }

  // Pool configuration
  if (poolMax !== undefined && poolMax > 0) {
    config.pool = { max: poolMax };
  }

  return config;
}

/**
 * Print help message
 */
export function printHelp(): void {
  console.error(`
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
  --transport, -t <type>    Transport type: stdio, http (default: stdio)
  --port, -p <port>         HTTP port for http transport (default: 3000)
  --server-host <host>      Server bind host for http transport (default: localhost)
  --tool-filter, -f <str>   Tool filter string (e.g., "-base,-extensions,+starter")
  --log-level <level>       Log level: debug, info, notice, warning, error, critical, alert, emergency
  --opentelemetry           Enable MCP SDK OpenTelemetry spans and metrics (env: MCP_OPENTELEMETRY)

OAuth Options:
  --oauth-enabled, -o       Enable OAuth 2.1 authentication
  --oauth-issuer <url>      Authorization server URL (issuer)
  --oauth-audience <aud>    Expected token audience
  --oauth-jwks-uri <url>    JWKS URI (auto-discovered from issuer if not set)
  --oauth-clock-tolerance   Clock tolerance in seconds (default: 60)

Other:
  --version, -v             Show version
  --help, -h                Show this help

Environment Variables:
  PGHOST, POSTGRES_HOST     PostgreSQL host
  PGPORT, POSTGRES_PORT     PostgreSQL port
  PGUSER, POSTGRES_USER     PostgreSQL username
  PGPASSWORD, POSTGRES_PASSWORD  PostgreSQL password
  PGDATABASE, POSTGRES_DATABASE  PostgreSQL database
  MCP_HOST, HOST            Server bind host (default: localhost)
  POSTGRES_TOOL_FILTER      Tool filter string
  LOG_LEVEL                 Log level (debug, info, notice, warning, error, critical, alert, emergency)
  OAUTH_ENABLED             Enable OAuth (true/false)
  OAUTH_ISSUER              Authorization server URL
  OAUTH_AUDIENCE            Expected token audience
  OAUTH_JWKS_URI            JWKS endpoint URL
  OAUTH_CLOCK_TOLERANCE     Clock tolerance in seconds

Audit Options:
  --audit-log <path>        Enable JSONL audit trail for write/admin tool calls
  --audit-redact            Omit tool arguments from audit entries
  --audit-reads             Enable audit logging for read-scoped tool calls (default: off)
  --audit-log-max-size <bytes>  Maximum log file size before rotation (default: 10485760)

  AUDIT_LOG_PATH            Audit log file path
  AUDIT_REDACT              Redact audit args (true/false)
  AUDIT_READS               Enable read-scope audit logging (true/false)
  AUDIT_LOG_MAX_SIZE        Max log file size in bytes
`);
}
