/**
 * postgres-mcp - CLI pgBackRest Configuration Builder
 *
 * Opt-in configuration builder for pgBackRest subprocess integration.
 * [INVARIANT]: Never connects or spawns subprocesses at startup; returns
 * `undefined` when unconfigured and defaults `allowRestore` to `false`.
 */

import type { PgBackRestConfig } from "../types/index.js";
import { ValidationError } from "../types/index.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import {
  nonEmptyEnv,
  parseStrictCliInt,
  parseStrictEnvBoolean,
  rejectBlankCliOption,
  type IntBounds,
} from "./config.js";
import { validateRawCliPath } from "./option-parsers.js";

const CONTAINER_OR_STANZA_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,62}$/;

export interface PgBackRestCliOptions {
  pgbackrestPath?: string;
  pgbackrestConfig?: string;
  pgbackrestStanza?: string;
  pgbackrestRepoPath?: string;
  pgbackrestDockerContainer?: string;
  pgbackrestTimeout?: number;
  allowPgbackrestRestore?: boolean;
}

/**
 * [BOUNDARY]: Resolves an integer option from explicit CLI value or env var,
 * validating safe-integer bounds and citing the winning source label on error.
 */
export function resolveEcosystemIntOption(
  explicit: number | undefined,
  rawEnv: string | undefined,
  cliLabel: string,
  envLabel: string,
  bounds: IntBounds,
  fallback: number,
): number {
  if (explicit !== undefined) {
    return parseStrictCliInt(String(explicit), cliLabel, bounds);
  }
  const envVal = nonEmptyEnv(rawEnv);
  if (envVal !== undefined) {
    return parseStrictCliInt(envVal, envLabel, bounds);
  }
  return fallback;
}

function assertValidPgBackRestIdentifier(
  value: string | undefined,
  label: string,
  source: string,
): void {
  if (value !== undefined && !CONTAINER_OR_STANZA_RE.test(value)) {
    throw new ValidationError(
      `Invalid ${source} ${label}: '${sanitizeLogText(value)}'`,
    );
  }
}

function resolvePgBackRestStrings(
  options: PgBackRestCliOptions,
  env: NodeJS.ProcessEnv,
): {
  binPath: string | undefined;
  configPath: string | undefined;
  explicitStanza: string | undefined;
  stanza: string | undefined;
  repoPath: string | undefined;
  explicitDockerContainer: string | undefined;
  dockerContainer: string | undefined;
} {
  validateRawCliPath(options.pgbackrestPath, "--pgbackrest-path");
  validateRawCliPath(options.pgbackrestConfig, "--pgbackrest-config");
  validateRawCliPath(options.pgbackrestRepoPath, "--pgbackrest-repo-path");
  validateRawCliPath(env["PGBACKREST_PATH"], "PGBACKREST_PATH");
  validateRawCliPath(env["PGBACKREST_CONFIG"], "PGBACKREST_CONFIG");
  validateRawCliPath(env["PGBACKREST_REPO_PATH"], "PGBACKREST_REPO_PATH");
  const binPath =
    rejectBlankCliOption(options.pgbackrestPath, "--pgbackrest-path") ??
    nonEmptyEnv(env["PGBACKREST_PATH"]);
  const configPath =
    rejectBlankCliOption(options.pgbackrestConfig, "--pgbackrest-config") ??
    nonEmptyEnv(env["PGBACKREST_CONFIG"]);
  const explicitStanza = rejectBlankCliOption(
    options.pgbackrestStanza,
    "--pgbackrest-stanza",
  );
  const stanza = explicitStanza ?? nonEmptyEnv(env["PGBACKREST_STANZA"]);
  const repoPath =
    rejectBlankCliOption(options.pgbackrestRepoPath, "--pgbackrest-repo-path") ??
    nonEmptyEnv(env["PGBACKREST_REPO_PATH"]);
  const explicitDockerContainer = rejectBlankCliOption(
    options.pgbackrestDockerContainer,
    "--pgbackrest-docker-container",
  );
  const dockerContainer =
    explicitDockerContainer ?? nonEmptyEnv(env["PGBACKREST_DOCKER_CONTAINER"]);
  return {
    binPath,
    configPath,
    explicitStanza,
    stanza,
    repoPath,
    explicitDockerContainer,
    dockerContainer,
  };
}

/**
 * [BOUNDARY]: Fail-closed pgBackRest configuration builder enforcing the
 * `CONTAINER_OR_STANZA_RE` allowlist on `stanza` and `dockerContainer`.
 * [INVARIANT]: `allowRestore` defaults to `false` unless explicitly enabled.
 */
export function buildPgBackRestConfig(
  options: PgBackRestCliOptions,
  env: NodeJS.ProcessEnv = process.env,
): PgBackRestConfig | undefined {
  const {
    binPath,
    configPath,
    explicitStanza,
    stanza,
    repoPath,
    explicitDockerContainer,
    dockerContainer,
  } = resolvePgBackRestStrings(options, env);

  if (
    binPath === undefined &&
    configPath === undefined &&
    stanza === undefined &&
    repoPath === undefined &&
    dockerContainer === undefined
  ) {
    resolveEcosystemIntOption(
      options.pgbackrestTimeout,
      env["PGBACKREST_TIMEOUT_MS"],
      "--pgbackrest-timeout",
      "PGBACKREST_TIMEOUT_MS",
      { min: 1000, max: 600000 },
      60000,
    );
    if (options.allowPgbackrestRestore === undefined) {
      parseStrictEnvBoolean(
        env["ALLOW_PGBACKREST_RESTORE"],
        "ALLOW_PGBACKREST_RESTORE",
      );
    }
    return undefined;
  }

  assertValidPgBackRestIdentifier(
    stanza,
    "stanza name",
    explicitStanza !== undefined ? "--pgbackrest-stanza" : "PGBACKREST_STANZA",
  );
  assertValidPgBackRestIdentifier(
    dockerContainer,
    "Docker container name",
    explicitDockerContainer !== undefined
      ? "--pgbackrest-docker-container"
      : "PGBACKREST_DOCKER_CONTAINER",
  );

  const timeoutMs = resolveEcosystemIntOption(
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
