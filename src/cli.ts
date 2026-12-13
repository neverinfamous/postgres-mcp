#!/usr/bin/env node
/**
 * postgres-mcp - CLI Entry Point
 *
 * Command-line interface for the PostgreSQL MCP server.
 * Supports stdio and Streamable HTTP transports with OAuth 2.1 authentication.
 */

import { Command } from "commander";
import { PostgresAdapter } from "./adapters/postgresql/index.js";
import { parseToolFilter, getFilterSummary } from "./filtering/tool-filter.js";
import { logger } from "./utils/logger.js";
import type { TransportType } from "./types/index.js";
import { VERSION } from "./utils/version.js";
import { redactInlineSecrets } from "./utils/log-sanitizer.js";
import { parseAllowedIoRoots } from "./utils/security-utils.js";
import {
  buildDatabaseConfig,
  buildOAuthConfig,
  parseStrictCliInt,
  parseStrictEnvBoolean,
} from "./cli/config.js";
import { startStdioServer, startHttpServer } from "./cli/server.js";
import {
  buildAuditConfigFromOptions,
  registerAuditCliOptions,
  type CliAuditOptions,
} from "./cli/audit-options.js";
import {
  buildRedactedConfigDump,
  resolveCliOptionsWithConfigFile,
} from "./cli/config-file.js";
import { registerCliSubcommands } from "./cli/commands.js";

interface CliOptions extends CliAuditOptions {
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
  logLevel?:
    | "debug"
    | "info"
    | "notice"
    | "warning"
    | "error"
    | "critical"
    | "alert"
    | "emergency";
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

const VALID_LOG_LEVELS = new Set<string>([
  "debug",
  "info",
  "notice",
  "warning",
  "error",
  "critical",
  "alert",
  "emergency",
]);
const VALID_TRANSPORTS = new Set<string>(["stdio", "http"]);

function isLogLevel(val: string | undefined): val is NonNullable<CliOptions["logLevel"]> {
  return val !== undefined && VALID_LOG_LEVELS.has(val);
}

function isTransportType(val: string | undefined): val is TransportType {
  return val !== undefined && VALID_TRANSPORTS.has(val);
}

const parseCommanderInt = (value: string): number =>
  parseStrictCliInt(value, "CLI numeric option");

function applyStartupLogAndEnv(options: CliOptions): void {
  const rawLogLevel = options.logLevel ?? process.env["LOG_LEVEL"];
  if (isLogLevel(rawLogLevel)) {
    logger.setLevel(rawLogLevel);
  }
  if (options.allowCopyProgram === true) {
    process.env["ALLOW_COPY_PROGRAM"] = "true";
  }
}

function resolveMetricsExportOption(
  raw: boolean | string | undefined,
): "prometheus" | undefined {
  const candidate = raw ?? process.env["MCP_METRICS_EXPORT"];
  if (candidate === undefined || candidate === false) return undefined;
  if (
    candidate === true ||
    candidate.trim().toLowerCase() === "prometheus" ||
    candidate.trim().toLowerCase() === "true" ||
    candidate.trim() === "1"
  ) {
    return "prometheus";
  }
  return undefined;
}

async function dispatchConfiguredTransport(params: {
  transport: TransportType;
  adapter: PostgresAdapter;
  toolFilter: string | undefined;
  oauthConfig: Awaited<ReturnType<typeof buildOAuthConfig>>;
  options: CliOptions;
  auditConfig: ReturnType<typeof buildAuditConfigFromOptions>;
  openTelemetry: boolean;
  allowedIoRoots: string[] | undefined;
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
  } = params;
  const metricsExport = resolveMetricsExportOption(options.metricsExport);
  const envMetricsPort = process.env["MCP_METRICS_PORT"];
  const metricsPort =
    options.metricsPort ??
    (envMetricsPort
      ? parseStrictCliInt(envMetricsPort, "MCP_METRICS_PORT")
      : undefined);

  if (transport === "http") {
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
  const resolvedAuthToken = options.authToken ?? process.env["MCP_AUTH_TOKEN"];
  await startStdioServer(
    adapter,
    toolFilter,
    auditConfig,
    openTelemetry,
    allowedIoRoots,
    {
      ...(metricsExport !== undefined ? { metricsExport } : {}),
      ...(metricsPort !== undefined ? { metricsPort } : {}),
      ...(options.serverHost !== undefined
        ? { metricsHost: options.serverHost }
        : {}),
      ...(resolvedAuthToken !== undefined
        ? { authToken: resolvedAuthToken }
        : {}),
    },
  );
}

function resolveStartupOptionsOrExit(
  rawOptions: CliOptions,
  command: Command,
): CliOptions | null {
  try {
    const options = resolveCliOptionsWithConfigFile(
      rawOptions,
      (name) => command.getOptionValueSource(name) === "cli",
    );
    if (options.dumpConfig === true) {
      const dump = buildRedactedConfigDump(options);
      process.stdout.write(`${JSON.stringify(dump, null, 2)}\n`);
      return null;
    }
    return options;
  } catch (error: unknown) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    logger.error("Configuration error", {
      error: redactInlineSecrets(rawMsg),
    });
    process.exit(1);
  }
}

async function runStartAction(
  rawOptions: CliOptions,
  command: Command,
): Promise<void> {
  const options = resolveStartupOptionsOrExit(rawOptions, command);
  if (options === null) return;

  applyStartupLogAndEnv(options);

  const adapter = new PostgresAdapter();

  try {
    const dbConfig = buildDatabaseConfig(options);
    const oauthConfig = await buildOAuthConfig(options);
    await adapter.connect(dbConfig);

    const toolFilter =
      options.toolFilter ??
      process.env["POSTGRES_TOOL_FILTER"] ??
      process.env["MCP_TOOL_FILTER"];

    if (toolFilter) {
      logger.info(getFilterSummary(parseToolFilter(toolFilter)));
    }
    if (oauthConfig?.enabled) {
      logger.info("OAuth 2.1 authentication enabled", {
        issuer: oauthConfig.issuer,
      });
    }

    const auditConfig = buildAuditConfigFromOptions(options);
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
    const rawTransport =
      options.transport ?? process.env["MCP_TRANSPORT"] ?? "stdio";
    const transport: TransportType = isTransportType(rawTransport)
      ? rawTransport
      : "stdio";

    await dispatchConfiguredTransport({
      transport,
      adapter,
      toolFilter,
      oauthConfig,
      options,
      auditConfig,
      openTelemetry,
      allowedIoRoots,
    });
  } catch (error: unknown) {
    const rawMsg = error instanceof Error ? error.message : String(error);
    logger.error("Failed to start server", {
      error: redactInlineSecrets(rawMsg),
    });
    await adapter.disconnect();
    process.exit(1);
  }
}

const program = new Command();

program
  .name("postgres-mcp")
  .description(
    "PostgreSQL MCP Server - Full-featured database tools for AI with OAuth 2.1",
  )
  .version(VERSION);

program
  // Configuration file & diagnostics
  .option(
    "--config <path>",
    "Load configuration from a YAML (.yaml/.yml) or JSON (.json) file (env: MCP_CONFIG_FILE)",
  )
  .option(
    "--dump-config",
    "Print effective secret-redacted configuration as JSON and exit",
  )
  // Connection options
  .option(
    "--postgres <url>",
    "PostgreSQL connection string (postgres://user:pass@host:port/database)",
  )
  .option("--host <host>", "PostgreSQL host (default: localhost)")
  .option(
    "--pg-port <port>",
    "PostgreSQL port (default: 5432)",
    parseCommanderInt,
  )
  .option("--user <user>", "PostgreSQL username")
  .option(
    "--password <password>",
    "PostgreSQL password (prefer PGPASSWORD env var to avoid process list exposure)",
  )
  .option("--database <database>", "PostgreSQL database name")
  .option("--ssl", "Enable SSL connection")
  .option(
    "--pool-max <size>",
    "Maximum pool connections (default: 10)",
    parseCommanderInt,
  )
  // Server options
  .option(
    "--transport, -t <type>",
    "Transport type: stdio, http (default: stdio)",
  )
  .option(
    "--port, -p <port>",
    "HTTP port for http transport (default: 3000)",
    parseCommanderInt,
  )
  .option(
    "--server-host <host>",
    "Server bind host for http transport (default: 127.0.0.1)",
  )
  .option(
    "--allowed-hosts <hosts>",
    "Comma-separated allowed Host header hostnames for HTTP transport (env: MCP_ALLOWED_HOSTS)",
  )
  .option(
    "--allowed-io-roots <roots>",
    "Comma-separated or JSON array of allowed absolute directory roots for host file I/O (env: ALLOWED_IO_ROOTS)",
  )
  .option(
    "--allow-unauthenticated-network",
    "Explicitly permit binding HTTP transport to a non-loopback address without OAuth or --auth-token",
  )
  .option(
    "--allow-copy-program",
    "Explicitly permit PostgreSQL COPY ... TO/FROM PROGRAM statements (disabled by default)",
  )
  .option(
    "--tool-filter <filter>",
    'Tool filter string (e.g., "readonly", "starter", "-vector,-postgis")',
  )
  .option(
    "--log-level <level>",
    "Log level: debug, info, notice, warning, error, critical, alert, emergency (default: info)",
  )
  .option(
    "--opentelemetry",
    "Enable MCP SDK OpenTelemetry spans, metrics, and _meta trace propagation (env: MCP_OPENTELEMETRY)",
  )
  .option(
    "--metrics-export [format]",
    "Expose Prometheus /metrics endpoint (format: prometheus, env: MCP_METRICS_EXPORT)",
  )
  .option(
    "--metrics-port <port>",
    "Standalone Prometheus HTTP port in stdio mode (default: 9464, env: MCP_METRICS_PORT)",
    parseCommanderInt,
  )
  // OAuth options
  .option("--oauth-enabled, -o", "Enable OAuth 2.1 authentication")
  .option("--oauth-issuer <url>", "Authorization server URL (issuer)")
  .option("--oauth-audience <aud>", "Expected token audience")
  .option(
    "--oauth-jwks-uri <url>",
    "JWKS URI (auto-discovered from issuer if not set)",
  )
  .option(
    "--oauth-resource-uri <url>",
    "Public RFC 9728 resource identifier URI (env: OAUTH_RESOURCE_URI)",
  )
  .option(
    "--oauth-clock-tolerance <seconds>",
    "Clock tolerance in seconds (default: 60)",
    parseCommanderInt,
  )
  .option(
    "--trust-proxy",
    "Trust X-Forwarded-For header for client IP (enable behind reverse proxy)",
  )
  .option(
    "--auth-token <token>",
    "Simple bearer token for HTTP authentication (env: MCP_AUTH_TOKEN)",
  )
  .option(
    "--stateless",
    "Enable stateless HTTP mode (no sessions, no SSE, suitable for serverless)",
  )
  .option(
    "--enable-hsts",
    "Enable HSTS header for HTTP transport (use when behind HTTPS, env: MCP_ENABLE_HSTS)",
  );

registerAuditCliOptions(program, parseCommanderInt).action(runStartAction);
registerCliSubcommands(program);

program.parse();
