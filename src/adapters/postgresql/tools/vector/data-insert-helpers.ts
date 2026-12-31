/**
 * PostgreSQL pgvector - Insert & Batch Insert Helpers
 *
 * Shared SQL builders, error mappers, and chunked batch transaction helpers for vector inserts.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import { ValidationError } from "../../../../types/index.js";
import { formatHandlerErrorResponse, getPgSqlState } from "../core/error-helpers.js";
import { logger } from "../../../../utils/logger.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { sanitizeIdentifier } from "../../../../utils/identifiers.js";
import { asOptionalString, isRecord } from "../../../../utils/type-guards.js";

export function getOptionalTxId(params: unknown): string | undefined {
  return isRecord(params)
    ? asOptionalString(params["transactionId"])
    : undefined;
}

export function resolveTxClient(
  adapter: PostgresAdapter,
  txId: string | undefined,
): ReturnType<PostgresAdapter["getTransactionConnection"]> {
  if (txId === undefined) return undefined;
  const client = adapter.getTransactionConnection(txId);
  if (client === undefined) {
    throw new ValidationError(`Transaction '${txId}' is no longer active.`);
  }
  return client;
}

export function parseSchemaAndTable(
  table: string,
  schema: string | undefined,
): { resolvedTable: string; resolvedSchema: string | undefined } {
  const trimmedSchema = schema?.trim();
  const normalizedSchema =
    trimmedSchema !== undefined && trimmedSchema !== "" ? trimmedSchema : undefined;
  if (!table.includes(".")) {
    return { resolvedTable: table, resolvedSchema: normalizedSchema };
  }
  const parts = table.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    throw new ValidationError(
      `Invalid table identifier '${sanitizeLogText(table.slice(0, 128))}'. Expected 'table' or 'schema.table' with non-empty segments.`,
    );
  }
  const embeddedSchema = parts[0];
  const resolvedTable = parts[1];
  if (normalizedSchema !== undefined && normalizedSchema !== embeddedSchema) {
    throw new ValidationError(
      `Conflicting schema '${sanitizeLogText(normalizedSchema.slice(0, 64))}' and qualified table '${sanitizeLogText(table.slice(0, 128))}'.`,
    );
  }
  return {
    resolvedSchema: embeddedSchema,
    resolvedTable,
  };
}

export function isMissingObjectError(error: unknown): boolean {
  const code = getPgSqlState(error);
  if (code === "42P01" || code === "42703" || code === "3F000") return true;
  return error instanceof Error && error.message.includes("does not exist");
}

export function mapVectorInsertError(
  error: unknown,
  rawColumnName: string,
  includeNotNull: boolean,
  tool: "pg_vector_insert" | "pg_vector_batch_insert" = "pg_vector_insert",
  isUpdate = false,
): Record<string, unknown> | null {
  if (!(error instanceof Error)) return null;
  const pgCode = getPgSqlState(error);
  const safeCol = sanitizeLogText(rawColumnName);
  const dimMatch = /expected (\d+) dimensions?, not (\d+)/.exec(error.message);
  if (dimMatch) {
    const expectedDim = dimMatch[1] ?? "0";
    const providedDim = dimMatch[2] ?? "0";
    return {
      success: false,
      error: `Vector dimension mismatch: column '${safeCol}' expects ${expectedDim} dimensions, but you provided ${providedDim} dimensions.`,
      code: "DIMENSION_MISMATCH",
      category: "validation",
      recoverable: false,
      expectedDimensions: parseInt(expectedDim, 10),
      providedDimensions: parseInt(providedDim, 10),
      suggestion: `Column expects ${expectedDim} dimensions but vector has ${providedDim}. Resize vector or check embedding model.`,
    };
  }
  if (
    includeNotNull &&
    (pgCode === "23502" ||
      error.message.includes("NOT NULL") ||
      error.message.includes("null value in column"))
  ) {
    return {
      success: false,
      error: "NOT NULL constraint violation",
      code: "NOT_NULL_VIOLATION",
      category: "validation",
      recoverable: false,
      suggestion: isUpdate
        ? "One or more updated columns violate a NOT NULL constraint. Provide non-null values in additionalColumns."
        : "Table has NOT NULL columns that require values. Use additionalColumns param or updateExisting mode to update existing rows.",
    };
  }
  if (
    pgCode === "42703" ||
    pgCode === "42704" ||
    pgCode === "42P01" ||
    pgCode === "3F000" ||
    error.message.includes("does not exist")
  ) {
    const sanitized = formatHandlerErrorResponse(error, { tool });
    return {
      ...sanitized,
      code: "OBJECT_NOT_FOUND",
      category: "resource",
      recoverable: false,
      suggestion:
        "Verify the table and column names using pg_list_tables and pg_describe_table",
    };
  }
  return null;
}

// [BOUNDARY]: Callers must pre-sanitize tableName (sanitizeTableName) and columnName (sanitizeIdentifier); conflictColumn and additionalColumns keys are sanitized internally.
export async function executeVectorUpdate(
  adapter: PostgresAdapter,
  tableName: string,
  columnName: string,
  vectorStr: string,
  conflictColumn: string,
  conflictValue: string | number,
  additionalColumns: Record<string, unknown> | undefined,
  txId: string | undefined,
): Promise<Record<string, unknown>> {
  const conflictCol = sanitizeIdentifier(conflictColumn);
  const setClauses: string[] = [`${columnName} = $1::vector`];
  const queryParams: unknown[] = [vectorStr, conflictValue];
  let paramIndex = 3;

  if (additionalColumns !== undefined) {
    for (const [col, val] of Object.entries(additionalColumns)) {
      setClauses.push(`${sanitizeIdentifier(col)} = $${String(paramIndex)}`);
      queryParams.push(val);
      paramIndex++;
    }
  }

  const sql = `UPDATE ${tableName} SET ${setClauses.join(", ")} WHERE ${conflictCol} = $2`;
  const client = resolveTxClient(adapter, txId);
  const result = client
    ? await adapter.executeOnConnection(client, sql, queryParams)
    : await adapter.executeQuery(sql, queryParams);

  if (result.rowsAffected === 0) {
    return {
      success: false,
      error: `No row found with ${sanitizeLogText(conflictColumn)} = ${sanitizeLogText(String(conflictValue))}`,
      code: "ROW_NOT_FOUND",
      category: "resource",
      recoverable: false,
      suggestion:
        "Use insert mode (without updateExisting) to create new rows, or verify the conflictValue exists",
    };
  }
  return {
    success: true,
    rowsAffected: result.rowsAffected,
    mode: "update",
    columnsUpdated: setClauses.length,
  };
}

export interface BatchInsertPlan {
  chunkCount: number;
  chunks: () => Generator<{ sql: string; allParams: unknown[] }>;
}

// [BOUNDARY]: PostgreSQL enforces a hard limit of 1,600 columns per table (1 vector col + data keys).
const MAX_BATCH_DATA_COLUMNS = 1_600;

// [BOUNDARY]: Callers must pre-sanitize tableName (sanitizeTableName) and columnName (sanitizeIdentifier); vectors[].data keys are sanitized internally.
export function planBatchInsertChunks(
  tableName: string,
  columnName: string,
  vectors: { vector: number[]; data?: Record<string, unknown> | undefined }[],
): BatchInsertPlan {
  const allDataKeys = new Set<string>();
  for (const v of vectors) {
    if (v.data !== undefined) {
      for (const k of Object.keys(v.data)) allDataKeys.add(k);
    }
  }
  if (1 + allDataKeys.size > MAX_BATCH_DATA_COLUMNS) {
    throw new ValidationError(
      `Batch insert combines ${String(1 + allDataKeys.size)} columns across rows, exceeding PostgreSQL's ${String(MAX_BATCH_DATA_COLUMNS)}-column limit.`,
    );
  }
  const dataColumns = Array.from(allDataKeys);
  const columns = [columnName, ...dataColumns.map((c) => sanitizeIdentifier(c))];
  // [INVARIANT]: Keep bind params below PostgreSQL's 65,535 wire-protocol limit per statement.
  const chunkSize = Math.max(
    1,
    Math.floor(60_000 / Math.max(1, columns.length)),
  );
  const colList = columns.join(", ");
  const chunkCount = Math.ceil(vectors.length / chunkSize);

  function* chunks(): Generator<{ sql: string; allParams: unknown[] }> {
    for (let start = 0; start < vectors.length; start += chunkSize) {
      const slice = vectors.slice(start, start + chunkSize);
      const valueRows: string[] = [];
      const allParams: unknown[] = [];
      let paramIndex = 1;
      for (const v of slice) {
        const rowValues = [`$${String(paramIndex++)}::vector`];
        allParams.push(`[${v.vector.join(",")}]`);
        for (const col of dataColumns) {
          rowValues.push(`$${String(paramIndex++)}`);
          allParams.push(
            v.data !== undefined && Object.hasOwn(v.data, col)
              ? (v.data[col] ?? null)
              : null,
          );
        }
        valueRows.push(`(${rowValues.join(", ")})`);
      }
      yield {
        sql: `INSERT INTO ${tableName} (${colList}) VALUES ${valueRows.join(", ")} `,
        allParams,
      };
    }
  }

  return { chunkCount, chunks };
}

export async function executeBatchChunks(
  adapter: PostgresAdapter,
  plan: BatchInsertPlan,
  txId: string | undefined,
): Promise<number> {
  const existingClient = resolveTxClient(adapter, txId);
  const canBeginTx =
    plan.chunkCount > 1 &&
    existingClient === undefined &&
    typeof adapter.beginTransaction === "function";
  const ownTxId = canBeginTx ? await adapter.beginTransaction() : undefined;
  const client =
    existingClient ??
    (ownTxId !== undefined
      ? adapter.getTransactionConnection(ownTxId)
      : undefined);
  let commitAttempted = false;
  try {
    if (ownTxId !== undefined && client === undefined) {
      throw new Error(
        "Transaction connection unavailable for batch vector insert",
      );
    }
    const iter = plan.chunks();
    const total = await new Promise<number>((resolve, reject) => {
      let running = 0;
      const step = (): void => {
        try {
          const next = iter.next();
          if (next.done === true) {
            resolve(running);
            return;
          }
          const { sql, allParams } = next.value;
          const p = client
            ? adapter.executeOnConnection(client, sql, allParams)
            : adapter.executeQuery(sql, allParams);
          p.then((res) => {
            running += res.rowsAffected ?? 0;
            step();
          }, reject);
        } catch (err: unknown) {
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      };
      step();
    });
    if (ownTxId !== undefined) {
      commitAttempted = true;
      await adapter.commitTransaction(ownTxId);
    }
    return total;
  } catch (error: unknown) {
    if (ownTxId !== undefined && !commitAttempted) {
      await adapter.rollbackTransaction(ownTxId).catch((rollbackErr: unknown) => {
        logger.warn("Failed to roll back internal batch insert transaction", {
          transactionId: ownTxId,
          error: sanitizeLogText(
            rollbackErr instanceof Error
              ? rollbackErr.message
              : String(rollbackErr),
          ),
        });
      });
    }
    throw error;
  }
}
