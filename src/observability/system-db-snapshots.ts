/**
 * postgres-mcp — SystemDb Snapshot & Audit Watermark Helpers
 *
 * Snapshot persistence and narrow-projection cross-process watermark queries.
 */

import type { Database, Statement } from "better-sqlite3";
import { asNumber, asOptionalString, asString, isRecord } from "../utils/type-guards.js";
import {
  mapPersistedCacheRow,
  mapPersistedResourceRows,
  mapPersistedToolRows,
} from "./system-db-schema.js";
import type {
  AuditDeltaRow,
  CacheMetricSummary,
  MetricSummary,
  PersistedCacheMetricRow,
  PersistedResourceMetricRow,
  PersistedToolMetricRow,
  ResourceMetricSummary,
} from "./types.js";

export type PrepareCachedFn = (sql: string) => Statement;

function toSafeInt(v: number): number {
  return Number.isFinite(v) ? Math.trunc(v) : 0;
}

function toSafeReal(v: number): number {
  return Number.isFinite(v) ? v : 0;
}

export function saveMetricsSnapshotToDb(
  db: Database,
  prepareCached: PrepareCachedFn,
  tools: ReadonlyMap<string, MetricSummary>,
  resources: ReadonlyMap<string, ResourceMetricSummary>,
  cache?: CacheMetricSummary,
  maxAuditId?: number,
): void {
  const now = new Date().toISOString();
  const toolStmt = prepareCached(`
    INSERT INTO metrics_snapshots (
      timestamp, tool, calls, errors, total_duration_ms, p50, p95, p99,
      input_tokens, output_tokens, categories_json
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const resStmt = prepareCached(`
    INSERT INTO resource_metrics_snapshots (timestamp, uri, reads, read_bytes)
    VALUES (?, ?, ?, ?)
  `);
  const cacheStmt = prepareCached(`
    INSERT INTO cache_metrics_snapshots (timestamp, hits, misses, items, evictions)
    VALUES (?, ?, ?, ?, ?)
  `);

  db.transaction(() => {
    for (const [tool, s] of tools) {
      if (s.calls === 0) continue;
      toolStmt.run(
        now,
        tool,
        toSafeInt(s.calls),
        toSafeInt(s.errors),
        toSafeReal(s.totalDurationMs),
        toSafeInt(s.p50),
        toSafeInt(s.p95),
        toSafeInt(s.p99),
        toSafeInt(s.inputTokens),
        toSafeInt(s.outputTokens),
        JSON.stringify(s.errorCategories),
      );
    }
    for (const [uri, r] of resources) {
      if (r.reads === 0) continue;
      resStmt.run(now, uri, toSafeInt(r.reads), toSafeInt(r.readBytes));
    }
    if (
      cache !== undefined &&
      (cache.hits > 0 || cache.misses > 0 || cache.evictions > 0 || cache.items > 0)
    ) {
      cacheStmt.run(
        now,
        toSafeInt(cache.hits),
        toSafeInt(cache.misses),
        toSafeInt(cache.items),
        toSafeInt(cache.evictions),
      );
    }
    // [INVARIANT]: When the caller supplies a synced watermark (`maxAuditId > 0`),
    // persist it directly so flushing never jumps past un-synced sibling `audit_logs`
    // rows. On initial bootstrap (`0` or omitted), fall back to `MAX(id)` so
    // pre-existing rows are not replayed on top of the first hydrated snapshot.
    if (
      typeof maxAuditId === "number" &&
      Number.isFinite(maxAuditId) &&
      maxAuditId > 0
    ) {
      prepareCached(`
        INSERT INTO snapshot_meta (id, max_audit_id)
        VALUES (1, ?)
        ON CONFLICT(id) DO UPDATE SET max_audit_id = excluded.max_audit_id
      `).run(Math.trunc(maxAuditId));
    } else {
      prepareCached(`
        INSERT INTO snapshot_meta (id, max_audit_id)
        VALUES (1, (SELECT COALESCE(MAX(id), 0) FROM audit_logs))
        ON CONFLICT(id) DO UPDATE SET max_audit_id = excluded.max_audit_id
      `).run();
    }
  }).immediate();
}

export function loadLatestMetricsSnapshotFromDb(
  db: Database,
  prepareCached: PrepareCachedFn,
): {
  tools: PersistedToolMetricRow[];
  resources: PersistedResourceMetricRow[];
  cache: PersistedCacheMetricRow | null;
  maxAuditId: number;
} {
  // [INVARIANT]: Read snapshot rows and snapshot_meta.max_audit_id together so
  // subsequent syncFromDb() watermark polling never replays hydrated rows.
  return db.transaction(() => {
    const toolRows: unknown[] = prepareCached(`
      SELECT m.tool, m.calls, m.errors, m.total_duration_ms, m.p50, m.p95, m.p99,
             m.input_tokens, m.output_tokens, m.categories_json
      FROM metrics_snapshots m
      INNER JOIN (SELECT tool, MAX(id) AS max_id FROM metrics_snapshots GROUP BY tool) latest
        ON m.id = latest.max_id
    `).all();
    const resRows: unknown[] = prepareCached(`
      SELECT r.uri, r.reads, r.read_bytes
      FROM resource_metrics_snapshots r
      INNER JOIN (SELECT uri, MAX(id) AS max_id FROM resource_metrics_snapshots GROUP BY uri) latest
        ON r.id = latest.max_id
    `).all();
    const cacheRow: unknown = prepareCached(`
      SELECT hits, misses, items, evictions
      FROM cache_metrics_snapshots
      ORDER BY id DESC
      LIMIT 1
    `).get();
    const metaRow: unknown = prepareCached(
      "SELECT max_audit_id FROM snapshot_meta WHERE id = 1",
    ).get();
    let maxAuditId = isRecord(metaRow) ? asNumber(metaRow["max_audit_id"]) : 0;
    if (!isRecord(metaRow) && (toolRows.length > 0 || resRows.length > 0)) {
      const fallbackRow: unknown = prepareCached(
        "SELECT COALESCE(MAX(id), 0) AS max_id FROM audit_logs",
      ).get();
      maxAuditId = isRecord(fallbackRow) ? asNumber(fallbackRow["max_id"]) : 0;
    }

    return {
      tools: mapPersistedToolRows(toolRows),
      resources: mapPersistedResourceRows(resRows),
      cache: mapPersistedCacheRow(cacheRow),
      maxAuditId,
    };
  })();
}

/**
 * Narrow-projection watermark query for same-OS cross-process `syncFromDb()`.
 * [INVARIANT]: Projects only 8 compact columns (never `argsJson` or `error`)
 * traversing the `INTEGER PRIMARY KEY` B-tree (`rowid > ?`).
 */
export function queryAuditDeltaRowsFromDb(
  prepareCached: PrepareCachedFn,
  afterId: number,
  limit = 1000,
): AuditDeltaRow[] {
  const safeLimit = Number.isFinite(limit)
    ? Math.min(Math.max(1, Math.trunc(limit)), 1000)
    : 1000;
  const safeAfterId = Number.isFinite(afterId)
    ? Math.max(0, Math.trunc(afterId))
    : 0;
  const rows: unknown[] = prepareCached(`
    SELECT id, requestId, tool, durationMs, success, inputTokens, tokenEstimate, errorCategory
    FROM audit_logs
    WHERE id > ?
    ORDER BY id ASC
    LIMIT ?
  `).all(safeAfterId, safeLimit);

  const out: AuditDeltaRow[] = [];
  for (const r of rows) {
    if (!isRecord(r)) continue;
    const id = asNumber(r["id"]);
    const tool = asString(r["tool"]);
    if (id <= 0 || tool === "") continue;
    out.push({
      id,
      requestId: asString(r["requestId"]),
      tool,
      durationMs: asNumber(r["durationMs"]),
      success: r["success"] === 1,
      inputTokens:
        typeof r["inputTokens"] === "number" ? r["inputTokens"] : 0,
      outputTokens:
        typeof r["tokenEstimate"] === "number" ? r["tokenEstimate"] : 0,
      errorCategory: asOptionalString(r["errorCategory"]),
    });
  }
  return out;
}
