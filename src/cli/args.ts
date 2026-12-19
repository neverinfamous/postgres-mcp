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
import { ValidationError } from "../types/errors.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { parseAllowedIoRoots } from "../utils/security-utils.js";
import {
  nonEmptyEnv,
  parseStrictCliInt,
  parseStrictEnvBoolean,
  rejectBlankCliOption,
  resolveEnvPostgresUrl,
  resolveLogLevelOption,
  resolveMetricsExportOption,
  resolveTransportOption,
} from "./config.js";
import { buildEcosystemConfig } from "./ecosystem-options.js";
import {
  INT_ACC_FLAGS,
  INT_RESULT_FLAGS,
  STRING_ACC_FLAGS,
  STRING_RESULT_FLAGS,
  buildOAuthFromEnv,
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
  auditReadPath?: string;
  auditRedact?: boolean;
  auditReads?: boolean;
  auditLogMaxSize?: number;
  auditBackup?: boolean;
  auditBackupData?: boolean;
  auditBackupMaxAge?: number;
  auditBackupMaxCount?: number;
  auditBackupMaxDataSize?: number;
  allowedHosts?: string;
  authToken?: string;
  stateless?: boolean;
  enableHsts?: boolean;
  trustProxy?: boolean;
  allowUnauthenticatedNetwork?: boolean;
  allowCopyProgram?: boolean;
}

function hasValue(nextArg: string | undefined): nextArg is string {
  return nextArg !== undefined && !nextArg.startsWith("-");
}

function parseConnectionString(
  connectionString: string,
  poolMax?: number,
): DatabaseConfig {
  let url: URL;
  try {
    url = new URL(connectionString);
  } catch {
    throw new ValidationError(
      "Invalid PostgreSQL connection URL (expected postgres://user:pass@host:port/db)",
    );
  }
  if (url.protocol !== "postgres:" && url.protocol !== "postgresql:") {
    throw new ValidationError(`Unsupported protocol in PostgreSQL connection URL: ${sanitizeLogText(url.protocol)}`);
  }
  let username: string;
  let password: string;
  let database: string;
  try {
    username = decodeURIComponent(url.username) || "postgres";
    password = decodeURIComponent(url.password);
    database = decodeURIComponent(url.pathname.slice(1)) || "postgres";
  } catch {
    throw new ValidationError("Invalid percent-encoding in PostgreSQL connection URL");
  }
  const config: DatabaseConfig = {
    type: "postgresql",
    host: url.hostname || "localhost",
    port:
      url.port !== ""
        ? parseStrictCliInt(url.port, "port", { min: 1, max: 65535 })
        : 5432,
    username,
    database,
  };
  if (password) config.password = password;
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

function buildDatabaseFromAcc(
  acc: ArgAccumulator,
  env: NodeJS.ProcessEnv,
): DatabaseConfig | undefined {
  if (acc.pgConnectionString) {
    const dbConfig = parseConnectionString(acc.pgConnectionString, acc.poolMax);
    if (acc.pgSsl) dbConfig.options = { ssl: true };
    return dbConfig;
  }
  // Mirrors the production resolver: POSTGRES_URL applies only when no explicit connection flag exists.
  const envUrl = resolveEnvPostgresUrl(
    {
      host: acc.pgHost,
      pgPort: acc.pgPort,
      user: acc.pgUser,
      password: acc.pgPassword,
      database: acc.pgDatabase,
      ssl: acc.pgSsl,
    },
    env,
  );
  if (envUrl !== undefined) {
    return parseConnectionString(envUrl, acc.poolMax);
  }
  const host =
    acc.pgHost ?? nonEmptyEnv(env["PGHOST"]) ?? nonEmptyEnv(env["POSTGRES_HOST"]);
  const rawPort = nonEmptyEnv(env["PGPORT"]) ?? nonEmptyEnv(env["POSTGRES_PORT"]);
  const port =
    acc.pgPort ??
    (rawPort !== undefined
      ? parseStrictCliInt(rawPort, "PGPORT", { min: 1, max: 65535 })
      : 5432);
  const user =
    acc.pgUser ?? nonEmptyEnv(env["PGUSER"]) ?? nonEmptyEnv(env["POSTGRES_USER"]);
  const password =
    acc.pgPassword ?? env["PGPASSWORD"] ?? env["POSTGRES_PASSWORD"];
  const database =
    acc.pgDatabase ??
    nonEmptyEnv(env["PGDATABASE"]) ??
    nonEmptyEnv(env["POSTGRES_DATABASE"]);

  if (!host && !user && !database) return undefined;
  const dbConfig: DatabaseConfig = {
    type: "postgresql",
    host: host ?? "localhost",
    port,
    username: user ?? "postgres",
    database: database ?? "postgres",
  };
  if (password !== undefined) dbConfig.password = password;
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
    if (!hasValue(nextArg)) throw new ValidationError(`Missing value for ${arg}`);
    result[srKey] = rejectBlankCliOption(nextArg, arg) ?? nextArg;
    return 1;
  }
  const irSpec = INT_RESULT_FLAGS.get(arg);
  if (irSpec) {
    if (!hasValue(nextArg)) throw new ValidationError(`Missing value for ${arg}`);
    result[irSpec.key] = parseStrictCliInt(nextArg, arg, irSpec.bounds);
    return 1;
  }
  const saKey = STRING_ACC_FLAGS.get(arg);
  if (saKey) {
    const isPassword =
      saKey === "pgPassword" ||
      saKey === "pgbouncerPassword" ||
      saKey === "patroniPassword";
    if (isPassword) {
      if (nextArg === undefined) throw new ValidationError(`Missing value for ${arg}`);
      acc[saKey] = nextArg;
      return 1;
    }
    if (!hasValue(nextArg)) throw new ValidationError(`Missing value for ${arg}`);
    acc[saKey] = rejectBlankCliOption(nextArg, arg) ?? nextArg;
    return 1;
  }
  const iaSpec = INT_ACC_FLAGS.get(arg);
  if (iaSpec) {
    if (!hasValue(nextArg)) throw new ValidationError(`Missing value for ${arg}`);
    acc[iaSpec.key] = parseStrictCliInt(nextArg, arg, iaSpec.bounds);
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
    case "--audit-backup":
      result.auditBackup = true;
      return true;
    case "--audit-backup-data":
      result.auditBackupData = true;
      return true;
    case "--stateless":
      result.stateless = true;
      return true;
    case "--enable-hsts":
      result.enableHsts = true;
      return true;
    case "--trust-proxy":
      result.trustProxy = true;
      return true;
    case "--allow-unauthenticated-network":
      result.allowUnauthenticatedNetwork = true;
      return true;
    case "--allow-copy-program":
      result.allowCopyProgram = true;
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
  env: NodeJS.ProcessEnv,
): { consumed: number; exit: boolean } {
  const mapped = applyMappedFlag(arg, nextArg, result, acc);
  if (mapped !== null) return { consumed: mapped, exit: false };
  if (processBooleanFlag(arg, result, acc)) {
    return { consumed: 0, exit: false };
  }

  switch (arg) {
    case "--transport":
    case "-t":
      if (!hasValue(nextArg)) throw new ValidationError(`Missing value for ${arg}`);
      result.transport = resolveTransportOption(nextArg, env);
      acc.transportExplicit = true;
      return { consumed: 1, exit: false };
    case "--tool-filter":
      if (nextArg === undefined) {
        throw new ValidationError(`Missing value for ${arg}`);
      }
      result.toolFilter = rejectBlankCliOption(nextArg, arg) ?? nextArg;
      return { consumed: 1, exit: false };
    case "--log-level": {
      if (!hasValue(nextArg)) throw new ValidationError(`Missing value for ${arg}`);
      const resolved = resolveLogLevelOption(nextArg, env);
      if (resolved) result.logLevel = resolved;
      return { consumed: 1, exit: false };
    }
    case "--allowed-io-roots": {
      if (!hasValue(nextArg)) throw new ValidationError(`Missing value for ${arg}`);
      const nonBlank = rejectBlankCliOption(nextArg, arg) ?? nextArg;
      const parsedRoots = parseAllowedIoRoots(nonBlank);
      if (parsedRoots !== undefined) result.allowedIoRoots = parsedRoots;
      return { consumed: 1, exit: false };
    }
    case "--metrics-export":
      acc.metricsExportExplicit = true;
      if (hasValue(nextArg)) {
        const resolved = resolveMetricsExportOption(nextArg, env);
        if (resolved !== undefined) result.metricsExport = resolved;
        return { consumed: 1, exit: false };
      }
      result.metricsExport = "prometheus";
      return { consumed: 0, exit: false };
    case "--version":
    case "-v":
      printVersion(process.stdout);
      result.shouldExit = true;
      return { consumed: 0, exit: true };
    case "--help":
    case "-h":
      printHelp(process.stdout);
      result.shouldExit = true;
      return { consumed: 0, exit: true };
    default:
      if (arg.startsWith("-")) {
        // [INTENT]: Test-only parser preserves CLI exit(1)+stderr help contract (tested in args.test.ts).
        console.error(`Unknown option: ${sanitizeLogText(arg)}`);
        printHelp(process.stderr);
        process.exit(1);
      }
      return { consumed: 0, exit: false };
  }
}

function applyMetricsEnvFallbacks(
  result: ParsedArgs,
  acc: ArgAccumulator,
  env: NodeJS.ProcessEnv,
): void {
  if (!acc.metricsExportExplicit && result.metricsExport === undefined) {
    const envMetricsExport = resolveMetricsExportOption(undefined, env);
    if (envMetricsExport !== undefined) result.metricsExport = envMetricsExport;
  }
  if (result.metricsPort === undefined) {
    const envMetricsPort = nonEmptyEnv(env["MCP_METRICS_PORT"]);
    if (envMetricsPort !== undefined) {
      result.metricsPort = parseStrictCliInt(
        envMetricsPort,
        "MCP_METRICS_PORT",
        { min: 1, max: 65535 },
      );
    }
  }
}

function applyEnvFallbacks(
  result: ParsedArgs,
  acc: ArgAccumulator,
  env: NodeJS.ProcessEnv,
): void {
  const dbConfig = buildDatabaseFromAcc(acc, env);
  if (dbConfig) result.database = dbConfig;

  const envToolFilter =
    nonEmptyEnv(env["POSTGRES_TOOL_FILTER"]) ??
    nonEmptyEnv(env["MCP_TOOL_FILTER"]);
  if (envToolFilter) result.toolFilter ??= envToolFilter;

  if (!acc.transportExplicit) {
    result.transport = resolveTransportOption(undefined, env);
  }
  if (!result.logLevel) {
    const resolvedLogLevel = resolveLogLevelOption(undefined, env);
    if (resolvedLogLevel !== undefined) result.logLevel = resolvedLogLevel;
  }

  if (!result.serverHost) {
    const envHost = nonEmptyEnv(env["MCP_HOST"]) ?? nonEmptyEnv(env["HOST"]);
    if (envHost) result.serverHost = envHost;
  }

  const oauth = buildOAuthFromEnv(acc, env);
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
    env,
    false,
  );
  if (ecosystem.pgbouncer || ecosystem.patroni || ecosystem.pgbackrest) {
    result.ecosystem = ecosystem;
  }

  if (result.allowedIoRoots === undefined) {
    const envRoots = parseAllowedIoRoots(env["ALLOWED_IO_ROOTS"]);
    if (envRoots !== undefined) result.allowedIoRoots = envRoots;
  }

  applyMetricsEnvFallbacks(result, acc, env);
  if (result.openTelemetry === undefined) {
    const envOtel = parseStrictEnvBoolean(
      env["MCP_OPENTELEMETRY"],
      "MCP_OPENTELEMETRY",
    );
    if (envOtel !== undefined) result.openTelemetry = envOtel;
  }
}

export function parseArgs(
  argv: string[] = process.argv.slice(2),
  env: NodeJS.ProcessEnv = process.env,
): ParsedArgs {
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
    if (arg === "--") break;
    const step = processArg(arg, argv[i + 1], result, acc, env);
    if (step.exit) return result;
    i += step.consumed;
  }

  applyEnvFallbacks(result, acc, env);
  return result;
}
