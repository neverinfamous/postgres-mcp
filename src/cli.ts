#!/usr/bin/env node
/**
 * postgres-mcp - CLI Entry Point
 *
 * Command-line interface for the PostgreSQL MCP server.
 * Supports stdio and Streamable HTTP transports with OAuth 2.1 authentication.
 */

import { Command, InvalidArgumentError } from "commander";
import { logger } from "./utils/logger.js";
import { VERSION } from "./utils/version.js";
import { sanitizeLogText } from "./utils/log-sanitizer.js";
import { buildOAuthConfig, type IntBounds } from "./cli/config.js";
import {
  TRUST_PROXY_HOPS_BOUNDS,
  getInvalidRawCliPathReason,
  nonEmptyEnv,
  parseStrictCliInt,
} from "./cli/option-parsers.js";
import { registerAuditCliOptions } from "./cli/audit-options.js";
import { registerEcosystemCliOptions } from "./cli/ecosystem-options-cli.js";
import { registerCliSubcommands } from "./cli/commands.js";
import {
  dispatchConfiguredTransport,
  validateStartupOptions,
  type CliOptions,
  type ValidatedStartupConfig,
} from "./cli/startup-helpers.js";

const makeCommanderIntParser =
  (label: string, bounds: IntBounds) =>
  (value: string): number => {
    try {
      return parseStrictCliInt(value, label, bounds);
    } catch (error: unknown) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new InvalidArgumentError(sanitizeLogText(msg));
    }
  };

// [INVARIANT]: Bypass logger level gating so --log-level critical/alert/emergency cannot suppress exit-1 startup errors.
function writeFatalStartupError(label: string, error: unknown): void {
  const rawMsg = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${label}: ${sanitizeLogText(rawMsg)}\n`);
}

async function resolveStartupOptionsOrExit(
  rawOptions: CliOptions,
  command: Command,
): Promise<CliOptions | null> {
  try {
    let options = rawOptions;
    // [INVARIANT]: Check raw MCP_CONFIG_FILE before nonEmptyEnv() trims so control-char-only or >4096-char values fail closed.
    const rawEnvConfigPath = process.env["MCP_CONFIG_FILE"];
    if (rawOptions.config === undefined && rawEnvConfigPath !== undefined) {
      const invalidReason = getInvalidRawCliPathReason(rawEnvConfigPath);
      if (invalidReason !== undefined) {
        throw new Error(`Invalid MCP_CONFIG_FILE file path: ${invalidReason}`);
      }
    }
    if (
      rawOptions.config !== undefined ||
      nonEmptyEnv(rawEnvConfigPath) !== undefined
    ) {
      // [INVARIANT]: Keep config-file.js dynamically imported so --help/--version/info skip loading yaml/Zod unless a config file is configured.
      const { resolveCliOptionsWithConfigFile } = await import(
        "./cli/config-file.js"
      );
      options = resolveCliOptionsWithConfigFile(
        rawOptions,
        (name) => command.getOptionValueSource(name) === "cli",
      );
    }
    if (options.dumpConfig === true) {
      const { buildRedactedConfigDump } = await import("./cli/config-dump.js");
      const dump = buildRedactedConfigDump(options);
      process.stdout.write(`${JSON.stringify(dump, null, 2)}\n`);
      return null;
    }
    return options;
  } catch (error: unknown) {
    writeFatalStartupError("Configuration error", error);
    process.exitCode = 1;
    return null;
  }
}

async function runStartAction(
  rawOptions: CliOptions,
  command: Command,
): Promise<void> {
  const options = await resolveStartupOptionsOrExit(rawOptions, command);
  if (options === null) return;

  // Validate all CLI/env/transport/HTTP options BEFORE opening OAuth or DB connections.
  let validated: ValidatedStartupConfig;
  try {
    validated = await validateStartupOptions(options);
  } catch (error: unknown) {
    writeFatalStartupError("Configuration error", error);
    process.exitCode = 1;
    return;
  }

  const { PostgresAdapter } = await import("./adapters/postgresql/index.js");
  const adapter = new PostgresAdapter();

  try {
    const oauthConfig = await buildOAuthConfig(options);
    adapter.setEcosystemConfig(validated.ecosystemConfig);
    await adapter.connect(validated.dbConfig);

    if (oauthConfig?.enabled) {
      logger.info("OAuth 2.1 authentication enabled", {
        issuer: oauthConfig.issuer,
      });
    }

    await dispatchConfiguredTransport({
      transport: validated.transport,
      adapter,
      toolFilter: validated.toolFilter,
      oauthConfig,
      options,
      auditConfig: validated.auditConfig,
      openTelemetry: validated.openTelemetry,
      allowedIoRoots: validated.allowedIoRoots,
      metricsExport: validated.metricsExport,
      metricsPort: validated.metricsPort,
    });
  } catch (error: unknown) {
    writeFatalStartupError("Failed to start server", error);
    try {
      await adapter.disconnect();
    } catch (disconnectErr: unknown) {
      logger.debug("Ignoring adapter.disconnect() error after startup failure", {
        error: sanitizeLogText(
          disconnectErr instanceof Error
            ? disconnectErr.message
            : String(disconnectErr),
        ),
      });
    }
    process.exitCode = 1;
    return;
  }
}

const program = new Command();
program.configureOutput({
  outputError: (str, write) => {
    write(`${sanitizeLogText(str).trimEnd()}\n`);
  },
});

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
    "-t, --transport <type>",
    "Transport type: stdio, http (default: stdio)",
  )
  .option(
    "-p, --port <port>",
    "HTTP port for http transport (default: 3000)",
    makeCommanderIntParser("--port", { min: 1, max: 65535 }),
  )
  .option(
    "--server-host <host>",
    "Server bind host for http transport and stdio /metrics (default: 127.0.0.1)",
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
    "Explicitly permit binding HTTP transport (without OAuth or --auth-token) or stdio /metrics (without --auth-token) to a non-loopback address",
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
  .option("-o, --oauth-enabled", "Enable OAuth 2.1 authentication")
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
  // HTTP auth & transport options
  .option(
    "--trust-proxy",
    "Trust X-Forwarded-For header for client IP (enable behind reverse proxy)",
  )
  .option(
    "--trust-proxy-hops <hops>",
    "Number of trusted reverse-proxy hops for X-Forwarded-For clamping (1-100, env: TRUST_PROXY_HOPS)",
    makeCommanderIntParser("--trust-proxy-hops", TRUST_PROXY_HOPS_BOUNDS),
  )
  .option(
    "--auth-token <token>",
    "Simple bearer token for HTTP and stdio /metrics authentication (env: MCP_AUTH_TOKEN)",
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

void program.parseAsync().catch((error: unknown) => {
  const rawMsg = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${sanitizeLogText(rawMsg)}\n`);
  process.exitCode = 1;
});
