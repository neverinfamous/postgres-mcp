/**
 * postgres-mcp - Core Transaction Schemas
 *
 * Input validation and output schemas for transaction operations.
 */

import { z } from "zod";
import { isRecord } from "../../../../utils/type-guards.js";

import { defaultToEmpty } from "./queries.js";
import { ErrorResponseFields } from "../error-response-fields.js";

// =============================================================================
// Transaction Schemas
// =============================================================================

const ISOLATION_LEVEL_MAP: Readonly<Record<string, string>> = Object.freeze({
  RU: "READ UNCOMMITTED",
  RC: "READ COMMITTED",
  RR: "REPEATABLE READ",
  S: "SERIALIZABLE",
  READUNCOMMITTED: "READ UNCOMMITTED",
  READCOMMITTED: "READ COMMITTED",
  REPEATABLEREAD: "REPEATABLE READ",
});

/**
 * Preprocess transaction begin params:
 * - Normalize isolationLevel case (serializable → SERIALIZABLE)
 * - Handle shorthand forms (ru → READ UNCOMMITTED, etc.)
 */
function preprocessBeginParams(input: unknown): unknown {
  const raw = defaultToEmpty(input);
  if (!isRecord(raw)) return raw;
  const normalized: Record<string, unknown> = { ...raw };
  if (
    normalized["isolation_level"] !== undefined &&
    normalized["isolationLevel"] === undefined
  ) {
    normalized["isolationLevel"] = normalized["isolation_level"];
  }
  if (typeof normalized["isolationLevel"] === "string") {
    const level = normalized["isolationLevel"].toUpperCase().trim();
    normalized["isolationLevel"] =
      ISOLATION_LEVEL_MAP[level.replace(/\s+/g, "")] ?? level;
  }
  return normalized;
}

// Base schema for MCP visibility — uses z.string() so invalid values reach the
// handler's try/catch instead of being rejected as raw MCP -32602 errors.
export const BeginTransactionSchemaBase = z.object({
  isolationLevel: z.string().optional().describe("Transaction isolation level"),
  isolation_level: z.string().optional().describe("Alias for isolationLevel"),
  read_only: z
    .boolean()
    .optional()
    .describe("Set to true for read-only transaction"),
  readOnly: z.boolean().optional().describe("Alias for read_only"),
});

// Internal schema with strict enum validation (used inside handler try/catch)
const BeginTransactionValidationSchema = z.object({
  isolationLevel: z
    .enum([
      "READ UNCOMMITTED",
      "READ COMMITTED",
      "REPEATABLE READ",
      "SERIALIZABLE",
    ])
    .optional()
    .describe("Transaction isolation level"),
  read_only: z
    .boolean()
    .optional()
    .describe("Set to true for read-only transaction"),
});

// [INVARIANT]: Conflicting read_only/readOnly aliases fail closed to true; non-booleans forward to read_only for Zod rejection.
function resolveFailSafeReadOnly(
  normalized: Record<string, unknown>,
): Record<string, unknown> {
  const roSnake = normalized["read_only"];
  const roCamel = normalized["readOnly"];
  delete normalized["readOnly"];
  if (roSnake !== undefined && typeof roSnake !== "boolean") {
    normalized["read_only"] = roSnake;
    return normalized;
  }
  if (roCamel !== undefined && typeof roCamel !== "boolean") {
    normalized["read_only"] = roCamel;
    return normalized;
  }
  if (roSnake === true || roCamel === true) {
    normalized["read_only"] = true;
  } else if (roSnake === false || roCamel === false) {
    normalized["read_only"] = false;
  }
  return normalized;
}

export const BeginTransactionSchema = z.preprocess((val) => {
  const obj = preprocessBeginParams(val);
  if (isRecord(obj)) {
    return resolveFailSafeReadOnly(obj);
  }
  return obj;
}, BeginTransactionValidationSchema);

// Base schema for MCP visibility (shows transactionId and aliases)
export const TransactionIdSchemaBase = z.object({
  transactionId: z
    .string()
    .optional()
    .describe("Transaction ID from pg_transaction_begin"),
  txId: z.string().optional().describe("Alias for transactionId"),
  tx: z.string().optional().describe("Alias for transactionId"),
});

// Transformed schema with alias resolution and undefined handling
export const TransactionIdSchema = z
  .preprocess(defaultToEmpty, TransactionIdSchemaBase)
  .transform((data) => ({
    transactionId: data.transactionId ?? data.txId ?? data.tx ?? "",
  }))
  .refine((data) => data.transactionId !== "", {
    error:
      'transactionId is required. Get one from pg_transaction_begin first, then pass {transactionId: "..."}',
  });

// Base schema for MCP visibility
export const SavepointSchemaBase = z.object({
  transactionId: z.string().optional().describe("Transaction ID"),
  txId: z.string().optional().describe("Alias for transactionId"),
  tx: z.string().optional().describe("Alias for transactionId"),
  name: z.string().optional().describe("Savepoint name"),
  savepoint: z.string().optional().describe("Alias for name"),
});

// Transformed schema with alias resolution and undefined handling
export const SavepointSchema = z
  .preprocess(defaultToEmpty, SavepointSchemaBase)
  .transform((data) => ({
    transactionId: data.transactionId ?? data.txId ?? data.tx ?? "",
    name: data.name ?? data.savepoint ?? "",
  }))
  .refine((data) => data.transactionId !== "" && data.name !== "", {
    error:
      'Both transactionId and name are required. Example: {transactionId: "...", name: "sp1"}',
  })
  .refine(
    (data) => data.name === "" || /^[a-zA-Z_][a-zA-Z0-9_]*$/.test(data.name),
    {
      error:
        "Savepoint name must be a valid SQL identifier (letters, numbers, underscores only)",
    },
  );

// Base schema for MCP visibility — uses z.unknown() for statements and
// z.string() for isolationLevel so invalid values reach the handler's try/catch.
export const TransactionExecuteSchemaBase = z.object({
  statements: z
    .unknown()
    .optional()
    .describe(
      'Statements to execute atomically. Each must be an object with {sql: "..."} format.',
    ),
  transactionId: z
    .string()
    .optional()
    .describe(
      "Optional: Join existing transaction from pg_transaction_begin. If omitted, creates new auto-commit transaction.",
    ),
  txId: z.string().optional().describe("Alias for transactionId"),
  tx: z.string().optional().describe("Alias for transactionId"),
  isolationLevel: z
    .string()
    .optional()
    .describe(
      "Transaction isolation level (only applies if transactionId is omitted)",
    ),
  isolation_level: z.string().optional().describe("Alias for isolationLevel"),
  read_only: z
    .boolean()
    .optional()
    .describe(
      "Set to true for read-only transaction (only applies if transactionId is omitted)",
    ),
  readOnly: z.boolean().optional().describe("Alias for read_only"),
  limit: z
    .number()
    .optional()
    .describe("Maximum number of rows to return per statement (default: 1000, range: 1-10000)"),
});

// Internal schema with strict validation (used inside handler try/catch)
const TransactionExecuteValidationSchema = z.object({
  statements: z
    .array(
      z.object({
        sql: z.string().optional().describe("SQL statement to execute"),
        query: z.string().optional().describe("Alias for sql"),
        params: z.array(z.unknown()).optional().describe("Query parameters"),
      }),
    )
    .optional()
    .describe(
      'Statements to execute atomically. Each must be an object with {sql: "..."} format.',
    ),
  transactionId: z
    .string()
    .optional()
    .describe(
      "Optional: Join existing transaction from pg_transaction_begin. If omitted, creates new auto-commit transaction.",
    ),
  txId: z.string().optional().describe("Alias for transactionId"),
  tx: z.string().optional().describe("Alias for transactionId"),
  isolationLevel: z
    .enum([
      "READ UNCOMMITTED",
      "READ COMMITTED",
      "REPEATABLE READ",
      "SERIALIZABLE",
    ])
    .optional()
    .describe("Transaction isolation level"),
  read_only: z
    .boolean()
    .optional()
    .describe("Set to true for read-only transaction"),
  limit: z
    .number()
    .int()
    .min(1)
    .max(10000)
    .optional()
    .describe("Maximum number of rows to return per statement (1-10000, default: 1000)"),
});

// Normalizes aliases/isolationLevel, applies fail-safe read_only, and validates non-empty statements for pg_transaction_execute
export const TransactionExecuteSchema = z
  .preprocess((val: unknown) => {
    const obj = preprocessBeginParams(defaultToEmpty(val));
    if (isRecord(obj)) {
      return resolveFailSafeReadOnly({ ...obj });
    }
    return obj;
  }, TransactionExecuteValidationSchema)
  .transform((data) => ({
    statements: (data.statements ?? []).map((stmt) => ({
      sql: stmt.sql ?? stmt.query ?? "",
      params: stmt.params,
    })),
    transactionId: data.transactionId ?? data.txId ?? data.tx,
    isolationLevel: data.isolationLevel,
    read_only: data.read_only,
    limit: data.limit ?? 1000,
  }))
  .refine((data) => data.statements.length > 0, {
    error:
      'statements is required. Format: {statements: [{sql: "INSERT INTO..."}, {sql: "UPDATE..."}]}. Each statement must be an object with "sql" property, not a raw string.',
  })
  .refine((data) => data.statements.every((s) => s.sql !== ""), {
    error:
      'Each statement must have "sql" (or "query" alias). Format: {statements: [{sql: "INSERT INTO..."}]}',
  });

// =============================================================================
// Transaction Output Schemas
// =============================================================================

// Output schema for pg_transaction_begin
export const TransactionBeginOutputSchema = z
  .object({
    success: z
      .boolean()
      .optional()
      .describe("False when the operation failed (omitted on success)"),
    error: z
      .string()
      .optional()
      .describe("Error message when success is false"),
    transactionId: z
      .string()
      .optional()
      .describe("Unique transaction ID for subsequent operations"),
    isolationLevel: z
      .string()
      .optional()
      .describe("Transaction isolation level"),
    read_only: z
      .boolean()
      .optional()
      .describe("Whether transaction is read-only"),
    message: z.string().optional().describe("Confirmation message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_transaction_commit, pg_transaction_rollback
export const TransactionResultOutputSchema = z
  .object({
    success: z.boolean().describe("Whether the operation succeeded"),
    error: z
      .string()
      .optional()
      .describe("Error message when success is false"),
    transactionId: z
      .string()
      .optional()
      .describe("Transaction ID that was operated on"),
    message: z.string().optional().describe("Result message"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_transaction_status
export const TransactionStatusOutputSchema = z
  .object({
    success: z
      .boolean()
      .optional()
      .describe("False when the operation failed (omitted on success)"),
    error: z
      .string()
      .optional()
      .describe("Error message when success is false"),
    status: z
      .enum(["active", "aborted", "not_found"])
      .optional()
      .describe(
        "Transaction state: active (ready for ops), aborted (needs rollback), or not_found (already ended)",
      ),
    transactionId: z.string().optional().describe("Transaction ID queried"),
    active: z
      .boolean()
      .optional()
      .describe("Whether the transaction connection still exists"),
    message: z
      .string()
      .optional()
      .describe("Human-readable status description"),
  })
  .extend(ErrorResponseFields.shape);

// Output schema for pg_transaction_savepoint, pg_transaction_release, pg_transaction_rollback_to
export const SavepointResultOutputSchema = z
  .object({
    success: z.boolean().describe("Whether the operation succeeded"),
    error: z
      .string()
      .optional()
      .describe("Error message when success is false"),
    transactionId: z.string().optional().describe("Transaction ID"),
    savepoint: z.string().optional().describe("Savepoint name"),
    message: z.string().optional().describe("Result message"),
  })
  .extend(ErrorResponseFields.shape);

// Statement result schema for transaction execute
const StatementResultSchema = z.object({
  sql: z.string().describe("Executed SQL statement"),
  rowsAffected: z.number().describe("Number of rows affected"),
  rowCount: z.number().describe("Number of rows returned"),
  rows: z
    .array(z.record(z.string(), z.unknown()))
    .optional()
    .describe("Returned rows (when using RETURNING)"),
});

// Output schema for pg_transaction_execute
export const TransactionExecuteOutputSchema = z
  .object({
    success: z
      .boolean()
      .describe("Whether all statements executed successfully"),
    error: z
      .string()
      .optional()
      .describe("Error message when success is false"),
    statementsExecuted: z
      .number()
      .optional()
      .describe("Number of statements executed"),
    statementsTotal: z
      .number()
      .optional()
      .describe("Total number of statements attempted"),
    failedStatement: z
      .string()
      .optional()
      .describe("SQL of the statement that failed"),
    autoRolledBack: z
      .boolean()
      .optional()
      .describe("Whether the transaction was automatically rolled back"),
    results: z
      .array(StatementResultSchema)
      .optional()
      .describe("Results from each statement"),
    transactionId: z
      .string()
      .optional()
      .describe("Transaction ID (when joining existing transaction)"),
    read_only: z
      .boolean()
      .optional()
      .describe("Whether new transaction is read-only"),
  })
  .extend(ErrorResponseFields.shape);
