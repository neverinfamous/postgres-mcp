/**
 * postgres-mcp - CLI Ecosystem Option Wiring & Redacted Config Dump
 */

import type { Command } from "commander";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { nonEmptyEnv, type IntBounds } from "./config.js";
import {
  buildEcosystemConfig,
  type CliEcosystemOptions,
} from "./ecosystem-options.js";

// [INVARIANT]: Passes loadTlsFiles = false so `--dump-config` never reads PEM files from disk.
export function buildRedactedEcosystemDump(
  options: CliEcosystemOptions,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const cfg = buildEcosystemConfig(options, env, false);
  const tlsCaPath =
    nonEmptyEnv(options.patroniTlsCa) ?? nonEmptyEnv(env["PATRONI_TLS_CA_FILE"]);
  const tlsCertPath =
    nonEmptyEnv(options.patroniTlsCert) ??
    nonEmptyEnv(env["PATRONI_TLS_CERT_FILE"]);
  const tlsKeyConfigured = Boolean(
    nonEmptyEnv(options.patroniTlsKey) ?? nonEmptyEnv(env["PATRONI_TLS_KEY_FILE"]),
  );

  return {
    pgbouncer: cfg.pgbouncer
      ? {
          configured: true,
          host: sanitizeLogText(cfg.pgbouncer.host),
          port: cfg.pgbouncer.port,
          user: sanitizeLogText(cfg.pgbouncer.user),
          password: cfg.pgbouncer.password ? "***REDACTED***" : "",
          database: sanitizeLogText(cfg.pgbouncer.database),
          ssl: Boolean(cfg.pgbouncer.ssl),
          timeoutMs: cfg.pgbouncer.timeoutMs,
        }
      : { configured: false },
    patroni: cfg.patroni
      ? {
          configured: true,
          urls: cfg.patroni.urls.map((u) => sanitizeLogText(u)),
          authToken: cfg.patroni.authToken ? "***REDACTED***" : null,
          username:
            cfg.patroni.username !== undefined
              ? sanitizeLogText(cfg.patroni.username)
              : null,
          password: cfg.patroni.password ? "***REDACTED***" : "",
          tlsCaPath: tlsCaPath !== undefined ? sanitizeLogText(tlsCaPath) : null,
          tlsCertPath:
            tlsCertPath !== undefined ? sanitizeLogText(tlsCertPath) : null,
          tlsKeyConfigured,
          allowHttp: cfg.patroni.allowHttp,
          allowPrivateIps: cfg.patroni.allowPrivateIps,
          timeoutMs: cfg.patroni.timeoutMs,
        }
      : { configured: false },
    pgbackrest: cfg.pgbackrest
      ? {
          configured: true,
          binPath: sanitizeLogText(cfg.pgbackrest.binPath),
          configPath:
            cfg.pgbackrest.configPath !== undefined
              ? sanitizeLogText(cfg.pgbackrest.configPath)
              : null,
          stanza:
            cfg.pgbackrest.stanza !== undefined
              ? sanitizeLogText(cfg.pgbackrest.stanza)
              : null,
          repoPath:
            cfg.pgbackrest.repoPath !== undefined
              ? sanitizeLogText(cfg.pgbackrest.repoPath)
              : null,
          dockerContainer:
            cfg.pgbackrest.dockerContainer !== undefined
              ? sanitizeLogText(cfg.pgbackrest.dockerContainer)
              : null,
          dockerUser:
            cfg.pgbackrest.dockerUser !== undefined
              ? sanitizeLogText(cfg.pgbackrest.dockerUser)
              : null,
          timeoutMs: cfg.pgbackrest.timeoutMs,
          allowRestore: cfg.pgbackrest.allowRestore,
        }
      : { configured: false },
  };
}

export function registerEcosystemCliOptions(
  program: Command,
  makeIntParser: (label: string, bounds: IntBounds) => (value: string) => number,
): Command {
  return program
    .option("--pgbouncer <url>", "PgBouncer admin console URL (env: PGBOUNCER_URL)")
    .option("--pgbouncer-host <host>", "PgBouncer admin host (env: PGBOUNCER_HOST)")
    .option(
      "--pgbouncer-port <port>",
      "PgBouncer admin port (default: 6432, env: PGBOUNCER_PORT)",
      makeIntParser("--pgbouncer-port", { min: 1, max: 65535 }),
    )
    .option("--pgbouncer-user <user>", "PgBouncer admin username (env: PGBOUNCER_USER)")
    .option("--pgbouncer-password <pass>", "PgBouncer admin password (env: PGBOUNCER_PASSWORD)")
    .option("--pgbouncer-database <db>", "PgBouncer admin virtual DB (default: pgbouncer, env: PGBOUNCER_DATABASE)")
    .option("--pgbouncer-ssl", "Enable TLS for PgBouncer admin pool (env: PGBOUNCER_SSL)")
    .option(
      "--pgbouncer-timeout <ms>",
      "PgBouncer query timeout in ms (default: 5000, env: PGBOUNCER_TIMEOUT_MS)",
      makeIntParser("--pgbouncer-timeout", { min: 1000, max: 60000 }),
    )
    .option("--patroni-url <url>", "Patroni REST API base URL (env: PATRONI_URL)")
    .option("--patroni-urls <csv>", "Comma-separated Patroni cluster REST API URLs (env: PATRONI_URLS)")
    .option("--patroni-auth-token <token>", "Bearer token for Patroni REST API (env: PATRONI_AUTH_TOKEN)")
    .option("--patroni-username <user>", "Basic auth username for Patroni REST API (env: PATRONI_USERNAME)")
    .option("--patroni-password <pass>", "Basic auth password for Patroni REST API (env: PATRONI_PASSWORD)")
    .option("--patroni-tls-ca <path>", "CA certificate PEM file for Patroni mTLS (env: PATRONI_TLS_CA_FILE)")
    .option("--patroni-tls-cert <path>", "Client certificate PEM file for Patroni mTLS (env: PATRONI_TLS_CERT_FILE)")
    .option("--patroni-tls-key <path>", "Client private key PEM file for Patroni mTLS (env: PATRONI_TLS_KEY_FILE)")
    .option("--patroni-allow-http", "Permit plaintext HTTP for non-loopback Patroni URLs (env: PATRONI_ALLOW_HTTP)")
    .option("--patroni-allow-private-ips", "Permit RFC1918/ULA private cluster IPs for Patroni REST API (env: PATRONI_ALLOW_PRIVATE_IPS)")
    .option(
      "--patroni-timeout <ms>",
      "Patroni REST API timeout in ms (default: 10000, env: PATRONI_TIMEOUT_MS)",
      makeIntParser("--patroni-timeout", { min: 1000, max: 60000 }),
    )
    .option("--pgbackrest-path <bin>", "Path to pgbackrest binary (default: pgbackrest, env: PGBACKREST_PATH)")
    .option("--pgbackrest-config <path>", "Path to pgbackrest.conf (env: PGBACKREST_CONFIG)")
    .option("--pgbackrest-stanza <name>", "Default pgBackRest stanza name (env: PGBACKREST_STANZA)")
    .option("--pgbackrest-repo-path <dir>", "pgBackRest repository path (env: PGBACKREST_REPO_PATH)")
    .option("--pgbackrest-docker-container <name>", "Execute pgbackrest inside a Docker container (env: PGBACKREST_DOCKER_CONTAINER)")
    .option("--pgbackrest-docker-user <user>", "User inside Docker container for pgbackrest exec (env: PGBACKREST_DOCKER_USER)")
    .option(
      "--pgbackrest-timeout <ms>",
      "pgBackRest subprocess timeout in ms (default: 60000, env: PGBACKREST_TIMEOUT_MS)",
      makeIntParser("--pgbackrest-timeout", { min: 1000, max: 600000 }),
    )
    .option(
      "--allow-pgbackrest-restore",
      "Explicitly permit live (dryRun: false) pg_backrest_restore execution (env: ALLOW_PGBACKREST_RESTORE)",
    );
}
