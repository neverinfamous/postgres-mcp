/**
 * postgres-mcp - CLI Arguments Parser (Test-Only)
 *
 * Standalone (non-Commander) argument parser used exclusively by unit tests.
 * The production entry point is `cli.ts` which uses Commander.js.
 *
 * Note: `applyEnvFallbacks` intentionally covers the unit-test subset of env
 * fallbacks (`POSTGRES_URL`/`PG*`/`POSTGRES_*`, `POSTGRES_TOOL_FILTER`/`MCP_TOOL_FILTER`,
 * `MCP_TRANSPORT`, `LOG_LEVEL`, `MCP_HOST`/`HOST`, `OAUTH_*`, ecosystem vars,
 * `ALLOWED_IO_ROOTS`, `MCP_METRICS_*`, `MCP_OPENTELEMETRY`). Production `cli.ts`,
 * `startup-helpers.ts`, `config-dump.ts`, and `audit-options.ts` handle the full
 * set including `PORT`, `MCP_CONFIG_FILE`, `MCP_AUTH_TOKEN`, `MCP_ALLOWED_HOSTS`,
 * `MCP_ENABLE_HSTS`, `TRUST_PROXY`, `TRUST_PROXY_HOPS`, `MCP_ALLOW_UNAUTHENTICATED_NETWORK`,
 * `ALLOW_COPY_PROGRAM`, and `AUDIT_*`.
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
import {
  INT_ACC_FLAGS,
  INT_RESULT_FLAGS,
  STRING_ACC_FLAGS,
  STRING_RESULT_FLAGS,
  buildEcosystemFromAcc,
  buildOAuthFromEnv,
  parseConnectionString,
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
  trustProxyHops?: number;
  allowUnauthenticatedNetwork?: boolean;
  allowCopyProgram?: boolean;
}

function hasValue(nextArg: string | undefined): nextArg is string {
  return nextArg !== undefined && !nextArg.startsWith("-");
}

function buildDatabaseFromAcc(
  acc: ArgAccumulator,
  env: NodeJS.ProcessEnv,
): DatabaseConfig | undefined {
  if (acc.pgConnectionString) {
    // Mirrors buildDatabaseConfig mutual-exclusion guard in src/cli/config.ts.
    if (
      acc.pgHost !== undefined ||
      acc.pgPort !== undefined ||
      acc.pgUser !== undefined ||
      acc.pgPassword !== undefined ||
      acc.pgDatabase !== undefined
    ) {
      throw new ValidationError(
        "Cannot combine --postgres with individual connection flags (--host, --pg-port, --user, --password, --database).",
      );
    }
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
    const dbConfig = parseConnectionString(envUrl, acc.poolMax, true);
    if (acc.pgSsl) dbConfig.options = { ssl: true };
    return dbConfig;
  }
  const host =
    acc.pgHost ?? nonEmptyEnv(env["PGHOST"]) ?? nonEmptyEnv(env["POSTGRES_HOST"]);
  const pgPort = nonEmptyEnv(env["PGPORT"]);
  const rawPort = pgPort ?? nonEmptyEnv(env["POSTGRES_PORT"]);
  const portLabel = pgPort !== undefined ? "PGPORT" : "POSTGRES_PORT";
  const port =
    acc.pgPort ??
    (rawPort !== undefined
      ? parseStrictCliInt(rawPort, portLabel, { min: 1, max: 65535 })
      : 5432);
  const user =
    acc.pgUser ?? nonEmptyEnv(env["PGUSER"]) ?? nonEmptyEnv(env["POSTGRES_USER"]);
  const password =
    acc.pgPassword ?? env["PGPASSWORD"] ?? env["POSTGRES_PASSWORD"];
  const database =
    acc.pgDatabase ??
    nonEmptyEnv(env["PGDATABASE"]) ??
    nonEmptyEnv(env["POSTGRES_DATABASE"]);

  if (
    !host &&
    !user &&
    !database &&
    acc.pgPort === undefined &&
    rawPort === undefined &&
    password === undefined &&
    acc.poolMax === undefined &&
    !acc.pgSsl
  ) {
    return undefined;
  }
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
    const allowsLeadingDash = srKey === "authToken";
    if (allowsLeadingDash) {
      if (nextArg === undefined) throw new ValidationError(`Missing value for ${arg}`);
      result[srKey] = rejectBlankCliOption(nextArg, arg) ?? nextArg;
      return 1;
    }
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
    const allowsLeadingDash =
      saKey === "pgPassword" ||
      saKey === "pgbouncerPassword" ||
      saKey === "patroniPassword" ||
      saKey === "patroniAuthToken";
    // [INTENT]: Password/token flags (plus --auth-token above and --tool-filter below) check nextArg === undefined instead of hasValue() because values may legitimately start with "-".
    if (allowsLeadingDash) {
      if (nextArg === undefined) throw new ValidationError(`Missing value for ${arg}`);
      acc[saKey] =
        saKey === "patroniAuthToken"
          ? (rejectBlankCliOption(nextArg, arg) ?? nextArg)
          : nextArg;
      return 1;
    }
    if (!hasValue(nextArg)) throw new ValidationError(`Missing value for ${arg}`);
    if (saKey === "oauthResourceUri") {
      // [INVARIANT]: Preserve raw leading/trailing CTLs/whitespace/Unicode separators so validateOAuthResourceUri in args-tables.ts matches config.ts.
      rejectBlankCliOption(nextArg, arg);
      acc[saKey] = nextArg;
    } else {
      acc[saKey] = rejectBlankCliOption(nextArg, arg) ?? nextArg;
    }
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
        else delete result.metricsExport;
        return { consumed: 1, exit: false };
      }
      result.metricsExport = "prometheus";
      return { consumed: 0, exit: false };
    case "--version":
    case "-V":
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

  const ecosystem = buildEcosystemFromAcc(acc, env);
  if (ecosystem) {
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
