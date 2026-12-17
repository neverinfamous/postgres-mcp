/**
 * postgres-mcp — YAML/JSON Configuration File Loader & Redacted Config Dump (`A2`, `A4`)
 *
 * Implements `--config <path>` (`MCP_CONFIG_FILE`) with strict precedence:
 *   explicit CLI flags > environment variables > config file > defaults
 * and `--dump-config` to print the effective secret-redacted configuration and exit.
 */

import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { extname, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { ConfigurationError } from "../types/index.js";
import { redactInlineSecrets } from "../utils/log-sanitizer.js";
import type { CliAuditOptions } from "./audit-options.js";
import type { CliEcosystemOptions } from "./ecosystem-options.js";

export { buildRedactedConfigDump } from "./config-dump.js";

const MAX_CONFIG_FILE_BYTES = 1_048_576; // 1 MiB

/** Config-file keys that describe an individual connection part (replaced by `POSTGRES_URL`). */
const DB_CONNECTION_FILE_KEYS: ReadonlySet<keyof ValidatedConfigFile> =
  new Set(["host", "pgPort", "user", "password", "database", "ssl"]);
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
    auditReadPath: z.string().min(1).optional(),
    auditRedact: z.boolean().optional(),
    auditReads: z.boolean().optional(),
    auditLogMaxSize: z.number().int().min(1).optional(),
    auditBackup: z.boolean().optional(),
    auditBackupData: z.boolean().optional(),
    auditBackupMaxAge: z.number().int().min(1).optional(),
    auditBackupMaxCount: z.number().int().min(1).optional(),
    auditBackupMaxDataSize: z.number().int().min(1).optional(),
    pgbouncer: z.string().min(1).optional(),
    pgbouncerHost: z.string().min(1).optional(),
    pgbouncerPort: z.number().int().min(1).max(65535).optional(),
    pgbouncerUser: z.string().min(1).optional(),
    pgbouncerPassword: z.string().optional(),
    pgbouncerDatabase: z.string().min(1).optional(),
    pgbouncerSsl: z.boolean().optional(),
    pgbouncerTimeout: z.number().int().min(1000).max(60000).optional(),
    patroniUrl: z.string().min(1).optional(),
    patroniUrls: z.union([z.string(), z.array(z.string().min(1))]).optional(),
    patroniAuthToken: z.string().min(1).optional(),
    patroniUsername: z.string().min(1).optional(),
    patroniPassword: z.string().optional(),
    patroniTlsCa: z.string().min(1).optional(),
    patroniTlsCert: z.string().min(1).optional(),
    patroniTlsKey: z.string().min(1).optional(),
    patroniAllowHttp: z.boolean().optional(),
    patroniAllowPrivateIps: z.boolean().optional(),
    patroniTimeout: z.number().int().min(1000).max(60000).optional(),
    pgbackrestPath: z.string().min(1).optional(),
    pgbackrestConfig: z.string().min(1).optional(),
    pgbackrestStanza: z.string().min(1).optional(),
    pgbackrestRepoPath: z.string().min(1).optional(),
    pgbackrestDockerContainer: z.string().min(1).optional(),
    pgbackrestTimeout: z.number().int().min(1000).max(600000).optional(),
    allowPgbackrestRestore: z.boolean().optional(),
  })
  .strict();

export type ValidatedConfigFile = z.infer<typeof ConfigFileSchema>;
const CONFIG_FILE_KEYS = ConfigFileSchema.keyof().options;

export interface MergeableCliOptions
  extends CliAuditOptions, CliEcosystemOptions {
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
  toolFilter: ["POSTGRES_TOOL_FILTER", "MCP_TOOL_FILTER"],
  logLevel: ["LOG_LEVEL"],
  opentelemetry: ["MCP_OPENTELEMETRY"],
  metricsExport: ["MCP_METRICS_EXPORT"],
  metricsPort: ["MCP_METRICS_PORT"],
  allowedHosts: ["MCP_ALLOWED_HOSTS", "ALLOWED_HOSTS"],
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
  auditReadPath: ["AUDIT_READ_PATH"],
  auditRedact: ["AUDIT_REDACT"],
  auditReads: ["AUDIT_READS"],
  auditLogMaxSize: ["AUDIT_LOG_MAX_SIZE"],
  auditBackup: ["AUDIT_BACKUP"],
  auditBackupData: ["AUDIT_BACKUP_DATA"],
  auditBackupMaxAge: ["AUDIT_BACKUP_MAX_AGE"],
  auditBackupMaxCount: ["AUDIT_BACKUP_MAX_COUNT"],
  auditBackupMaxDataSize: ["AUDIT_BACKUP_MAX_DATA_SIZE"],
  pgbouncer: ["PGBOUNCER_URL"],
  pgbouncerHost: ["PGBOUNCER_HOST"],
  pgbouncerPort: ["PGBOUNCER_PORT"],
  pgbouncerUser: ["PGBOUNCER_USER"],
  pgbouncerPassword: ["PGBOUNCER_PASSWORD"],
  pgbouncerDatabase: ["PGBOUNCER_DATABASE"],
  pgbouncerSsl: ["PGBOUNCER_SSL"],
  pgbouncerTimeout: ["PGBOUNCER_TIMEOUT_MS"],
  patroniUrl: ["PATRONI_URL", "PATRONI_URLS"],
  patroniUrls: ["PATRONI_URLS", "PATRONI_URL"],
  patroniAuthToken: ["PATRONI_AUTH_TOKEN"],
  patroniUsername: ["PATRONI_USERNAME"],
  patroniPassword: ["PATRONI_PASSWORD"],
  patroniTlsCa: ["PATRONI_TLS_CA_FILE"],
  patroniTlsCert: ["PATRONI_TLS_CERT_FILE"],
  patroniTlsKey: ["PATRONI_TLS_KEY_FILE"],
  patroniAllowHttp: ["PATRONI_ALLOW_HTTP"],
  patroniAllowPrivateIps: ["PATRONI_ALLOW_PRIVATE_IPS"],
  patroniTimeout: ["PATRONI_TIMEOUT_MS"],
  pgbackrestPath: ["PGBACKREST_PATH"],
  pgbackrestConfig: ["PGBACKREST_CONFIG"],
  pgbackrestStanza: ["PGBACKREST_STANZA"],
  pgbackrestRepoPath: ["PGBACKREST_REPO_PATH"],
  pgbackrestDockerContainer: ["PGBACKREST_DOCKER_CONTAINER"],
  pgbackrestTimeout: ["PGBACKREST_TIMEOUT_MS"],
  allowPgbackrestRestore: ["ALLOW_PGBACKREST_RESTORE"],
};

function mapConfigReadError(err: unknown, trimmed: string): never {
  if (err instanceof ConfigurationError) {
    throw err;
  }
  const code =
    err instanceof Error && "code" in err && typeof err.code === "string"
      ? err.code
      : "";
  if (code === "ENOENT") {
    throw new ConfigurationError(`Config file not found: ${trimmed}`);
  }
  if (code === "ELOOP") {
    throw new ConfigurationError(
      `Config file must be a regular non-symlink file: ${trimmed}`,
    );
  }
  const msg = err instanceof Error ? err.message : String(err);
  throw new ConfigurationError(
    `Failed to parse config file '${trimmed}': ${redactInlineSecrets(msg)}`,
    undefined,
    err instanceof Error ? { cause: err } : undefined,
  );
}

/**
 * [BOUNDARY]: Reads a `.yaml`/`.yml`/`.json` config file via `O_NOFOLLOW`
 * (+ Windows `lstatSync` symlink pre-check), 1 MiB size cap, and YAML
 * `maxAliasCount: 50` billion-laughs guard.
 */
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
  // Windows lacks POSIX O_NOFOLLOW (0), so pre-check symlink status on Windows.
  if ((constants.O_NOFOLLOW ?? 0) === 0) {
    const preStat = lstatSync(resolved, { throwIfNoEntry: false });
    if (!preStat) {
      throw new ConfigurationError(`Config file not found: ${trimmed}`);
    }
    if (preStat.isSymbolicLink() || !preStat.isFile()) {
      throw new ConfigurationError(
        `Config file must be a regular non-symlink file: ${trimmed}`,
      );
    }
  }

  let parsedRaw: unknown;
  let fd: number | undefined;
  try {
    fd = openSync(resolved, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd);
    if (!st.isFile()) {
      throw new ConfigurationError(
        `Config file must be a regular non-symlink file: ${trimmed}`,
      );
    }
    if (st.size > MAX_CONFIG_FILE_BYTES) {
      throw new ConfigurationError(
        `Config file exceeds 1 MiB limit (${String(st.size)} bytes): ${trimmed}`,
      );
    }
    const content = readFileSync(fd, "utf-8");
    parsedRaw =
      ext === ".json"
        ? JSON.parse(content)
        : parseYaml(content, { maxAliasCount: 50 });
  } catch (err: unknown) {
    mapConfigReadError(err, trimmed);
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
    }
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

const PGBOUNCER_CONNECTION_FILE_KEYS = new Set<keyof ValidatedConfigFile>([
  "pgbouncerHost",
  "pgbouncerPort",
  "pgbouncerUser",
  "pgbouncerPassword",
  "pgbouncerDatabase",
  "pgbouncerSsl",
]);

function hasActiveEnvOverride(
  key: keyof ValidatedConfigFile,
  env: NodeJS.ProcessEnv,
): boolean {
  // POSTGRES_URL and PGBOUNCER_URL override individual connection keys from the config file.
  if (
    DB_CONNECTION_FILE_KEYS.has(key) &&
    (env["POSTGRES_URL"] ?? "").trim() !== ""
  ) {
    return true;
  }
  if (
    PGBOUNCER_CONNECTION_FILE_KEYS.has(key) &&
    (env["PGBOUNCER_URL"] ?? "").trim() !== ""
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
  if (key === "allowedIoRoots" && Array.isArray(val)) {
    return JSON.stringify(val);
  }
  if (
    (key === "allowedHosts" || key === "patroniUrls") &&
    Array.isArray(val)
  ) {
    return (val as readonly string[]).join(",");
  }
  if (key === "metricsExport" && val === true) {
    return "prometheus";
  }
  return val;
}

function hasUrlShadowedByFieldOverride(
  key: keyof ValidatedConfigFile,
  isExplicitCliOption: (optionName: string) => boolean,
  env: NodeJS.ProcessEnv,
): boolean {
  if (key === "postgres") {
    return [...DB_CONNECTION_FILE_KEYS].some(
      (k) => isExplicitCliOption(k) || hasActiveEnvOverride(k, env),
    );
  }
  if (key === "pgbouncer") {
    return [...PGBOUNCER_CONNECTION_FILE_KEYS].some(
      (k) => isExplicitCliOption(k) || hasActiveEnvOverride(k, env),
    );
  }
  if (key === "patroniUrls") {
    return (
      isExplicitCliOption("patroniUrl") ||
      (env["PATRONI_URL"] ?? "").trim() !== ""
    );
  }
  return false;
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
  if (
    isExplicitCliOption("config") &&
    (cliOptions.config === undefined || cliOptions.config.trim() === "")
  ) {
    throw new ConfigurationError(
      "Invalid --config file path: empty or whitespace",
    );
  }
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
    if (hasUrlShadowedByFieldOverride(key, isExplicitCliOption, env)) continue;
    Reflect.set(merged, key, normalizeFileValueForCli(key, rawVal));
  }

  return merged;
}
