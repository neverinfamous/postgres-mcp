/**
 * postgres-mcp — YAML/JSON Configuration File Loader
 *
 * Implements `--config <path>` (`MCP_CONFIG_FILE`) loading/merging with strict precedence:
 *   explicit CLI flags > environment variables > config file > defaults
 * and re-exports `buildRedactedConfigDump` from `./config-dump.js`.
 */

import { extname } from "node:path";
import { parse as parseYaml } from "yaml";
import { ConfigurationError } from "../types/index.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import {
  MAX_CLI_FILE_BYTES,
  readBoundedRegularFile,
} from "./bounded-file-reader.js";
import { getInvalidRawCliPathReason } from "./option-parsers.js";
import {
  CONFIG_FILE_KEYS,
  ConfigFileSchema,
  OPTION_ENV_OVERRIDES,
  type MergeableCliOptions,
  type ValidatedConfigFile,
} from "./config-file-schema.js";

export { buildRedactedConfigDump } from "./config-dump.js";
export {
  ConfigFileSchema,
  type MergeableCliOptions,
  type ValidatedConfigFile,
} from "./config-file-schema.js";

/** Config-file keys that describe an individual connection part (replaced by `POSTGRES_URL`, except `ssl` which layers additively). */
const DB_CONNECTION_FILE_KEYS: ReadonlySet<keyof ValidatedConfigFile> =
  new Set(["host", "pgPort", "user", "password", "database", "ssl"]);
const SUPPORTED_CONFIG_EXTENSIONS = new Set([".json", ".yaml", ".yml"]);

/**
 * [BOUNDARY]: Reads a `.yaml`/`.yml`/`.json` config file via the shared
 * TOCTOU-safe bounded file reader (1 MiB size cap) and YAML `maxAliasCount: 50`
 * billion-laughs guard.
 */
export function loadConfigFile(configPath: string, sourceLabel = "--config"): ValidatedConfigFile {
  const rawPathError = getInvalidRawCliPathReason(configPath);
  if (rawPathError !== undefined) {
    throw new ConfigurationError(`Invalid ${sourceLabel} file path: ${rawPathError}`);
  }
  const trimmed = configPath.trim();
  const ext = extname(trimmed).toLowerCase();
  const safePath = sanitizeLogText(trimmed);
  if (!SUPPORTED_CONFIG_EXTENSIONS.has(ext)) {
    throw new ConfigurationError(
      `Unsupported config file extension '${sanitizeLogText(ext)}'. Use .yaml, .yml, or .json.`,
    );
  }
  const content = readBoundedRegularFile(
    configPath,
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

interface ActiveEnvUrls {
  postgresUrlActive: boolean;
  pgbouncerUrlActive: boolean;
}

function hasExplicitCliConnectionField(
  keys: ReadonlySet<keyof ValidatedConfigFile>,
  tlsKey: keyof ValidatedConfigFile,
  isExplicitCliOption: (optionName: string) => boolean,
): boolean {
  for (const k of keys) {
    if (k !== tlsKey && isExplicitCliOption(k)) {
      return true;
    }
  }
  return false;
}

function hasActiveEnvOverride(
  key: keyof ValidatedConfigFile,
  env: NodeJS.ProcessEnv,
  preserveEmptyPasswords = true,
  isHttpTransport = true,
  activeEnvUrls: ActiveEnvUrls = {
    postgresUrlActive: (env["POSTGRES_URL"] ?? "").trim() !== "",
    pgbouncerUrlActive: (env["PGBOUNCER_URL"] ?? "").trim() !== "",
  },
): boolean {
  // [INVARIANT]: buildStdioMetricsOptions and buildRedactedServerDump ignore MCP_HOST/HOST in stdio mode.
  if (key === "serverHost" && !isHttpTransport) {
    return false;
  }
  // POSTGRES_URL and PGBOUNCER_URL override individual connection keys from the config file
  // only while active (i.e. not deactivated by an explicit CLI field flag),
  // except TLS flags (`ssl` / `pgbouncerSsl`), which layer additively over connection URLs.
  if (
    DB_CONNECTION_FILE_KEYS.has(key) &&
    key !== "ssl" &&
    activeEnvUrls.postgresUrlActive
  ) {
    return true;
  }
  if (
    PGBOUNCER_CONNECTION_FILE_KEYS.has(key) &&
    key !== "pgbouncerSsl" &&
    activeEnvUrls.pgbouncerUrlActive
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
  // [INVARIANT]: Suppress env URL flags here so POSTGRES_URL/PGBOUNCER_URL do not masquerade as individual
  // field overrides during config-file URL shadowing checks; URL-to-URL precedence uses OPTION_ENV_OVERRIDES.
  const noEnvUrls: ActiveEnvUrls = {
    postgresUrlActive: false,
    pgbouncerUrlActive: false,
  };
  for (const k of keys) {
    if (
      k !== tlsKey &&
      (isExplicitCliOption(k) ||
        hasActiveEnvOverride(k, env, false, true, noEnvUrls))
    ) {
      return true;
    }
  }
  return false;
}

function hasUrlShadowedByFieldOverride(
  key: keyof ValidatedConfigFile,
  isExplicitCliOption: (optionName: string) => boolean,
  env: NodeJS.ProcessEnv,
  activeEnvUrls: ActiveEnvUrls,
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
    (isExplicitCliOption("pgbouncer") || activeEnvUrls.pgbouncerUrlActive)
  ) {
    return true;
  }
  if (
    DB_CONNECTION_FILE_KEYS.has(key) &&
    key !== "ssl" &&
    (isExplicitCliOption("postgres") || activeEnvUrls.postgresUrlActive)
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

/** Validate raw `--config` / `MCP_CONFIG_FILE` paths before trimming and select the active source. */
function resolveValidatedConfigPath(
  cliConfig: string | undefined,
  envConfig: string | undefined,
  isExplicitCliConfig: boolean,
): { configPath: string; configSource: "--config" | "MCP_CONFIG_FILE" } | undefined {
  if (isExplicitCliConfig && cliConfig !== undefined) {
    const invalidReason = getInvalidRawCliPathReason(cliConfig);
    if (invalidReason !== undefined) {
      throw new ConfigurationError(
        `Invalid --config file path: ${invalidReason}`,
      );
    }
  }
  if (isExplicitCliConfig && (cliConfig === undefined || cliConfig.trim() === "")) {
    throw new ConfigurationError(
      "Invalid --config file path: empty or whitespace",
    );
  }
  if (cliConfig === undefined && envConfig !== undefined) {
    const invalidReason = getInvalidRawCliPathReason(envConfig);
    if (invalidReason !== undefined) {
      throw new ConfigurationError(
        `Invalid MCP_CONFIG_FILE file path: ${invalidReason}`,
      );
    }
  }
  const configPath = cliConfig ?? envConfig;
  if (!configPath || configPath.trim() === "") {
    return undefined;
  }
  return {
    configPath,
    configSource: isExplicitCliConfig ? "--config" : "MCP_CONFIG_FILE",
  };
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
  const resolved = resolveValidatedConfigPath(
    cliOptions.config,
    env["MCP_CONFIG_FILE"],
    isExplicitCliOption("config"),
  );
  if (resolved === undefined) {
    return cliOptions;
  }
  const { configPath, configSource } = resolved;
  const fileConfig = loadConfigFile(configPath, configSource);
  const rawEnvTransport = (env["MCP_TRANSPORT"] ?? "").trim();
  const effectiveTransport = (
    (isExplicitCliOption("transport") ? cliOptions.transport : undefined) ??
    (rawEnvTransport !== "" ? rawEnvTransport : undefined) ??
    fileConfig.transport ??
    "stdio"
  )
    .trim()
    .toLowerCase();
  const isHttpTransport = effectiveTransport === "http";
  const activeEnvUrls: ActiveEnvUrls = {
    postgresUrlActive:
      (env["POSTGRES_URL"] ?? "").trim() !== "" &&
      !hasExplicitCliConnectionField(
        DB_CONNECTION_FILE_KEYS,
        "ssl",
        isExplicitCliOption,
      ),
    pgbouncerUrlActive:
      (env["PGBOUNCER_URL"] ?? "").trim() !== "" &&
      !hasExplicitCliConnectionField(
        PGBOUNCER_CONNECTION_FILE_KEYS,
        "pgbouncerSsl",
        isExplicitCliOption,
      ),
  };
  const merged: T = { ...cliOptions };

  for (const key of CONFIG_FILE_KEYS) {
    const rawVal = fileConfig[key];
    if (rawVal === undefined) continue;
    if (isExplicitCliOption(key)) continue;
    if (
      hasActiveEnvOverride(key, env, true, isHttpTransport, activeEnvUrls)
    ) {
      continue;
    }
    if (
      hasUrlShadowedByFieldOverride(
        key,
        isExplicitCliOption,
        env,
        activeEnvUrls,
      )
    ) {
      continue;
    }
    Reflect.set(merged, key, normalizeFileValueForCli(key, rawVal));
  }

  return merged;
}
