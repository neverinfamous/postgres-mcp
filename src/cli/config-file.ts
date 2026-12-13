/**
 * postgres-mcp — YAML/JSON Configuration File Loader & Redacted Config Dump (`A2`, `A4`)
 *
 * Implements `--config <path>` (`MCP_CONFIG_FILE`) with strict precedence:
 *   explicit CLI flags > environment variables > config file > defaults
 * and `--dump-config` to print the effective secret-redacted configuration and exit.
 */

import { lstatSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { ConfigurationError } from "../types/index.js";
import { redactInlineSecrets } from "../utils/log-sanitizer.js";
import { parseAllowedIoRoots } from "../utils/security-utils.js";
import {
  buildAuditConfigFromOptions,
  type CliAuditOptions,
} from "./audit-options.js";
import {
  buildDatabaseConfig,
  parseStrictCliInt,
  parseStrictEnvBoolean,
  resolveEnvPostgresUrl,
} from "./config.js";

const MAX_CONFIG_FILE_BYTES = 1_048_576; // 1 MiB

/** Config-file keys that describe an individual connection part (replaced by `POSTGRES_URL`). */
const DB_CONNECTION_FILE_KEYS: ReadonlySet<string> = new Set([
  "host",
  "pgPort",
  "user",
  "password",
  "database",
  "ssl",
]);
const SUPPORTED_CONFIG_EXTENSIONS = new Set([".json", ".yaml", ".yml"]);

const LOG_LEVEL_SCHEMA = z.enum([
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
]);

export const ConfigFileSchema = z
  .object({
    postgres: z.string().min(1).optional(),
    host: z.string().min(1).optional(),
    pgPort: z.number().int().min(1).max(65535).optional(),
    user: z.string().min(1).optional(),
    password: z.string().optional(),
    database: z.string().min(1).optional(),
    ssl: z.boolean().optional(),
    poolMax: z.number().int().min(1).max(1000).optional(),
    transport: z.enum(["stdio", "http"]).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    serverHost: z.string().min(1).optional(),
    toolFilter: z.string().optional(),
    logLevel: LOG_LEVEL_SCHEMA.optional(),
    opentelemetry: z.boolean().optional(),
    metricsExport: z.union([z.boolean(), z.literal("prometheus")]).optional(),
    metricsPort: z.number().int().min(1).max(65535).optional(),
    allowedHosts: z.union([z.string(), z.array(z.string().min(1))]).optional(),
    allowedIoRoots: z
      .union([z.string(), z.array(z.string().min(1))])
      .optional(),
    allowUnauthenticatedNetwork: z.boolean().optional(),
    allowCopyProgram: z.boolean().optional(),
    authToken: z.string().min(1).optional(),
    stateless: z.boolean().optional(),
    enableHsts: z.boolean().optional(),
    trustProxy: z.boolean().optional(),
    oauthEnabled: z.boolean().optional(),
    oauthIssuer: z.string().min(1).optional(),
    oauthAudience: z.string().min(1).optional(),
    oauthJwksUri: z.string().min(1).optional(),
    oauthResourceUri: z.string().min(1).optional(),
    oauthClockTolerance: z.number().int().min(0).max(3600).optional(),
    auditLog: z.string().min(1).optional(),
    auditRedact: z.boolean().optional(),
    auditReads: z.boolean().optional(),
    auditLogMaxSize: z.number().int().min(1024).optional(),
    auditBackup: z.boolean().optional(),
    auditBackupData: z.boolean().optional(),
    auditBackupMaxAge: z.number().int().min(1).optional(),
    auditBackupMaxCount: z.number().int().min(1).optional(),
    auditBackupMaxDataSize: z.number().int().min(1024).optional(),
  })
  .strict();

export type ValidatedConfigFile = z.infer<typeof ConfigFileSchema>;
const CONFIG_FILE_KEYS = ConfigFileSchema.keyof().options;

export interface MergeableCliOptions extends CliAuditOptions {
  config?: string;
  dumpConfig?: boolean;
  postgres?: string;
  host?: string;
  pgPort?: number;
  user?: string;
  password?: string;
  database?: string;
  ssl?: boolean;
  poolMax?: number;
  toolFilter?: string;
  logLevel?: z.infer<typeof LOG_LEVEL_SCHEMA>;
  transport?: "stdio" | "http";
  port?: number;
  serverHost?: string;
  authToken?: string;
  stateless?: boolean;
  enableHsts?: boolean;
  opentelemetry?: boolean;
  metricsExport?: boolean | string;
  metricsPort?: number;
  oauthEnabled?: boolean;
  oauthIssuer?: string;
  oauthAudience?: string;
  oauthJwksUri?: string;
  oauthResourceUri?: string;
  oauthClockTolerance?: number;
  trustProxy?: boolean;
  allowedHosts?: string;
  allowedIoRoots?: string;
  allowUnauthenticatedNetwork?: boolean;
  allowCopyProgram?: boolean;
}

/**
 * Environment variables that take precedence over config-file keys when present.
 */
const OPTION_ENV_OVERRIDES: Readonly<
  Partial<Record<keyof ValidatedConfigFile, readonly string[]>>
> = {
  postgres: ["POSTGRES_URL"],
  host: ["PGHOST", "POSTGRES_HOST"],
  pgPort: ["PGPORT", "POSTGRES_PORT"],
  user: ["PGUSER", "POSTGRES_USER"],
  password: ["PGPASSWORD", "POSTGRES_PASSWORD"],
  database: ["PGDATABASE", "POSTGRES_DATABASE"],
  transport: ["MCP_TRANSPORT"],
  port: ["PORT"],
  serverHost: ["MCP_HOST", "HOST"],
  toolFilter: ["POSTGRES_TOOL_FILTER", "MCP_TOOL_FILTER", "TOOL_FILTER"],
  logLevel: ["LOG_LEVEL"],
  opentelemetry: ["MCP_OPENTELEMETRY"],
  metricsExport: ["MCP_METRICS_EXPORT"],
  metricsPort: ["MCP_METRICS_PORT"],
  allowedHosts: ["MCP_ALLOWED_HOSTS"],
  allowedIoRoots: ["ALLOWED_IO_ROOTS"],
  allowUnauthenticatedNetwork: ["MCP_ALLOW_UNAUTHENTICATED_NETWORK"],
  allowCopyProgram: ["ALLOW_COPY_PROGRAM"],
  authToken: ["MCP_AUTH_TOKEN"],
  enableHsts: ["MCP_ENABLE_HSTS"],
  trustProxy: ["TRUST_PROXY"],
  oauthEnabled: ["OAUTH_ENABLED"],
  oauthIssuer: ["OAUTH_ISSUER"],
  oauthAudience: ["OAUTH_AUDIENCE"],
  oauthJwksUri: ["OAUTH_JWKS_URI"],
  oauthResourceUri: ["OAUTH_RESOURCE_URI"],
  oauthClockTolerance: ["OAUTH_CLOCK_TOLERANCE"],
  auditLog: ["AUDIT_LOG_PATH"],
  auditRedact: ["AUDIT_REDACT"],
  auditReads: ["AUDIT_READS"],
  auditLogMaxSize: ["AUDIT_LOG_MAX_SIZE"],
  auditBackup: ["AUDIT_BACKUP"],
  auditBackupData: ["AUDIT_BACKUP_DATA"],
  auditBackupMaxAge: ["AUDIT_BACKUP_MAX_AGE"],
  auditBackupMaxCount: ["AUDIT_BACKUP_MAX_COUNT"],
  auditBackupMaxDataSize: ["AUDIT_BACKUP_MAX_DATA_SIZE"],
};

export function loadConfigFile(configPath: string): ValidatedConfigFile {
  const trimmed = configPath.trim();
  if (trimmed === "" || trimmed.includes("\x00")) {
    throw new ConfigurationError("Invalid --config file path: empty or null byte");
  }
  const ext = extname(trimmed).toLowerCase();
  if (!SUPPORTED_CONFIG_EXTENSIONS.has(ext)) {
    throw new ConfigurationError(
      `Unsupported config file extension '${ext}'. Use .yaml, .yml, or .json.`,
    );
  }
  const resolved = resolve(trimmed);
  const st = lstatSync(resolved, { throwIfNoEntry: false });
  if (!st) {
    throw new ConfigurationError(`Config file not found: ${trimmed}`);
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new ConfigurationError(
      `Config file must be a regular non-symlink file: ${trimmed}`,
    );
  }
  if (st.size > MAX_CONFIG_FILE_BYTES) {
    throw new ConfigurationError(
      `Config file exceeds 1 MiB limit (${String(st.size)} bytes): ${trimmed}`,
    );
  }

  let parsedRaw: unknown;
  try {
    const content = readFileSync(resolved, "utf-8");
    parsedRaw =
      ext === ".json"
        ? JSON.parse(content)
        : parseYaml(content, { maxAliasCount: 50 });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConfigurationError(
      `Failed to parse config file '${trimmed}': ${redactInlineSecrets(msg)}`,
      undefined,
      err instanceof Error ? { cause: err } : undefined,
    );
  }

  const validated = ConfigFileSchema.safeParse(parsedRaw ?? {});
  if (!validated.success) {
    const issues = validated.error.issues
      .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("; ");
    throw new ConfigurationError(
      `Invalid configuration in '${trimmed}': ${redactInlineSecrets(issues)}`,
    );
  }
  return validated.data;
}

function hasActiveEnvOverride(
  key: keyof ValidatedConfigFile,
  env: NodeJS.ProcessEnv,
): boolean {
  // POSTGRES_URL overrides every individual connection key from the config file as well.
  if (
    DB_CONNECTION_FILE_KEYS.has(key) &&
    (env["POSTGRES_URL"] ?? "").trim() !== ""
  ) {
    return true;
  }
  const envVars = OPTION_ENV_OVERRIDES[key];
  if (!envVars) return false;
  return envVars.some((name) => {
    const v = env[name];
    return v !== undefined && v.trim() !== "";
  });
}

function normalizeFileValueForCli(
  key: keyof ValidatedConfigFile,
  val: unknown,
): unknown {
  if (
    (key === "allowedIoRoots" || key === "allowedHosts") &&
    Array.isArray(val)
  ) {
    return (val as readonly string[]).join(",");
  }
  if (key === "metricsExport" && val === true) {
    return "prometheus";
  }
  return val;
}

/**
 * Merge config-file settings into parsed CLI options honoring:
 *   explicit CLI flags > environment variables > config file > defaults.
 */
export function resolveCliOptionsWithConfigFile<T extends MergeableCliOptions>(
  cliOptions: T,
  isExplicitCliOption: (optionName: string) => boolean,
  env: NodeJS.ProcessEnv = process.env,
): T {
  const configPath = cliOptions.config ?? env["MCP_CONFIG_FILE"];
  if (!configPath || configPath.trim() === "") {
    return cliOptions;
  }

  const fileConfig = loadConfigFile(configPath);
  const merged: T = { ...cliOptions };

  for (const key of CONFIG_FILE_KEYS) {
    const rawVal = fileConfig[key];
    if (rawVal === undefined) continue;
    if (isExplicitCliOption(key)) continue;
    if (hasActiveEnvOverride(key, env)) continue;
    Reflect.set(merged, key, normalizeFileValueForCli(key, rawVal));
  }

  return merged;
}

function buildRedactedServerDump(
  options: MergeableCliOptions,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> {
  const allowedIoRoots =
    parseAllowedIoRoots(options.allowedIoRoots ?? env["ALLOWED_IO_ROOTS"]) ??
    [];
  const openTelemetry =
    options.opentelemetry === true
      ? true
      : (parseStrictEnvBoolean(env["MCP_OPENTELEMETRY"], "MCP_OPENTELEMETRY") ??
        false);
  const rawMetricsExport =
    options.metricsExport ?? env["MCP_METRICS_EXPORT"] ?? false;
  const metricsExport =
    rawMetricsExport === true ||
    String(rawMetricsExport).trim().toLowerCase() === "prometheus"
      ? "prometheus"
      : false;
  const envPort = env["PORT"];
  const port =
    options.port ?? (envPort ? parseStrictCliInt(envPort, "PORT") : 3000);
  const rawMetricsPort = env["MCP_METRICS_PORT"];
  const metricsPort =
    options.metricsPort ??
    (rawMetricsPort
      ? parseStrictCliInt(rawMetricsPort, "MCP_METRICS_PORT")
      : 9464);
  const authToken = options.authToken ?? env["MCP_AUTH_TOKEN"];

  return {
    transport: options.transport ?? env["MCP_TRANSPORT"] ?? "stdio",
    port,
    serverHost:
      options.serverHost ?? env["MCP_HOST"] ?? env["HOST"] ?? "127.0.0.1",
    toolFilter:
      options.toolFilter ??
      env["POSTGRES_TOOL_FILTER"] ??
      env["MCP_TOOL_FILTER"] ??
      null,
    logLevel: options.logLevel ?? env["LOG_LEVEL"] ?? "info",
    openTelemetry,
    metricsExport,
    metricsPort,
    allowedIoRoots,
    stateless: options.stateless ?? false,
    enableHsts: options.enableHsts ?? env["MCP_ENABLE_HSTS"] === "true",
    trustProxy: options.trustProxy ?? env["TRUST_PROXY"] === "true",
    authToken:
      authToken !== undefined && authToken.length > 0
        ? "***REDACTED***"
        : null,
  };
}

/**
 * Build a secret-redacted snapshot of the effective configuration (`--dump-config`).
 */
function withDbEnvFallbacks(
  options: MergeableCliOptions,
  env: NodeJS.ProcessEnv,
): MergeableCliOptions {
  const next: MergeableCliOptions = { ...options };
  // POSTGRES_URL (when no explicit CLI connection flag exists) replaces the individual env vars.
  const envUrl = resolveEnvPostgresUrl(next, env);
  if (envUrl !== undefined) {
    next.postgres = envUrl;
    return next;
  }
  const envHost = env["PGHOST"] ?? env["POSTGRES_HOST"];
  if (next.host === undefined && envHost !== undefined) next.host = envHost;

  const envPort = env["PGPORT"] ?? env["POSTGRES_PORT"];
  if (next.pgPort === undefined && envPort !== undefined && envPort.trim() !== "") {
    next.pgPort = parseStrictCliInt(envPort, "PGPORT");
  }

  const envUser = env["PGUSER"] ?? env["POSTGRES_USER"];
  if (next.user === undefined && envUser !== undefined) next.user = envUser;

  const envPass = env["PGPASSWORD"] ?? env["POSTGRES_PASSWORD"];
  if (next.password === undefined && envPass !== undefined) {
    next.password = envPass;
  }

  const envDb = env["PGDATABASE"] ?? env["POSTGRES_DATABASE"];
  if (next.database === undefined && envDb !== undefined) next.database = envDb;
  return next;
}

export function buildRedactedConfigDump(
  options: MergeableCliOptions,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const dbConfig = buildDatabaseConfig(withDbEnvFallbacks(options, env), env);
  const auditConfig = buildAuditConfigFromOptions(options);
  const oauthEnabled =
    options.oauthEnabled ?? env["OAUTH_ENABLED"] === "true";

  return {
    database: {
      type: dbConfig.type,
      host: dbConfig.host ?? "localhost",
      port: dbConfig.port ?? 5432,
      username: dbConfig.username ?? "postgres",
      password:
        dbConfig.password && dbConfig.password.length > 0
          ? "***REDACTED***"
          : "",
      database: dbConfig.database ?? "postgres",
      ssl: Boolean(dbConfig.options?.ssl),
      poolMax: dbConfig.pool?.max ?? 10,
    },
    server: buildRedactedServerDump(options, env),
    oauth: {
      enabled: oauthEnabled,
      issuer: options.oauthIssuer ?? env["OAUTH_ISSUER"] ?? null,
      audience: options.oauthAudience ?? env["OAUTH_AUDIENCE"] ?? null,
      jwksUri: options.oauthJwksUri ?? env["OAUTH_JWKS_URI"] ?? null,
      clockTolerance: options.oauthClockTolerance ?? 60,
    },
    audit: auditConfig
      ? {
          enabled: auditConfig.enabled,
          logPath: redactInlineSecrets(auditConfig.logPath),
          redact: auditConfig.redact,
          auditReads: auditConfig.auditReads,
          maxSizeBytes: auditConfig.maxSizeBytes ?? null,
          backup: auditConfig.backup ?? null,
        }
      : {
          enabled: false,
          logPath: null,
          redact: false,
          auditReads: false,
          maxSizeBytes: null,
          backup: null,
        },
  };
}
