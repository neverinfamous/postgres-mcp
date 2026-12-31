/**
 * postgres-mcp - CLI Server Starters
 *
 * Functions to start the MCP server with stdio or HTTP transport.
 * HTTP transport instantiates an isolated `PostgresMcpServer` per session/request
 * over a shared `PostgresAdapter` and fail-closes OAuth 2.1 initialization.
 */

import type { PostgresAdapter } from "../adapters/postgresql/index.js";
import { PostgresMcpServer } from "../server/mcp-server.js";
import { loadBundledSkillCatalog } from "../server/bundled-skills.js";
import { preRegisterAdapterCatalog } from "../adapters/mcp-metrics-helpers.js";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import type { AuditConfig, AuditLogger, BackupManager } from "../audit/index.js";
import type { OAuthConfig, ToolFilterConfig } from "../types/index.js";
import type { HttpTransportConfig } from "../transports/http/index.js";
import { VERSION } from "../utils/version.js";
import type * as HttpServerHelpersModule from "./http-server-helpers.js";
import { registerStdioSignalShutdown } from "./shutdown.js";

type HttpServerHelpers = typeof HttpServerHelpersModule;

export interface ServerCliOptions {
  port?: number;
  serverHost?: string;
  authToken?: string;
  stateless?: boolean;
  enableHsts?: boolean;
  trustProxy?: boolean;
  trustProxyHops?: number;
  allowedHosts?: string;
  allowedIoRoots?: readonly string[];
  allowUnauthenticatedNetwork?: boolean;
  openTelemetry?: boolean;
  metricsExport?: boolean | "prometheus";
}

/** [SIDE-EFFECT]: Registers stdio signal handlers and starts `PostgresMcpServer`; unregisters and stops on failure. */
export async function startStdioServer(
  adapter: PostgresAdapter,
  toolFilter?: string,
  auditConfig?: AuditConfig,
  openTelemetry?: boolean,
  allowedIoRoots?: readonly string[],
  metricsOptions?: {
    metricsExport?: boolean | "prometheus";
    metricsPort?: number;
    metricsHost?: string;
    allowedHosts?: string[];
    authToken?: string;
    allowUnauthenticatedNetwork?: boolean;
  },
): Promise<void> {
  if (!allowedIoRoots || allowedIoRoots.length === 0) {
    logger.warn(
      "SECURITY WARNING: ALLOWED_IO_ROOTS is empty. Set ALLOWED_IO_ROOTS or --allowed-io-roots to confine host filesystem paths.",
    );
  }
  const sharedSkillCatalog = (await loadBundledSkillCatalog()) ?? null;
  const server = new PostgresMcpServer({
    name: "postgres-mcp",
    version: VERSION,
    adapter,
    toolFilter,
    auditConfig,
    openTelemetry,
    sharedSkillCatalog,
    ...(allowedIoRoots !== undefined ? { allowedIoRoots } : {}),
    ...(metricsOptions?.metricsExport !== undefined
      ? { metricsExport: metricsOptions.metricsExport }
      : {}),
    ...(metricsOptions?.metricsPort !== undefined
      ? { metricsPort: metricsOptions.metricsPort }
      : {}),
    ...(metricsOptions?.metricsHost !== undefined
      ? { metricsHost: metricsOptions.metricsHost }
      : {}),
    ...(metricsOptions?.allowedHosts !== undefined
      ? { allowedHosts: metricsOptions.allowedHosts }
      : {}),
    ...(metricsOptions?.authToken !== undefined
      ? { authToken: metricsOptions.authToken }
      : {}),
    ...(metricsOptions?.allowUnauthenticatedNetwork !== undefined
      ? { allowUnauthenticatedNetwork: metricsOptions.allowUnauthenticatedNetwork }
      : {}),
  });

  const unregister = registerStdioSignalShutdown(server, adapter);

  try {
    await server.start();
  } catch (err: unknown) {
    unregister();
    await server.stop().catch((stopErr: unknown) => {
      logger.error("Error stopping MCP server after startup failure", {
        error: sanitizeLogText(
          stopErr instanceof Error ? stopErr.message : String(stopErr),
        ),
      });
    });
    throw err;
  }
}

async function cleanupHttpStartupRollback(
  runHttpStartupRollback: HttpServerHelpers["runHttpStartupRollback"],
  deps: {
    stopHealthPoller: (() => void) | null;
    adapter: PostgresAdapter;
    sharedSubscriptionManager: { dispose(): void } | null;
    systemDbInitPromise: Promise<void> | null;
    systemDb: { close(): void } | null;
    auditLogger: AuditLogger | null;
    backupManager: BackupManager | null;
  },
): Promise<void> {
  await runHttpStartupRollback(deps, "HTTP startup rollback");
}

function logHttpServerStarted(
  host: string,
  port: number,
  oauthConfig: OAuthConfig | undefined,
): void {
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  logger.info(`PostgreSQL MCP Server started on http://${urlHost}:${String(port)}`);
  if (oauthConfig?.enabled) {
    logger.info(
      "OAuth 2.1 protected resource metadata available at /.well-known/oauth-protected-resource",
    );
  }
}

async function prepareHttpServerContext(
  adapter: PostgresAdapter,
  toolFilter: string | undefined,
  oauthConfig: OAuthConfig | undefined,
  options: ServerCliOptions,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  httpHelpers: HttpServerHelpers;
  port: number;
  host: string;
  validIoRoots: string[];
  transportConfig: HttpTransportConfig;
  stateless: boolean;
  precomputedFilter: ToolFilterConfig;
  precomputedInstructions: string;
  sharedSkillCatalog: Awaited<ReturnType<typeof loadBundledSkillCatalog>> | null;
}> {
  // [AGENT-HINT]: Keep dynamic import so HTTP transport and ../auth/index.js (jose) stay unloaded on stdio starts.
  const httpHelpers = await import("./http-server-helpers.js");
  const { port, host, validIoRoots } = httpHelpers.resolveHttpBindAndIoConfig(options, env);
  const { resourceServer, tokenValidator } = httpHelpers.initHttpOAuth(
    oauthConfig,
    host,
    port,
  );
  const transportConfig = httpHelpers.buildHttpTransportConfig(
    port,
    host,
    oauthConfig,
    options,
    resourceServer,
    tokenValidator,
    env,
  );
  transportConfig.databaseName ??= adapter.getConnectedDatabaseName();
  const stateless = options.stateless === true;
  const { precomputedFilter, precomputedInstructions } =
    httpHelpers.initHttpFilterAndInstructions(adapter, toolFilter);
  preRegisterAdapterCatalog(adapter);
  const sharedSkillCatalog = (await loadBundledSkillCatalog()) ?? null;
  return {
    httpHelpers,
    port,
    host,
    validIoRoots,
    transportConfig,
    stateless,
    precomputedFilter,
    precomputedInstructions,
    sharedSkillCatalog,
  };
}

/** [BOUNDARY]: Validates HTTP bind/OAuth/IO roots before mutating `adapter`. [SIDE-EFFECT]: Starts HTTP listener and rolls back on error. */
export async function startHttpServer(
  adapter: PostgresAdapter,
  toolFilter: string | undefined,
  oauthConfig: OAuthConfig | undefined,
  options: ServerCliOptions,
  auditConfig?: AuditConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const ctx = await prepareHttpServerContext(adapter, toolFilter, oauthConfig, options, env);
  const { httpHelpers, port, host, validIoRoots, transportConfig, stateless } = ctx;
  const { auditLogger, backupManager, systemDb, systemDbInitPromise } =
    await httpHelpers.initSharedHttpAudit(adapter, validIoRoots, auditConfig);

  let stopHealthPoller: (() => void) | null = null;
  let sharedSubscriptionManager:
    | ReturnType<HttpServerHelpers["initHttpSubscriptionLifecycle"]>["sharedSubscriptionManager"]
    | null = null;
  let transportCleanupHandled = false;

  try {
    const lifecycle = httpHelpers.initHttpSubscriptionLifecycle(adapter, stateless);
    stopHealthPoller = lifecycle.stopHealthPoller;
    sharedSubscriptionManager = lifecycle.sharedSubscriptionManager;

    const activeSessionServers = new Set<PostgresMcpServer>();
    const httpTransport = httpHelpers.createHttpTransportInstance(transportConfig, {
      adapter,
      toolFilter,
      precomputedFilter: ctx.precomputedFilter,
      precomputedInstructions: ctx.precomputedInstructions,
      stateless,
      openTelemetry: options.openTelemetry,
      auditLogger,
      backupManager,
      sharedSkillCatalog: ctx.sharedSkillCatalog,
      sharedSubscriptionManager,
      activeSessionServers,
    });

    try {
      await httpHelpers.startHttpTransportOrCleanup({
        httpTransport,
        activeSessionServers,
        adapter,
        auditLogger,
        backupManager,
        systemDb,
        systemDbInitPromise,
        stopHealthPoller,
        sharedSubscriptionManager,
      });
    } catch (transportErr: unknown) {
      transportCleanupHandled = true;
      throw transportErr;
    }
  } catch (err: unknown) {
    if (!transportCleanupHandled) {
      await cleanupHttpStartupRollback(httpHelpers.runHttpStartupRollback, {
        stopHealthPoller,
        adapter,
        sharedSubscriptionManager,
        systemDbInitPromise,
        systemDb,
        auditLogger,
        backupManager,
      });
    }
    throw err;
  }

  logHttpServerStarted(host, port, oauthConfig);
}
