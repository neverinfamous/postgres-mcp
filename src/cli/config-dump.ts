/**
 * postgres-mcp — Secret-Redacted Effective Configuration Dump (`--dump-config`)
 *
 * Extracted from config-file.ts to keep modules below the 500-line ceiling.
 */

import { redactInlineSecrets } from "../utils/log-sanitizer.js";
import { parseAllowedIoRoots } from "../utils/security-utils.js";
import { buildAuditConfigFromOptions } from "./audit-options.js";
import { buildRedactedEcosystemDump } from "./ecosystem-options.js";
import type { MergeableCliOptions } from "./config-file.js";
import {
  buildDatabaseConfig,
  parseStrictCliInt,
  parseStrictEnvBoolean,
  resolveEnvPostgresUrl,
  resolveLogLevelOption,
  resolveMetricsExportOption,
  resolveTransportOption,
} from "./config.js";

function parseAllowedHostsList(raw: string | undefined): string[] {
  if (!raw || raw.trim() === "") return [];
  return raw
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
}

function resolveDumpPort(
  explicit: number | undefined,
  rawEnv: string | undefined,
  label: string,
  fallback: number,
): number {
  if (explicit !== undefined) return explicit;
  if (rawEnv !== undefined && rawEnv.trim() !== "") {
    return parseStrictCliInt(rawEnv, label, { min: 1, max: 65535 });
  }
  return fallback;
}

function resolveDumpBool(
  explicit: boolean | undefined,
  rawEnv: string | undefined,
  envName: string,
): boolean {
  return explicit ?? (parseStrictEnvBoolean(rawEnv, envName) ?? false);
}

function buildRedactedServerDump(
  options: MergeableCliOptions,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> {
  const authToken = options.authToken ?? env["MCP_AUTH_TOKEN"];
  return {
    transport: resolveTransportOption(options.transport, env),
    port: resolveDumpPort(options.port, env["PORT"], "PORT", 3000),
    serverHost:
      options.serverHost ?? env["MCP_HOST"] ?? env["HOST"] ?? "127.0.0.1",
    toolFilter:
      options.toolFilter ??
      env["POSTGRES_TOOL_FILTER"] ??
      env["MCP_TOOL_FILTER"] ??
      null,
    logLevel: resolveLogLevelOption(options.logLevel, env) ?? "info",
    openTelemetry:
      options.opentelemetry === true
        ? true
        : (parseStrictEnvBoolean(
            env["MCP_OPENTELEMETRY"],
            "MCP_OPENTELEMETRY",
          ) ?? false),
    metricsExport:
      resolveMetricsExportOption(options.metricsExport, env) ?? false,
    metricsPort: resolveDumpPort(
      options.metricsPort,
      env["MCP_METRICS_PORT"],
      "MCP_METRICS_PORT",
      9464,
    ),
    allowedHosts: parseAllowedHostsList(
      options.allowedHosts ?? env["MCP_ALLOWED_HOSTS"] ?? env["ALLOWED_HOSTS"],
    ),
    allowedIoRoots:
      parseAllowedIoRoots(options.allowedIoRoots ?? env["ALLOWED_IO_ROOTS"]) ??
      [],
    allowUnauthenticatedNetwork: resolveDumpBool(
      options.allowUnauthenticatedNetwork,
      env["MCP_ALLOW_UNAUTHENTICATED_NETWORK"],
      "MCP_ALLOW_UNAUTHENTICATED_NETWORK",
    ),
    allowCopyProgram: resolveDumpBool(
      options.allowCopyProgram,
      env["ALLOW_COPY_PROGRAM"],
      "ALLOW_COPY_PROGRAM",
    ),
    stateless: options.stateless ?? false,
    enableHsts: resolveDumpBool(
      options.enableHsts,
      env["MCP_ENABLE_HSTS"],
      "MCP_ENABLE_HSTS",
    ),
    trustProxy: resolveDumpBool(
      options.trustProxy,
      env["TRUST_PROXY"],
      "TRUST_PROXY",
    ),
    authToken:
      authToken !== undefined && authToken.length > 0
        ? "***REDACTED***"
        : null,
  };
}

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
    next.pgPort = parseStrictCliInt(envPort, "PGPORT", { min: 1, max: 65535 });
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

/**
 * Build a secret-redacted snapshot of the effective configuration (`--dump-config`).
 */
export function buildRedactedConfigDump(
  options: MergeableCliOptions,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const dbConfig = buildDatabaseConfig(withDbEnvFallbacks(options, env), env);
  const auditConfig = buildAuditConfigFromOptions(options, env);
  const oauthEnabled =
    options.oauthEnabled ??
    (parseStrictEnvBoolean(env["OAUTH_ENABLED"], "OAUTH_ENABLED") ?? false);
  const rawTolerance = env["OAUTH_CLOCK_TOLERANCE"];
  const clockTolerance =
    options.oauthClockTolerance ??
    (rawTolerance !== undefined && rawTolerance.trim() !== ""
      ? parseStrictCliInt(rawTolerance, "OAUTH_CLOCK_TOLERANCE", {
          min: 0,
          max: 3600,
        })
      : 60);
  const resourceUri = options.oauthResourceUri ?? env["OAUTH_RESOURCE_URI"];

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
      resourceUri:
        resourceUri !== undefined && resourceUri.trim() !== ""
          ? resourceUri.trim()
          : null,
      clockTolerance,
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
    ecosystem: buildRedactedEcosystemDump(options, env),
  };
}
