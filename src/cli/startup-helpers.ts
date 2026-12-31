/**
 * postgres-mcp - CLI Startup Validation & Transport Dispatch Helpers
 */

import type { PostgresAdapter } from "../adapters/postgresql/index.js";
import { getFilterSummary, parseToolFilter } from "../filtering/tool-filter.js";
import { assertHttpBindIsSafe } from "../transports/http/body-and-bind.js";
import { ValidationError, type TransportType } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { parseAllowedIoRoots } from "../utils/security-utils.js";
import {
  buildAuditConfigFromOptions,
  type CliAuditOptions,
} from "./audit-options.js";
import {
  buildDatabaseConfig,
  nonEmptyEnv,
  parseStrictCliInt,
  parseStrictEnvBoolean,
  rejectBlankCliOption,
  resolveLogLevelOption,
  resolveMetricsExportOption,
  resolveTransportOption,
  resolveTrustProxyHopsOption,
  type buildOAuthConfig,
  type CliLogLevel,
} from "./config.js";
import {
  buildEcosystemConfig,
  type CliEcosystemOptions,
} from "./ecosystem-options.js";

export interface CliOptions extends CliAuditOptions, CliEcosystemOptions {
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
  logLevel?: CliLogLevel;
  transport?: TransportType;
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

export interface ValidatedStartupConfig {
  dbConfig: ReturnType<typeof buildDatabaseConfig>;
  ecosystemConfig: ReturnType<typeof buildEcosystemConfig>;
  toolFilter: string | undefined;
  auditConfig: ReturnType<typeof buildAuditConfigFromOptions>;
  allowedIoRoots: string[] | undefined;
  openTelemetry: boolean;
  transport: TransportType;
  metricsExport: "prometheus" | undefined;
  metricsPort: number | undefined;
}

/** [SIDE-EFFECT]: Sets global logger level and writes `ALLOW_COPY_PROGRAM` (default `"false"`) into `env`. */
function applyStartupLogAndEnv(
  options: CliOptions,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const logLevel = resolveLogLevelOption(options.logLevel, env);
  if (logLevel !== undefined) {
    logger.setLevel(logLevel);
  }
  const allowCopyProgram =
    options.allowCopyProgram ??
    (parseStrictEnvBoolean(env["ALLOW_COPY_PROGRAM"], "ALLOW_COPY_PROGRAM") ??
      false);
  env["ALLOW_COPY_PROGRAM"] = allowCopyProgram ? "true" : "false";
}

export function splitAllowedHosts(
  raw: string | undefined,
  sourceLabel = "--allowed-hosts",
): string[] {
  if (!raw || raw.trim() === "") return [];
  const parsed = raw
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
  if (parsed.length === 0) {
    throw new ValidationError(
      `Invalid ${sourceLabel}: expected at least one non-empty hostname`,
    );
  }
  return parsed;
}

export function resolveAllowedHostsOption(
  cliValue: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string[] | undefined {
  const explicit = rejectBlankCliOption(cliValue, "--allowed-hosts");
  if (explicit !== undefined) {
    return splitAllowedHosts(explicit, "--allowed-hosts");
  }
  const mcpEnv = nonEmptyEnv(env["MCP_ALLOWED_HOSTS"]);
  if (mcpEnv !== undefined) {
    return splitAllowedHosts(mcpEnv, "MCP_ALLOWED_HOSTS");
  }
  const legacyEnv = nonEmptyEnv(env["ALLOWED_HOSTS"]);
  if (legacyEnv !== undefined) {
    return splitAllowedHosts(legacyEnv, "ALLOWED_HOSTS");
  }
  return undefined;
}

function buildStdioMetricsOptions(
  options: CliOptions,
  metricsExport: boolean | "prometheus" | undefined,
  metricsPort: number | undefined,
  env: NodeJS.ProcessEnv = process.env,
): {
  metricsExport?: boolean | "prometheus";
  metricsPort?: number;
  metricsHost?: string;
  allowedHosts?: string[];
  authToken?: string;
  allowUnauthenticatedNetwork?: boolean;
} {
  const resolvedAuthToken =
    rejectBlankCliOption(options.authToken, "--auth-token") ??
    nonEmptyEnv(env["MCP_AUTH_TOKEN"]);
  // [INVARIANT]: Keep stdio metrics bound to loopback unless --server-host is explicit (never widen via ambient HOST/MCP_HOST).
  const resolvedHost = rejectBlankCliOption(options.serverHost, "--server-host");
  const parsedAllowedHosts = resolveAllowedHostsOption(
    options.allowedHosts,
    env,
  );
  const allowUnauthenticatedNetwork =
    options.allowUnauthenticatedNetwork ??
    parseStrictEnvBoolean(
      env["MCP_ALLOW_UNAUTHENTICATED_NETWORK"],
      "MCP_ALLOW_UNAUTHENTICATED_NETWORK",
    ) ??
    false;
  return {
    ...(metricsExport !== undefined ? { metricsExport } : {}),
    ...(metricsPort !== undefined ? { metricsPort } : {}),
    ...(resolvedHost !== undefined ? { metricsHost: resolvedHost } : {}),
    ...(parsedAllowedHosts !== undefined
      ? { allowedHosts: parsedAllowedHosts }
      : {}),
    ...(resolvedAuthToken !== undefined ? { authToken: resolvedAuthToken } : {}),
    allowUnauthenticatedNetwork,
  };
}

function resolveValidatedMetricsPort(
  explicitPort: number | undefined,
  env: NodeJS.ProcessEnv,
): number | undefined {
  const envMetricsPort = nonEmptyEnv(env["MCP_METRICS_PORT"]);
  const metricsPort =
    explicitPort ??
    (envMetricsPort !== undefined
      ? parseStrictCliInt(envMetricsPort, "MCP_METRICS_PORT", {
          min: 1,
          max: 65535,
        })
      : undefined);
  if (
    metricsPort !== undefined &&
    (!Number.isSafeInteger(metricsPort) || metricsPort < 1 || metricsPort > 65535)
  ) {
    throw new ValidationError(
      `Invalid --metrics-port "${String(metricsPort)}": expected integer between 1 and 65535`,
    );
  }
  return metricsPort;
}

function assertStdioMetricsBindIsSafe(
  options: CliOptions,
  metricsExport: boolean | "prometheus",
  metricsPort: number | undefined,
  env: NodeJS.ProcessEnv,
): void {
  const stdioMetrics = buildStdioMetricsOptions(
    options,
    metricsExport,
    metricsPort,
    env,
  );
  assertHttpBindIsSafe({
    host: stdioMetrics.metricsHost ?? "127.0.0.1",
    allowUnauthenticatedNetwork: stdioMetrics.allowUnauthenticatedNetwork ?? false,
    ...(stdioMetrics.authToken !== undefined
      ? { authToken: stdioMetrics.authToken }
      : {}),
  });
}

function validateEagerHttpAndSecurityEnv(
  options: CliOptions,
  env: NodeJS.ProcessEnv,
): boolean {
  parseStrictEnvBoolean(
    env["MCP_ALLOW_UNAUTHENTICATED_NETWORK"],
    "MCP_ALLOW_UNAUTHENTICATED_NETWORK",
  );
  parseStrictEnvBoolean(env["TRUST_PROXY"], "TRUST_PROXY");
  parseStrictEnvBoolean(env["MCP_ENABLE_HSTS"], "MCP_ENABLE_HSTS");
  resolveTrustProxyHopsOption(options.trustProxyHops, env);
  return (
    options.oauthEnabled ??
    (parseStrictEnvBoolean(env["OAUTH_ENABLED"], "OAUTH_ENABLED") ?? false)
  );
}

/** [BOUNDARY]: Validates CLI/env options and enforces `assertHttpBindIsSafe` before DB connect for both HTTP transport (when OAuth is off) and the stdio metrics listener (whenever `metricsExport` is defined). */
export async function validateStartupOptions(
  options: CliOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<ValidatedStartupConfig> {
  applyStartupLogAndEnv(options, env);
  rejectBlankCliOption(options.serverHost, "--server-host");
  rejectBlankCliOption(options.authToken, "--auth-token");
  resolveAllowedHostsOption(options.allowedHosts, env);
  const dbConfig = buildDatabaseConfig(options, env);
  const ecosystemConfig = buildEcosystemConfig(options, env);
  const toolFilter =
    rejectBlankCliOption(options.toolFilter, "--tool-filter") ??
    nonEmptyEnv(env["POSTGRES_TOOL_FILTER"]) ??
    nonEmptyEnv(env["MCP_TOOL_FILTER"]);
  if (toolFilter) {
    logger.info(getFilterSummary(parseToolFilter(toolFilter)));
  }
  const auditConfig = buildAuditConfigFromOptions(options, env);
  rejectBlankCliOption(options.allowedIoRoots, "--allowed-io-roots");
  const allowedIoRoots = parseAllowedIoRoots(
    options.allowedIoRoots ?? env["ALLOWED_IO_ROOTS"],
  );
  const openTelemetry =
    options.opentelemetry ??
    (parseStrictEnvBoolean(env["MCP_OPENTELEMETRY"], "MCP_OPENTELEMETRY") ??
      false);
  const transport = resolveTransportOption(options.transport, env);
  const metricsExport = resolveMetricsExportOption(options.metricsExport, env);
  const metricsPort = resolveValidatedMetricsPort(options.metricsPort, env);
  const oauthEnabled = validateEagerHttpAndSecurityEnv(options, env);

  if (transport === "http") {
    // [AGENT-HINT]: Keep dynamic import so HTTP transport and ../auth/index.js (jose) stay unloaded during stdio startup validation.
    const { buildHttpTransportConfig, resolveHttpBindAndIoConfig } =
      await import("./http-server-helpers.js");
    const {
      allowedIoRoots: _rawIoRoots,
      metricsExport: _rawMetricsExport,
      metricsPort: _rawMetricsPort,
      ...httpBaseOptions
    } = options;
    const httpOptions = {
      ...httpBaseOptions,
      openTelemetry,
      ...(allowedIoRoots !== undefined ? { allowedIoRoots } : {}),
      ...(metricsExport !== undefined ? { metricsExport } : {}),
    };
    const { port, host } = resolveHttpBindAndIoConfig(httpOptions, env);
    const transportConfig = buildHttpTransportConfig(
      port,
      host,
      undefined,
      httpOptions,
      undefined,
      undefined,
      env,
    );
    if (!oauthEnabled) {
      assertHttpBindIsSafe(transportConfig);
    }
  } else if (metricsExport !== undefined) {
    assertStdioMetricsBindIsSafe(options, metricsExport, metricsPort, env);
  }

  return {
    dbConfig,
    ecosystemConfig,
    toolFilter,
    auditConfig,
    allowedIoRoots,
    openTelemetry,
    transport,
    metricsExport,
    metricsPort,
  };
}

export async function dispatchConfiguredTransport(params: {
  transport: TransportType;
  adapter: PostgresAdapter;
  toolFilter: string | undefined;
  oauthConfig: Awaited<ReturnType<typeof buildOAuthConfig>>;
  options: CliOptions;
  auditConfig: ReturnType<typeof buildAuditConfigFromOptions>;
  openTelemetry: boolean;
  allowedIoRoots: string[] | undefined;
  metricsExport: "prometheus" | undefined;
  metricsPort: number | undefined;
  env?: NodeJS.ProcessEnv;
}): Promise<void> {
  const {
    transport,
    adapter,
    toolFilter,
    oauthConfig,
    options,
    auditConfig,
    openTelemetry,
    allowedIoRoots,
    metricsExport,
    metricsPort,
    env = process.env,
  } = params;

  if (transport === "http") {
    const { startHttpServer } = await import("./server.js");
    if (
      !oauthConfig?.enabled &&
      !options.authToken &&
      !nonEmptyEnv(env["MCP_AUTH_TOKEN"])
    ) {
      logger.warn(
        "HTTP transport started WITHOUT authentication — all clients have unrestricted access. " +
          "Enable OAuth with --oauth-enabled or use --auth-token for simple bearer auth.",
      );
    }
    const {
      allowedIoRoots: _rawIoRoots,
      metricsExport: _rawMetricsExport,
      metricsPort: _rawMetricsPort,
      ...httpBaseOptions
    } = options;
    if (metricsPort !== undefined) {
      logger.warn(
        `--metrics-port (${String(metricsPort)}) is ignored under --transport http; /metrics is served on the main HTTP port.`,
      );
    }
    await startHttpServer(
      adapter,
      toolFilter,
      oauthConfig,
      {
        ...httpBaseOptions,
        openTelemetry,
        ...(allowedIoRoots !== undefined ? { allowedIoRoots } : {}),
        ...(metricsExport !== undefined ? { metricsExport } : {}),
      },
      auditConfig,
      env,
    );
    return;
  }
  const { startStdioServer } = await import("./server.js");
  await startStdioServer(
    adapter,
    toolFilter,
    auditConfig,
    openTelemetry,
    allowedIoRoots,
    metricsExport !== undefined
      ? buildStdioMetricsOptions(options, metricsExport, metricsPort, env)
      : undefined,
  );
}
