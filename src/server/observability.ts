/**
 * postgres-mcp — Server Observability & `SystemDb` Bootstrap
 *
 * Registers `postgres://metrics` and manages non-blocking `SystemDb` SQLite
 * sidecar startup so MCP `initialize` handshakes are never stalled.
 */

import {
  ProtocolError,
  ProtocolErrorCode,
  type McpServer,
} from "@modelcontextprotocol/server";
import type { DatabaseAdapter } from "../adapters/database-adapter.js";
import type {
  AuditConfig,
  AuditLogger,
  SnapshotQueryAdapter,
} from "../audit/index.js";
import { getAuthContext } from "../auth/auth-context.js";
import { isOAuthError } from "../auth/errors.js";
import { authorizeResourceRead } from "../auth/scope-enforcement.js";
import { SystemDb, metrics } from "../observability/index.js";
import { JsonlDeltaLoader } from "../observability/jsonl-loader.js";
import {
  fenceUntrustedContent,
  MAX_ERROR_SCAN_CHARS,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../utils/log-sanitizer.js";
import { logger } from "../utils/logger.js";
import { getResourceIcons } from "../utils/icons.js";
import { stringifyWithTokenEstimate } from "./help-formatters.js";

export function createSnapshotAdapter(
  adapter: DatabaseAdapter,
): SnapshotQueryAdapter {
  return {
    executeQuery: async (sql: string, params?: unknown[]) => {
      const res = await adapter.executeQuery(sql, params);
      return res.rows ? { rows: res.rows } : {};
    },
    describeTable: async (tableName: string, schemaName?: string) => {
      const info = await adapter.describeTable(tableName, schemaName);
      return {
        ...(info.columns
          ? {
              columns: info.columns.map((c) => ({
                name: c.name,
                type: c.type,
                nullable: c.nullable ?? true,
                ...(c.defaultValue !== undefined
                  ? { defaultValue: c.defaultValue }
                  : {}),
              })),
            }
          : {}),
        ...(info.primaryKey !== undefined
          ? { primaryKey: info.primaryKey }
          : {}),
      };
    },
  };
}

export function deriveSystemDbPath(auditLogPath: string): string {
  return auditLogPath.endsWith(".jsonl")
    ? `${auditLogPath.slice(0, -6)}.sqlite`
    : `${auditLogPath}.sqlite`;
}

export function startBackgroundSystemDb(
  auditConfig: AuditConfig,
  auditLogger: AuditLogger,
  allowedIoRoots?: readonly string[],
): { systemDb: SystemDb; initPromise: Promise<void> } | null {
  // [BOUNDARY]: In Split-Path exporter mode (`readPath` set), ingest host
  // telemetry via read-only JSONL delta tailing rather than opening host SQLite
  // WAL `-shm` files across OS/9p boundaries.
  if (auditConfig.readPath) {
    try {
      const loader = new JsonlDeltaLoader(auditConfig.readPath, allowedIoRoots);
      metrics.enableJsonlDeltaSync(loader);
      logger.info("Split-Path JSONL delta telemetry sync enabled", {
        readPath: sanitizeLogText(auditConfig.readPath),
      });
    } catch (err: unknown) {
      logger.error("Failed to initialize Split-Path JSONL delta loader", {
        error: sanitizeLogText(err instanceof Error ? err.message : String(err)),
      });
    }
    auditLogger.disableSqliteQueue();
    return null;
  }

  if (!auditConfig.enabled || auditConfig.logPath.toLowerCase() === "stderr") {
    return null;
  }

  const dbPath = deriveSystemDbPath(auditConfig.logPath);
  const systemDb = new SystemDb({
    dbPath,
    ...(allowedIoRoots !== undefined ? { allowedIoRoots } : {}),
  });

  // [INVARIANT]: Non-blocking async init keeps stdio/HTTP MCP handshakes fast;
  // AuditLogger buffers sqliteQueue entries until setSystemDb() runs.
  const initPromise = systemDb
    .init()
    .then(() => {
      if (!systemDb.isReady()) return;
      auditLogger.setSystemDb(systemDb);
      metrics.setSystemDb(systemDb);
    })
    .catch((err: unknown) => {
      auditLogger.disableSqliteQueue();
      logger.error("Failed to initialize SystemDb SQLite sidecar", {
        error: sanitizeLogText(err instanceof Error ? err.message : String(err)),
      });
    });

  return { systemDb, initPromise };
}

function readMetricsResource(adapter: DatabaseAdapter): {
  contents: { uri: string; mimeType: string; text: string }[];
  ttlMs: number;
  cacheScope: "private";
} {
  const authCtx = getAuthContext();
  if (authCtx?.authenticated) {
    try {
      authorizeResourceRead(
        authCtx,
        "postgres://metrics",
        adapter.getConnectedDatabaseName(),
      );
    } catch (err: unknown) {
      if (isOAuthError(err)) {
        throw new ProtocolError(
          ProtocolErrorCode.InvalidRequest,
          `Forbidden: ${sanitizeLogText(err.message)}`,
        );
      }
      throw err;
    }
  }

  try {
    const summary = metrics.getSummary();
    const text = stringifyWithTokenEstimate(summary);
    metrics.recordResourceRead(
      "postgres://metrics",
      Buffer.byteLength(text, "utf8"),
    );

    return {
      contents: [
        {
          uri: "postgres://metrics",
          mimeType: "application/json",
          text,
        },
      ],
      ttlMs: 0,
      cacheScope: "private" as const,
    };
  } catch (err: unknown) {
    if (err instanceof ProtocolError) {
      throw err;
    }
    const rawMessage = (err instanceof Error ? err.message : String(err)).slice(
      0,
      MAX_ERROR_SCAN_CHARS,
    );
    throw new ProtocolError(
      ProtocolErrorCode.InternalError,
      fenceUntrustedContent(
        sanitizeLogText(redactPgSqlLiterals(rawMessage)),
        4096,
      ),
    );
  }
}

export function registerMetricsResource(
  server: McpServer,
  adapter: DatabaseAdapter,
  quiet = false,
): void {
  metrics.preRegisterResources([
    "postgres://metrics",
    "postgres://help",
    "postgres://audit",
  ]);

  server.registerResource(
    "postgres_metrics",
    "postgres://metrics",
    {
      title: "PostgreSQL MCP Server Metrics",
      description:
        "In-memory and persisted telemetry summary: per-tool calls, errors by category, p50/p95/p99 latency, input/output token estimates, resource read volumes, and HTTP traffic",
      mimeType: "application/json",
      icons: getResourceIcons("postgres://metrics"),
      annotations: { audience: ["user", "assistant"], priority: 0.7 },
      cacheHint: { ttlMs: 0, cacheScope: "private" },
    },
    () => readMetricsResource(adapter),
  );

  if (!quiet) {
    logger.info("Observability resource: postgres://metrics");
  }
}
