/**
 * PostgreSQL pgvector - Insert Operations
 *
 * Write tools: single insert and batch insert for vectors.
 * 2 tools total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { ValidationError } from "../../../../types/index.js";
import type { z } from "zod";
import { write } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { logger } from "../../../../utils/logger.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import {
  VectorInsertOutputSchema,
  VectorBatchInsertOutputSchema,
} from "../../schemas/index.js";
import {
  VectorInsertSchemaBase,
  VectorInsertSchema,
  BatchInsertSchemaBase,
  BatchInsertSchema,
} from "./data-insert-schemas.js";
import { checkTableAndColumn } from "./data.js";
import { asOptionalString, isRecord } from "../../../../utils/type-guards.js";

function getOptionalTxId(params: unknown): string | undefined {
  return isRecord(params)
    ? asOptionalString(params["transactionId"])
    : undefined;
}

function resolveTxClient(
  adapter: PostgresAdapter,
  txId: string | undefined,
): ReturnType<PostgresAdapter["getTransactionConnection"]> {
  if (!txId) return undefined;
  const client = adapter.getTransactionConnection(txId);
  if (client === undefined) {
    throw new ValidationError(`Transaction '${txId}' is no longer active.`);
  }
  return client;
}

function parseSchemaAndTable(
  table: string,
  schema: string | undefined,
): { resolvedTable: string; resolvedSchema: string | undefined } {
  if (!table.includes(".")) {
    return { resolvedTable: table, resolvedSchema: schema };
  }
  const parts = table.split(".");
  if (parts.length !== 2 || parts[0] === "" || parts[1] === "") {
    return { resolvedTable: table, resolvedSchema: schema };
  }
  return {
    resolvedSchema: parts[0],
    resolvedTable: parts[1] ?? table,
  };
}

function mapVectorInsertError(
  error: unknown,
  columnName: string,
  includeNotNull: boolean,
  tool: "pg_vector_insert" | "pg_vector_batch_insert" = "pg_vector_insert",
  isUpdate = false,
): Record<string, unknown> | null {
  if (!(error instanceof Error)) return null;
  const dimMatch = /expected (\d+) dimensions?, not (\d+)/.exec(error.message);
  if (dimMatch) {
    const expectedDim = dimMatch[1] ?? "0";
    const providedDim = dimMatch[2] ?? "0";
    return {
      success: false,
      error: `Vector dimension mismatch: column '${columnName}' expects ${expectedDim} dimensions, but you provided ${providedDim} dimensions.`,
      code: "DIMENSION_MISMATCH",
      category: "validation",
      recoverable: false,
      expectedDimensions: parseInt(expectedDim, 10),
      providedDimensions: parseInt(providedDim, 10),
      suggestion: `Column expects ${expectedDim} dimensions but vector has ${providedDim}. Resize vector or check embedding model.`,
    };
  }
  if (!includeNotNull) return null;
  if (
    error.message.includes("NOT NULL") ||
    error.message.includes("null value in column")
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
  if (error.message.includes("does not exist")) {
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

async function executeVectorUpdate(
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

function validateVectorInsertInput(
  parsed: z.infer<typeof VectorInsertSchema>,
): Record<string, unknown> | null {
  if (parsed.table === "" || parsed.column === "") {
    return {
      success: false,
      error:
        parsed.table === ""
          ? "table (or tableName) parameter is required"
          : "column (or col) parameter is required",
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
      suggestion: "Provide both table and column parameters",
      requiredParams: ["table", "column", "vector"],
    };
  }
  if (
    parsed.vector === undefined ||
    !Array.isArray(parsed.vector) ||
    parsed.vector.length === 0
  ) {
    return {
      success: false,
      error:
        "vector parameter is required and must be a non-empty array of numbers",
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
      suggestion: "Provide a non-empty array of numbers for vector",
      requiredParams: ["table", "column", "vector"],
    };
  }
  if (
    parsed.updateExisting === true &&
    (parsed.conflictColumn === undefined || parsed.conflictValue === undefined)
  ) {
    return {
      success: false,
      error:
        "updateExisting requires both conflictColumn and conflictValue parameters",
      code: "VALIDATION_ERROR",
      category: "validation",
      recoverable: false,
      suggestion:
        'Specify conflictColumn (e.g., "id") and conflictValue (e.g., 123) to identify the row to update',
      example:
        '{ updateExisting: true, conflictColumn: "id", conflictValue: 42, vector: [...] }',
    };
  }
  return null;
}

function isMissingObjectError(error: unknown): boolean {
  const cause = error instanceof Error ? error.cause : undefined;
  const code =
    typeof cause === "object" && cause !== null && "code" in cause
      ? String(cause.code)
      : "";
  if (code === "42P01" || code === "42703" || code === "3F000") return true;
  return error instanceof Error && error.message.includes("does not exist");
}

async function handleVectorInsert(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = VectorInsertSchema.parse(params);
    const inputErr = validateVectorInsertInput(parsed);
    if (inputErr !== null) return inputErr;

    const { resolvedTable, resolvedSchema } = parseSchemaAndTable(
      parsed.table,
      parsed.schema,
    );
    const tableName = sanitizeTableName(resolvedTable, resolvedSchema);
    const columnName = sanitizeIdentifier(parsed.column);
    const vectorStr = `[${(parsed.vector ?? []).join(",")}]`;
    const txId = parsed.transactionId ?? getOptionalTxId(params);

    // Pre-check inside active caller transactions to avoid poisoning them; defer to catch otherwise
    if (txId !== undefined) {
      const missing = await checkTableAndColumn(adapter, resolvedTable, parsed.column, resolvedSchema ?? "public", txId);
      if (missing) return { success: false, recoverable: false, ...missing };
    }
    const conflictColumn = parsed.conflictColumn;
    const conflictValue = parsed.conflictValue;
    const isUpdate =
      parsed.updateExisting === true &&
      conflictColumn !== undefined &&
      conflictValue !== undefined;

    try {
      if (isUpdate) {
        return await executeVectorUpdate(adapter, tableName, columnName, vectorStr, conflictColumn, conflictValue, parsed.additionalColumns, txId);
      }
      const columns = [columnName];
      const values = ["$1::vector"];
      const params_: unknown[] = [vectorStr];
      let paramIndex = 2;
      if (parsed.additionalColumns !== undefined) {
        for (const [col, val] of Object.entries(parsed.additionalColumns)) {
          columns.push(sanitizeIdentifier(col));
          values.push(`$${String(paramIndex++)}`);
          params_.push(val);
        }
      }
      const sql = `INSERT INTO ${tableName} (${columns.join(", ")}) VALUES (${values.join(", ")})`;
      const client = resolveTxClient(adapter, txId);
      const result = client
        ? await adapter.executeOnConnection(client, sql, params_)
        : await adapter.executeQuery(sql, params_);
      return { success: true, rowsAffected: result.rowsAffected };
    } catch (error: unknown) {
      if (txId === undefined && isMissingObjectError(error)) {
        const missing = await checkTableAndColumn(adapter, resolvedTable, parsed.column, resolvedSchema ?? "public", txId);
        if (missing) return { success: false, recoverable: false, ...missing };
      }
      const mapped = mapVectorInsertError(error, columnName, true, "pg_vector_insert", isUpdate);
      if (mapped !== null) return mapped;
      throw error;
    }
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_vector_insert" });
  }
}

export function createVectorInsertTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_vector_insert",
    description:
      "Insert a vector into a table, or update an existing row's vector. For upsert: use updateExisting + conflictColumn + conflictValue to UPDATE existing rows (avoids NOT NULL issues).",
    group: "vector",
    inputSchema: VectorInsertSchemaBase,
    outputSchema: VectorInsertOutputSchema,
    annotations: write("Insert Vector"),
    icons: getToolIcons("vector", write("Insert Vector")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleVectorInsert(adapter, params),
  };
}

interface BatchInsertPlan {
  chunkCount: number;
  chunks: () => Generator<{ sql: string; allParams: unknown[] }>;
}

// [BOUNDARY]: PostgreSQL enforces a hard limit of 1,600 columns per table (1 vector col + data keys).
const MAX_BATCH_DATA_COLUMNS = 1_600;

function planBatchInsertChunks(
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
  const chunkSize = Math.max(1, Math.floor(60_000 / Math.max(1, columns.length)));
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
            v.data !== undefined && Object.hasOwn(v.data, col) ? (v.data[col] ?? null) : null,
          );
        }
        valueRows.push(`(${rowValues.join(", ")})`);
      }
      yield { sql: `INSERT INTO ${tableName} (${colList}) VALUES ${valueRows.join(", ")} `, allParams };
    }
  }

  return { chunkCount, chunks };
}

async function executeBatchChunks(
  adapter: PostgresAdapter,
  plan: BatchInsertPlan,
  txId: string | undefined,
): Promise<number> {
  const existingClient = resolveTxClient(adapter, txId);
  const canBeginTx =
    plan.chunkCount > 1 && existingClient === undefined && typeof adapter.beginTransaction === "function";
  const ownTxId = canBeginTx ? await adapter.beginTransaction() : undefined;
  const client = existingClient ?? (ownTxId !== undefined ? adapter.getTransactionConnection(ownTxId) : undefined);
  try {
    if (ownTxId !== undefined && client === undefined) throw new Error("Transaction connection unavailable for batch vector insert");
    // [INVARIANT]: Consume chunks lazily one-at-a-time without await-in-loop or stack recursion.
    const iter = plan.chunks();
    const total = await new Promise<number>((resolve, reject) => {
      let running = 0;
      const step = (): void => {
        try {
          const next = iter.next();
          if (next.done === true) { resolve(running); return; }
          const { sql, allParams } = next.value;
          const p = client ? adapter.executeOnConnection(client, sql, allParams) : adapter.executeQuery(sql, allParams);
          p.then((res) => { running += res.rowsAffected ?? 0; step(); }, reject);
        } catch (err: unknown) { reject(err instanceof Error ? err : new Error(String(err))); }
      };
      step();
    });
    if (ownTxId !== undefined) await adapter.commitTransaction(ownTxId);
    return total;
  } catch (error: unknown) {
    if (ownTxId !== undefined) {
      await adapter.rollbackTransaction(ownTxId).catch((rollbackErr: unknown) => {
        logger.warn("Failed to roll back internal batch insert transaction", { transactionId: ownTxId, error: rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr) });
      });
    }
    throw error;
  }
}

async function handleVectorBatchInsert(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = BatchInsertSchema.parse(params);
    if (parsed.table === "" || parsed.column === "") {
      return {
        success: false,
        error:
          parsed.table === ""
            ? "table (or tableName) parameter is required"
            : "column (or col) parameter is required",
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
        suggestion: "Provide both table and column parameters",
        requiredParams: ["table", "column", "vectors"],
      };
    }
    if (!parsed.vectors || !Array.isArray(parsed.vectors)) {
      return {
        success: false,
        error:
          "Validation error: vectors parameter is required and must be an array",
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
        suggestion: "Provide an array of vector objects",
      };
    }

    const { resolvedTable, resolvedSchema } = parseSchemaAndTable(
      parsed.table,
      parsed.schema,
    );
    const tableName = sanitizeTableName(resolvedTable, resolvedSchema);
    const columnName = sanitizeIdentifier(parsed.column);
    const txId = parsed.transactionId ?? getOptionalTxId(params);

    if (parsed.vectors.length === 0) return { success: true, rowsInserted: 0, message: "No vectors to insert" };

    // Pre-check inside active caller transactions to avoid poisoning them; defer to catch otherwise
    if (txId !== undefined) {
      const existenceError = await checkTableAndColumn(adapter, resolvedTable, parsed.column, resolvedSchema ?? "public", txId);
      if (existenceError !== null) {
        return { success: false, recoverable: false, ...existenceError };
      }
    }

    const plan = planBatchInsertChunks(tableName, columnName, parsed.vectors);
    try {
      const rowsAffected = await executeBatchChunks(adapter, plan, txId);
      return { success: true, rowsInserted: parsed.vectors.length, rowsAffected };
    } catch (error: unknown) {
      if (txId === undefined && isMissingObjectError(error)) {
        const existenceError = await checkTableAndColumn(adapter, resolvedTable, parsed.column, resolvedSchema ?? "public", txId);
        if (existenceError !== null) {
          return { success: false, recoverable: false, ...existenceError };
        }
      }
      const mapped = mapVectorInsertError(error, columnName, false, "pg_vector_batch_insert");
      if (mapped !== null) return mapped;
      throw error;
    }
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_vector_batch_insert",
    });
  }
}

export function createVectorBatchInsertTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_vector_batch_insert",
    description:
      'Efficiently insert multiple vectors. vectors param expects array of {vector: [...], data?: {...}} objects, NOT raw arrays. Example: vectors: [{vector: [0.1, 0.2], data: {name: "a"}}]',
    group: "vector",
    inputSchema: BatchInsertSchemaBase,
    outputSchema: VectorBatchInsertOutputSchema,
    annotations: write("Batch Insert Vectors"),
    icons: getToolIcons("vector", write("Batch Insert Vectors")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleVectorBatchInsert(adapter, params),
  };
}
