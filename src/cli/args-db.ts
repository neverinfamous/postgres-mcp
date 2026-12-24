/**
 * postgres-mcp - CLI Test-Only Database Argument Resolver
 *
 * Mirrors `buildDatabaseConfig` and `POSTGRES_URL` precedence from
 * `src/cli/config.ts` for the standalone test-only parser in `src/cli/args.ts`.
 */

import type { DatabaseConfig } from "../types/index.js";
import { ValidationError } from "../types/errors.js";
import {
  nonEmptyEnv,
  parseStrictCliInt,
  resolveEnvPostgresUrl,
} from "./config.js";
import { parseConnectionString, type ArgAccumulator } from "./args-tables.js";

function buildIndividualDatabaseFromAcc(
  acc: ArgAccumulator,
  env: NodeJS.ProcessEnv,
): DatabaseConfig | undefined {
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

/**
 * [BOUNDARY]: Resolves `DatabaseConfig` from accumulated test-parser flags
 * and env vars, enforcing mutual exclusion between `--postgres` and individual
 * connection flags.
 */
export function buildDatabaseFromAcc(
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
  return buildIndividualDatabaseFromAcc(acc, env);
}
