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
export const DOCKER_USER_RE =
  /^[a-zA-Z0-9_][a-zA-Z0-9._-]{0,31}(?::[a-zA-Z0-9_][a-zA-Z0-9._-]{0,31})?$/;

export interface PgBackRestCliOptions {
  pgbackrestPath?: string;
  pgbackrestConfig?: string;
  pgbackrestStanza?: string;
  pgbackrestRepoPath?: string;
  pgbackrestDockerContainer?: string;
  pgbackrestDockerUser?: string;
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

function assertValidDockerUser(
  value: string | undefined,
  source: string,
): void {
  if (
    value !== undefined &&
    (value.length > 64 || value.startsWith("-") || !DOCKER_USER_RE.test(value))
  ) {
    throw new ValidationError(
      `Invalid ${source} Docker user: '${sanitizeLogText(value)}'`,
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
  explicitDockerUser: string | undefined;
  dockerUser: string | undefined;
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
  const explicitDockerUser =
    options.pgbackrestDockerUser !== undefined &&
    options.pgbackrestDockerUser.trim() !== options.pgbackrestDockerUser
      ? (() => {
          throw new ValidationError(
            `Invalid --pgbackrest-docker-user Docker user: '${sanitizeLogText(options.pgbackrestDockerUser)}'`,
          );
        })()
      : rejectBlankCliOption(
          options.pgbackrestDockerUser,
          "--pgbackrest-docker-user",
        );
  const rawEnvDockerUser = env["PGBACKREST_DOCKER_USER"];
  if (
    rawEnvDockerUser !== undefined &&
    rawEnvDockerUser.trim() !== "" &&
    rawEnvDockerUser.trim() !== rawEnvDockerUser
  ) {
    throw new ValidationError(
      `Invalid PGBACKREST_DOCKER_USER Docker user: '${sanitizeLogText(rawEnvDockerUser)}'`,
    );
  }
  const dockerUser =
    explicitDockerUser ?? nonEmptyEnv(rawEnvDockerUser);
  return {
    binPath,
    configPath,
    explicitStanza,
    stanza,
    repoPath,
    explicitDockerContainer,
    dockerContainer,
    explicitDockerUser,
    dockerUser,
  };
}

function assertValidPgBackRestOptions(
  stanza: string | undefined,
  explicitStanza: string | undefined,
  dockerContainer: string | undefined,
  explicitDockerContainer: string | undefined,
  dockerUser: string | undefined,
  explicitDockerUser: string | undefined,
): void {
  if (dockerUser !== undefined && dockerContainer === undefined) {
    throw new ValidationError(
      `${explicitDockerUser !== undefined ? "--pgbackrest-docker-user" : "PGBACKREST_DOCKER_USER"} requires --pgbackrest-docker-container`,
    );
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
  assertValidDockerUser(
    dockerUser,
    explicitDockerUser !== undefined
      ? "--pgbackrest-docker-user"
      : "PGBACKREST_DOCKER_USER",
  );
}

/**
 * [BOUNDARY]: Fail-closed pgBackRest configuration builder enforcing the
 * `CONTAINER_OR_STANZA_RE` allowlist on `stanza` and `dockerContainer`, and
 * `DOCKER_USER_RE` (max 64 chars, no leading `-`, requires `dockerContainer`)
 * on `dockerUser`.
 * [INVARIANT]: `allowRestore` defaults to `false` unless explicitly enabled.
 */
export function buildPgBackRestConfig(
  options: PgBackRestCliOptions,
  env: NodeJS.ProcessEnv = process.env,
): PgBackRestConfig | undefined {
  const resolved = resolvePgBackRestStrings(options, env);
  const { binPath, configPath, stanza, repoPath, dockerContainer, dockerUser } =
    resolved;

  if (
    binPath === undefined &&
    configPath === undefined &&
    stanza === undefined &&
    repoPath === undefined &&
    dockerContainer === undefined &&
    dockerUser === undefined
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

  assertValidPgBackRestOptions(
    stanza,
    resolved.explicitStanza,
    dockerContainer,
    resolved.explicitDockerContainer,
    dockerUser,
    resolved.explicitDockerUser,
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
    ...(dockerUser !== undefined ? { dockerUser } : {}),
    timeoutMs,
    allowRestore,
  };
}
