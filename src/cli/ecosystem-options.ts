/**
 * postgres-mcp - CLI Ecosystem Configuration Builder & Option Wiring
 *
 * Opt-in configuration builders for PgBouncer, Patroni, and pgBackRest.
 * [INVARIANT]: Never connects at startup and never assumes hardcoded default
 * credentials; returns `undefined` per integration when unconfigured.
 */

import type {
  EcosystemConfig,
  PatroniConfig,
  PgBackRestConfig,
  PgBouncerConfig,
} from "../types/index.js";
import { ValidationError } from "../types/index.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import {
  MAX_CLI_FILE_BYTES,
  readBoundedRegularFile,
} from "./bounded-file-reader.js";
import {
  nonEmptyEnv,
  parseStrictCliInt,
  parseStrictEnvBoolean,
  rejectBlankCliOption,
  type IntBounds,
} from "./config.js";

const CONTAINER_OR_STANZA_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;

export interface CliEcosystemOptions {
  // PgBouncer
  pgbouncer?: string;
  pgbouncerHost?: string;
  pgbouncerPort?: number;
  pgbouncerUser?: string;
  pgbouncerPassword?: string;
  pgbouncerDatabase?: string;
  pgbouncerSsl?: boolean;
  pgbouncerTimeout?: number;
  // Patroni
  patroniUrl?: string;
  patroniUrls?: string;
  patroniAuthToken?: string;
  patroniUsername?: string;
  patroniPassword?: string;
  patroniTlsCa?: string;
  patroniTlsCert?: string;
  patroniTlsKey?: string;
  patroniAllowHttp?: boolean;
  patroniAllowPrivateIps?: boolean;
  patroniTimeout?: number;
  // pgBackRest
  pgbackrestPath?: string;
  pgbackrestConfig?: string;
  pgbackrestStanza?: string;
  pgbackrestRepoPath?: string;
  pgbackrestDockerContainer?: string;
  pgbackrestTimeout?: number;
  allowPgbackrestRestore?: boolean;
}

function resolveIntOption(
  explicit: number | undefined,
  rawEnv: string | undefined,
  cliLabel: string,
  envLabel: string,
  bounds: IntBounds,
  fallback: number,
): number {
  if (explicit !== undefined) {
    const min = bounds.min ?? 0;
    if (
      !Number.isSafeInteger(explicit) ||
      explicit < min ||
      (bounds.max !== undefined && explicit > bounds.max)
    ) {
      throw new ValidationError(`Out-of-range ${cliLabel}: ${String(explicit)}`);
    }
    return explicit;
  }
  const envVal = nonEmptyEnv(rawEnv);
  if (envVal !== undefined) {
    return parseStrictCliInt(envVal, envLabel, bounds);
  }
  return fallback;
}

function parsePgBouncerUrl(
  connectionUrl: string,
  options: CliEcosystemOptions,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  fromEnv: boolean,
): PgBouncerConfig {
  const source = fromEnv ? "PGBOUNCER_URL" : "--pgbouncer";
  let parsed: URL;
  try {
    parsed = new URL(connectionUrl);
  } catch {
    throw new ValidationError(
      `Invalid ${source} URL (expected postgres://user:pass@host:port/db)`,
    );
  }
  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new ValidationError(
      `Invalid ${source} URL protocol '${sanitizeLogText(parsed.protocol)}' (expected postgres: or postgresql:)`,
    );
  }
  const port =
    parsed.port !== ""
      ? parseStrictCliInt(parsed.port, `${source} port`, { min: 1, max: 65535 })
      : 6432;
  const sslMode = parsed.searchParams.get("sslmode");
  const sslFromUrl =
    parsed.searchParams.get("ssl") === "true" ||
    sslMode === "require" ||
    sslMode === "verify-ca" ||
    sslMode === "verify-full";
  const envSsl =
    options.pgbouncerSsl === undefined
      ? parseStrictEnvBoolean(env["PGBOUNCER_SSL"], "PGBOUNCER_SSL")
      : undefined;
  const ssl =
    sslFromUrl || options.pgbouncerSsl === true || envSsl === true;
  let user: string;
  let password: string;
  let database: string;
  try {
    user = decodeURIComponent(parsed.username) || "pgbouncer";
    password = decodeURIComponent(parsed.password);
    database = decodeURIComponent(parsed.pathname.slice(1)) || "pgbouncer";
  } catch {
    throw new ValidationError(`Invalid percent-encoding in ${source} URL`);
  }
  return {
    host: parsed.hostname || "localhost",
    port,
    user,
    ...(password !== "" ? { password } : {}),
    database,
    ...(ssl ? { ssl: true } : {}),
    timeoutMs,
  };
}

/**
 * [BOUNDARY]: Eagerly rejects blank CLI flags and forbids combining `--pgbouncer` with field flags.
 * [INVARIANT]: Layers `PGBOUNCER_SSL` additively over URLs when `pgbouncerSsl` is unset; returns `undefined` if unconfigured.
 */
export function buildPgBouncerConfig(
  options: CliEcosystemOptions,
  env: NodeJS.ProcessEnv = process.env,
): PgBouncerConfig | undefined {
  const explicitUrl = rejectBlankCliOption(options.pgbouncer, "--pgbouncer");
  const explicitHost = rejectBlankCliOption(
    options.pgbouncerHost,
    "--pgbouncer-host",
  );
  const explicitUser = rejectBlankCliOption(
    options.pgbouncerUser,
    "--pgbouncer-user",
  );
  const explicitDatabase = rejectBlankCliOption(
    options.pgbouncerDatabase,
    "--pgbouncer-database",
  );
  const hasExplicitField =
    explicitHost !== undefined ||
    options.pgbouncerPort !== undefined ||
    explicitUser !== undefined ||
    options.pgbouncerPassword !== undefined ||
    explicitDatabase !== undefined;
  const connectionUrl =
    explicitUrl ?? (hasExplicitField ? undefined : nonEmptyEnv(env["PGBOUNCER_URL"]));
  const timeoutMs = resolveIntOption(
    options.pgbouncerTimeout,
    env["PGBOUNCER_TIMEOUT_MS"],
    "--pgbouncer-timeout",
    "PGBOUNCER_TIMEOUT_MS",
    { min: 1000, max: 60000 },
    5000,
  );
  if (connectionUrl !== undefined) {
    if (explicitUrl !== undefined && hasExplicitField) {
      throw new ValidationError(
        "Cannot combine --pgbouncer URL with individual --pgbouncer-{host,port,user,password,database} options",
      );
    }
    return parsePgBouncerUrl(
      connectionUrl,
      options,
      env,
      timeoutMs,
      explicitUrl === undefined,
    );
  }
  const host = explicitHost ?? nonEmptyEnv(env["PGBOUNCER_HOST"]);
  if (host === undefined) return undefined;
  const port = resolveIntOption(
    options.pgbouncerPort, env["PGBOUNCER_PORT"], "--pgbouncer-port", "PGBOUNCER_PORT", { min: 1, max: 65535 }, 6432,
  );
  const user = explicitUser ?? nonEmptyEnv(env["PGBOUNCER_USER"]) ?? "pgbouncer";
  const password = options.pgbouncerPassword ?? env["PGBOUNCER_PASSWORD"];
  const database =
    explicitDatabase ?? nonEmptyEnv(env["PGBOUNCER_DATABASE"]) ?? "pgbouncer";
  const ssl = options.pgbouncerSsl ?? (parseStrictEnvBoolean(env["PGBOUNCER_SSL"], "PGBOUNCER_SSL") ?? false);
  return {
    host, port, user,
    ...(password !== undefined && password !== "" ? { password } : {}),
    database,
    ...(ssl ? { ssl: true } : {}),
    timeoutMs,
  };
}

// [INVARIANT]: Rejects embedded credentials and normalizes each Patroni URL to
// `url.origin` so paths/queries cannot escape operator-configured base endpoints.
function parsePatroniUrls(raw: string): string[] {
  const parts = raw
    .split(",")
    .map((u) => u.trim())
    .filter((u) => u.length > 0);
  const validated: string[] = [];
  for (const item of parts) {
    let url: URL;
    try {
      url = new URL(item);
    } catch {
      throw new ValidationError(
        "Invalid Patroni URL (expected https://host:port or http://host:port)",
      );
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") {
      throw new ValidationError(
        `Invalid Patroni URL protocol '${sanitizeLogText(url.protocol)}' (expected https: or http:)`,
      );
    }
    if (url.username !== "" || url.password !== "") {
      throw new ValidationError(
        "Patroni URL must not contain embedded credentials; use --patroni-auth-token or --patroni-username/--patroni-password",
      );
    }
    validated.push(url.origin);
  }
  return validated;
}

/**
 * [BOUNDARY]: Rejects explicit blank `--patroni-tls-*` flags fail-closed.
 * [SIDE-EFFECT]: When `loadTlsFiles` is true, loads operator-configured TLS
 * CA/cert/key files (including private key material) via `readBoundedRegularFile`.
 */
function loadPatroniTlsMaterial(
  options: CliEcosystemOptions,
  env: NodeJS.ProcessEnv,
  loadTlsFiles: boolean,
): { tlsCa?: string; tlsCert?: string; tlsKey?: string } {
  const explicitTlsCa = rejectBlankCliOption(
    options.patroniTlsCa,
    "--patroni-tls-ca",
  );
  const explicitTlsCert = rejectBlankCliOption(
    options.patroniTlsCert,
    "--patroni-tls-cert",
  );
  const explicitTlsKey = rejectBlankCliOption(
    options.patroniTlsKey,
    "--patroni-tls-key",
  );
  const caFile = explicitTlsCa ?? nonEmptyEnv(env["PATRONI_TLS_CA_FILE"]);
  const certFile = explicitTlsCert ?? nonEmptyEnv(env["PATRONI_TLS_CERT_FILE"]);
  const keyFile = explicitTlsKey ?? nonEmptyEnv(env["PATRONI_TLS_KEY_FILE"]);
  const tlsCa =
    loadTlsFiles && caFile
      ? readBoundedRegularFile(
          caFile,
          MAX_CLI_FILE_BYTES,
          explicitTlsCa !== undefined ? "--patroni-tls-ca" : "PATRONI_TLS_CA_FILE",
        )
      : undefined;
  const tlsCert =
    loadTlsFiles && certFile
      ? readBoundedRegularFile(
          certFile,
          MAX_CLI_FILE_BYTES,
          explicitTlsCert !== undefined
            ? "--patroni-tls-cert"
            : "PATRONI_TLS_CERT_FILE",
        )
      : undefined;
  const tlsKey =
    loadTlsFiles && keyFile
      ? readBoundedRegularFile(
          keyFile,
          MAX_CLI_FILE_BYTES,
          explicitTlsKey !== undefined
            ? "--patroni-tls-key"
            : "PATRONI_TLS_KEY_FILE",
        )
      : undefined;
  return {
    ...(tlsCa !== undefined ? { tlsCa } : {}),
    ...(tlsCert !== undefined ? { tlsCert } : {}),
    ...(tlsKey !== undefined ? { tlsKey } : {}),
  };
}

function resolvePatroniUrls(
  options: CliEcosystemOptions,
  env: NodeJS.ProcessEnv,
): string[] | undefined {
  const explicitUrls = rejectBlankCliOption(options.patroniUrls, "--patroni-urls");
  const explicitUrl = rejectBlankCliOption(options.patroniUrl, "--patroni-url");
  if (explicitUrls !== undefined && explicitUrl !== undefined) {
    throw new ValidationError(
      "Cannot specify both --patroni-urls and --patroni-url",
    );
  }
  const envUrls = nonEmptyEnv(env["PATRONI_URLS"]);
  const rawUrls =
    explicitUrls ??
    explicitUrl ??
    envUrls ??
    nonEmptyEnv(env["PATRONI_URL"]);
  if (rawUrls === undefined) return undefined;

  const urlSource =
    explicitUrls !== undefined
      ? "--patroni-urls"
      : explicitUrl !== undefined
        ? "--patroni-url"
        : envUrls !== undefined
          ? "PATRONI_URLS"
          : "PATRONI_URL";
  const urls = parsePatroniUrls(rawUrls);
  if (urls.length === 0) {
    throw new ValidationError(
      `Invalid ${urlSource}: expected at least one non-empty URL`,
    );
  }
  return urls;
}

/**
 * [BOUNDARY]: Fail-closed Patroni REST API configuration builder enforcing
 * URL/auth validation, eager blank-flag rejection, and `false` defaults for
 * `allowHttp` and `allowPrivateIps`.
 * [SIDE-EFFECT]: Conditionally reads mTLS PEM files from disk when configured
 * and `loadTlsFiles` is true.
 */
export function buildPatroniConfig(
  options: CliEcosystemOptions,
  env: NodeJS.ProcessEnv = process.env,
  loadTlsFiles = true,
): PatroniConfig | undefined {
  const explicitAuthToken = rejectBlankCliOption(
    options.patroniAuthToken,
    "--patroni-auth-token",
  );
  const explicitUsername = rejectBlankCliOption(
    options.patroniUsername,
    "--patroni-username",
  );
  // Validate blank CLI TLS options eagerly even if Patroni is unconfigured,
  // but defer disk reads until urls is confirmed defined.
  rejectBlankCliOption(options.patroniTlsCa, "--patroni-tls-ca");
  rejectBlankCliOption(options.patroniTlsCert, "--patroni-tls-cert");
  rejectBlankCliOption(options.patroniTlsKey, "--patroni-tls-key");

  const urls = resolvePatroniUrls(options, env);
  if (urls === undefined) return undefined;

  const tlsMaterial = loadPatroniTlsMaterial(options, env, loadTlsFiles);

  const authToken = explicitAuthToken ?? nonEmptyEnv(env["PATRONI_AUTH_TOKEN"]);
  const username = explicitUsername ?? nonEmptyEnv(env["PATRONI_USERNAME"]);
  const password = options.patroniPassword ?? env["PATRONI_PASSWORD"];
  const allowHttp =
    options.patroniAllowHttp ??
    (parseStrictEnvBoolean(env["PATRONI_ALLOW_HTTP"], "PATRONI_ALLOW_HTTP") ?? false);
  const allowPrivateIps =
    options.patroniAllowPrivateIps ??
    (parseStrictEnvBoolean(
      env["PATRONI_ALLOW_PRIVATE_IPS"],
      "PATRONI_ALLOW_PRIVATE_IPS",
    ) ?? false);
  const timeoutMs = resolveIntOption(
    options.patroniTimeout,
    env["PATRONI_TIMEOUT_MS"],
    "--patroni-timeout",
    "PATRONI_TIMEOUT_MS",
    { min: 1000, max: 60000 },
    10000,
  );

  return {
    urls,
    ...(authToken !== undefined ? { authToken } : {}),
    ...(username !== undefined ? { username } : {}),
    ...(password !== undefined && password !== "" ? { password } : {}),
    ...tlsMaterial,
    allowHttp,
    allowPrivateIps,
    timeoutMs,
  };
}

/**
 * [BOUNDARY]: Fail-closed pgBackRest configuration builder enforcing the
 * `CONTAINER_OR_STANZA_RE` allowlist on `stanza` and `dockerContainer`.
 * [INVARIANT]: `allowRestore` defaults to `false` unless explicitly enabled.
 */
export function buildPgBackRestConfig(
  options: CliEcosystemOptions,
  env: NodeJS.ProcessEnv = process.env,
): PgBackRestConfig | undefined {
  const binPath =
    rejectBlankCliOption(options.pgbackrestPath, "--pgbackrest-path") ??
    nonEmptyEnv(env["PGBACKREST_PATH"]);
  const configPath =
    rejectBlankCliOption(options.pgbackrestConfig, "--pgbackrest-config") ??
    nonEmptyEnv(env["PGBACKREST_CONFIG"]);
  const stanza =
    rejectBlankCliOption(options.pgbackrestStanza, "--pgbackrest-stanza") ??
    nonEmptyEnv(env["PGBACKREST_STANZA"]);
  const repoPath =
    rejectBlankCliOption(options.pgbackrestRepoPath, "--pgbackrest-repo-path") ??
    nonEmptyEnv(env["PGBACKREST_REPO_PATH"]);
  const dockerContainer =
    rejectBlankCliOption(
      options.pgbackrestDockerContainer,
      "--pgbackrest-docker-container",
    ) ?? nonEmptyEnv(env["PGBACKREST_DOCKER_CONTAINER"]);

  if (
    binPath === undefined &&
    configPath === undefined &&
    stanza === undefined &&
    repoPath === undefined &&
    dockerContainer === undefined
  ) {
    return undefined;
  }

  if (stanza !== undefined && !CONTAINER_OR_STANZA_RE.test(stanza)) {
    throw new ValidationError(
      `Invalid pgBackRest stanza name: '${sanitizeLogText(stanza)}'`,
    );
  }
  if (dockerContainer !== undefined && !CONTAINER_OR_STANZA_RE.test(dockerContainer)) {
    throw new ValidationError(
      `Invalid pgBackRest Docker container name: '${sanitizeLogText(dockerContainer)}'`,
    );
  }

  const timeoutMs = resolveIntOption(
    options.pgbackrestTimeout,
    env["PGBACKREST_TIMEOUT_MS"],
    "--pgbackrest-timeout",
    "PGBACKREST_TIMEOUT_MS",
    { min: 1000, max: 600000 },
    60000,
  );
  const allowRestore =
    options.allowPgbackrestRestore ??
    (parseStrictEnvBoolean(
      env["ALLOW_PGBACKREST_RESTORE"],
      "ALLOW_PGBACKREST_RESTORE",
    ) ?? false);

  return {
    binPath: binPath ?? "pgbackrest",
    ...(configPath !== undefined ? { configPath } : {}),
    ...(stanza !== undefined ? { stanza } : {}),
    ...(repoPath !== undefined ? { repoPath } : {}),
    ...(dockerContainer !== undefined ? { dockerContainer } : {}),
    timeoutMs,
    allowRestore,
  };
}

export function buildEcosystemConfig(
  options: CliEcosystemOptions,
  env: NodeJS.ProcessEnv = process.env,
  loadTlsFiles = true,
): EcosystemConfig {
  const pgbouncer = buildPgBouncerConfig(options, env);
  const patroni = buildPatroniConfig(options, env, loadTlsFiles);
  const pgbackrest = buildPgBackRestConfig(options, env);
  return {
    ...(pgbouncer !== undefined ? { pgbouncer } : {}),
    ...(patroni !== undefined ? { patroni } : {}),
    ...(pgbackrest !== undefined ? { pgbackrest } : {}),
  };
}
