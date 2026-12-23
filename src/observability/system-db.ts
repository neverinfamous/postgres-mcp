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
import { logger } from "../utils/logger.js";
import { assertSafeIoPath } from "../utils/security-utils.js";
import { asNumber, isRecord } from "../utils/type-guards.js";
import {
  SYSTEM_DB_PRUNE_TARGETS,
  assertNotSymlink,
  chmodFileNoFollow,
  escapeLikePattern,
  initializeSystemDbSchema,
  mapSqliteRowToAuditEntry,
  preCreateDbFileNoFollow,
} from "./system-db-schema.js";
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

const PRUNE_BATCH_SIZE = 1500;
const MAX_PRUNE_BATCHES_PER_TABLE = 67;

export interface AuditSearchFilters {
  tool?: string | undefined;
  category?: string | undefined;
  success?: boolean | undefined;
  requestId?: string | undefined;
  fromTimestamp?: string | undefined;
  toTimestamp?: string | undefined;
  search?: string | undefined;
  limit?: number | undefined;
  offset?: number | undefined;
}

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
    // [INVARIANT]: Re-check epoch !== this.initEpoch after every await so concurrent close() cannot leak a DB handle or pruneInterval.
    const epoch = ++this.initEpoch;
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
        if (epoch !== this.initEpoch) return;
        await preCreateDbFileNoFollow(this.config.dbPath);
        if (epoch !== this.initEpoch) return;
      }

      const db = new BetterSqlite3(this.config.dbPath);
      this.db = db;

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
          if (this.db === db) this.closeQuietly();
          return;
        }
        this.pruneInterval = setInterval(() => {
          this.pruneAsync();
        }, 5 * 60_000);
        this.pruneInterval.unref();
      }
      logger.debug(`SystemDb initialized at ${this.config.dbPath}`);
    } catch (err: unknown) {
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
      this.db.close();
      this.db = null;
    }
  }

  insertAuditBatch(entries: readonly AuditEntry[]): void {
    const db = this.getDb();
    if (entries.length === 0) return;
    if (!this.insertAuditBatchTx) {
      const stmt = this.prepareCached(`
        INSERT INTO audit_logs (
          timestamp, requestId, tool, caller, category, scope, user, scopesJson,
          durationMs, success, inputTokens, tokenEstimate, error, errorCategory, argsJson, backupPath
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const tx = db.transaction((batch: readonly AuditEntry[]) => {
        for (const e of batch) {
          stmt.run(
            e.timestamp,
            e.requestId,
            e.tool,
            e.caller ?? null,
            e.category,
            e.scope,
            e.user ?? null,
            e.scopes ? JSON.stringify(e.scopes) : null,
            e.durationMs,
            e.success ? 1 : 0,
            e.inputTokens ?? null,
            e.tokenEstimate ?? null,
            e.error ?? null,
            e.errorCategory ?? null,
            e.args ? JSON.stringify(e.args) : null,
            e.backup ?? null,
          );
        }
      });
      this.insertAuditBatchTx = (batch) => {
        tx.immediate(batch);
      };
    }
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
    const { whereSql, params } = this.buildAuditWhereClause(filters);
    const rawLimit =
      typeof filters.limit === "number" && Number.isFinite(filters.limit)
        ? filters.limit
        : 50;
    const rawOffset =
      typeof filters.offset === "number" && Number.isFinite(filters.offset)
        ? filters.offset
        : 0;
    const limit = Math.min(Math.max(1, Math.trunc(rawLimit)), 1000);
    const offset = Math.max(0, Math.trunc(rawOffset));

    if (filters.search) {
      // [INVARIANT]: Single-pass MATERIALIZED CTE avoids scanning audit_logs twice on leading-wildcard LIKE filters while preserving totalCount when offset >= totalCount.
      const singlePassSql = `
        WITH matched AS MATERIALIZED (
          SELECT id, timestamp FROM audit_logs ${whereSql}
        ),
        total AS (SELECT COUNT(*) AS __total_count FROM matched),
        page AS (
          SELECT id FROM matched
          ORDER BY timestamp DESC, id DESC
          LIMIT ? OFFSET ?
        )
        SELECT t.__total_count, a.*
        FROM total t
        LEFT JOIN page p ON 1=1
        LEFT JOIN audit_logs a ON a.id = p.id
        ORDER BY a.timestamp DESC, a.id DESC
      `;
      const rows: unknown[] = this.prepareCached(singlePassSql).all(
        ...params,
        limit,
        offset,
      );
      const first = rows[0];
      const totalCount = isRecord(first) ? asNumber(first["__total_count"]) : 0;
      const entries = rows
        .filter((r) => isRecord(r) && r["id"] !== null && r["id"] !== undefined)
        .map((r) => mapSqliteRowToAuditEntry(r));
      return { entries, totalCount };
    }

    const countRow: unknown = this.prepareCached(
      `SELECT COUNT(*) AS c FROM audit_logs ${whereSql}`,
    ).get(...params);
    const totalCount = isRecord(countRow) ? asNumber(countRow["c"]) : 0;
    if (totalCount === 0 || offset >= totalCount) {
      return { entries: [], totalCount };
    }

    const dataSql = `
      WITH top_ids AS (
        SELECT id FROM audit_logs ${whereSql}
        ORDER BY timestamp DESC, id DESC
        LIMIT ? OFFSET ?
      )
      SELECT a.* FROM top_ids
      CROSS JOIN audit_logs a ON a.id = top_ids.id
      ORDER BY a.timestamp DESC, a.id DESC
    `;
    const rows: unknown[] = this.prepareCached(dataSql).all(
      ...params,
      limit,
      offset,
    );
    return {
      entries: rows.map((r) => mapSqliteRowToAuditEntry(r)),
      totalCount,
    };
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

  private buildAuditWhereClause(filters: AuditSearchFilters): {
    whereSql: string;
    params: unknown[];
  } {
    const clauses: string[] = ["1=1"];
    const params: unknown[] = [];

    if (filters.tool) {
      clauses.push("tool = ?");
      params.push(filters.tool);
    }
    if (filters.category) {
      clauses.push("category = ?");
      params.push(filters.category);
    }
    if (filters.success !== undefined) {
      clauses.push("success = ?");
      params.push(filters.success ? 1 : 0);
    }
    if (filters.requestId) {
      clauses.push("requestId = ?");
      params.push(filters.requestId);
    }
    if (filters.fromTimestamp) {
      clauses.push("timestamp >= ?");
      params.push(filters.fromTimestamp);
    }
    if (filters.toTimestamp) {
      clauses.push("timestamp <= ?");
      params.push(filters.toTimestamp);
    }
    if (filters.search) {
      clauses.push(
        "(tool LIKE ? ESCAPE '\\' OR error LIKE ? ESCAPE '\\' OR argsJson LIKE ? ESCAPE '\\')",
      );
      const pattern = `%${escapeLikePattern(filters.search)}%`;
      params.push(pattern, pattern, pattern);
    }
    return { whereSql: `WHERE ${clauses.join(" AND ")}`, params };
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

  private resolvePruneCutoffId(table: string, limit: number): number | null {
    const countRow: unknown = this.prepareCached(
      `SELECT COUNT(*) AS c FROM ${table}`,
    ).get();
    const rowCount = isRecord(countRow) ? asNumber(countRow["c"]) : 0;
    if (rowCount <= limit) return null;
    const cutoff: unknown = this.prepareCached(
      `SELECT id FROM ${table} ORDER BY id DESC LIMIT 1 OFFSET ?`,
    ).get(limit);
    return isRecord(cutoff) && typeof cutoff["id"] === "number"
      ? cutoff["id"]
      : null;
  }

  private deletePruneBatch(db: Database, table: string, maxId: number): number {
    const delStmt = this.prepareCached(
      `DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE id <= ? LIMIT ${String(PRUNE_BATCH_SIZE)})`,
    );
    return db
      .transaction((cutoffId: number) => delStmt.run(cutoffId).changes)
      .immediate(maxId);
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
          currentCutoffId = this.resolvePruneCutoffId(target.table, target.limit);
        }
        const advanceTarget =
          currentCutoffId === null ||
          this.deletePruneBatch(db, target.table, currentCutoffId) <
            PRUNE_BATCH_SIZE ||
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
          error: err instanceof Error ? err.message : String(err),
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
