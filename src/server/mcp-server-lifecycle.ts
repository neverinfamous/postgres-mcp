/**
 * postgres-mcp — MCP Server Audit & Init Lifecycle Helpers
 */

import type { McpServer } from "@modelcontextprotocol/server";
import type { DatabaseAdapter } from "../adapters/database-adapter.js";
import {
  AuditLogger,
  BackupManager,
  createAuditInterceptor,
  type AuditConfig,
} from "../audit/index.js";
import { metrics, type SystemDb } from "../observability/index.js";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import {
  createSnapshotAdapter,
  startBackgroundSystemDb,
} from "./observability.js";
import { SubscriptionManager } from "./subscription-manager.js";
import {
  setupSubscriptions,
  startHealthSubscriptionPoller,
} from "./subscriptions.js";

export interface OwnedLifecycleRefs {
  adapter: DatabaseAdapter;
  subscriptionManager: SubscriptionManager;
  ownsSubscriptionLifecycle: boolean;
  ownsAuditLifecycle: boolean;
  stopHealthPoller: (() => void) | null;
  auditLogger: AuditLogger | null;
  backupManager: BackupManager | null;
  systemDb: SystemDb | null;
  systemDbInitPromise: Promise<void> | null;
}

export async function runStopStep(
  label: string,
  step: () => void | Promise<void>,
): Promise<void> {
  try {
    await step();
  } catch (error: unknown) {
    logger.error(`Error ${label} during stop`, {
      error: sanitizeLogText(
        error instanceof Error ? error.message : "Unknown error",
      ),
    });
  }
}

export async function closeOwnedAuditResources(
  refs: Pick<
    OwnedLifecycleRefs,
    "backupManager" | "systemDbInitPromise" | "auditLogger"
  >,
): Promise<void> {
  if (refs.backupManager) {
    try {
      await refs.backupManager.flush();
    } catch (error: unknown) {
      logger.error("Error flushing backup manager during stop", {
        error: sanitizeLogText(
          error instanceof Error ? error.message : "Unknown error",
        ),
      });
    }
  }
  // [INVARIANT]: Await SystemDb init before closing auditLogger/systemDb so async initPromise.then() cannot race or attach a closed handle.
  if (refs.systemDbInitPromise !== null) {
    try {
      await refs.systemDbInitPromise;
    } catch (error: unknown) {
      logger.error("Error awaiting SystemDb init during stop", {
        error: sanitizeLogText(
          error instanceof Error ? error.message : "Unknown error",
        ),
      });
    }
  }
  if (refs.auditLogger) {
    try {
      await refs.auditLogger.close();
    } catch (error: unknown) {
      logger.error("Error closing audit logger during stop", {
        error: sanitizeLogText(
          error instanceof Error ? error.message : "Unknown error",
        ),
      });
    }
  }
}

export function hasSetBackupManager(
  adapter: DatabaseAdapter,
): adapter is DatabaseAdapter & {
  setBackupManager: (bm: BackupManager | null) => void;
} {
  return (
    "setBackupManager" in adapter &&
    typeof adapter.setBackupManager === "function"
  );
}

export function rollbackPartialServerInit(refs: OwnedLifecycleRefs): void {
  if (refs.stopHealthPoller !== null) {
    try {
      refs.stopHealthPoller();
    } catch (err: unknown) {
      logger.error("Error stopping health poller during init rollback", {
        error: sanitizeLogText(
          err instanceof Error ? err.message : String(err),
        ),
      });
    }
  }
  if (refs.ownsSubscriptionLifecycle) {
    try {
      refs.adapter.setSchemaChangeListener(null);
    } catch {
      // Best-effort listener clear during init rollback
    }
    try {
      refs.subscriptionManager.dispose();
    } catch {
      // Best-effort subscription dispose during init rollback
    }
  }
  if (refs.ownsAuditLifecycle) {
    if (refs.backupManager !== null) {
      void refs.backupManager.flush().catch(() => {
        // Best-effort backup flush during init rollback
      });
    }
    // [INVARIANT]: Chain close onto initPromise via fire-and-forget .then()/.finally()
    // so rollback never tears down handles while background SQLite/logger init is still in flight.
    let auditCloseDone: Promise<void> = refs.systemDbInitPromise
      ? refs.systemDbInitPromise.catch(() => undefined).then(() => undefined)
      : Promise.resolve();
    if (refs.auditLogger !== null) {
      const auditLogger = refs.auditLogger;
      auditCloseDone = auditCloseDone.then(() =>
        auditLogger.close().catch((closeErr: unknown) => {
          logger.error("Failed to close audit logger during init rollback", {
            error: sanitizeLogText(
              closeErr instanceof Error ? closeErr.message : String(closeErr),
            ),
          });
        }),
      );
    }
    refs.adapter.setAuditLogger(null);
    refs.adapter.setAuditInterceptor(null);
    if (hasSetBackupManager(refs.adapter)) {
      refs.adapter.setBackupManager(null);
    }
    const db = refs.systemDb;
    const closeMetricsAndDb = (): void => {
      try {
        metrics.close();
      } catch (closeErr: unknown) {
        logger.error("Failed to close metrics during init rollback", {
          error: sanitizeLogText(
            closeErr instanceof Error ? closeErr.message : String(closeErr),
          ),
        });
      }
      if (db !== null) {
        try {
          db.close();
        } catch (closeErr: unknown) {
          logger.error("Failed to close SystemDb during init rollback", {
            error: sanitizeLogText(
              closeErr instanceof Error ? closeErr.message : String(closeErr),
            ),
          });
        }
      }
    };
    void auditCloseDone.finally(closeMetricsAndDb);
  }
}

export interface InitSubscriptionParams {
  mcpServer: McpServer;
  adapter: DatabaseAdapter;
  shared: SubscriptionManager | undefined;
  stateless: boolean;
}

export interface InitSubscriptionResult {
  subscriptionManager: SubscriptionManager;
  ownsSubscriptionLifecycle: boolean;
  stopHealthPoller: (() => void) | null;
}

export function initSubscriptionSubsystem(
  params: InitSubscriptionParams,
): InitSubscriptionResult {
  const { mcpServer, adapter, shared, stateless } = params;
  const ownsSubscriptionLifecycle = shared === undefined;
  const mgr = shared ?? new SubscriptionManager(mcpServer);
  let stopHealthPoller: (() => void) | null = null;
  try {
    if (shared === undefined && !stateless) {
      adapter.setSchemaChangeListener((event) => {
        void mgr.notifySchemaSubscribers(event);
      });
      stopHealthPoller = startHealthSubscriptionPoller(adapter, mgr);
    }
    if (!stateless) {
      setupSubscriptions(
        mcpServer,
        mgr,
        () => adapter.getConnectedDatabaseName(),
        { requireSessionId: shared !== undefined },
      );
    }
  } catch (err: unknown) {
    if (stopHealthPoller !== null) {
      try {
        stopHealthPoller();
      } catch (cleanupErr: unknown) {
        logger.error("Error stopping health poller during subscription init rollback", {
          error: sanitizeLogText(
            cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          ),
        });
      }
    }
    if (ownsSubscriptionLifecycle) {
      try {
        adapter.setSchemaChangeListener(null);
      } catch (cleanupErr: unknown) {
        logger.error("Error clearing schema change listener during subscription init rollback", {
          error: sanitizeLogText(
            cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          ),
        });
      }
      try {
        mgr.dispose();
      } catch (cleanupErr: unknown) {
        logger.error("Error disposing subscription manager during subscription init rollback", {
          error: sanitizeLogText(
            cleanupErr instanceof Error ? cleanupErr.message : String(cleanupErr),
          ),
        });
      }
    }
    throw err;
  }
  return {
    subscriptionManager: mgr,
    ownsSubscriptionLifecycle,
    stopHealthPoller,
  };
}

export interface InitAuditParams {
  adapter: DatabaseAdapter;
  auditConfig?: AuditConfig | undefined;
  allowedIoRoots?: readonly string[] | undefined;
  sharedAuditLogger?: AuditLogger | null | undefined;
  sharedBackupManager?: BackupManager | null | undefined;
}

export interface InitAuditResult {
  auditLogger: AuditLogger | null;
  backupManager: BackupManager | null;
  systemDb: SystemDb | null;
  systemDbInitPromise: Promise<void> | null;
  ownsAuditLifecycle: boolean;
}

export function initAuditSubsystem(params: InitAuditParams): InitAuditResult {
  const {
    adapter,
    auditConfig,
    allowedIoRoots,
    sharedAuditLogger,
    sharedBackupManager,
  } = params;
  // [BOUNDARY]: `!== undefined` intentionally catches explicit `null` so per-session HTTP servers never spawn duplicate AuditLogger/SystemDb instances.
  if (sharedAuditLogger !== undefined) {
    return {
      auditLogger: sharedAuditLogger,
      backupManager: sharedBackupManager ?? null,
      systemDb: null,
      systemDbInitPromise: null,
      ownsAuditLifecycle: false,
    };
  }
  if (!auditConfig?.enabled) {
    return {
      auditLogger: null,
      backupManager: null,
      systemDb: null,
      systemDbInitPromise: null,
      ownsAuditLifecycle: false,
    };
  }

  const auditLogger = new AuditLogger(auditConfig, allowedIoRoots);
  let backupManager: BackupManager | null = null;
  let sidecar: ReturnType<typeof startBackgroundSystemDb> = null;
  try {
    adapter.setAuditLogger(auditLogger);

    if (
      auditConfig.backup?.enabled &&
      auditConfig.logPath.toLowerCase() !== "stderr"
    ) {
      backupManager = new BackupManager(
        auditConfig.backup,
        auditConfig.logPath,
        allowedIoRoots,
      );
      if (hasSetBackupManager(adapter)) {
        adapter.setBackupManager(backupManager);
      }
    }

    const interceptor = createAuditInterceptor(
      auditLogger,
      backupManager ?? undefined,
      createSnapshotAdapter(adapter),
    );
    adapter.setAuditInterceptor(interceptor);
    sidecar = startBackgroundSystemDb(
      auditConfig,
      auditLogger,
      allowedIoRoots,
    );
    logger.info("Audit logging enabled", {
      path: sanitizeLogText(auditConfig.logPath),
      redact: auditConfig.redact,
      backup: auditConfig.backup?.enabled ?? false,
      backupData: auditConfig.backup?.includeData ?? false,
    });
  } catch (err: unknown) {
    rollbackPartialAuditInit(adapter, auditLogger, sidecar);
    throw err;
  }
  return {
    auditLogger,
    backupManager,
    systemDb: sidecar?.systemDb ?? null,
    systemDbInitPromise: sidecar?.initPromise ?? null,
    ownsAuditLifecycle: true,
  };
}

function rollbackPartialAuditInit(
  adapter: DatabaseAdapter,
  auditLogger: AuditLogger,
  sidecar: ReturnType<typeof startBackgroundSystemDb>,
): void {
  // [INVARIANT]: Chain close onto initPromise (see rollbackPartialServerInit) to avoid mid-init teardown.
  const initSettled: Promise<void> = sidecar
    ? sidecar.initPromise.catch(() => undefined).then(() => undefined)
    : Promise.resolve();
  const auditCloseDone = initSettled.then(() =>
    auditLogger.close().catch((closeErr: unknown) => {
      logger.error("Failed to close audit logger during init rollback", {
        error: sanitizeLogText(
          closeErr instanceof Error ? closeErr.message : String(closeErr),
        ),
      });
    }),
  );
  adapter.setAuditLogger(null);
  adapter.setAuditInterceptor(null);
  if (hasSetBackupManager(adapter)) {
    adapter.setBackupManager(null);
  }
  const db = sidecar?.systemDb ?? null;
  const closeMetricsAndDb = (): void => {
    try {
      metrics.close();
    } catch (closeErr: unknown) {
      logger.error("Failed to close metrics during init rollback", {
        error: sanitizeLogText(
          closeErr instanceof Error ? closeErr.message : String(closeErr),
        ),
      });
    }
    if (db !== null) {
      try {
        db.close();
      } catch (closeErr: unknown) {
        logger.error("Failed to close SystemDb during init rollback", {
          error: sanitizeLogText(
            closeErr instanceof Error ? closeErr.message : String(closeErr),
          ),
        });
      }
    }
  };
  void auditCloseDone.finally(closeMetricsAndDb);
}
