/**
 * PostgreSQL Transaction Tools
 *
 * Transaction management with savepoints and isolation levels.
 * 8 tools total.
 */

import { type z } from "zod";
import type { PostgresAdapter } from "../postgres-adapter.js";
import type { ToolDefinition, RequestContext } from "../../../types/index.js";
import { readOnly, write } from "../../../utils/annotations.js";
import { getToolIcons } from "../../../utils/icons.js";
import { runSequential } from "../../../utils/async-helpers.js";
import {
  buildProgressContext,
  createBatchProgressReporter,
  type ProgressContext,
} from "../../../utils/progress-utils.js";
import { getAuthContext } from "../../../auth/auth-context.js";
import { hasScope, SCOPES } from "../../../auth/scopes.js";
import {
  classifySqlForRead,
  classifySqlForWrite,
} from "../../../utils/pg-sql-classifier.js";
import {
  formatHandlerErrorResponse,
  getPgSqlState,
} from "./core/error-helpers.js";
import { sanitizeLogText } from "../../../utils/log-sanitizer.js";
import { logger } from "../../../utils/logger.js";
import { redactPgSqlLiterals } from "../../../utils/pg-sql-redactor.js";
import { TransactionError, ValidationError } from "../../../types/errors.js";
import {
  BeginTransactionSchemaBase,
  BeginTransactionSchema,
  TransactionIdSchema,
  TransactionIdSchemaBase,
  SavepointSchema,
  SavepointSchemaBase,
  TransactionExecuteSchema,
  TransactionExecuteSchemaBase,
  TransactionBeginOutputSchema,
  TransactionResultOutputSchema,
  TransactionStatusOutputSchema,
  SavepointResultOutputSchema,
  TransactionExecuteOutputSchema,
} from "../schemas/index.js";

export function getTransactionTools(
  adapter: PostgresAdapter,
): ToolDefinition[] {
  return [
    createBeginTransactionTool(adapter),
    createTransactionStatusTool(adapter),
    createCommitTransactionTool(adapter),
    createRollbackTransactionTool(adapter),
    createSavepointTool(adapter),
    createReleaseSavepointTool(adapter),
    createRollbackToSavepointTool(adapter),
    createTransactionExecuteTool(adapter),
  ];
}

function createBeginTransactionTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_transaction_begin",
    description:
      "Begin a new transaction. Returns a transaction ID for subsequent operations.",
    group: "transactions",
    inputSchema: BeginTransactionSchemaBase,
    outputSchema: TransactionBeginOutputSchema,
    annotations: write("Begin Transaction"),
    icons: getToolIcons("transactions", write("Begin Transaction")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { isolationLevel, read_only } =
          BeginTransactionSchema.parse(params);
        const transactionId = await adapter.beginTransaction(
          isolationLevel,
          read_only,
        );
        return {
          success: true,
          transactionId,
          isolationLevel: isolationLevel ?? "READ COMMITTED",
          read_only: read_only,
          message:
            "Transaction started. Use this ID for subsequent operations.",
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_transaction_begin",
        });
      }
    },
  };
}

function createTransactionStatusTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_transaction_status",
    description:
      "Check the status of an active transaction without modifying it. " +
      "Returns whether the transaction is active, aborted (needs rollback), or not found.",
    group: "transactions",
    inputSchema: TransactionIdSchemaBase,
    outputSchema: TransactionStatusOutputSchema,
    annotations: readOnly("Transaction Status"),
    icons: getToolIcons("transactions", readOnly("Transaction Status")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { transactionId } = TransactionIdSchema.parse(params);
        const client = adapter.getTransactionConnection(transactionId);

        if (!client) {
          return {
            success: true,
            status: "not_found",
            transactionId,
            active: false,
            message:
              "Transaction not found — it may have been committed, rolled back, or expired.",
          };
        }

        // Probe with SELECT 1 to detect an aborted transaction (SQLSTATE 25P02) without mutating state.
        try {
          await adapter.executeOnConnection(client, "SELECT 1");
          return {
            success: true,
            status: "active",
            transactionId,
            active: true,
            message: "Transaction is active and ready for operations.",
          };
        } catch (probeError) {
          const pgCode = getPgSqlState(probeError);
          if (
            pgCode === "25P02" ||
            (probeError instanceof Error &&
              /current transaction is aborted/i.test(probeError.message))
          ) {
            return {
              success: true,
              status: "aborted",
              transactionId,
              active: true,
              message:
                "Transaction is in an aborted state — only ROLLBACK or ROLLBACK TO SAVEPOINT commands are accepted.",
            };
          }
          return formatHandlerErrorResponse(probeError, {
            tool: "pg_transaction_status",
          });
        }
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_transaction_status",
        });
      }
    },
  };
}

function createCommitTransactionTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_transaction_commit",
    description: "Commit a transaction, making all changes permanent.",
    group: "transactions",
    inputSchema: TransactionIdSchemaBase,
    outputSchema: TransactionResultOutputSchema,
    annotations: write("Commit Transaction"),
    icons: getToolIcons("transactions", write("Commit Transaction")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { transactionId } = TransactionIdSchema.parse(params);
        await adapter.commitTransaction(transactionId);
        return {
          success: true,
          transactionId,
          message: "Transaction committed successfully.",
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_transaction_commit",
        });
      }
    },
  };
}

function createRollbackTransactionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_transaction_rollback",
    description: "Rollback a transaction, undoing all changes.",
    group: "transactions",
    inputSchema: TransactionIdSchemaBase,
    outputSchema: TransactionResultOutputSchema,
    annotations: write("Rollback Transaction"),
    icons: getToolIcons("transactions", write("Rollback Transaction")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { transactionId } = TransactionIdSchema.parse(params);
        await adapter.rollbackTransaction(transactionId);
        return {
          success: true,
          transactionId,
          message: "Transaction rolled back successfully.",
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_transaction_rollback",
        });
      }
    },
  };
}

function createSavepointTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_transaction_savepoint",
    description:
      "Create a savepoint within a transaction for partial rollback.",
    group: "transactions",
    inputSchema: SavepointSchemaBase,
    outputSchema: SavepointResultOutputSchema,
    annotations: write("Create Savepoint"),
    icons: getToolIcons("transactions", write("Create Savepoint")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { transactionId, name } = SavepointSchema.parse(params);
        await adapter.createSavepoint(transactionId, name);
        return {
          success: true,
          transactionId,
          savepoint: name,
          message: `Savepoint '${name}' created.`,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_transaction_savepoint",
        });
      }
    },
  };
}

function createReleaseSavepointTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_transaction_release",
    description:
      "Release a savepoint, keeping all changes since it was created.",
    group: "transactions",
    inputSchema: SavepointSchemaBase,
    outputSchema: SavepointResultOutputSchema,
    annotations: write("Release Savepoint"),
    icons: getToolIcons("transactions", write("Release Savepoint")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { transactionId, name } = SavepointSchema.parse(params);
        await adapter.releaseSavepoint(transactionId, name);
        return {
          success: true,
          transactionId,
          savepoint: name,
          message: `Savepoint '${name}' released.`,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_transaction_release",
        });
      }
    },
  };
}

function createRollbackToSavepointTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_transaction_rollback_to",
    description: "Rollback to a savepoint, undoing changes made after it.",
    group: "transactions",
    inputSchema: SavepointSchemaBase,
    outputSchema: SavepointResultOutputSchema,
    annotations: write("Rollback to Savepoint"),
    icons: getToolIcons("transactions", write("Rollback to Savepoint")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { transactionId, name } = SavepointSchema.parse(params);
        await adapter.rollbackToSavepoint(transactionId, name);
        return {
          success: true,
          transactionId,
          savepoint: name,
          message: `Rolled back to savepoint '${name}'.`,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_transaction_rollback_to",
        });
      }
    },
  };
}

async function executeTransactionStatements(
  adapter: PostgresAdapter,
  txId: string,
  isJoiningExisting: boolean,
  isReadOnlyTx: boolean,
  statements: readonly { sql: string; params?: unknown[] | undefined }[],
  limit: number,
  results: unknown[],
  progress: ProgressContext | undefined,
): Promise<void> {
  const txRecord =
    typeof adapter.getTransactionRecord === "function"
      ? adapter.getTransactionRecord(txId)
      : undefined;
  const client = txRecord?.client ?? adapter.getTransactionConnection(txId);
  if (!client) {
    throw new ValidationError(
      isJoiningExisting
        ? `Transaction not found: ${txId}`
        : "Transaction connection lost",
    );
  }

  // [INVARIANT]: Joined read-only transactions remain read-only even if caller omits read_only; authenticated non-admin callers are restricted to DML via classifySqlForWrite.
  const effectiveReadOnly = isReadOnlyTx || txRecord?.readOnly === true;
  const authCtx = getAuthContext();
  const restrictToDml = Boolean(
    authCtx?.authenticated && !hasScope(authCtx.scopes, SCOPES.ADMIN),
  );
  const throttle =
    statements.length <= 20
      ? 1
      : Math.max(1, Math.floor(statements.length / 10));
  const reportProgress = createBatchProgressReporter(
    progress,
    statements.length,
    throttle,
  );
  let executedCount = 0;

  await runSequential(statements, async (stmt) => {
    if (progress?.signal?.aborted === true) {
      throw new ValidationError("Transaction execution cancelled by client");
    }
    if (effectiveReadOnly) {
      classifySqlForRead(stmt.sql);
    } else {
      classifySqlForWrite(stmt.sql, { restrictToDml });
    }
    const result = await adapter.executeOnConnection(
      client,
      stmt.sql,
      stmt.params,
    );
    const rawRowsAffected: unknown = result.rowsAffected;
    const rowsAffected = typeof rawRowsAffected === "number" ? rawRowsAffected : typeof rawRowsAffected === "string" && /^\d+$/.test(rawRowsAffected.trim()) && Number.isSafeInteger(Number(rawRowsAffected.trim())) ? Number(rawRowsAffected.trim()) : 0;
    results.push({
      sql: redactPgSqlLiterals(stmt.sql),
      rowsAffected,
      rowCount: result.rows?.length ?? 0,
      ...(result.rows &&
        result.rows.length > 0 && { rows: result.rows.slice(0, limit) }),
    });
    executedCount += 1;
    await reportProgress(
      executedCount,
      `Executed statement ${String(executedCount)} of ${String(statements.length)}`,
    );
  });
}

async function tryAutoRollback(adapter: PostgresAdapter, txId: string): Promise<boolean> {
  try {
    await adapter.rollbackTransaction(txId);
    return true;
  } catch (rollbackErr: unknown) {
    logger.warn("Auto-rollback failed in pg_transaction_execute", {
      module: "ADAPTER" as const,
      transactionId: txId,
      error: sanitizeLogText(rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)),
    });
    return false;
  }
}

async function handleTransactionExecute(
  adapter: PostgresAdapter,
  params: unknown,
  context: RequestContext,
): Promise<unknown> {
  let parsed: z.infer<typeof TransactionExecuteSchema>;

  try {
    parsed = await TransactionExecuteSchema.parseAsync(params);
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_transaction_execute",
    });
  }

  const { statements, transactionId, isolationLevel, read_only, limit } =
    parsed;

  const isJoiningExisting = transactionId !== undefined;
  let txId: string;
  try {
    txId = isJoiningExisting
      ? transactionId
      : await adapter.beginTransaction(isolationLevel, read_only);
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_transaction_execute",
    });
  }

  const results: unknown[] = [];
  const progress = buildProgressContext(context);

  let commitAttempted = false;
  try {
    await executeTransactionStatements(
      adapter,
      txId,
      isJoiningExisting,
      read_only === true,
      statements,
      limit,
      results,
      progress,
    );
    if (!isJoiningExisting) {
      commitAttempted = true;
      await adapter.commitTransaction(txId);
    }

    return {
      success: true,
      statementsExecuted: statements.length,
      results,
      ...(isJoiningExisting && { transactionId: txId }),
    };
  } catch (error: unknown) {
    // Only auto-rollback if we created a new transaction and commit has not been attempted
    // (commitTransaction synchronously deletes txId before awaiting COMMIT).
    const autoRolledBack = isJoiningExisting
      ? false
      : commitAttempted
        ? error instanceof TransactionError || getPgSqlState(error) !== undefined
        : await tryAutoRollback(adapter, txId);

    const errResponse = formatHandlerErrorResponse(error, {
      tool: "pg_transaction_execute",
    });

    const failedSql = statements[results.length]?.sql;
    const rollbackSuffix = isJoiningExisting
      ? ""
      : autoRolledBack
        ? " Transaction was automatically rolled back."
        : " Automatic rollback failed or could not be confirmed.";
    return {
      ...errResponse,
      error: `${errResponse.error}${rollbackSuffix}`,
      statementsExecuted: results.length,
      statementsTotal: statements.length,
      failedStatement:
        failedSql !== undefined
          ? sanitizeLogText(redactPgSqlLiterals(failedSql))
          : undefined,
      ...(isJoiningExisting ? { transactionId: txId } : { autoRolledBack }),
    };
  }
}

function createTransactionExecuteTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_transaction_execute",
    description:
      "Execute multiple statements atomically in a single transaction.",
    group: "transactions",
    inputSchema: TransactionExecuteSchemaBase,
    outputSchema: TransactionExecuteOutputSchema,
    annotations: write("Transaction Execute"),
    icons: getToolIcons("transactions", write("Transaction Execute")),
    handler: async (params: unknown, context: RequestContext) =>
      handleTransactionExecute(adapter, params, context),
  };
}
