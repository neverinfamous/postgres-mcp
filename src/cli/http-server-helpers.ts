/**
 * postgres-mcp - HTTP Server Startup Helpers
 */

import type { PostgresAdapter } from "../adapters/postgresql/index.js";
import type { AuditLogger, BackupManager } from "../audit/index.js";
import { buildServerInstructions } from "../constants/server-instructions.js";
import { parseToolFilter } from "../filtering/tool-filter.js";
import { metrics, type SystemDb } from "../observability/index.js";
import type { loadBundledSkillCatalog } from "../server/bundled-skills.js";
import { PostgresMcpServer } from "../server/mcp-server.js";
import { SubscriptionManager } from "../server/subscription-manager.js";
import { startHealthSubscriptionPoller } from "../server/subscriptions.js";
import {
  HttpTransport,
  type HttpTransportConfig,
} from "../transports/http/index.js";
import type { ToolFilterConfig } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { VERSION } from "../utils/version.js";
import {
  registerHttpSignalShutdown,
  runSyncHttpTeardown,
} from "./shutdown.js";

export {
  buildHttpTransportConfig,
  initHttpOAuth,
  initSharedHttpAudit,
  resolveHttpBindAndIoConfig,
  type HttpBindAndIoConfig,
} from "./http-server-config.js";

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
