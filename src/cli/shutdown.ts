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

/**
 * [SIDE-EFFECT]: Registers process-level `SIGINT`/`SIGTERM` handlers once.
 * [INVARIANT]: `shuttingDown` guarantees single-run execution and invokes `onExit` after ordered server, Code Mode, and adapter teardown.
 */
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
    })().catch((error: unknown) => {
      const rawMsg = error instanceof Error ? error.message : String(error);
      logger.error("Unexpected error during stdio server shutdown", {
        error: sanitizeLogText(rawMsg),
      });
      onExit(1);
    });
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

// [INVARIANT]: Run after httpTransport.stop() and activeSessionServers drain, and before backupManager.flush()/auditLogger.close(),
// so in-flight requests finish auditing while post-stop adapter calls cannot enqueue writes into closing sinks.
export function detachAdapterAuditHooks(
  adapter: PostgresAdapter,
  recordTeardownFailure: (step: string, error: unknown) => void,
): void {
  if (typeof adapter.setAuditLogger === "function") {
    try {
      adapter.setAuditLogger(null);
    } catch (error: unknown) {
      recordTeardownFailure("adapter.setAuditLogger", error);
    }
  }
  if (typeof adapter.setAuditInterceptor === "function") {
    try {
      adapter.setAuditInterceptor(null);
    } catch (error: unknown) {
      recordTeardownFailure("adapter.setAuditInterceptor", error);
    }
  }
  if (typeof adapter.setBackupManager === "function") {
    try {
      adapter.setBackupManager(null);
    } catch (error: unknown) {
      recordTeardownFailure("adapter.setBackupManager", error);
    }
  }
}

async function flushHttpAuditAndMetrics(
  deps: HttpShutdownDeps,
  recordTeardownFailure: (step: string, error: unknown) => void,
): Promise<void> {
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

  detachAdapterAuditHooks(deps.adapter, recordTeardownFailure);
  await flushHttpAuditAndMetrics(deps, recordTeardownFailure);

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

/**
 * [SIDE-EFFECT]: Registers process-level `SIGINT`/`SIGTERM` handlers once.
 * [INVARIANT]: `shuttingDown` guarantees single-run execution and invokes `onExit` after ordered HTTP, audit, Code Mode, and adapter teardown.
 */
export function registerHttpSignalShutdown(
  deps: HttpShutdownDeps,
  onExit: (code: number) => void = (code) => process.exit(code),
): () => void {
  let shuttingDown = false;

  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutting down...");

    void runHttpShutdownSequence(deps).then(onExit, (error: unknown) => {
      const rawMsg = error instanceof Error ? error.message : String(error);
      logger.error("Unexpected error during HTTP server shutdown", {
        error: sanitizeLogText(rawMsg),
      });
      onExit(1);
    });
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  return () => {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  };
}
