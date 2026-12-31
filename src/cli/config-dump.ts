/**
 * postgres-mcp — Secret-Redacted Effective Configuration Dump (`--dump-config`)
 */

import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { parseAllowedIoRoots } from "../utils/security-utils.js";
import { buildAuditConfigFromOptions } from "./audit-options.js";
import { buildRedactedEcosystemDump } from "./ecosystem-options-cli.js";
import type { MergeableCliOptions } from "./config-file.js";
import { resolveAllowedHostsOption } from "./startup-helpers.js";
import {
  buildDatabaseConfig,
  nonEmptyEnv,
  parseStrictCliInt,
  parseStrictEnvBoolean,
  rejectBlankCliOption,
  resolveLogLevelOption,
  resolveMetricsExportOption,
  resolveOAuthClockTolerance,
  resolveTransportOption,
  resolveTrustProxyHopsOption,
  validateOAuthResourceUri,
} from "./config.js";

function resolveDumpPort(
  explicit: number | undefined,
  rawEnv: string | undefined,
  cliLabel: string,
  envLabel: string,
  fallback: number,
): number {
  if (explicit !== undefined) {
    return parseStrictCliInt(String(explicit), cliLabel, { min: 1, max: 65535 });
  }
  if (rawEnv !== undefined && rawEnv.trim() !== "") {
    return parseStrictCliInt(rawEnv, envLabel, { min: 1, max: 65535 });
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

function resolveDumpAllowedIoRoots(
  options: MergeableCliOptions,
  env: NodeJS.ProcessEnv,
): string[] {
  rejectBlankCliOption(options.allowedIoRoots, "--allowed-io-roots");
  return (
    parseAllowedIoRoots(options.allowedIoRoots ?? env["ALLOWED_IO_ROOTS"]) ?? []
  ).map((r) => sanitizeLogText(r));
}

function buildRedactedServerDump(
  options: MergeableCliOptions,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> {
  const authToken =
    rejectBlankCliOption(options.authToken, "--auth-token") ??
    nonEmptyEnv(env["MCP_AUTH_TOKEN"]);
  const transport = resolveTransportOption(options.transport, env);
  // [INVARIANT]: Keep stdio serverHost on loopback unless --server-host is explicit (matches buildStdioMetricsOptions).
  const serverHost =
    rejectBlankCliOption(options.serverHost, "--server-host") ??
    (transport === "http"
      ? (nonEmptyEnv(env["MCP_HOST"]) ?? nonEmptyEnv(env["HOST"]))
      : undefined) ??
    "127.0.0.1";
  const toolFilter =
    rejectBlankCliOption(options.toolFilter, "--tool-filter") ??
    nonEmptyEnv(env["POSTGRES_TOOL_FILTER"]) ??
    nonEmptyEnv(env["MCP_TOOL_FILTER"]) ??
    null;
  return {
    transport,
    port: resolveDumpPort(options.port, env["PORT"], "--port", "PORT", 3000),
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
      "--metrics-port",
      "MCP_METRICS_PORT",
      9464,
    ),
    allowedHosts: (resolveAllowedHostsOption(options.allowedHosts, env) ?? []).map(
      (h) => sanitizeLogText(h),
    ),
    allowedIoRoots: resolveDumpAllowedIoRoots(options, env),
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
    trustProxyHops:
      resolveTrustProxyHopsOption(options.trustProxyHops, env) ?? null,
    authToken:
      authToken !== undefined && authToken.length > 0
        ? "***REDACTED***"
        : null,
  };
}

function redactDumpUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.username !== "" || parsed.password !== "") {
      parsed.username = "";
      parsed.password = "";
      return sanitizeLogText(parsed.href);
    }
  } catch {
    // Non-URL string falls through to plain log sanitization.
  }
  return sanitizeLogText(raw);
}

function buildRedactedOAuthDump(
  options: MergeableCliOptions,
  env: NodeJS.ProcessEnv,
): Record<string, unknown> {
  const oauthEnabled =
    options.oauthEnabled ??
    (parseStrictEnvBoolean(env["OAUTH_ENABLED"], "OAUTH_ENABLED") ?? false);
  const clockTolerance = resolveOAuthClockTolerance(
    options.oauthClockTolerance,
    env,
  );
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
  const hasExplicitResourceUri =
    rejectBlankCliOption(options.oauthResourceUri, "--oauth-resource-uri") !==
    undefined;
  const resourceUriSource = hasExplicitResourceUri
    ? "--oauth-resource-uri"
    : "OAUTH_RESOURCE_URI";
  // [INVARIANT]: Discard trimmed returns so leading/trailing CTLs and Unicode separators reach validateOAuthResourceUri untrimmed and fail closed.
  const rawResourceUri = hasExplicitResourceUri
    ? (options.oauthResourceUri ?? null)
    : nonEmptyEnv(env["OAUTH_RESOURCE_URI"]) !== undefined
      ? (env["OAUTH_RESOURCE_URI"] ?? null)
      : null;
  const resourceUri =
    rawResourceUri !== null
      ? validateOAuthResourceUri(rawResourceUri, resourceUriSource)
      : null;
  return {
    enabled: oauthEnabled,
    issuer: issuer !== null ? redactDumpUrl(issuer) : null,
    audience: audience !== null ? sanitizeLogText(audience) : null,
    jwksUri: jwksUri !== null ? redactDumpUrl(jwksUri) : null,
    resourceUri: resourceUri !== null ? sanitizeLogText(resourceUri) : null,
    clockTolerance,
  };
}

/**
 * [BOUNDARY]: Build a secret-redacted snapshot of the effective configuration (`--dump-config`); mask any new credential field in MergeableCliOptions and sanitize via sanitizeLogText before stdout egress.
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
