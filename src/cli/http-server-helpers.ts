/**
 * postgres-mcp - HTTP Server Startup Helpers
 */

import { isAbsolute } from "node:path";
import type { PostgresAdapter } from "../adapters/postgresql/index.js";
import {
  ALL_SCOPES,
  OAuthResourceServer,
  TokenValidator,
} from "../auth/index.js";
import {
  AuditLogger,
  BackupManager,
  createAuditInterceptor,
  type AuditConfig,
} from "../audit/index.js";
import { buildServerInstructions } from "../constants/server-instructions.js";
import { parseToolFilter } from "../filtering/tool-filter.js";
import { metrics, type SystemDb } from "../observability/index.js";
import type { loadBundledSkillCatalog } from "../server/bundled-skills.js";
import { PostgresMcpServer } from "../server/mcp-server.js";
import {
  createSnapshotAdapter,
  startBackgroundSystemDb,
} from "../server/observability.js";
import { SubscriptionManager } from "../server/subscription-manager.js";
import { startHealthSubscriptionPoller } from "../server/subscriptions.js";
import {
  HttpTransport,
  type HttpTransportConfig,
} from "../transports/http/index.js";
import {
  ConfigurationError,
  ValidationError,
  type OAuthConfig,
  type ToolFilterConfig,
} from "../types/index.js";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { VERSION } from "../utils/version.js";
import {
  nonEmptyEnv,
  parseStrictCliInt,
  parseStrictEnvBoolean,
  rejectBlankCliOption,
  resolveTrustProxyHopsOption,
} from "./config.js";
import type { ServerCliOptions } from "./server.js";
import {
  registerHttpSignalShutdown,
  runSyncHttpTeardown,
} from "./shutdown.js";
import { resolveAllowedHostsOption } from "./startup-helpers.js";

export interface HttpBindAndIoConfig {
  port: number;
  host: string;
  validIoRoots: string[];
}

/** [BOUNDARY]: Validates `PORT` bounds, blank `--server-host`/`--auth-token`, and mandatory absolute `ALLOWED_IO_ROOTS`. */
export function resolveHttpBindAndIoConfig(
  options: ServerCliOptions,
  env: NodeJS.ProcessEnv = process.env,
): HttpBindAndIoConfig {
  const envPort = nonEmptyEnv(env["PORT"]);
  const port =
    options.port ??
    (envPort !== undefined
      ? parseStrictCliInt(envPort, "PORT", { min: 1, max: 65535 })
      : 3000);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new ValidationError(
      `HTTP port out of valid range (1-65535): ${String(port)}`,
    );
  }
  const host =
    rejectBlankCliOption(options.serverHost, "--server-host") ??
    nonEmptyEnv(env["MCP_HOST"]) ??
    nonEmptyEnv(env["HOST"]) ??
    "127.0.0.1";

  rejectBlankCliOption(options.authToken, "--auth-token");

  const validIoRoots = (options.allowedIoRoots ?? []).map((root) => {
    const trimmed = root.trim();
    if (trimmed === "" || !isAbsolute(trimmed)) {
      throw new ConfigurationError(
        "CRITICAL SECURITY ERROR: Every ALLOWED_IO_ROOTS (--allowed-io-roots) entry must be a non-empty absolute directory path.",
      );
    }
    return trimmed;
  });
  if (validIoRoots.length === 0) {
    throw new ConfigurationError(
      "CRITICAL SECURITY ERROR: HTTP transport requires ALLOWED_IO_ROOTS (--allowed-io-roots) to be configured with at least one absolute directory path.",
    );
  }
  return { port, host, validIoRoots };
}

/** [BOUNDARY]: Fail-closed OAuth 2.1 resource/token validator builder requiring issuer, audience, and jwksUri. */
export function initHttpOAuth(
  oauthConfig: OAuthConfig | undefined,
  host: string,
  port: number,
): {
  resourceServer?: OAuthResourceServer | undefined;
  tokenValidator?: TokenValidator | undefined;
} {
  if (!oauthConfig?.enabled) {
    return {};
  }
  if (!oauthConfig.issuer || !oauthConfig.jwksUri || !oauthConfig.audience) {
    throw new ValidationError(
      "OAuth 2.1 is enabled, but issuer, audience, or jwksUri is missing. Refusing to start unauthenticated HTTP server.",
    );
  }
  const urlHost = host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
  const resourceIdentifier =
    oauthConfig.resourceUri ?? `http://${urlHost}:${String(port)}`;
  return {
    resourceServer: new OAuthResourceServer({
      resource: resourceIdentifier,
      authorizationServers: [oauthConfig.issuer],
      scopesSupported: [...ALL_SCOPES],
    }),
    tokenValidator: new TokenValidator({
      jwksUri: oauthConfig.jwksUri,
      issuer: oauthConfig.issuer,
      audience: oauthConfig.audience,
      clockTolerance: oauthConfig.clockTolerance,
    }),
  };
}

/** [SIDE-EFFECT]: Mutates `adapter` I/O roots and opens shared `AuditLogger`/`BackupManager`/`SystemDb` with rollback on error. */
export async function initSharedHttpAudit(
  adapter: PostgresAdapter,
  allowedIoRoots: readonly string[],
  auditConfig?: AuditConfig,
): Promise<{
  auditLogger: AuditLogger | null;
  backupManager: BackupManager | null;
  systemDb: SystemDb | null;
  systemDbInitPromise: Promise<void> | null;
}> {
  adapter.setAllowedIoRoots(allowedIoRoots);
  if (!auditConfig?.enabled) {
    return {
      auditLogger: null,
      backupManager: null,
      systemDb: null,
      systemDbInitPromise: null,
    };
  }
  const auditLogger = new AuditLogger(auditConfig, allowedIoRoots);
  let backupManager: BackupManager | null = null;
  try {
    if (
      auditConfig.backup?.enabled &&
      auditConfig.logPath.toLowerCase() !== "stderr"
    ) {
      backupManager = new BackupManager(
        auditConfig.backup,
        auditConfig.logPath,
        allowedIoRoots,
      );
      adapter.setBackupManager(backupManager);
    }
    const interceptor = createAuditInterceptor(
      auditLogger,
      backupManager ?? undefined,
      createSnapshotAdapter(adapter),
    );
    adapter.setAuditInterceptor(interceptor);
    adapter.setAuditLogger(auditLogger);
    const sidecar = startBackgroundSystemDb(
      auditConfig,
      auditLogger,
      allowedIoRoots,
    );
    return {
      auditLogger,
      backupManager,
      systemDb: sidecar?.systemDb ?? null,
      systemDbInitPromise: sidecar?.initPromise ?? null,
    };
  } catch (err: unknown) {
    adapter.setAuditLogger(null);
    adapter.setAuditInterceptor(null);
    adapter.setBackupManager(null);
    try {
      await auditLogger.close();
    } catch (closeErr: unknown) {
      const msg =
        closeErr instanceof Error ? closeErr.message : String(closeErr);
      logger.error("Failed to close audit logger after init error", {
        error: sanitizeLogText(msg),
      });
    }
    throw err;
  }
}

/** [BOUNDARY]: Validates blank HTTP flags and defaults `trustProxy` and `allowUnauthenticatedNetwork` to `false`. */
export function buildHttpTransportConfig(
  port: number,
  host: string,
  oauthConfig: OAuthConfig | undefined,
  options: ServerCliOptions,
  resourceServer: ReturnType<typeof initHttpOAuth>["resourceServer"],
  tokenValidator: ReturnType<typeof initHttpOAuth>["tokenValidator"],
  env: NodeJS.ProcessEnv = process.env,
): HttpTransportConfig {
  const resolvedToken =
    rejectBlankCliOption(options.authToken, "--auth-token") ??
    nonEmptyEnv(env["MCP_AUTH_TOKEN"]);
  const allowedHosts = resolveAllowedHostsOption(options.allowedHosts, env);
  const enableHsts =
    options.enableHsts ??
    parseStrictEnvBoolean(env["MCP_ENABLE_HSTS"], "MCP_ENABLE_HSTS");
  const allowUnauthenticatedNetwork =
    options.allowUnauthenticatedNetwork ??
    parseStrictEnvBoolean(
      env["MCP_ALLOW_UNAUTHENTICATED_NETWORK"],
      "MCP_ALLOW_UNAUTHENTICATED_NETWORK",
    ) ??
    false;
  const trustProxyHops = resolveTrustProxyHopsOption(
    options.trustProxyHops,
    env,
  );
  const transportConfig: HttpTransportConfig = {
    port,
    host,
    ...(resolvedToken !== undefined ? { authToken: resolvedToken } : {}),
    stateless: options.stateless ?? false,
    ...(enableHsts !== undefined ? { enableHSTS: enableHsts } : {}),
    publicPaths: oauthConfig?.publicPaths ?? ["/health", "/.well-known/*"],
    trustProxy:
      options.trustProxy ??
      (parseStrictEnvBoolean(env["TRUST_PROXY"], "TRUST_PROXY") ?? false),
    ...(trustProxyHops !== undefined ? { trustProxyHops } : {}),
    ...(allowedHosts !== undefined ? { allowedHosts } : {}),
    allowUnauthenticatedNetwork,
    ...(options.metricsExport === true ||
    options.metricsExport === "prometheus"
      ? { enableMetrics: true }
      : {}),
  };
  if (resourceServer) transportConfig.resourceServer = resourceServer;
  if (tokenValidator) transportConfig.tokenValidator = tokenValidator;
  return transportConfig;
}

export interface HttpSessionFactoryDeps {
  adapter: PostgresAdapter;
  toolFilter: string | undefined;
  precomputedFilter: ToolFilterConfig;
  precomputedInstructions: string;
  stateless: boolean;
  openTelemetry: boolean | undefined;
  auditLogger: AuditLogger | null;
  backupManager: BackupManager | null;
  sharedSkillCatalog: Awaited<ReturnType<typeof loadBundledSkillCatalog>> | null;
  sharedSubscriptionManager: SubscriptionManager;
  activeSessionServers: Set<PostgresMcpServer>;
}

/** [SIDE-EFFECT]: Mutates `activeSessionServers` per session and wraps `transport.onclose` for cleanup. */
export function createHttpTransportInstance(
  transportConfig: HttpTransportConfig,
  deps: HttpSessionFactoryDeps,
): HttpTransport {
  const connectedDbName = deps.adapter.getConnectedDatabaseName();
  const effectiveConfig =
    connectedDbName !== undefined
      ? { ...transportConfig, databaseName: connectedDbName }
      : transportConfig;
  return new HttpTransport(effectiveConfig, async (transport) => {
    const sessionMcpServer = new PostgresMcpServer({
      name: "postgres-mcp",
      version: VERSION,
      adapter: deps.adapter,
      toolFilter: deps.toolFilter,
      precomputedFilter: deps.precomputedFilter,
      precomputedInstructions: deps.precomputedInstructions,
      stateless: deps.stateless,
      openTelemetry: deps.openTelemetry,
      bindGlobalLogger: false,
      sharedAuditLogger: deps.auditLogger,
      sharedBackupManager: deps.backupManager,
      sharedSkillCatalog: deps.sharedSkillCatalog ?? null,
      sharedSubscriptionManager: deps.sharedSubscriptionManager,
    });
    try {
      sessionMcpServer.registerComponents();
      if (!deps.stateless) {
        deps.activeSessionServers.add(sessionMcpServer);
      }
      const origOnClose = transport.onclose;
      let sessionClosed = false;
      transport.onclose = () => {
        if (sessionClosed) return;
        sessionClosed = true;
        origOnClose?.();
        if (!deps.stateless) {
          deps.activeSessionServers.delete(sessionMcpServer);
        }
        void sessionMcpServer.stop().catch((err: unknown) => {
          logger.error("Error stopping closed HTTP session server", {
            error: sanitizeLogText(
              err instanceof Error ? err.message : String(err),
            ),
          });
        });
      };
      try {
        await sessionMcpServer.getMcpServer().connect(transport);
      } catch (connectErr: unknown) {
        transport.onclose = origOnClose;
        throw connectErr;
      }
    } catch (err: unknown) {
      if (!deps.stateless) {
        deps.activeSessionServers.delete(sessionMcpServer);
      }
      await sessionMcpServer.stop().catch((stopErr: unknown) => {
        logger.error("Error stopping HTTP session server after connect failure", {
          error: sanitizeLogText(
            stopErr instanceof Error ? stopErr.message : String(stopErr),
          ),
        });
      });
      throw err;
    }
  });
}

/** [SIDE-EFFECT]: Attaches `adapter` schema listener and starts the health subscription poller timer. */
export function initHttpSubscriptionLifecycle(
  adapter: PostgresAdapter,
  stateless: boolean,
): {
  sharedSubscriptionManager: SubscriptionManager;
  stopHealthPoller: (() => void) | null;
} {
  const sharedSubscriptionManager = new SubscriptionManager();
  if (stateless) {
    return {
      sharedSubscriptionManager,
      stopHealthPoller: null,
    };
  }
  adapter.setSchemaChangeListener((event) => {
    void sharedSubscriptionManager.notifySchemaSubscribers(event);
  });
  const stopHealthPoller = startHealthSubscriptionPoller(
    adapter,
    sharedSubscriptionManager,
  );
  return { sharedSubscriptionManager, stopHealthPoller };
}

/** [SIDE-EFFECT]: Parses tool filter and applies policy via `adapter.setToolFilterPolicy`. */
export function initHttpFilterAndInstructions(
  adapter: PostgresAdapter,
  toolFilter: string | undefined,
): { precomputedFilter: ToolFilterConfig; precomputedInstructions: string } {
  const precomputedFilter = parseToolFilter(toolFilter);
  adapter.setToolFilterPolicy(
    precomputedFilter.enabledTools,
    precomputedFilter.forceReadonlyCodeMode === true,
  );
  return {
    precomputedFilter,
    precomputedInstructions: buildServerInstructions(
      precomputedFilter.enabledTools,
    ),
  };
}

/**
 * [SIDE-EFFECT]: Stops transport and `activeSessionServers`, clears `adapter` hooks, flushes `backupManager`, and closes `auditLogger`/global `metrics` before `systemDb`.
 * Logs sanitized teardown errors without masking the primary startup error.
 */
export async function runHttpStartupRollback(
  deps: {
    httpTransport?: HttpTransport;
    activeSessionServers?: Set<PostgresMcpServer>;
    adapter: PostgresAdapter;
    auditLogger: AuditLogger | null;
    backupManager?: BackupManager | null;
    systemDb: { close(): void } | null;
    systemDbInitPromise: Promise<void> | null;
    stopHealthPoller: (() => void) | null;
    sharedSubscriptionManager: { dispose(): void } | null;
  },
  contextLabel = "HTTP startup rollback",
): Promise<void> {
  const logRollbackError = (step: string, error: unknown): void => {
    logger.error(`Error during ${contextLabel} (${step})`, {
      error: sanitizeLogText(
        error instanceof Error ? error.message : String(error),
      ),
    });
  };
  runSyncHttpTeardown(deps, logRollbackError);
  if (deps.httpTransport) {
    await deps.httpTransport.stop().catch((err: unknown) => {
      logRollbackError("httpTransport.stop", err);
    });
  }
  if (deps.activeSessionServers) {
    const sessionResults = await Promise.allSettled(
      [...deps.activeSessionServers].map((s) => s.stop()),
    );
    for (const res of sessionResults) {
      if (res.status === "rejected") {
        logRollbackError("sessionServer.stop", res.reason);
      }
    }
    deps.activeSessionServers.clear();
  }
  if (deps.systemDbInitPromise) {
    await deps.systemDbInitPromise.catch((err: unknown) => {
      logRollbackError("systemDbInitPromise", err);
    });
  }
  deps.adapter.setAuditLogger(null);
  deps.adapter.setAuditInterceptor(null);
  deps.adapter.setBackupManager(null);
  if (deps.backupManager) {
    await deps.backupManager.flush().catch((err: unknown) => {
      logRollbackError("backupManager.flush", err);
    });
  }
  if (deps.auditLogger) {
    await deps.auditLogger.close().catch((err: unknown) => {
      logRollbackError("auditLogger.close", err);
    });
  }
  try {
    metrics.close();
  } catch (err: unknown) {
    logRollbackError("metrics.close", err);
  }
  if (deps.systemDb) {
    try {
      deps.systemDb.close();
    } catch (err: unknown) {
      logRollbackError("systemDb.close", err);
    }
  }
}

/** [SIDE-EFFECT]: Registers signal handlers, starts HTTP listener, and triggers rollback on startup error. */
export async function startHttpTransportOrCleanup(deps: {
  httpTransport: HttpTransport;
  activeSessionServers: Set<PostgresMcpServer>;
  adapter: PostgresAdapter;
  auditLogger: AuditLogger | null;
  backupManager: BackupManager | null;
  systemDb: SystemDb | null;
  systemDbInitPromise: Promise<void> | null;
  stopHealthPoller: (() => void) | null;
  sharedSubscriptionManager: SubscriptionManager;
}): Promise<void> {
  const unregisterSignals = registerHttpSignalShutdown(deps);
  try {
    await deps.httpTransport.start();
  } catch (err: unknown) {
    unregisterSignals();
    await runHttpStartupRollback(deps, "HTTP startup cleanup");
    throw err;
  }
}
