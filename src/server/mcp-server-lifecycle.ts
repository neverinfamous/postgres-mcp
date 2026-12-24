/**
 * postgres-mcp — MCP Server Audit & Init Lifecycle Helpers
 */

import type { DatabaseAdapter } from "../adapters/database-adapter.js";
import type { AuditLogger, BackupManager } from "../audit/index.js";
import type { SystemDb } from "../observability/system-db.js";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import type { SubscriptionManager } from "./subscription-manager.js";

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
    if (refs.auditLogger !== null) {
      void refs.auditLogger.close().catch((closeErr: unknown) => {
        logger.error("Failed to close audit logger during init rollback", {
          error: sanitizeLogText(
            closeErr instanceof Error ? closeErr.message : String(closeErr),
          ),
        });
      });
    }
    refs.adapter.setAuditLogger(null);
    refs.adapter.setAuditInterceptor(null);
    if (hasSetBackupManager(refs.adapter)) {
      refs.adapter.setBackupManager(null);
    }
    if (refs.systemDb !== null) {
      const db = refs.systemDb;
      const closeDb = (): void => {
        try {
          db.close();
        } catch {
          // Best-effort SQLite close during init rollback
        }
      };
      if (refs.systemDbInitPromise !== null) {
        void refs.systemDbInitPromise.catch(() => undefined).finally(closeDb);
      } else {
        closeDb();
      }
    }
  }
}
