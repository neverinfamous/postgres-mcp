/**
 * postgres-mcp - PostgreSQL Transaction Operations
 *
 * Transaction lifecycle management with principal ownership isolation,
 * read-only flag tracking, max-concurrent pool cap, idle TTL reaper,
 * and post-commit DDL cache invalidation.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import type { PoolClient, QueryResult as PgQueryResult } from "pg";
import type { DdlTableTarget, QueryResult } from "../../types/index.js";
import {
  ConnectionError,
  TransactionError,
  ValidationError,
} from "../../types/index.js";
import { getAuthContext } from "../../auth/auth-context.js";
import { logger } from "../../utils/logger.js";
import { sanitizeLogText } from "../../utils/log-sanitizer.js";
import { quoteIdentifier } from "../../utils/identifiers.js";
import { getErrnoCode } from "../../utils/type-guards.js";
import { parsePostgresError } from "./tools/core/error-helpers.js";
import type { ConnectionPool } from "../../pool/connection-pool.js";
import {
  invalidateSchemaCache,
  type MetadataCache,
} from "./adapter-cache.js";

const rawIdleMs = process.env["PG_TRANSACTION_IDLE_TIMEOUT_MS"] ?? "300000";
const parsedIdleMs = /^\d+$/.test(rawIdleMs) ? Number(rawIdleMs) : 300_000;
export const DEFAULT_TX_IDLE_TIMEOUT_MS =
  Number.isSafeInteger(parsedIdleMs) && parsedIdleMs >= 1000
    ? parsedIdleMs
    : 300_000;

const ALLOWED_ISOLATION_LEVELS = new Set([
  "READ UNCOMMITTED",
  "READ COMMITTED",
  "REPEATABLE READ",
  "SERIALIZABLE",
]);

const executionTxStorage = new AsyncLocalStorage<Set<string>>();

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
  /**
   * [INVARIANT]: Tracks table targets touched by DDL within this transaction.
   * `ROLLBACK TO SAVEPOINT` conservatively preserves recorded targets (over-notifying is safe).
   */
  ddlTargets: Map<string, DdlTableTarget> | "all" | null;
  readonly createdAt: number;
  lastUsedAt: number;
}

const inFlightBeginsByRegistry = new WeakMap<
  Map<string, TransactionRecord>,
  number
>();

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

export async function reapExpiredTransactions(
  activeTransactions: Map<string, TransactionRecord>,
  idleTimeoutMs = DEFAULT_TX_IDLE_TIMEOUT_MS,
): Promise<number> {
  const now = Date.now();
  const expiredIds: string[] = [];
  for (const [txId, record] of activeTransactions.entries()) {
    if (now - record.lastUsedAt >= idleTimeoutMs) {
      expiredIds.push(txId);
    }
  }
  await Promise.allSettled(
    expiredIds.map((txId) => cleanupTransaction(activeTransactions, txId)),
  );
  return expiredIds.length;
}

/**
 * Begin a transaction
 */
export async function beginTransaction(
  pool: ConnectionPool | null,
  activeTransactions: Map<string, TransactionRecord>,
  isolationLevel?: string,
  readOnly?: boolean,
): Promise<string> {
  if (!pool) {
    throw new ConnectionError("Not connected");
  }

  await reapExpiredTransactions(activeTransactions);

  let normalizedLevel: string | undefined;
  if (isolationLevel !== undefined) {
    normalizedLevel = isolationLevel.trim().toUpperCase();
    if (!ALLOWED_ISOLATION_LEVELS.has(normalizedLevel)) {
      throw new ValidationError(
        `Invalid transaction isolation level: ${isolationLevel}`,
      );
    }
  }

  const ownerKey = resolveCurrentOwnerKey();
  const poolMax =
    typeof pool.getMaxConnections === "function" ? pool.getMaxConnections() : 10;
  const maxActiveTransactions = Math.max(2, Math.floor(poolMax * 0.7));
  const inFlight = inFlightBeginsByRegistry.get(activeTransactions) ?? 0;
  if (activeTransactions.size + inFlight >= maxActiveTransactions) {
    throw new TransactionError(
      `Maximum concurrent open transactions (${String(maxActiveTransactions)}) reached. Commit or rollback existing transactions first.`,
    );
  }

  inFlightBeginsByRegistry.set(activeTransactions, inFlight + 1);
  let client: PoolClient | undefined;
  try {
    client = await pool.getConnection();
    const transactionId = crypto.randomUUID();
    let beginCmd = "BEGIN";
    const options: string[] = [];
    if (normalizedLevel !== undefined) {
      options.push(`ISOLATION LEVEL ${normalizedLevel}`);
    }
    if (readOnly === true) {
      options.push("READ ONLY");
    }
    if (options.length > 0) {
      beginCmd += ` ${options.join(", ")}`;
    }
    await client.query(beginCmd);
    const now = Date.now();
    activeTransactions.set(transactionId, {
      client,
      readOnly: readOnly === true,
      ownerKey,
      hasDdl: false,
      ddlTargets: null,
      createdAt: now,
      lastUsedAt: now,
    });
    executionTxStorage.getStore()?.add(transactionId);
    return transactionId;
  } catch (error: unknown) {
    if (client !== undefined) {
      client.release(true);
    }
    const rawMsg = error instanceof Error ? error.message : String(error);
    throw new TransactionError(
      `Failed to begin transaction: ${sanitizeLogText(rawMsg)}`,
    );
  } finally {
    const remaining =
      (inFlightBeginsByRegistry.get(activeTransactions) ?? 1) - 1;
    if (remaining <= 0) {
      inFlightBeginsByRegistry.delete(activeTransactions);
    } else {
      inFlightBeginsByRegistry.set(activeTransactions, remaining);
    }
  }
}

/**
 * Commit a transaction
 */
export async function commitTransaction(
  activeTransactions: Map<string, TransactionRecord>,
  transactionId: string,
  metadataCache?: MetadataCache,
): Promise<void> {
  const record = getAuthorizedTransactionRecord(
    activeTransactions,
    transactionId,
  );
  if (!record) {
    throw new TransactionError(`Transaction not found: ${transactionId}`);
  }
  activeTransactions.delete(transactionId);
  executionTxStorage.getStore()?.delete(transactionId);
  const { client } = record;
  let destroyClient = false;

  try {
    try {
      const commitRes = await client.query("COMMIT");
      if (commitRes.command === "ROLLBACK") {
        throw new TransactionError(
          "Transaction is in an aborted state and cannot be committed. " +
            "PostgreSQL has discarded all changes. " +
            "A previous statement in this transaction failed, putting it into an error state. " +
            "The transaction has been rolled back.",
        );
      }
    } catch (commitError: unknown) {
      if (commitError instanceof TransactionError) {
        throw commitError;
      }
      const pgCode = getErrnoCode(commitError);
      if (
        pgCode === "25P02" ||
        (commitError instanceof Error &&
          /current transaction is aborted/i.test(commitError.message))
      ) {
        try {
          await client.query("ROLLBACK");
        } catch {
          destroyClient = true;
        }
        throw new TransactionError(
          "Transaction is in an aborted state and cannot be committed. " +
            "PostgreSQL has discarded all changes. " +
            "A previous statement in this transaction failed, putting it into an error state. " +
            "The transaction has been rolled back.",
        );
      }
      if (pgCode === undefined) {
        destroyClient = true;
      }
      throw commitError;
    }
    if (record.hasDdl && metadataCache !== undefined) {
      invalidateSchemaCache(metadataCache);
    }
  } finally {
    client.release(destroyClient);
  }
}

/**
 * Rollback a transaction
 */
export async function rollbackTransaction(
  activeTransactions: Map<string, TransactionRecord>,
  transactionId: string,
): Promise<void> {
  const record = getAuthorizedTransactionRecord(
    activeTransactions,
    transactionId,
  );
  if (!record) {
    throw new TransactionError(`Transaction not found: ${transactionId}`);
  }
  activeTransactions.delete(transactionId);
  executionTxStorage.getStore()?.delete(transactionId);

  let destroyClient = false;
  try {
    await record.client.query("ROLLBACK");
  } catch (err: unknown) {
    destroyClient = true;
    throw err;
  } finally {
    record.client.release(destroyClient);
  }
}

/**
 * Create a savepoint
 */
export async function createSavepoint(
  activeTransactions: Map<string, TransactionRecord>,
  transactionId: string,
  savepointName: string,
): Promise<void> {
  const record = getAuthorizedTransactionRecord(
    activeTransactions,
    transactionId,
  );
  if (!record) {
    throw new TransactionError(`Transaction not found: ${transactionId}`);
  }

  try {
    await record.client.query(`SAVEPOINT ${quoteIdentifier(savepointName)}`);
  } catch (error: unknown) {
    throw parsePostgresError(error, {
      tool: "pg_transaction_savepoint",
    });
  }
}

/**
 * Release a savepoint
 */
export async function releaseSavepoint(
  activeTransactions: Map<string, TransactionRecord>,
  transactionId: string,
  savepointName: string,
): Promise<void> {
  const record = getAuthorizedTransactionRecord(
    activeTransactions,
    transactionId,
  );
  if (!record) {
    throw new TransactionError(`Transaction not found: ${transactionId}`);
  }

  try {
    await record.client.query(
      `RELEASE SAVEPOINT ${quoteIdentifier(savepointName)}`,
    );
  } catch (error: unknown) {
    throw parsePostgresError(error, {
      tool: "pg_transaction_release",
    });
  }
}

/**
 * Rollback to a savepoint
 */
export async function rollbackToSavepoint(
  activeTransactions: Map<string, TransactionRecord>,
  transactionId: string,
  savepointName: string,
): Promise<void> {
  const record = getAuthorizedTransactionRecord(
    activeTransactions,
    transactionId,
  );
  if (!record) {
    throw new TransactionError(`Transaction not found: ${transactionId}`);
  }

  try {
    await record.client.query(
      `ROLLBACK TO SAVEPOINT ${quoteIdentifier(savepointName)}`,
    );
  } catch (error: unknown) {
    throw parsePostgresError(error, {
      tool: "pg_transaction_rollback_to",
    });
  }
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

export async function rollbackAllTransactions(
  activeTransactions: Map<string, TransactionRecord>,
): Promise<void> {
  const entries = Array.from(activeTransactions.entries());
  activeTransactions.clear();
  await Promise.allSettled(
    entries.map(async ([id, record]) => {
      executionTxStorage.getStore()?.delete(id);
      try {
        await record.client.query("ROLLBACK");
        record.client.release();
        logger.warn(`Rolled back orphaned transaction: ${id}`);
      } catch (err: unknown) {
        logger.error("Failed to rollback orphaned transaction", {
          module: "CODEMODE" as const,
          error: err instanceof Error ? err.message : String(err),
          transactionId: id,
        });
        try {
          record.client.release(true);
        } catch {
          // Ignore errors during cleanup
        }
      }
    }),
  );
}

/**
 * Rollback and cleanup a specific transaction by ID.
 */
export async function cleanupTransaction(
  activeTransactions: Map<string, TransactionRecord>,
  transactionId: string,
): Promise<boolean> {
  const record = activeTransactions.get(transactionId);
  if (!record) {
    return false;
  }
  activeTransactions.delete(transactionId);
  executionTxStorage.getStore()?.delete(transactionId);

  try {
    await record.client.query("ROLLBACK");
    record.client.release();
    logger.warn(
      `Cleaned up orphaned or expired transaction: ${transactionId}`,
      { module: "CODEMODE" as const },
    );
    return true;
  } catch (error: unknown) {
    logger.error("Failed to cleanup orphaned transaction", {
      module: "CODEMODE" as const,
      error: error instanceof Error ? error.message : String(error),
      transactionId,
    });
    try {
      record.client.release(true);
    } catch {
      // Ignore - connection may be broken
    }
    return false;
  }
}
