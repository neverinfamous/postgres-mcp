/**
 * postgres-mcp — SystemDb Audit Query & Pruning Helpers
 *
 * SQL filter construction and bounded retention-pruning helpers for SystemDb.
 */

import type { Database, Statement } from "better-sqlite3";
import type { AuditEntry } from "../audit/types.js";
import { asNumber, isRecord } from "../utils/type-guards.js";
import {
  SYSTEM_DB_PRUNE_TARGETS,
  escapeLikePattern,
  mapSqliteRowToAuditEntry,
} from "./system-db-schema.js";

export type PruneTargetTable = (typeof SYSTEM_DB_PRUNE_TARGETS)[number]["table"];

const ALLOWED_PRUNE_TABLES: ReadonlySet<string> = new Set(
  SYSTEM_DB_PRUNE_TARGETS.map((t) => t.table),
);

function assertAllowedPruneTable(table: string): asserts table is PruneTargetTable {
  if (!ALLOWED_PRUNE_TABLES.has(table)) {
    throw new Error(`Invalid SystemDb prune target table: ${table}`);
  }
}

export const PRUNE_BATCH_SIZE = 1500;
// [INVARIANT]: 1500 * 67 = 100_500 bounds a single background prune cycle to roughly the audit_logs retention limit (100_000).
export const MAX_PRUNE_BATCHES_PER_TABLE = 67;
// Mirrors MAX_AUDIT_LINE_BYTES in src/audit/logger-codec.ts to prevent SQLite bloat on oversized payloads.
const MAX_SQLITE_ARGS_JSON_BYTES = 49_152;

function serializeBoundedArgsJson(
  args: Record<string, unknown> | undefined,
): string | null {
  if (!args) return null;
  let json: string;
  try {
    json = JSON.stringify(args);
  } catch {
    return '{"_unserializable":true}';
  }
  if (json.length > MAX_SQLITE_ARGS_JSON_BYTES) {
    return '{"_truncated":true}';
  }
  if (
    json.length * 3 > MAX_SQLITE_ARGS_JSON_BYTES &&
    Buffer.byteLength(json, "utf8") > MAX_SQLITE_ARGS_JSON_BYTES
  ) {
    return '{"_truncated":true}';
  }
  return json;
}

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

export function buildAuditWhereClause(filters: AuditSearchFilters): {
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

// [BOUNDARY]: `table` is validated against ALLOWED_PRUNE_TABLES before SQL interpolation.
export function resolvePruneCutoffId(
  prepareCached: (sql: string) => Statement,
  table: PruneTargetTable,
  limit: number,
): number | null {
  assertAllowedPruneTable(table);
  const cutoff: unknown = prepareCached(
    `SELECT id FROM ${table} ORDER BY id DESC LIMIT 1 OFFSET ?`,
  ).get(limit);
  return isRecord(cutoff) && typeof cutoff["id"] === "number"
    ? cutoff["id"]
    : null;
}

export function deletePruneBatch(
  db: Database,
  prepareCached: (sql: string) => Statement,
  table: PruneTargetTable,
  maxId: number,
): number {
  assertAllowedPruneTable(table);
  const delStmt = prepareCached(
    `DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE id <= ? LIMIT ${String(PRUNE_BATCH_SIZE)})`,
  );
  return db
    .transaction((cutoffId: number) => delStmt.run(cutoffId).changes)
    .immediate(maxId);
}

/**
 * Build an `.immediate()` batch-insert transaction for `audit_logs`.
 */
export function createInsertAuditBatchTx(
  db: Database,
  prepareCached: (sql: string) => Statement,
): (entries: readonly AuditEntry[]) => void {
  const stmt = prepareCached(`
    INSERT INTO audit_logs (
      timestamp, requestId, tool, caller, category, scope, user, scopesJson,
      durationMs, success, inputTokens, tokenEstimate, error, errorCategory, argsJson, backupPath
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  type PreparedAuditRow = readonly [
    string,
    string,
    string,
    string | null,
    string,
    string,
    string | null,
    string | null,
    number,
    number,
    number | null,
    number | null,
    string | null,
    string | null,
    string | null,
    string | null,
  ];
  const tx = db.transaction((rows: readonly PreparedAuditRow[]) => {
    for (const row of rows) {
      stmt.run(...row);
    }
  });
  return (batch) => {
    // [INVARIANT]: Pre-serialize JSON columns outside `.immediate()` so the SQLite write lock is not held during CPU-bound serialization.
    const rows: PreparedAuditRow[] = batch.map((e) => [
      e.timestamp,
      e.requestId,
      e.tool,
      e.caller ?? null,
      e.category,
      e.scope,
      e.user ?? null,
      e.scopes ? JSON.stringify(e.scopes) : null,
      Number.isFinite(e.durationMs) ? Math.trunc(e.durationMs) : 0,
      e.success ? 1 : 0,
      e.inputTokens !== undefined && Number.isFinite(e.inputTokens)
        ? Math.trunc(e.inputTokens)
        : null,
      e.tokenEstimate !== undefined && Number.isFinite(e.tokenEstimate)
        ? Math.trunc(e.tokenEstimate)
        : null,
      e.error ?? null,
      e.errorCategory ?? null,
      serializeBoundedArgsJson(e.args),
      e.backup ?? null,
    ]);
    tx.immediate(rows);
  };
}

/**
 * Execute filtered `audit_logs` search using a single-pass MATERIALIZED CTE
 * for wildcard text searches or a deferred-join `top_ids` scan otherwise.
 */
export function executeAuditLogSearch(
  prepareCached: (sql: string) => Statement,
  filters: AuditSearchFilters,
): { entries: AuditEntry[]; totalCount: number } {
  const { whereSql, params } = buildAuditWhereClause(filters);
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
    const rows: unknown[] = prepareCached(singlePassSql).all(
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

  const countRow: unknown = prepareCached(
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
  const rows: unknown[] = prepareCached(dataSql).all(
    ...params,
    limit,
    offset,
  );
  return {
    entries: rows.map((r) => mapSqliteRowToAuditEntry(r)),
    totalCount,
  };
}
