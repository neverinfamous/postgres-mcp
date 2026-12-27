/**
 * postgres-mcp — SystemDb SQLite Sidecar
 *
 * Persists structured audit logs and telemetry snapshots in a hardened
 * `better-sqlite3` sidecar (`<auditLogPath>.sqlite` or `:memory:`) with:
 * - Strict PRAGMA bootstrap ordering (`trusted_schema = OFF` -> `busy_timeout` -> `WAL`)
 * - `.immediate()` write transactions
 * - Wildcard-escaped (`ESCAPE '\'`), deferred-join (`WITH top_ids AS (...)`) audit search
 * - `setImmediate`-sliced background retention pruning (`100k` audit, `10k` snapshots)
 */

import type { Database, Statement } from "better-sqlite3";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import type { AuditEntry } from "../audit/types.js";
import { ErrorCategory } from "../types/error-types.js";
import { PostgresMcpError } from "../types/errors.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { logger } from "../utils/logger.js";
import { assertSafeIoPath } from "../utils/security-utils.js";
import {
  SYSTEM_DB_PRUNE_TARGETS,
  assertNotSymlink,
  chmodFileNoFollow,
  ensurePrivateDirMode,
  initializeSystemDbSchema,
  mapSqliteRowToAuditEntry,
  preCreateDbFileNoFollow,
} from "./system-db-schema.js";
import {
  MAX_PRUNE_BATCHES_PER_TABLE,
  PRUNE_BATCH_SIZE,
  createInsertAuditBatchTx,
  deletePruneBatch,
  executeAuditLogSearch,
  resolvePruneCutoffId,
  type AuditSearchFilters,
} from "./system-db-audit-helpers.js";
import {
  loadLatestMetricsSnapshotFromDb,
  queryAuditDeltaRowsFromDb,
  saveMetricsSnapshotToDb,
} from "./system-db-snapshots.js";
import type {
  AuditDeltaRow,
  CacheMetricSummary,
  MetricSummary,
  PersistedCacheMetricRow,
  PersistedResourceMetricRow,
  PersistedToolMetricRow,
  ResourceMetricSummary,
} from "./types.js";

export { mapSqliteRowToAuditEntry } from "./system-db-schema.js";
export type { AuditSearchFilters } from "./system-db-audit-helpers.js";

export interface SystemDbConfig {
  dbPath: string;
  allowedIoRoots?: readonly string[];
}

export class SystemDb {
  private db: Database | null = null;
  private readonly config: SystemDbConfig;
  private pruneInterval: ReturnType<typeof setInterval> | null = null;
  private pruneSliceTimer: ReturnType<typeof setImmediate> | null = null;
  private pruneInFlight = false;
  private initPromise: Promise<void> | null = null;
  private initEpoch = 0;
  private readonly stmtCache = new Map<string, Statement>();
  private insertAuditBatchTx: ((entries: readonly AuditEntry[]) => void) | null =
    null;

  constructor(config: SystemDbConfig) {
    this.config = config;
    if (
      config.dbPath !== ":memory:" &&
      config.allowedIoRoots !== undefined
    ) {
      assertSafeIoPath(config.dbPath, config.allowedIoRoots);
    }
  }

  async init(): Promise<void> {
    if (this.initPromise !== null) return this.initPromise;
    if (this.db !== null) return;
    const promise = this.runInit().finally(() => {
      if (this.initPromise === promise) {
        this.initPromise = null;
      }
    });
    this.initPromise = promise;
    return promise;
  }

  private async runInit(): Promise<void> {
    // [INVARIANT]: Re-check epoch !== this.initEpoch between async init phases and before assigning this.db or starting pruneInterval so concurrent close() cannot leak a DB handle or timer.
    const epoch = ++this.initEpoch;
    let db: Database | null = null;
    try {
      const BetterSqlite3 = (await import("better-sqlite3")).default;
      if (epoch !== this.initEpoch) return;
      if (this.config.dbPath !== ":memory:") {
        const walPath = `${this.config.dbPath}-wal`;
        const shmPath = `${this.config.dbPath}-shm`;
        const dirPath = dirname(this.config.dbPath);
        if (this.config.allowedIoRoots !== undefined) {
          for (const p of [this.config.dbPath, walPath, shmPath]) assertSafeIoPath(p, this.config.allowedIoRoots);
        }
        await Promise.all([dirPath, this.config.dbPath, walPath, shmPath].map((p) => assertNotSymlink(p)));
        if (epoch !== this.initEpoch) return;
        await mkdir(dirPath, { recursive: true, mode: 0o700 });
        await ensurePrivateDirMode(dirPath);
        if (epoch !== this.initEpoch) return;
        await preCreateDbFileNoFollow(this.config.dbPath);
        if (epoch !== this.initEpoch) return;
      }

      db = new BetterSqlite3(this.config.dbPath);

      // [INVARIANT]: Bootstrap ordering — trusted_schema OFF first, busy_timeout before WAL.
      db.pragma("trusted_schema = OFF");
      db.pragma("busy_timeout = 5000");
      db.pragma("journal_mode = WAL");
      db.pragma("synchronous = NORMAL");
      db.pragma("foreign_keys = ON");
      db.pragma("cache_size = -16000");
      db.pragma("temp_store = MEMORY");

      initializeSystemDbSchema(db);
      if (this.config.dbPath !== ":memory:") {
        if (process.platform !== "win32") {
          await chmodFileNoFollow(this.config.dbPath, 0o600);
          await chmodFileNoFollow(`${this.config.dbPath}-wal`, 0o600);
          await chmodFileNoFollow(`${this.config.dbPath}-shm`, 0o600);
        }
        if (epoch !== this.initEpoch) {
          try {
            db.close();
          } catch {
            // Ignore close failure on superseded init
          }
          return;
        }
        this.db = db;
        this.pruneInterval = setInterval(() => {
          this.pruneAsync();
        }, 5 * 60_000);
        this.pruneInterval.unref();
      } else {
        if (epoch !== this.initEpoch) {
          try {
            db.close();
          } catch {
            // Ignore close failure on superseded init
          }
          return;
        }
        this.db = db;
      }
      logger.debug(`SystemDb initialized at ${sanitizeLogText(this.config.dbPath)}`);
    } catch (err: unknown) {
      if (db !== null && this.db !== db) {
        try {
          db.close();
        } catch {
          // Ignore close failure during failed init cleanup
        }
      }
      if (epoch === this.initEpoch) this.closeQuietly();
      throw err;
    }
  }

  getDb(): Database {
    if (!this.db) {
      throw new PostgresMcpError(
        "SystemDb not initialized",
        "INTERNAL_ERROR",
        ErrorCategory.INTERNAL,
      );
    }
    return this.db;
  }

  isReady(): boolean {
    return this.db !== null;
  }

  close(): void {
    this.initEpoch++;
    this.initPromise = null;
    if (this.pruneInterval !== null) {
      clearInterval(this.pruneInterval);
      this.pruneInterval = null;
    }
    if (this.pruneSliceTimer !== null) {
      clearImmediate(this.pruneSliceTimer);
      this.pruneSliceTimer = null;
    }
    this.pruneInFlight = false;
    this.stmtCache.clear();
    this.insertAuditBatchTx = null;
    if (this.db) {
      try {
        this.db.pragma("optimize");
      } catch {
        // Ignore optimize failure on shutdown
      }
      try {
        this.db.close();
      } finally {
        this.db = null;
      }
    }
  }

  insertAuditBatch(entries: readonly AuditEntry[]): void {
    const db = this.getDb();
    if (entries.length === 0) return;
    this.insertAuditBatchTx ??= createInsertAuditBatchTx(db, (sql) =>
      this.prepareCached(sql),
    );
    this.insertAuditBatchTx(entries);
  }

  queryRecentAuditLogs(limit: number): AuditEntry[] {
    const safeLimit = Number.isFinite(limit)
      ? Math.min(Math.max(1, Math.trunc(limit)), 1000)
      : 50;
    const stmt = this.prepareCached(
      "SELECT * FROM audit_logs ORDER BY timestamp DESC, id DESC LIMIT ?",
    );
    const rows: unknown[] = stmt.all(safeLimit);
    return rows.map((r) => mapSqliteRowToAuditEntry(r));
  }

  searchAuditLogs(filters: AuditSearchFilters): {
    entries: AuditEntry[];
    totalCount: number;
  } {
    return executeAuditLogSearch((sql) => this.prepareCached(sql), filters);
  }

  saveMetricsSnapshot(
    tools: ReadonlyMap<string, MetricSummary>,
    resources: ReadonlyMap<string, ResourceMetricSummary>,
    cache?: CacheMetricSummary,
    maxAuditId?: number,
  ): void {
    saveMetricsSnapshotToDb(
      this.getDb(),
      (sql) => this.prepareCached(sql),
      tools,
      resources,
      cache,
      maxAuditId,
    );
  }

  loadLatestMetricsSnapshot(): {
    tools: PersistedToolMetricRow[];
    resources: PersistedResourceMetricRow[];
    cache: PersistedCacheMetricRow | null;
    maxAuditId: number;
  } {
    return loadLatestMetricsSnapshotFromDb(this.getDb(), (sql) =>
      this.prepareCached(sql),
    );
  }

  queryAuditDeltaRows(afterId: number, limit = 1000): AuditDeltaRow[] {
    return queryAuditDeltaRowsFromDb(
      (sql) => this.prepareCached(sql),
      afterId,
      limit,
    );
  }

  private prepareCached(sql: string): Statement {
    const db = this.getDb();
    let stmt = this.stmtCache.get(sql);
    if (!stmt) {
      stmt = db.prepare(sql);
      this.stmtCache.set(sql, stmt);
    }
    return stmt;
  }

  private pruneAsync(): void {
    if (!this.db || this.pruneInFlight) return;
    this.pruneInFlight = true;
    const targets = [...SYSTEM_DB_PRUNE_TARGETS];
    let idx = 0;
    let batchCount = 0;
    let currentCutoffId: number | null | undefined = undefined;

    const runSlice = (): void => {
      this.pruneSliceTimer = null;
      const db = this.db;
      const target = targets[idx];
      if (!db || !target) {
        this.pruneInFlight = false;
        return;
      }
      try {
        if (currentCutoffId === undefined) {
          currentCutoffId = resolvePruneCutoffId(
            (sql) => this.prepareCached(sql),
            target.table,
            target.limit,
          );
        }
        const advanceTarget =
          currentCutoffId === null ||
          deletePruneBatch(
            db,
            (sql) => this.prepareCached(sql),
            target.table,
            currentCutoffId,
          ) < PRUNE_BATCH_SIZE ||
          ++batchCount >= MAX_PRUNE_BATCHES_PER_TABLE;
        if (advanceTarget) {
          idx += 1;
          batchCount = 0;
          currentCutoffId = undefined;
        }
        if (idx < targets.length && this.db !== null) {
          this.pruneSliceTimer = setImmediate(runSlice);
          this.pruneSliceTimer.unref();
        } else {
          this.pruneInFlight = false;
        }
      } catch (err: unknown) {
        this.pruneInFlight = false;
        logger.warn("SystemDb prune slice failed", {
          error: sanitizeLogText(err instanceof Error ? err.message : String(err)),
        });
      }
    };

    this.pruneSliceTimer = setImmediate(runSlice);
    this.pruneSliceTimer.unref();
  }

  private closeQuietly(): void {
    this.stmtCache.clear();
    this.insertAuditBatchTx = null;
    if (this.db) {
      try {
        this.db.close();
      } catch {
        // Ignore close failure
      }
      this.db = null;
    }
  }
}
