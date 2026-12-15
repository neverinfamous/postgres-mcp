/**
 * postgres-mcp — Idempotent Signal Shutdown Handlers (`SIGINT` / `SIGTERM`)
 *
 * Extracted from server.ts to keep modules below the 500-line ceiling and
 * ensure duplicate signals are ignored and adapter.disconnect() always runs.
 */

import type { PostgresAdapter } from "../adapters/postgresql/index.js";
import type { AuditLogger, BackupManager } from "../audit/index.js";
import { metrics, type SystemDb } from "../observability/index.js";
import type { PostgresMcpServer } from "../server/mcp-server.js";
import type { SubscriptionManager } from "../server/subscription-manager.js";
import type { HttpTransport } from "../transports/http/index.js";
import { redactInlineSecrets } from "../utils/log-sanitizer.js";
import { logger } from "../utils/logger.js";

export interface HttpShutdownDeps {
  httpTransport: HttpTransport;
  activeSessionServers: Set<PostgresMcpServer>;
  adapter: PostgresAdapter;
  auditLogger: AuditLogger | null;
  backupManager: BackupManager | null;
  systemDb: SystemDb | null;
  systemDbInitPromise: Promise<void> | null;
  healthInterval: NodeJS.Timeout | null;
  sharedSubscriptionManager: SubscriptionManager;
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
          error: redactInlineSecrets(rawMsg),
        });
      }
      try {
        await adapter.disconnect();
      } catch (error: unknown) {
        exitCode = 1;
        const rawMsg = error instanceof Error ? error.message : String(error);
        logger.error("Error disconnecting adapter during shutdown", {
          error: redactInlineSecrets(rawMsg),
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

export function registerHttpSignalShutdown(
  deps: HttpShutdownDeps,
  onExit: (code: number) => void = (code) => process.exit(code),
): () => void {
  let shuttingDown = false;

  const shutdown = (): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info("Shutting down...");

    if (deps.healthInterval !== null) {
      clearInterval(deps.healthInterval);
    }
    deps.adapter.setSchemaChangeListener(null);
    deps.sharedSubscriptionManager.dispose();

    void (async () => {
      let exitCode = 0;
      try {
        await deps.httpTransport.stop();
        await Promise.allSettled(
          [...deps.activeSessionServers].map((s) => s.stop()),
        );
        deps.activeSessionServers.clear();
        if (deps.backupManager) await deps.backupManager.flush();
        if (deps.systemDbInitPromise) await deps.systemDbInitPromise;
        if (deps.auditLogger) await deps.auditLogger.close();
      } catch (error: unknown) {
        exitCode = 1;
        const rawMsg = error instanceof Error ? error.message : String(error);
        logger.error("Error during HTTP server shutdown", {
          error: redactInlineSecrets(rawMsg),
        });
      } finally {
        try {
          metrics.close();
        } catch {
          // Best-effort flush/timer teardown
        }
        try {
          if (deps.systemDb) deps.systemDb.close();
        } catch {
          // Best-effort SQLite close
        }
      }
      try {
        await deps.adapter.disconnect();
      } catch (error: unknown) {
        exitCode = 1;
        const rawMsg = error instanceof Error ? error.message : String(error);
        logger.error("Error disconnecting adapter during shutdown", {
          error: redactInlineSecrets(rawMsg),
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
