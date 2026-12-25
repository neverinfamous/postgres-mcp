/**
 * PostgreSQL pgvector - Insert Operations
 *
 * Write tools: single insert and batch insert for vectors.
 * 2 tools total. Helper functions live in `./data-insert-helpers.ts`.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import type { z } from "zod";
import { write } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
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
import {
  executeBatchChunks,
  executeVectorUpdate,
  getOptionalTxId,
  isMissingObjectError,
  mapVectorInsertError,
  parseSchemaAndTable,
  planBatchInsertChunks,
  resolveTxClient,
} from "./data-insert-helpers.js";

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

function validateBatchInsertInput(
  parsed: z.infer<typeof BatchInsertSchema>,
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
  return null;
}

function buildVectorInsertSql(
  tableName: string,
  columnName: string,
  vectorStr: string,
  additionalColumns: Record<string, unknown> | undefined,
): { sql: string; params: unknown[] } {
  const columns = [columnName];
  const values = ["$1::vector"];
  const queryParams: unknown[] = [vectorStr];
  let paramIndex = 2;
  if (additionalColumns !== undefined) {
    for (const [col, val] of Object.entries(additionalColumns)) {
      columns.push(sanitizeIdentifier(col));
      values.push(`$${String(paramIndex++)}`);
      queryParams.push(val);
    }
  }
  return {
    sql: `INSERT INTO ${tableName} (${columns.join(", ")}) VALUES (${values.join(", ")})`,
    params: queryParams,
  };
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
    const schemaName =
      resolvedSchema !== undefined && resolvedSchema.trim() !== ""
        ? resolvedSchema
        : "public";
    const tableName = sanitizeTableName(resolvedTable, schemaName);
    const columnName = sanitizeIdentifier(parsed.column);
    const vectorStr = `[${(parsed.vector ?? []).join(",")}]`;
    const txId = parsed.transactionId ?? getOptionalTxId(params);

    // [INVARIANT]: Pre-check inside active txId to avoid aborting the transaction (25P02); defer to catch on auto-commit fast path.
    if (txId !== undefined) {
      const missing = await checkTableAndColumn(adapter, resolvedTable, parsed.column, schemaName, txId);
      if (missing) return { success: false, ...missing };
    }
    const { conflictColumn, conflictValue } = parsed;
    const isUpdate =
      parsed.updateExisting === true &&
      conflictColumn !== undefined &&
      conflictValue !== undefined;

    try {
      if (isUpdate) {
        return await executeVectorUpdate(
          adapter, tableName, columnName, vectorStr, conflictColumn, conflictValue, parsed.additionalColumns, txId,
        );
      }
      const { sql, params: queryParams } = buildVectorInsertSql(tableName, columnName, vectorStr, parsed.additionalColumns);
      const client = resolveTxClient(adapter, txId);
      const result = client
        ? await adapter.executeOnConnection(client, sql, queryParams)
        : await adapter.executeQuery(sql, queryParams);
      return { success: true, rowsAffected: result.rowsAffected };
    } catch (error: unknown) {
      if (txId === undefined && isMissingObjectError(error)) {
        const missing = await checkTableAndColumn(adapter, resolvedTable, parsed.column, resolvedSchema ?? "public", txId);
        if (missing) return { success: false, ...missing };
      }
      const mapped = mapVectorInsertError(error, parsed.column, true, "pg_vector_insert", isUpdate);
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

async function handleVectorBatchInsert(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = BatchInsertSchema.parse(params);
    const inputErr = validateBatchInsertInput(parsed);
    if (inputErr !== null) return inputErr;
    const vectors = parsed.vectors;
    if (!vectors) {
      return {
        success: false,
        error: "Validation error: vectors parameter is required and must be an array",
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
    const schemaName =
      resolvedSchema !== undefined && resolvedSchema.trim() !== ""
        ? resolvedSchema
        : "public";
    const tableName = sanitizeTableName(resolvedTable, schemaName);
    const columnName = sanitizeIdentifier(parsed.column);
    const txId = parsed.transactionId ?? getOptionalTxId(params);

    // [INVARIANT]: Validate caller transactionId even when vectors array is empty.
    resolveTxClient(adapter, txId);
    if (vectors.length === 0) {
      return { success: true, rowsInserted: 0, message: "No vectors to insert" };
    }

    // [INVARIANT]: Pre-check inside active txId to avoid aborting the transaction (25P02); defer to catch on auto-commit fast path.
    if (txId !== undefined) {
      const existenceError = await checkTableAndColumn(adapter, resolvedTable, parsed.column, schemaName, txId);
      if (existenceError !== null) {
        return { success: false, ...existenceError };
      }
    }

    const plan = planBatchInsertChunks(tableName, columnName, vectors);
    try {
      const rowsAffected = await executeBatchChunks(adapter, plan, txId);
      return { success: true, rowsInserted: vectors.length, rowsAffected };
    } catch (error: unknown) {
      if (txId === undefined && isMissingObjectError(error)) {
        const existenceError = await checkTableAndColumn(adapter, resolvedTable, parsed.column, resolvedSchema ?? "public", txId);
        if (existenceError !== null) {
          return { success: false, ...existenceError };
        }
      }
      const mapped = mapVectorInsertError(error, parsed.column, false, "pg_vector_batch_insert");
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
