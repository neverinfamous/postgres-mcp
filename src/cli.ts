#!/usr/bin/env node
/**
 * postgres-mcp - CLI Entry Point
 *
 * Command-line interface for the PostgreSQL MCP server.
 * Supports stdio and Streamable HTTP transports with OAuth 2.1 authentication.
 */

import { Command, InvalidArgumentError } from "commander";
import type { PostgresAdapter } from "./adapters/postgresql/index.js";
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
  resolveLogLevelOption,
  resolveMetricsExportOption,
  resolveTransportOption,
  type CliLogLevel,
  type IntBounds,
} from "./cli/config.js";
// Lazily imported inside dispatchConfiguredTransport so --version/--help/--dump-config avoid loading server & transport graphs.
import {
  buildAuditConfigFromOptions,
  registerAuditCliOptions,
  type CliAuditOptions,
} from "./cli/audit-options.js";
import {
  buildEcosystemConfig,
  registerEcosystemCliOptions,
  type CliEcosystemOptions,
} from "./cli/ecosystem-options.js";
import {
  buildRedactedConfigDump,
  resolveCliOptionsWithConfigFile,
} from "./cli/config-file.js";
import { registerCliSubcommands } from "./cli/commands.js";

interface CliOptions extends CliAuditOptions, CliEcosystemOptions {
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

const makeCommanderIntParser =
  (label: string, bounds: IntBounds) =>
  (value: string): number => {
    try {
      return parseStrictCliInt(value, label, bounds);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new InvalidArgumentError(redactInlineSecrets(msg));
    }
  };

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
    cliValue ?? env["MCP_ALLOWED_HOSTS"] ?? env["ALLOWED_HOSTS"];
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
  const resolvedAuthToken = options.authToken ?? process.env["MCP_AUTH_TOKEN"];
  const parsedAllowedHosts = parseAllowedHostsList(options.allowedHosts);
  return {
    ...(metricsExport !== undefined ? { metricsExport } : {}),
    ...(metricsPort !== undefined ? { metricsPort } : {}),
    ...(options.serverHost !== undefined
      ? { metricsHost: options.serverHost }
      : {}),
    ...(parsedAllowedHosts !== undefined
      ? { allowedHosts: parsedAllowedHosts }
      : {}),
    ...(resolvedAuthToken !== undefined ? { authToken: resolvedAuthToken } : {}),
  };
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
    (envMetricsPort !== undefined && envMetricsPort.trim() !== ""
      ? parseStrictCliInt(envMetricsPort, "MCP_METRICS_PORT", {
          min: 1,
          max: 65535,
        })
      : undefined);

  if (transport === "http") {
    const { startHttpServer } = await import("./cli/server.js");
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
  const { startStdioServer } = await import("./cli/server.js");
  await startStdioServer(
    adapter,
    toolFilter,
    auditConfig,
    openTelemetry,
    allowedIoRoots,
    buildStdioMetricsOptions(options, metricsExport, metricsPort),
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

  const { PostgresAdapter } = await import("./adapters/postgresql/index.js");
  const adapter = new PostgresAdapter();

  try {
    applyStartupLogAndEnv(options);
    const dbConfig = buildDatabaseConfig(options);
    const ecosystemConfig = buildEcosystemConfig(options);
    const oauthConfig = await buildOAuthConfig(options);
    adapter.setEcosystemConfig(ecosystemConfig);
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
    const transport = resolveTransportOption(options.transport);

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
    try {
      await adapter.disconnect();
    } catch (disconnectErr: unknown) {
      logger.debug("Ignoring adapter.disconnect() error after startup failure", {
        error: redactInlineSecrets(
          disconnectErr instanceof Error
            ? disconnectErr.message
            : String(disconnectErr),
        ),
      });
    }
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
    makeCommanderIntParser("--pg-port", { min: 1, max: 65535 }),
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
    makeCommanderIntParser("--pool-max", { min: 1, max: 1000 }),
  )
  // Server options
  .option(
    "--transport, -t <type>",
    "Transport type: stdio, http (default: stdio)",
  )
  .option(
    "--port, -p <port>",
    "HTTP port for http transport (default: 3000)",
    makeCommanderIntParser("--port", { min: 1, max: 65535 }),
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
    makeCommanderIntParser("--metrics-port", { min: 1, max: 65535 }),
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
    makeCommanderIntParser("--oauth-clock-tolerance", { min: 0, max: 3600 }),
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

registerEcosystemCliOptions(
  registerAuditCliOptions(program, makeCommanderIntParser),
  makeCommanderIntParser,
).action(runStartAction);
registerCliSubcommands(program);

program.parse();
