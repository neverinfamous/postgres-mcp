/**
 * postgres-mcp — Idempotent Signal Shutdown Handlers (`SIGINT` / `SIGTERM`)
 *
 * Ensures duplicate signals are ignored and `adapter.disconnect()` always runs.
 */

import type { PostgresAdapter } from "../adapters/postgresql/index.js";
import type { AuditLogger, BackupManager } from "../audit/index.js";
import { metrics, type SystemDb } from "../observability/index.js";
import type { PostgresMcpServer } from "../server/mcp-server.js";
import type { SubscriptionManager } from "../server/subscription-manager.js";
import type { HttpTransport } from "../transports/http/index.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { logger } from "../utils/logger.js";

export interface HttpShutdownDeps {
  httpTransport: HttpTransport;
  activeSessionServers: Set<PostgresMcpServer>;
  adapter: PostgresAdapter;
  auditLogger: AuditLogger | null;
  backupManager: BackupManager | null;
  systemDb: SystemDb | null;
  systemDbInitPromise: Promise<void> | null;
  stopHealthPoller: (() => void) | null;
  sharedSubscriptionManager: SubscriptionManager;
}

async function runCodeModeCleanup(
  onError: (error: unknown) => void,
): Promise<void> {
  try {
    const { cleanupCodeMode } = await import(
      "../adapters/postgresql/tools/codemode/index.js"
    );
    cleanupCodeMode();
  } catch (error: unknown) {
    onError(error);
  }
}

export function registerStdioSignalShutdown(
  server: PostgresMcpServer,
  adapter: PostgresAdapter,
  onExit: (code: number) => void = (code) => process.exit(code),
): () => void {
  let shuttingDown = false;

  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutting down...");
    void (async () => {
      let exitCode = 0;
      try {
        await server.stop();
      } catch (error: unknown) {
        exitCode = 1;
        const rawMsg = error instanceof Error ? error.message : String(error);
        logger.error("Error stopping MCP server during shutdown", {
          error: sanitizeLogText(rawMsg),
        });
      }
      await runCodeModeCleanup((error) => {
        exitCode = 1;
        const rawMsg = error instanceof Error ? error.message : String(error);
        logger.error("Error cleaning up Code Mode during shutdown", {
          error: sanitizeLogText(rawMsg),
        });
      });
      try {
        await adapter.disconnect();
      } catch (error: unknown) {
        exitCode = 1;
        const rawMsg = error instanceof Error ? error.message : String(error);
        logger.error("Error disconnecting adapter during shutdown", {
          error: sanitizeLogText(rawMsg),
        });
      }
      onExit(exitCode);
    })();
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return () => {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  };
}

export function runSyncHttpTeardown(
  deps: {
    stopHealthPoller: (() => void) | null;
    adapter: { setSchemaChangeListener(listener: null): void };
    sharedSubscriptionManager: { dispose(): void } | null;
  },
  recordTeardownFailure: (step: string, error: unknown) => void,
): void {
  if (deps.stopHealthPoller !== null) {
    try {
      deps.stopHealthPoller();
    } catch (error: unknown) {
      recordTeardownFailure("stopHealthPoller", error);
    }
  }
  try {
    deps.adapter.setSchemaChangeListener(null);
  } catch (error: unknown) {
    recordTeardownFailure("adapter.setSchemaChangeListener", error);
  }
  if (deps.sharedSubscriptionManager !== null) {
    try {
      deps.sharedSubscriptionManager.dispose();
    } catch (error: unknown) {
      recordTeardownFailure("sharedSubscriptionManager.dispose", error);
    }
  }
}

function detachAdapterAuditHooks(adapter: PostgresAdapter): void {
  if (typeof adapter.setAuditLogger === "function") adapter.setAuditLogger(null);
  if (typeof adapter.setAuditInterceptor === "function") adapter.setAuditInterceptor(null);
  if (typeof adapter.setBackupManager === "function") adapter.setBackupManager(null);
}

async function runHttpShutdownSequence(
  deps: HttpShutdownDeps,
): Promise<number> {
  let exitCode = 0;
  const recordTeardownFailure = (step: string, error: unknown): void => {
    exitCode = 1;
    const rawMsg = error instanceof Error ? error.message : String(error);
    logger.error(`Error during HTTP server shutdown (${step})`, {
      error: sanitizeLogText(rawMsg),
    });
  };

  runSyncHttpTeardown(deps, recordTeardownFailure);

  try {
    await deps.httpTransport.stop();
  } catch (error: unknown) {
    recordTeardownFailure("httpTransport.stop", error);
  }

  try {
    const sessionResults = await Promise.allSettled(
      [...deps.activeSessionServers].map((s) => s.stop()),
    );
    for (const res of sessionResults) {
      if (res.status === "rejected") {
        recordTeardownFailure("sessionServer.stop", res.reason);
      }
    }
    deps.activeSessionServers.clear();
  } catch (error: unknown) {
    recordTeardownFailure("activeSessionServers", error);
  }

  detachAdapterAuditHooks(deps.adapter);

  if (deps.backupManager) {
    try {
      await deps.backupManager.flush();
    } catch (error: unknown) {
      recordTeardownFailure("backupManager.flush", error);
    }
  }

  // [INVARIANT]: Settle systemDbInitPromise and finish auditLogger.close() before systemDb.close() and adapter.disconnect() so buffered audit entries flush cleanly.
  if (deps.systemDbInitPromise) {
    try {
      await deps.systemDbInitPromise;
    } catch (error: unknown) {
      recordTeardownFailure("systemDbInitPromise", error);
    }
  }

  if (deps.auditLogger) {
    try {
      await deps.auditLogger.close();
    } catch (error: unknown) {
      recordTeardownFailure("auditLogger.close", error);
    }
  }

  try {
    metrics.close();
  } catch (error: unknown) {
    recordTeardownFailure("metrics.close", error);
  }
  if (deps.systemDb) {
    try {
      deps.systemDb.close();
    } catch (error: unknown) {
      recordTeardownFailure("systemDb.close", error);
    }
  }

  await runCodeModeCleanup((error) => {
    recordTeardownFailure("cleanupCodeMode", error);
  });

  try {
    await deps.adapter.disconnect();
  } catch (error: unknown) {
    recordTeardownFailure("adapter.disconnect", error);
  }
  return exitCode;
}

export function registerHttpSignalShutdown(
  deps: HttpShutdownDeps,
  onExit: (code: number) => void = (code) => process.exit(code),
): () => void {
  let shuttingDown = false;

  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutting down...");

    void runHttpShutdownSequence(deps).then(onExit);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return () => {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  };
}
