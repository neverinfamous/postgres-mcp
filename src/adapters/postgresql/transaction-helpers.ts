/**
 * postgres-mcp - PostgreSQL Transaction Helpers
 *
 * [INVARIANT]: Tracks principal ownership, session-dirty state, and async-local transaction sets.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { PoolClient, QueryResult as PgQueryResult } from "pg";
import type { DdlTableTarget, QueryResult } from "../../types/index.js";
import { TransactionError } from "../../types/index.js";
import { getAuthContext } from "../../auth/auth-context.js";

const rawIdleMs = process.env["PG_TRANSACTION_IDLE_TIMEOUT_MS"] ?? "300000";
const parsedIdleMs = /^\d+$/.test(rawIdleMs) ? Number(rawIdleMs) : 300_000;
export const DEFAULT_TX_IDLE_TIMEOUT_MS =
  Number.isSafeInteger(parsedIdleMs) && parsedIdleMs >= 1000
    ? parsedIdleMs
    : 300_000;

export const ALLOWED_ISOLATION_LEVELS = new Set([
  "READ UNCOMMITTED",
  "READ COMMITTED",
  "REPEATABLE READ",
  "SERIALIZABLE",
]);

export const executionTxStorage = new AsyncLocalStorage<Set<string>>();

/** Run an async operation while tracking transactions started within its scope. */
export function runWithTrackedTransactions<T>(
  trackedIds: Set<string>,
  fn: () => Promise<T>,
): Promise<T> {
  return executionTxStorage.run(trackedIds, fn);
}

/** Register a transaction ID in the current tracked execution scope, if active. */
export function registerTrackedTransaction(transactionId: string): void {
  executionTxStorage.getStore()?.add(transactionId);
}

export interface TransactionRecord {
  readonly client: PoolClient;
  readonly readOnly: boolean;
  readonly ownerKey: string | null;
  hasDdl: boolean;
  /** Tracks whether `search_path` may have changed within this transaction. */
  searchPathChanged?: boolean;
  /** Tracks whether session-dirtying SQL (SET/PREPARE/LISTEN/DO/CALL/etc.) ran. */
  sessionDirty?: boolean;
  /**
   * [INVARIANT]: Tracks table targets touched by DDL within this transaction.
   * `ROLLBACK TO SAVEPOINT` conservatively preserves recorded targets (over-notifying is safe).
   */
  ddlTargets: Map<string, DdlTableTarget> | "all" | null;
  readonly createdAt: number;
  lastUsedAt: number;
}

export function resolveCurrentOwnerKey(): string | null {
  const authCtx = getAuthContext();
  if (!authCtx?.authenticated) {
    return null;
  }
  const iss =
    typeof authCtx.claims?.iss === "string" && authCtx.claims.iss.length > 0
      ? authCtx.claims.iss
      : "";
  const sub = authCtx.claims?.sub;
  if (typeof sub === "string" && sub.trim().length > 0) {
    return JSON.stringify([iss, "sub", sub]);
  }
  const clientId = authCtx.claims?.client_id;
  if (typeof clientId === "string" && clientId.trim().length > 0) {
    return JSON.stringify([iss, "client", clientId]);
  }
  throw new TransactionError(
    "Authenticated context lacks a non-empty principal identifier (sub or client_id)",
  );
}

/**
 * [BOUNDARY]: Rejects cross-principal and authenticated-to-unauthenticated access.
 * [SIDE-EFFECT]: Refreshes `lastUsedAt` on hit.
 */
export function getAuthorizedTransactionRecord(
  activeTransactions: Map<string, TransactionRecord>,
  transactionId: string,
): TransactionRecord | undefined {
  const record = activeTransactions.get(transactionId);
  if (!record) {
    return undefined;
  }
  const callerOwner = resolveCurrentOwnerKey();
  if (record.ownerKey !== null && callerOwner !== record.ownerKey) {
    throw new TransactionError(
      `Transaction '${transactionId}' belongs to a different authenticated principal`,
    );
  }
  if (record.ownerKey === null && callerOwner !== null) {
    throw new TransactionError(
      `Transaction '${transactionId}' is not accessible to authenticated session`,
    );
  }
  record.lastUsedAt = Date.now();
  return record;
}

export function mapPgQueryResult(
  result: PgQueryResult<Record<string, unknown>>,
  executionTimeMs: number,
): QueryResult {
  return {
    rows: result.rows,
    rowsAffected: result.rowCount ?? undefined,
    command: result.command,
    executionTimeMs,
    fields: result.fields?.map((f) => ({
      name: f.name,
      tableID: f.tableID,
      columnID: f.columnID,
      dataTypeID: f.dataTypeID,
      dataTypeSize: f.dataTypeSize,
      dataTypeModifier: f.dataTypeModifier,
      format: f.format,
    })),
  };
}
