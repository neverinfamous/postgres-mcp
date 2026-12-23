/**
 * postgres-mcp — SystemDb Audit Query & Pruning Helpers
 *
 * SQL filter construction and bounded retention-pruning helpers for SystemDb.
 */

import type { Database, Statement } from "better-sqlite3";
import { asNumber, isRecord } from "../utils/type-guards.js";
import { escapeLikePattern } from "./system-db-schema.js";

export const PRUNE_BATCH_SIZE = 1500;
export const MAX_PRUNE_BATCHES_PER_TABLE = 67;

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

// [BOUNDARY]: `table` is interpolated directly into SQL here and in deletePruneBatch; callers must only pass static allowlisted names from SYSTEM_DB_PRUNE_TARGETS.
export function resolvePruneCutoffId(
  prepareCached: (sql: string) => Statement,
  table: string,
  limit: number,
): number | null {
  const countRow: unknown = prepareCached(
    `SELECT COUNT(*) AS c FROM ${table}`,
  ).get();
  const rowCount = isRecord(countRow) ? asNumber(countRow["c"]) : 0;
  if (rowCount <= limit) return null;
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
  table: string,
  maxId: number,
): number {
  const delStmt = prepareCached(
    `DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE id <= ? LIMIT ${String(PRUNE_BATCH_SIZE)})`,
  );
  return db
    .transaction((cutoffId: number) => delStmt.run(cutoffId).changes)
    .immediate(maxId);
}
