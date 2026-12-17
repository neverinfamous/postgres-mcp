/**
 * postgres-mcp - CLI Arguments Parser (Test-Only)
 *
 * Standalone (non-Commander) argument parser used exclusively by unit tests.
 * The production entry point is `cli.ts` which uses Commander.js.
 */

import type {
  TransportType,
  DatabaseConfig,
  EcosystemConfig,
  OAuthConfig,
} from "../types/index.js";
import { parseAllowedIoRoots } from "../utils/security-utils.js";
import { parseStrictEnvBoolean, resolveEnvPostgresUrl } from "./config.js";
import { buildEcosystemConfig } from "./ecosystem-options.js";
import {
  INT_ACC_FLAGS,
  INT_RESULT_FLAGS,
  STRING_ACC_FLAGS,
  STRING_RESULT_FLAGS,
  printHelp,
  printVersion,
  type ArgAccumulator,
} from "./args-tables.js";

export { printHelp };

export interface ParsedArgs {
  transport: TransportType;
  port?: number;
  serverHost?: string;
  configPath?: string;
  dumpConfig?: boolean;
  allowedIoRoots?: string[];
  openTelemetry?: boolean;
  metricsExport?: boolean | "prometheus";
  metricsPort?: number;
  database?: DatabaseConfig;
  ecosystem?: EcosystemConfig;
  oauth?: OAuthConfig;
  toolFilter?: string;
  logLevel?:
    | "debug"
    | "info"
    | "notice"
    | "warning"
    | "error"
    | "critical"
    | "alert"
    | "emergency";
  shouldExit: boolean;
  auditLogPath?: string;
  auditRedact?: boolean;
  auditReads?: boolean;
  auditLogMaxSize?: number;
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
  if (
    url.searchParams.get("ssl") === "true" ||
    url.searchParams.get("sslmode") === "require"
  ) {
    config.options = { ssl: true };
  }
  if (poolMax !== undefined && poolMax > 0) {
    config.pool = { max: poolMax };
  }
  return config;
}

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
  // Mirrors the production resolver: POSTGRES_URL applies only when no explicit connection flag exists.
  const envUrl = resolveEnvPostgresUrl({
    host: acc.pgHost,
    pgPort: acc.pgPort,
    user: acc.pgUser,
    password: acc.pgPassword,
    database: acc.pgDatabase,
    ssl: acc.pgSsl,
  });
  if (envUrl !== undefined) {
    return parseConnectionString(envUrl, acc.poolMax);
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

function processBooleanFlag(
  arg: string,
  result: ParsedArgs,
  acc: ArgAccumulator,
): boolean {
  switch (arg) {
    case "--ssl":
      acc.pgSsl = true;
      return true;
    case "--oauth-enabled":
    case "-o":
      acc.oauthEnabled = true;
      return true;
    case "--audit-redact":
      result.auditRedact = true;
      return true;
    case "--audit-reads":
      result.auditReads = true;
      return true;
    case "--opentelemetry":
      result.openTelemetry = true;
      return true;
    case "--dump-config":
      result.dumpConfig = true;
      return true;
    case "--pgbouncer-ssl":
      acc.pgbouncerSsl = true;
      return true;
    case "--patroni-allow-http":
      acc.patroniAllowHttp = true;
      return true;
    case "--patroni-allow-private-ips":
      acc.patroniAllowPrivateIps = true;
      return true;
    case "--allow-pgbackrest-restore":
      acc.allowPgbackrestRestore = true;
      return true;
    default:
      return false;
  }
}

function processArg(
  arg: string,
  nextArg: string | undefined,
  result: ParsedArgs,
  acc: ArgAccumulator,
): { consumed: number; exit: boolean } {
  const mapped = applyMappedFlag(arg, nextArg, result, acc);
  if (mapped !== null) return { consumed: mapped, exit: false };
  if (processBooleanFlag(arg, result, acc)) {
    return { consumed: 0, exit: false };
  }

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
    case "--allowed-io-roots":
      if (hasValue(nextArg)) {
        const parsedRoots = parseAllowedIoRoots(nextArg);
        if (parsedRoots !== undefined) result.allowedIoRoots = parsedRoots;
        return { consumed: 1, exit: false };
      }
      return { consumed: 0, exit: false };
    case "--metrics-export":
      if (hasValue(nextArg) && nextArg.toLowerCase() === "prometheus") {
        result.metricsExport = "prometheus";
        return { consumed: 1, exit: false };
      }
      result.metricsExport = "prometheus";
      return { consumed: 0, exit: false };
    case "--version":
    case "-v":
      printVersion();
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

function applyEnvFallbacks(result: ParsedArgs, acc: ArgAccumulator): void {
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
      ...(acc.pgbackrestTimeout !== undefined ? { pgbackrestTimeout: acc.pgbackrestTimeout } : {}),
      ...(acc.allowPgbackrestRestore ? { allowPgbackrestRestore: true } : {}),
    },
    process.env,
    false,
  );
  if (ecosystem.pgbouncer || ecosystem.patroni || ecosystem.pgbackrest) {
    result.ecosystem = ecosystem;
  }

  if (result.allowedIoRoots === undefined) {
    const envRoots = parseAllowedIoRoots(process.env["ALLOWED_IO_ROOTS"]);
    if (envRoots !== undefined) result.allowedIoRoots = envRoots;
  }

  if (result.openTelemetry === undefined) {
    const envOtel = parseStrictEnvBoolean(
      process.env["MCP_OPENTELEMETRY"],
      "MCP_OPENTELEMETRY",
    );
    if (envOtel !== undefined) result.openTelemetry = envOtel;
  }
}

export function parseArgs(argv: string[] = process.argv.slice(2)): ParsedArgs {
  const result: ParsedArgs = { transport: "stdio", shouldExit: false };
  const acc: ArgAccumulator = {
    oauthEnabled: false,
    pgSsl: false,
    pgbouncerSsl: false,
    patroniAllowHttp: false,
    patroniAllowPrivateIps: false,
    allowPgbackrestRestore: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    const step = processArg(arg, argv[i + 1], result, acc);
    if (step.exit) return result;
    i += step.consumed;
  }

  applyEnvFallbacks(result, acc);
  return result;
}
