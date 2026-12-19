/**
 * postgres-mcp — Secret-Redacted Effective Configuration Dump (`--dump-config`)
 *
 * Secret-redacted effective configuration assembly for `--dump-config`.
 */

import { ValidationError } from "../types/index.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { parseAllowedIoRoots } from "../utils/security-utils.js";
import { buildAuditConfigFromOptions } from "./audit-options.js";
import { buildRedactedEcosystemDump } from "./ecosystem-options.js";
import type { MergeableCliOptions } from "./config-file.js";
import {
  buildDatabaseConfig,
  nonEmptyEnv,
  parseStrictCliInt,
  parseStrictEnvBoolean,
  rejectBlankCliOption,
  resolveLogLevelOption,
  resolveMetricsExportOption,
  resolveTransportOption,
} from "./config.js";

function parseAllowedHostsList(raw: string | undefined): string[] {
  if (!raw || raw.trim() === "") return [];
  const parsed = raw
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
  if (parsed.length === 0) {
    throw new ValidationError(
      "Invalid --allowed-hosts: expected at least one non-empty hostname",
    );
  }
  return parsed;
}

function resolveDumpPort(
  explicit: number | undefined,
  rawEnv: string | undefined,
  label: string,
  fallback: number,
): number {
  if (explicit !== undefined) {
    return parseStrictCliInt(String(explicit), label, { min: 1, max: 65535 });
  }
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
  const authToken =
    rejectBlankCliOption(options.authToken, "--auth-token") ??
    nonEmptyEnv(env["MCP_AUTH_TOKEN"]);
  const serverHost =
    rejectBlankCliOption(options.serverHost, "--server-host") ??
    nonEmptyEnv(env["MCP_HOST"]) ??
    nonEmptyEnv(env["HOST"]) ??
    "127.0.0.1";
  const toolFilter =
    options.toolFilter ??
    nonEmptyEnv(env["POSTGRES_TOOL_FILTER"]) ??
    nonEmptyEnv(env["MCP_TOOL_FILTER"]) ??
    null;
  return {
    transport: resolveTransportOption(options.transport, env),
    port: resolveDumpPort(options.port, env["PORT"], "PORT", 3000),
    serverHost: sanitizeLogText(serverHost),
    toolFilter: toolFilter !== null ? sanitizeLogText(toolFilter) : null,
    logLevel: resolveLogLevelOption(options.logLevel, env) ?? "info",
    openTelemetry: resolveDumpBool(
      options.opentelemetry,
      env["MCP_OPENTELEMETRY"],
      "MCP_OPENTELEMETRY",
    ),
    metricsExport:
      resolveMetricsExportOption(options.metricsExport, env) ?? false,
    metricsPort: resolveDumpPort(
      options.metricsPort,
      env["MCP_METRICS_PORT"],
      "MCP_METRICS_PORT",
      9464,
    ),
    allowedHosts: parseAllowedHostsList(
      rejectBlankCliOption(options.allowedHosts, "--allowed-hosts") ??
        nonEmptyEnv(env["MCP_ALLOWED_HOSTS"]) ??
        nonEmptyEnv(env["ALLOWED_HOSTS"]),
    ).map((h) => sanitizeLogText(h)),
    allowedIoRoots: (() => {
      rejectBlankCliOption(options.allowedIoRoots, "--allowed-io-roots");
      return (
        parseAllowedIoRoots(
          options.allowedIoRoots ?? env["ALLOWED_IO_ROOTS"],
        ) ?? []
      ).map((r) => sanitizeLogText(r));
    })(),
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

function buildRedactedOAuthDump(
  options: MergeableCliOptions,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> {
  const oauthEnabled =
    options.oauthEnabled ??
    (parseStrictEnvBoolean(env["OAUTH_ENABLED"], "OAUTH_ENABLED") ?? false);
  const rawTolerance = env["OAUTH_CLOCK_TOLERANCE"];
  const clockTolerance =
    options.oauthClockTolerance !== undefined
      ? parseStrictCliInt(
          String(options.oauthClockTolerance),
          "--oauth-clock-tolerance",
          { min: 0, max: 3600 },
        )
      : rawTolerance !== undefined && rawTolerance.trim() !== ""
        ? parseStrictCliInt(rawTolerance, "OAUTH_CLOCK_TOLERANCE", {
            min: 0,
            max: 3600,
          })
        : 60;
  const issuer =
    rejectBlankCliOption(options.oauthIssuer, "--oauth-issuer") ??
    nonEmptyEnv(env["OAUTH_ISSUER"]) ??
    null;
  const audience =
    rejectBlankCliOption(options.oauthAudience, "--oauth-audience") ??
    nonEmptyEnv(env["OAUTH_AUDIENCE"]) ??
    null;
  const jwksUri =
    rejectBlankCliOption(options.oauthJwksUri, "--oauth-jwks-uri") ??
    nonEmptyEnv(env["OAUTH_JWKS_URI"]) ??
    null;
  const resourceUri =
    rejectBlankCliOption(options.oauthResourceUri, "--oauth-resource-uri") ??
    nonEmptyEnv(env["OAUTH_RESOURCE_URI"]) ??
    null;
  return {
    enabled: oauthEnabled,
    issuer: issuer !== null ? sanitizeLogText(issuer) : null,
    audience: audience !== null ? sanitizeLogText(audience) : null,
    jwksUri: jwksUri !== null ? sanitizeLogText(jwksUri) : null,
    resourceUri: resourceUri !== null ? sanitizeLogText(resourceUri) : null,
    clockTolerance,
  };
}

/**
 * Build a secret-redacted snapshot of the effective configuration (`--dump-config`).
 */
export function buildRedactedConfigDump(
  options: MergeableCliOptions,
  env: NodeJS.ProcessEnv = process.env,
): Record<string, unknown> {
  const dbConfig = buildDatabaseConfig(options, env);
  const auditConfig = buildAuditConfigFromOptions(options, env);

  return {
    database: {
      type: dbConfig.type,
      host: sanitizeLogText(dbConfig.host ?? "localhost"),
      port: dbConfig.port ?? 5432,
      username: sanitizeLogText(dbConfig.username ?? "postgres"),
      password:
        dbConfig.password && dbConfig.password.length > 0
          ? "***REDACTED***"
          : "",
      database: sanitizeLogText(dbConfig.database ?? "postgres"),
      ssl: Boolean(dbConfig.options?.ssl),
      poolMax: dbConfig.pool?.max ?? 10,
    },
    server: buildRedactedServerDump(options, env),
    oauth: buildRedactedOAuthDump(options, env),
    audit: auditConfig
      ? {
          enabled: auditConfig.enabled,
          logPath: sanitizeLogText(auditConfig.logPath),
          readPath: auditConfig.readPath
            ? sanitizeLogText(auditConfig.readPath)
            : null,
          redact: auditConfig.redact,
          auditReads: auditConfig.auditReads,
          maxSizeBytes: auditConfig.maxSizeBytes ?? null,
          backup: auditConfig.backup ?? null,
        }
      : {
          enabled: false,
          logPath: null,
          readPath: null,
          redact: false,
          auditReads: false,
          maxSizeBytes: null,
          backup: null,
        },
    ecosystem: buildRedactedEcosystemDump(options, env),
  };
}
