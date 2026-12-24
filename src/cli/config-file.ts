/**
 * postgres-mcp — YAML/JSON Configuration File Loader
 *
 * Implements `--config <path>` (`MCP_CONFIG_FILE`) loading/merging with strict precedence:
 *   explicit CLI flags > environment variables > config file > defaults
 * and re-exports `buildRedactedConfigDump` from `./config-dump.js`.
 */

import { extname } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { ConfigurationError } from "../types/index.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import type { CliAuditOptions } from "./audit-options.js";
import {
  MAX_CLI_FILE_BYTES,
  readBoundedRegularFile,
} from "./bounded-file-reader.js";
import type { CliEcosystemOptions } from "./ecosystem-options.js";
import { TRUST_PROXY_HOPS_BOUNDS } from "./option-parsers.js";

export { buildRedactedConfigDump } from "./config-dump.js";

/** Config-file keys that describe an individual connection part (replaced by `POSTGRES_URL`, except `ssl` which layers additively). */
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
    postgres: z.string().trim().min(1).optional(),
    host: z.string().trim().min(1).optional(),
    pgPort: z.number().int().min(1).max(65535).optional(),
    user: z.string().trim().min(1).optional(),
    password: z.string().optional(),
    database: z.string().trim().min(1).optional(),
    ssl: z.boolean().optional(),
    poolMax: z.number().int().min(1).max(1000).optional(),
    transport: z.enum(["stdio", "http"]).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    serverHost: z.string().trim().min(1).optional(),
    toolFilter: z.string().trim().min(1).optional(),
    logLevel: LOG_LEVEL_SCHEMA.optional(),
    opentelemetry: z.boolean().optional(),
    metricsExport: z.union([z.boolean(), z.literal("prometheus")]).optional(),
    metricsPort: z.number().int().min(1).max(65535).optional(),
    allowedHosts: z
      .union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1)])
      .optional(),
    allowedIoRoots: z
      .union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1)])
      .optional(),
    allowUnauthenticatedNetwork: z.boolean().optional(),
    allowCopyProgram: z.boolean().optional(),
    authToken: z.string().trim().min(1).optional(),
    stateless: z.boolean().optional(),
    enableHsts: z.boolean().optional(),
    trustProxy: z.boolean().optional(),
    trustProxyHops: z
      .number()
      .int()
      .min(TRUST_PROXY_HOPS_BOUNDS.min)
      .max(TRUST_PROXY_HOPS_BOUNDS.max)
      .optional(),
    oauthEnabled: z.boolean().optional(),
    oauthIssuer: z.string().trim().min(1).optional(),
    oauthAudience: z.string().trim().min(1).optional(),
    oauthJwksUri: z.string().trim().min(1).optional(),
    // [INVARIANT]: Preserve raw string (no .trim()) so validateOAuthResourceUri rejects leading/trailing CTLs and Unicode whitespace.
    oauthResourceUri: z
      .string()
      .refine((v) => v.trim().length > 0, "Expected non-empty string")
      .optional(),
    oauthClockTolerance: z.number().int().min(0).max(3600).optional(),
    auditLog: z.string().trim().min(1).optional(),
    auditReadPath: z.string().trim().min(1).optional(),
    auditRedact: z.boolean().optional(),
    auditReads: z.boolean().optional(),
    auditLogMaxSize: z.number().int().min(1).max(1_073_741_824).optional(),
    auditBackup: z.boolean().optional(),
    auditBackupData: z.boolean().optional(),
    auditBackupMaxAge: z.number().int().min(1).max(3650).optional(),
    auditBackupMaxCount: z.number().int().min(1).max(100_000).optional(),
    auditBackupMaxDataSize: z.number().int().min(1).max(1_073_741_824).optional(),
    pgbouncer: z.string().trim().min(1).optional(),
    pgbouncerHost: z.string().trim().min(1).optional(),
    pgbouncerPort: z.number().int().min(1).max(65535).optional(),
    pgbouncerUser: z.string().trim().min(1).optional(),
    pgbouncerPassword: z.string().optional(),
    pgbouncerDatabase: z.string().trim().min(1).optional(),
    pgbouncerSsl: z.boolean().optional(),
    pgbouncerTimeout: z.number().int().min(1000).max(60000).optional(),
    patroniUrl: z.string().trim().min(1).optional(),
    patroniUrls: z
      .union([z.string().trim().min(1), z.array(z.string().trim().min(1)).min(1)])
      .optional(),
    patroniAuthToken: z.string().trim().min(1).optional(),
    patroniUsername: z.string().trim().min(1).optional(),
    patroniPassword: z.string().optional(),
    patroniTlsCa: z.string().trim().min(1).optional(),
    patroniTlsCert: z.string().trim().min(1).optional(),
    patroniTlsKey: z.string().trim().min(1).optional(),
    patroniAllowHttp: z.boolean().optional(),
    patroniAllowPrivateIps: z.boolean().optional(),
    patroniTimeout: z.number().int().min(1000).max(60000).optional(),
    pgbackrestPath: z.string().trim().min(1).optional(),
    pgbackrestConfig: z.string().trim().min(1).optional(),
    pgbackrestStanza: z.string().trim().min(1).optional(),
    pgbackrestRepoPath: z.string().trim().min(1).optional(),
    pgbackrestDockerContainer: z.string().trim().min(1).optional(),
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
  trustProxyHops?: number;
  allowedHosts?: string;
  allowedIoRoots?: string;
  allowUnauthenticatedNetwork?: boolean;
  allowCopyProgram?: boolean;
}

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
  trustProxyHops: ["TRUST_PROXY_HOPS"],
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

/**
 * [BOUNDARY]: Reads a `.yaml`/`.yml`/`.json` config file via the shared
 * TOCTOU-safe bounded file reader (1 MiB size cap) and YAML `maxAliasCount: 50`
 * billion-laughs guard.
 */
export function loadConfigFile(configPath: string, sourceLabel = "--config"): ValidatedConfigFile {
  const trimmed = configPath.trim();
  if (trimmed === "" || trimmed.includes("\x00")) {
    throw new ConfigurationError(`Invalid ${sourceLabel} file path: empty or null byte`);
  }
  const ext = extname(trimmed).toLowerCase();
  const safePath = sanitizeLogText(trimmed);
  if (!SUPPORTED_CONFIG_EXTENSIONS.has(ext)) {
    throw new ConfigurationError(
      `Unsupported config file extension '${sanitizeLogText(ext)}'. Use .yaml, .yml, or .json.`,
    );
  }
  const content = readBoundedRegularFile(
    trimmed,
    MAX_CLI_FILE_BYTES,
    "Config file",
  );
  let parsedRaw: unknown;
  try {
    parsedRaw =
      ext === ".json"
        ? JSON.parse(content.startsWith("\uFEFF") ? content.slice(1) : content)
        : parseYaml(content, { maxAliasCount: 50, prettyErrors: false });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new ConfigurationError(
      `Failed to parse config file '${safePath}': ${sanitizeLogText(msg)}`,
      undefined,
      err instanceof Error ? { cause: err } : undefined,
    );
  }

  if (parsedRaw !== null && typeof parsedRaw === "object" && !Array.isArray(parsedRaw)) {
    for (const key of Object.keys(parsedRaw)) {
      if (key === "__proto__" || key === "constructor" || key === "prototype") {
        throw new ConfigurationError(
          `Forbidden key '${key}' in configuration file '${safePath}'`,
        );
      }
    }
  }

  const normalizedRaw = ext === ".json" ? parsedRaw : (parsedRaw ?? {});
  const validated = ConfigFileSchema.safeParse(normalizedRaw);
  if (!validated.success) {
    const issues = validated.error.issues
      .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
      .join("; ");
    throw new ConfigurationError(
      `Invalid configuration in '${safePath}': ${sanitizeLogText(issues)}`,
    );
  }
  const data = validated.data;
  if (
    data.postgres !== undefined &&
    [...DB_CONNECTION_FILE_KEYS].some((k) => k !== "ssl" && data[k] !== undefined)
  ) {
    throw new ConfigurationError(
      `Invalid configuration in '${safePath}': cannot combine 'postgres' URL with individual database connection fields`,
    );
  }
  if (
    data.pgbouncer !== undefined &&
    [...PGBOUNCER_CONNECTION_FILE_KEYS].some(
      (k) => k !== "pgbouncerSsl" && data[k] !== undefined,
    )
  ) {
    throw new ConfigurationError(
      `Invalid configuration in '${safePath}': cannot combine 'pgbouncer' URL with individual pgbouncer connection fields`,
    );
  }
  if (data.patroniUrl !== undefined && data.patroniUrls !== undefined) {
    throw new ConfigurationError(
      `Invalid configuration in '${safePath}': cannot combine 'patroniUrl' and 'patroniUrls'`,
    );
  }
  return data;
}

const PGBOUNCER_CONNECTION_FILE_KEYS = new Set<keyof ValidatedConfigFile>([
  "pgbouncerHost",
  "pgbouncerPort",
  "pgbouncerUser",
  "pgbouncerPassword",
  "pgbouncerDatabase",
  "pgbouncerSsl",
]);

// [INVARIANT]: Explicit empty password env vars (`v !== undefined`) must shadow config-file
// passwords to match nullish-coalescing (`??`) builders in config/ecosystem loaders.
const PASSWORD_FILE_KEYS: ReadonlySet<keyof ValidatedConfigFile> = new Set([
  "password",
  "pgbouncerPassword",
  "patroniPassword",
]);

function hasActiveEnvOverride(
  key: keyof ValidatedConfigFile,
  env: NodeJS.ProcessEnv,
  preserveEmptyPasswords = true,
): boolean {
  // POSTGRES_URL and PGBOUNCER_URL override individual connection keys from the config file,
  // except TLS flags (`ssl` / `pgbouncerSsl`), which layer additively over connection URLs.
  if (
    DB_CONNECTION_FILE_KEYS.has(key) &&
    key !== "ssl" &&
    (env["POSTGRES_URL"] ?? "").trim() !== ""
  ) {
    return true;
  }
  if (
    PGBOUNCER_CONNECTION_FILE_KEYS.has(key) &&
    key !== "pgbouncerSsl" &&
    (env["PGBOUNCER_URL"] ?? "").trim() !== ""
  ) {
    return true;
  }
  const envVars = OPTION_ENV_OVERRIDES[key];
  if (!envVars) return false;
  const preserveEmpty = preserveEmptyPasswords && PASSWORD_FILE_KEYS.has(key);
  return envVars.some((name) => {
    const v = env[name];
    return preserveEmpty
      ? v !== undefined
      : v !== undefined && v.trim() !== "";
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

function hasNonTlsOverride(
  keys: ReadonlySet<keyof ValidatedConfigFile>,
  tlsKey: keyof ValidatedConfigFile,
  isExplicitCliOption: (optionName: string) => boolean,
  env: NodeJS.ProcessEnv,
): boolean {
  for (const k of keys) {
    if (k !== tlsKey && (isExplicitCliOption(k) || hasActiveEnvOverride(k, env, false))) {
      return true;
    }
  }
  return false;
}

function hasUrlShadowedByFieldOverride(
  key: keyof ValidatedConfigFile,
  isExplicitCliOption: (optionName: string) => boolean,
  env: NodeJS.ProcessEnv,
): boolean {
  // URL-shadowing checks pass preserveEmptyPasswords=false so empty PGPASSWORD=""/PGBOUNCER_PASSWORD="" do not wipe a config-file URL.
  if (key === "postgres") {
    return hasNonTlsOverride(DB_CONNECTION_FILE_KEYS, "ssl", isExplicitCliOption, env);
  }
  if (key === "pgbouncer") {
    return hasNonTlsOverride(PGBOUNCER_CONNECTION_FILE_KEYS, "pgbouncerSsl", isExplicitCliOption, env);
  }
  if (
    PGBOUNCER_CONNECTION_FILE_KEYS.has(key) &&
    key !== "pgbouncerSsl" &&
    (isExplicitCliOption("pgbouncer") || hasActiveEnvOverride("pgbouncer", env))
  ) {
    return true;
  }
  if (
    DB_CONNECTION_FILE_KEYS.has(key) &&
    key !== "ssl" &&
    (isExplicitCliOption("postgres") || hasActiveEnvOverride("postgres", env))
  ) {
    return true;
  }
  if (key === "patroniUrls") {
    return isExplicitCliOption("patroniUrl");
  }
  if (key === "patroniUrl") {
    return isExplicitCliOption("patroniUrls");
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

  const configSource: "--config" | "MCP_CONFIG_FILE" = isExplicitCliOption(
    "config",
  )
    ? "--config"
    : "MCP_CONFIG_FILE";
  const fileConfig = loadConfigFile(configPath, configSource);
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
