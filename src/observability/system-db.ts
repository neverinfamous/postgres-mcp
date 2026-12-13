/**
 * postgres-mcp — SystemDb SQLite Sidecar (`O2`, `O4`)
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
  escapeLikePattern,
  initializeSystemDbSchema,
  mapPersistedResourceRows,
  mapPersistedToolRows,
  mapSqliteRowToAuditEntry,
} from "./system-db-schema.js";
import type {
  MetricSummary,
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
  private readonly stmtCache = new Map<string, Statement>();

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
    try {
      const BetterSqlite3 = (await import("better-sqlite3")).default;
      if (this.config.dbPath !== ":memory:") {
        if (this.config.allowedIoRoots !== undefined) {
          assertSafeIoPath(this.config.dbPath, this.config.allowedIoRoots);
        }
        await mkdir(dirname(this.config.dbPath), {
          recursive: true,
          mode: 0o700,
        });
      }

      const db = new BetterSqlite3(this.config.dbPath);
      this.db = db;

      // [INVARIANT]: Bootstrap ordering — trusted_schema OFF first, busy_timeout before WAL.
      db.pragma("trusted_schema = OFF");
      db.pragma("busy_timeout = 5000");
      db.pragma("journal_mode = WAL");
      db.pragma("synchronous = NORMAL");
      db.pragma("cache_size = -16000");
      db.pragma("temp_store = MEMORY");

      initializeSystemDbSchema(db);
      if (this.config.dbPath !== ":memory:") {
        this.pruneInterval = setInterval(() => {
          this.pruneAsync();
        }, 5 * 60_000);
        this.pruneInterval.unref();
      }
      logger.debug(`SystemDb initialized at ${this.config.dbPath}`);
    } catch (err: unknown) {
      this.closeQuietly();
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
    const stmt = this.prepareCached(`
      INSERT INTO audit_logs (
        timestamp, requestId, tool, caller, category, scope, user, scopesJson,
        durationMs, success, tokenEstimate, error, argsJson, backupPath
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
          e.tokenEstimate ?? null,
          e.error ?? null,
          e.args ? JSON.stringify(e.args) : null,
          e.backup ?? null,
        );
      }
    });
    tx.immediate(entries);
  }

  queryRecentAuditLogs(limit: number): AuditEntry[] {
    const stmt = this.prepareCached(
      "SELECT * FROM audit_logs ORDER BY timestamp DESC, id DESC LIMIT ?",
    );
    const rows: unknown[] = stmt.all(limit);
    return rows.map((r) => mapSqliteRowToAuditEntry(r));
  }

  searchAuditLogs(filters: AuditSearchFilters): {
    entries: AuditEntry[];
    totalCount: number;
  } {
    const { whereSql, params } = this.buildAuditWhereClause(filters);
    const limit = Math.min(Math.max(1, Math.trunc(filters.limit ?? 50)), 1000);
    const offset = Math.max(0, Math.trunc(filters.offset ?? 0));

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
  ): void {
    const db = this.getDb();
    const now = new Date().toISOString();
    const toolStmt = this.prepareCached(`
      INSERT INTO metrics_snapshots (
        timestamp, tool, calls, errors, total_duration_ms, p50, p95, p99,
        input_tokens, output_tokens, categories_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const resStmt = this.prepareCached(`
      INSERT INTO resource_metrics_snapshots (timestamp, uri, reads, read_bytes)
      VALUES (?, ?, ?, ?)
    `);

    db.transaction(() => {
      for (const [tool, s] of tools) {
        if (s.calls === 0) continue;
        toolStmt.run(
          now,
          tool,
          s.calls,
          s.errors,
          s.totalDurationMs,
          s.p50,
          s.p95,
          s.p99,
          s.inputTokens,
          s.outputTokens,
          JSON.stringify(s.errorCategories),
        );
      }
      for (const [uri, r] of resources) {
        if (r.reads === 0) continue;
        resStmt.run(now, uri, r.reads, r.readBytes);
      }
    }).immediate();
  }

  loadLatestMetricsSnapshot(): {
    tools: PersistedToolMetricRow[];
    resources: PersistedResourceMetricRow[];
  } {
    const toolRows: unknown[] = this.prepareCached(`
      SELECT tool, calls, errors, total_duration_ms, p50, p95, p99,
             input_tokens, output_tokens, categories_json
      FROM metrics_snapshots
      WHERE id IN (SELECT MAX(id) FROM metrics_snapshots GROUP BY tool)
    `).all();
    const resRows: unknown[] = this.prepareCached(`
      SELECT uri, reads, read_bytes
      FROM resource_metrics_snapshots
      WHERE id IN (SELECT MAX(id) FROM resource_metrics_snapshots GROUP BY uri)
    `).all();

    return {
      tools: mapPersistedToolRows(toolRows),
      resources: mapPersistedResourceRows(resRows),
    };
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

  private pruneAsync(): void {
    if (!this.db || this.pruneInFlight) return;
    this.pruneInFlight = true;
    const targets = [...SYSTEM_DB_PRUNE_TARGETS];
    let idx = 0;
    let batchCount = 0;

    const runSlice = (): void => {
      this.pruneSliceTimer = null;
      const db = this.db;
      const target = targets[idx];
      if (!db || !target) {
        this.pruneInFlight = false;
        return;
      }
      try {
        const cutoff: unknown = this.prepareCached(
          `SELECT id FROM ${target.table} ORDER BY id DESC LIMIT 1 OFFSET ?`,
        ).get(target.limit);
        if (!isRecord(cutoff) || typeof cutoff["id"] !== "number") {
          idx += 1;
          batchCount = 0;
        } else {
          const delStmt = this.prepareCached(
            `DELETE FROM ${target.table} WHERE id IN (SELECT id FROM ${target.table} WHERE id <= ? LIMIT ${String(PRUNE_BATCH_SIZE)})`,
          );
          const deleted = db
            .transaction((maxId: number) => delStmt.run(maxId).changes)
            .immediate(cutoff["id"]);
          batchCount += 1;
          if (
            deleted < PRUNE_BATCH_SIZE ||
            batchCount >= MAX_PRUNE_BATCHES_PER_TABLE
          ) {
            idx += 1;
            batchCount = 0;
          }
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
