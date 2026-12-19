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
import { metrics } from "../observability/index.js";
import type { AuditConfig, AuditLogger } from "../audit/index.js";
import type { OAuthConfig, ToolFilterConfig } from "../types/index.js";
import type { HttpTransportConfig } from "../transports/http/index.js";
import { VERSION } from "../utils/version.js";
import {
  buildHttpTransportConfig,
  createHttpTransportInstance,
  initHttpFilterAndInstructions,
  initHttpOAuth,
  initHttpSubscriptionLifecycle,
  initSharedHttpAudit,
  resolveHttpBindAndIoConfig,
  startHttpTransportOrCleanup,
} from "./http-server-helpers.js";
import {
  registerStdioSignalShutdown,
  runSyncHttpTeardown,
} from "./shutdown.js";

export { initHttpOAuth } from "./http-server-helpers.js";

export interface ServerCliOptions {
  port?: number;
  serverHost?: string;
  authToken?: string;
  stateless?: boolean;
  enableHsts?: boolean;
  trustProxy?: boolean;
  allowedHosts?: string;
  allowedIoRoots?: readonly string[];
  allowUnauthenticatedNetwork?: boolean;
  openTelemetry?: boolean;
  metricsExport?: boolean | "prometheus";
}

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
  },
): Promise<void> {
  if (!allowedIoRoots || allowedIoRoots.length === 0) {
    logger.warn(
      "SECURITY WARNING: ALLOWED_IO_ROOTS is empty. Set ALLOWED_IO_ROOTS or --allowed-io-roots to confine host filesystem paths.",
    );
  }
  const server = new PostgresMcpServer({
    name: "postgres-mcp",
    version: VERSION,
    adapter,
    toolFilter,
    auditConfig,
    openTelemetry,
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
  });

  const unregister = registerStdioSignalShutdown(server, adapter);

  try {
    await server.start();
  } catch (err: unknown) {
    unregister();
    await server.stop().catch(() => undefined);
    throw err;
  }
}

async function cleanupHttpStartupRollback(deps: {
  stopHealthPoller: (() => void) | null;
  adapter: PostgresAdapter;
  sharedSubscriptionManager: { dispose(): void } | null;
  systemDbInitPromise: Promise<void> | null;
  systemDb: { close(): void } | null;
  auditLogger: AuditLogger | null;
}): Promise<void> {
  runSyncHttpTeardown(deps, (step, error) => {
    logger.error(`Error during HTTP startup rollback (${step})`, {
      error: sanitizeLogText(
        error instanceof Error ? error.message : String(error),
      ),
    });
  });
  if (deps.systemDbInitPromise) {
    await deps.systemDbInitPromise.catch(() => undefined);
  }
  deps.adapter.setAuditLogger(null);
  deps.adapter.setAuditInterceptor(null);
  deps.adapter.setBackupManager(null);
  if (deps.auditLogger) {
    await deps.auditLogger.close().catch(() => undefined);
  }
  if (deps.systemDb) {
    try {
      deps.systemDb.close();
    } catch {
      // Best-effort SQLite close during startup rollback
    }
  }
  try {
    metrics.close();
  } catch {
    // Best-effort metrics close during startup rollback
  }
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
  port: number;
  host: string;
  validIoRoots: string[];
  transportConfig: HttpTransportConfig;
  stateless: boolean;
  precomputedFilter: ToolFilterConfig;
  precomputedInstructions: string;
  sharedSkillCatalog: Awaited<ReturnType<typeof loadBundledSkillCatalog>> | null;
}> {
  const { port, host, validIoRoots } = resolveHttpBindAndIoConfig(options, env);
  const { resourceServer, tokenValidator } = initHttpOAuth(
    oauthConfig,
    host,
    port,
  );
  const transportConfig = buildHttpTransportConfig(
    port,
    host,
    oauthConfig,
    options,
    resourceServer,
    tokenValidator,
    env,
  );
  const stateless = options.stateless === true;
  const { precomputedFilter, precomputedInstructions } =
    initHttpFilterAndInstructions(adapter, toolFilter);
  preRegisterAdapterCatalog(adapter);
  const sharedSkillCatalog = (await loadBundledSkillCatalog()) ?? null;
  return {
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

export async function startHttpServer(
  adapter: PostgresAdapter,
  toolFilter: string | undefined,
  oauthConfig: OAuthConfig | undefined,
  options: ServerCliOptions,
  auditConfig?: AuditConfig,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const {
    port,
    host,
    validIoRoots,
    transportConfig,
    stateless,
    precomputedFilter,
    precomputedInstructions,
    sharedSkillCatalog,
  } = await prepareHttpServerContext(adapter, toolFilter, oauthConfig, options, env);

  const { auditLogger, backupManager, systemDb, systemDbInitPromise } =
    await initSharedHttpAudit(adapter, validIoRoots, auditConfig);

  let stopHealthPoller: (() => void) | null = null;
  let sharedSubscriptionManager:
    | ReturnType<typeof initHttpSubscriptionLifecycle>["sharedSubscriptionManager"]
    | null = null;
  let transportCleanupHandled = false;

  try {
    const lifecycle = initHttpSubscriptionLifecycle(adapter, stateless);
    stopHealthPoller = lifecycle.stopHealthPoller;
    sharedSubscriptionManager = lifecycle.sharedSubscriptionManager;

    const activeSessionServers = new Set<PostgresMcpServer>();
    const httpTransport = createHttpTransportInstance(transportConfig, {
      adapter,
      toolFilter,
      precomputedFilter,
      precomputedInstructions,
      stateless,
      openTelemetry: options.openTelemetry,
      auditLogger,
      backupManager,
      sharedSkillCatalog,
      sharedSubscriptionManager,
      activeSessionServers,
    });

    try {
      await startHttpTransportOrCleanup({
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
      await cleanupHttpStartupRollback({
        stopHealthPoller,
        adapter,
        sharedSubscriptionManager,
        systemDbInitPromise,
        systemDb,
        auditLogger,
      });
    }
    throw err;
  }

  logHttpServerStarted(host, port, oauthConfig);
}
