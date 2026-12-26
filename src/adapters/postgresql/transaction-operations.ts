/**
 * postgres-mcp - PostgreSQL Transaction Operations
 *
 * Transaction lifecycle management with principal ownership isolation,
 * read-only flag tracking, max-concurrent pool cap, idle TTL reaper,
 * and post-commit DDL cache invalidation.
 */

import type { PoolClient } from "pg";
import {
  ConnectionError,
  TransactionError,
  ValidationError,
} from "../../types/index.js";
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
import {
  ALLOWED_ISOLATION_LEVELS,
  DEFAULT_TX_IDLE_TIMEOUT_MS,
  executionTxStorage,
  getAuthorizedTransactionRecord,
  mapPgQueryResult,
  registerTrackedTransaction,
  resolveCurrentOwnerKey,
  runWithTrackedTransactions,
  type TransactionRecord,
} from "./transaction-helpers.js";

export {
  DEFAULT_TX_IDLE_TIMEOUT_MS,
  getAuthorizedTransactionRecord,
  mapPgQueryResult,
  registerTrackedTransaction,
  resolveCurrentOwnerKey,
  runWithTrackedTransactions,
  type TransactionRecord,
};

// [INVARIANT]: Reserves active-tx slots before awaiting pool.getConnection() to prevent concurrent beginTransaction() races past maxActiveTransactions.
const inFlightBeginsByRegistry = new WeakMap<
  Map<string, TransactionRecord>,
  number
>();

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
        `Invalid transaction isolation level: ${sanitizeLogText(isolationLevel)}`,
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
  let destroyClient =
    record.searchPathChanged === true || record.sessionDirty === true;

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

  let destroyClient =
    record.searchPathChanged === true || record.sessionDirty === true;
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
    record.lastUsedAt = Date.now();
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
    record.lastUsedAt = Date.now();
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
    record.lastUsedAt = Date.now();
  } catch (error: unknown) {
    throw parsePostgresError(error, {
      tool: "pg_transaction_rollback_to",
    });
  }
}

export async function rollbackAllTransactions(
  activeTransactions: Map<string, TransactionRecord>,
): Promise<void> {
  const entries = Array.from(activeTransactions.entries());
  activeTransactions.clear();
  await Promise.allSettled(
    entries.map(async ([id, record]) => {
      executionTxStorage.getStore()?.delete(id);
      const isDirty =
        record.searchPathChanged === true || record.sessionDirty === true;
      try {
        await record.client.query("ROLLBACK");
        record.client.release(isDirty);
        logger.warn(`Rolled back orphaned transaction: ${id}`);
      } catch (err: unknown) {
        logger.error("Failed to rollback orphaned transaction", {
          module: "CODEMODE" as const,
          error: sanitizeLogText(err instanceof Error ? err.message : String(err)),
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
 * [BOUNDARY]: Intentionally bypasses principal ownership checks (unlike getAuthorizedTransactionRecord) for internal idle-reaper and teardown paths; never expose directly to user-supplied transaction IDs.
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
  const isDirty =
    record.searchPathChanged === true || record.sessionDirty === true;

  try {
    await record.client.query("ROLLBACK");
    record.client.release(isDirty);
    logger.warn(
      `Cleaned up orphaned or expired transaction: ${transactionId}`,
      { module: "CODEMODE" as const },
    );
    return true;
  } catch (error: unknown) {
    logger.error("Failed to cleanup orphaned transaction", {
      module: "CODEMODE" as const,
      error: sanitizeLogText(error instanceof Error ? error.message : String(error)),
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
