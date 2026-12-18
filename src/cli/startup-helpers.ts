/**
 * postgres-mcp - CLI Startup Validation & Transport Dispatch Helpers
 */

import type { PostgresAdapter } from "../adapters/postgresql/index.js";
import { getFilterSummary, parseToolFilter } from "../filtering/tool-filter.js";
import type { TransportType } from "../types/index.js";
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

function applyStartupLogAndEnv(options: CliOptions): void {
  const logLevel = resolveLogLevelOption(options.logLevel);
  if (logLevel !== undefined) {
    logger.setLevel(logLevel);
  }
  if (options.allowCopyProgram === true) {
    process.env["ALLOW_COPY_PROGRAM"] = "true";
  }
}

function parseAllowedHostsList(
  cliValue: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string[] | undefined {
  const raw =
    cliValue ??
    nonEmptyEnv(env["MCP_ALLOWED_HOSTS"]) ??
    nonEmptyEnv(env["ALLOWED_HOSTS"]);
  if (!raw) return undefined;
  const parsed = raw
    .split(",")
    .map((h) => h.trim())
    .filter((h) => h.length > 0);
  return parsed.length > 0 ? parsed : undefined;
}

function buildStdioMetricsOptions(
  options: CliOptions,
  metricsExport: boolean | "prometheus" | undefined,
  metricsPort: number | undefined,
): {
  metricsExport?: boolean | "prometheus";
  metricsPort?: number;
  metricsHost?: string;
  allowedHosts?: string[];
  authToken?: string;
} {
  const resolvedAuthToken =
    rejectBlankCliOption(options.authToken, "--auth-token") ??
    nonEmptyEnv(process.env["MCP_AUTH_TOKEN"]);
  const resolvedHost = rejectBlankCliOption(options.serverHost, "--server-host");
  const parsedAllowedHosts = parseAllowedHostsList(options.allowedHosts);
  return {
    ...(metricsExport !== undefined ? { metricsExport } : {}),
    ...(metricsPort !== undefined ? { metricsPort } : {}),
    ...(resolvedHost !== undefined ? { metricsHost: resolvedHost } : {}),
    ...(parsedAllowedHosts !== undefined
      ? { allowedHosts: parsedAllowedHosts }
      : {}),
    ...(resolvedAuthToken !== undefined ? { authToken: resolvedAuthToken } : {}),
  };
}

export async function validateStartupOptions(
  options: CliOptions,
): Promise<ValidatedStartupConfig> {
  applyStartupLogAndEnv(options);
  rejectBlankCliOption(options.serverHost, "--server-host");
  rejectBlankCliOption(options.authToken, "--auth-token");
  const dbConfig = buildDatabaseConfig(options);
  const ecosystemConfig = buildEcosystemConfig(options);
  const toolFilter =
    options.toolFilter ??
    nonEmptyEnv(process.env["POSTGRES_TOOL_FILTER"]) ??
    nonEmptyEnv(process.env["MCP_TOOL_FILTER"]);
  if (toolFilter) {
    logger.info(getFilterSummary(parseToolFilter(toolFilter)));
  }
  const auditConfig = buildAuditConfigFromOptions(options);
  rejectBlankCliOption(options.allowedIoRoots, "--allowed-io-roots");
  const allowedIoRoots = parseAllowedIoRoots(
    options.allowedIoRoots ?? process.env["ALLOWED_IO_ROOTS"],
  );
  const openTelemetry =
    options.opentelemetry === true
      ? true
      : (parseStrictEnvBoolean(
          process.env["MCP_OPENTELEMETRY"],
          "MCP_OPENTELEMETRY",
        ) ?? false);
  const transport = resolveTransportOption(options.transport);
  const metricsExport = resolveMetricsExportOption(options.metricsExport);
  const envMetricsPort = nonEmptyEnv(process.env["MCP_METRICS_PORT"]);
  const metricsPort =
    options.metricsPort ??
    (envMetricsPort !== undefined
      ? parseStrictCliInt(envMetricsPort, "MCP_METRICS_PORT", {
          min: 1,
          max: 65535,
        })
      : undefined);

  if (transport === "http") {
    const { buildHttpTransportConfig, resolveHttpBindAndIoConfig } =
      await import("./http-server-helpers.js");
    const {
      allowedIoRoots: _rawIoRoots,
      metricsExport: _rawMetricsExport,
      ...httpBaseOptions
    } = options;
    const httpOptions = {
      ...httpBaseOptions,
      openTelemetry,
      ...(allowedIoRoots !== undefined ? { allowedIoRoots } : {}),
      ...(metricsExport !== undefined ? { metricsExport } : {}),
      ...(metricsPort !== undefined ? { metricsPort } : {}),
    };
    const { port, host } = resolveHttpBindAndIoConfig(httpOptions);
    buildHttpTransportConfig(
      port,
      host,
      undefined,
      httpOptions,
      undefined,
      undefined,
    );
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
  } = params;

  if (transport === "http") {
    const { startHttpServer } = await import("./server.js");
    if (
      !oauthConfig?.enabled &&
      !options.authToken &&
      !process.env["MCP_AUTH_TOKEN"]
    ) {
      logger.warn(
        "HTTP transport started WITHOUT authentication — all clients have unrestricted access. " +
          "Enable OAuth with --oauth-enabled or use --auth-token for simple bearer auth.",
      );
    }
    const {
      allowedIoRoots: _rawIoRoots,
      metricsExport: _rawMetricsExport,
      ...httpBaseOptions
    } = options;
    await startHttpServer(
      adapter,
      toolFilter,
      oauthConfig,
      {
        ...httpBaseOptions,
        openTelemetry,
        ...(allowedIoRoots !== undefined ? { allowedIoRoots } : {}),
        ...(metricsExport !== undefined ? { metricsExport } : {}),
        ...(metricsPort !== undefined ? { metricsPort } : {}),
      },
      auditConfig,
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
    buildStdioMetricsOptions(options, metricsExport, metricsPort),
  );
}
