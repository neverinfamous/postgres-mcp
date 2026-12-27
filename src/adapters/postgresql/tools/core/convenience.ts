/**
 * PostgreSQL Core Tools - Convenience Operations
 *
 * Tool factories for common database operations:
 * - pg_upsert: INSERT ... ON CONFLICT UPDATE
 * - pg_batch_insert: Multi-row insert
 *
 * Schemas and validation utilities live in ./convenience-schemas.ts
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
  QueryResult,
} from "../../../../types/index.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { idempotent, write } from "../../../../utils/annotations.js";
import { runSequential } from "../../../../utils/async-helpers.js";
import {
  buildProgressContext,
  createBatchProgressReporter,
  type ProgressContext,
} from "../../../../utils/progress-utils.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { asOptionalString, isRecord } from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "./error-helpers.js";
import { ErrorCategory } from "../../../../types/error-types.js";
import { ValidationError } from "../../../../types/errors.js";
import {
  sanitizeIdentifier,
  sanitizeIdentifiers,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { WriteQueryOutputSchema } from "./schemas/index.js";
import {
  validateTableExists,
  UpsertSchemaBase,
  UpsertSchema,
  BatchInsertSchemaBase,
  BatchInsertSchema,
} from "./convenience-schemas.js";

export {
  validateTableExists,
  UpsertSchemaBase,
  UpsertSchema,
  BatchInsertSchemaBase,
  BatchInsertSchema,
  CountSchemaBase,
  CountSchema,
  ExistsSchemaBase,
  ExistsSchema,
  TruncateSchemaBase,
  TruncateSchema,
  preprocessTableParams,
} from "./convenience-schemas.js";

function extractTransactionId(params: unknown): string | undefined {
  return isRecord(params) ? asOptionalString(params["transactionId"]) : undefined;
}

async function runWithOptionalTx(
  adapter: PostgresAdapter,
  sql: string,
  values: unknown[] | undefined,
  txId: string | undefined,
): Promise<QueryResult> {
  if (txId === undefined) {
    return adapter.executeQuery(sql, values);
  }
  const txRecord =
    typeof adapter.getTransactionRecord === "function"
      ? adapter.getTransactionRecord(txId)
      : undefined;
  if (txRecord?.readOnly === true) {
    throw new ValidationError(
      "Cannot execute write query inside a read-only transaction",
    );
  }
  const client = txRecord?.client ?? adapter.getTransactionConnection(txId);
  if (!client) {
    throw new ValidationError(
      `Invalid or expired transactionId: ${sanitizeLogText(txId)}. Use pg_transaction_begin to start a new transaction.`,
    );
  }
  return adapter.executeOnConnection(client, sql, values);
}

function buildUpsertConstraintError(
  conflictColumns: string[],
  qualifiedTable: string,
  conflictCols: string,
): Record<string, unknown> {
  return {
    success: false,
    error:
      `conflictColumns [${conflictColumns.join(", ")}] must reference columns with a UNIQUE constraint or PRIMARY KEY. ` +
      `Create a unique constraint first: ALTER TABLE ${qualifiedTable} ADD CONSTRAINT unique_name UNIQUE (${conflictCols})`,
    code: "CONSTRAINT_ERROR",
    category: ErrorCategory.VALIDATION,
    suggestion:
      "Add a UNIQUE constraint to the conflict columns before upserting.",
    recoverable: false,
    details: undefined,
  };
}

function resolveUpsertOperation(
  firstRow: Record<string, unknown> | undefined,
  rowsAffected: number,
): "insert" | "update" | "none" {
  if (firstRow === undefined && rowsAffected === 0) return "none";
  return Number(firstRow?.["_xmax"] ?? 0) === 0 ? "insert" : "update";
}

async function handleUpsert(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  const parsed = UpsertSchema.parse(params);
  const schemaName = parsed.schema !== undefined && parsed.schema.trim() !== "" ? parsed.schema : "public";
  const txId = extractTransactionId(params);
  const validationError = await validateTableExists(
    adapter,
    parsed.table,
    schemaName,
    txId,
  );
  if (validationError) {
    return validationError;
  }

  const qualifiedTable = sanitizeTableName(parsed.table, schemaName);
  const columns = Object.keys(parsed.data);
  const values = Object.values(parsed.data).map((value) =>
    value !== null && typeof value === "object" ? JSON.stringify(value) : value,
  );

  const columnList = sanitizeIdentifiers(columns).join(", ");
  const placeholders = columns.map((_, i) => `$${String(i + 1)}`).join(", ");
  const conflictCols = sanitizeIdentifiers(parsed.conflictColumns).join(", ");
  const updateCols =
    parsed.updateColumns ??
    columns.filter((c) => !parsed.conflictColumns.includes(c));
  const conflictAction =
    updateCols.length === 0
      ? "DO NOTHING"
      : `DO UPDATE SET ${updateCols
          .map((c) => {
            const quoted = sanitizeIdentifier(c);
            return `${quoted} = EXCLUDED.${quoted}`;
          })
          .join(", ")}`;

  const returningCols = parsed.returning ?? [];
  const hasReturning = returningCols.length > 0;
  // [INTENT]: PostgreSQL system column xmax is 0 for inserts and non-zero for ON CONFLICT updates; stripped from returned rows below.
  const xmaxClause = "xmax::text::bigint as _xmax";
  const returningClause = hasReturning
    ? ` RETURNING ${returningCols.map((c) => (c === "*" ? "*" : sanitizeIdentifier(c))).join(", ")}, ${xmaxClause}`
    : ` RETURNING ${xmaxClause}`;

  const sql = `INSERT INTO ${qualifiedTable} (${columnList}) VALUES (${placeholders}) ON CONFLICT (${conflictCols}) ${conflictAction}${returningClause}`;

  try {
    const result = await runWithOptionalTx(adapter, sql, values, txId);
    const firstRow = result.rows?.[0];
    const rowsAffected = result.rowsAffected ?? 0;
    const operation = resolveUpsertOperation(firstRow, rowsAffected);
    const cleanedRows = result.rows?.map((row) =>
      Object.fromEntries(
        Object.entries(row).filter(([key]) => key !== "_xmax"),
      ),
    );
    return {
      success: true,
      operation,
      rowsAffected,
      ...(hasReturning &&
        cleanedRows &&
        cleanedRows.length > 0 && { rows: cleanedRows }),
    };
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.message.toLowerCase().includes("no unique or exclusion constraint")
    ) {
      return buildUpsertConstraintError(
        parsed.conflictColumns,
        qualifiedTable,
        conflictCols,
      );
    }
    return formatHandlerErrorResponse(error, {
      tool: "pg_upsert",
      table: parsed.table,
      schema: schemaName,
    });
  }
}

/**
 * Upsert (INSERT ... ON CONFLICT UPDATE)
 */
export function createUpsertTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_upsert",
    description:
      "Insert a row or update if it already exists (INSERT ... ON CONFLICT DO UPDATE). Specify conflict columns for uniqueness check. Use data or values for column-value pairs.",
    group: "core",
    inputSchema: UpsertSchemaBase,
    outputSchema: WriteQueryOutputSchema,
    annotations: idempotent("Upsert"),
    icons: getToolIcons("core", idempotent("Upsert")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleUpsert(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_upsert" });
      }
    },
  };
}

const MAX_DEFAULT_VALUES_ROWS = 1_000;

async function insertDefaultValuesBatch(
  adapter: PostgresAdapter,
  qualifiedTable: string,
  rowCount: number,
  returningClause: string,
  txId: string | undefined,
  progress: ProgressContext | undefined,
): Promise<Record<string, unknown>> {
  if (rowCount > MAX_DEFAULT_VALUES_ROWS) {
    throw new ValidationError(
      `Batch insert with DEFAULT VALUES is limited to ${String(MAX_DEFAULT_VALUES_ROWS)} rows per call (received ${String(rowCount)}).`,
    );
  }
  // [INVARIANT]: PostgreSQL INSERT ... DEFAULT VALUES only accepts one row per statement, so sequential execution is required when no columns are specified.
  const sql = `INSERT INTO ${qualifiedTable} DEFAULT VALUES${returningClause}`;
  const throttle =
    rowCount <= 20 ? 1 : Math.max(1, Math.floor(rowCount / 10));
  const reportProgress = createBatchProgressReporter(
    progress,
    rowCount,
    throttle,
  );
  let inserted = 0;
  const results = await runSequential(
    Array.from({ length: rowCount }),
    async () => {
      if (progress?.signal?.aborted === true) {
        throw new Error("Batch insert cancelled by client");
      }
      const res = await runWithOptionalTx(adapter, sql, undefined, txId);
      inserted += 1;
      await reportProgress(
        inserted,
        `Inserted row ${String(inserted)} of ${String(rowCount)}`,
      );
      return res;
    },
  );
  let totalAffected = 0;
  const allRows: Record<string, unknown>[] = [];
  for (const result of results) {
    totalAffected += result.rowsAffected ?? 1;
    if (result.rows && result.rows.length > 0) {
      allRows.push(...result.rows);
    }
  }
  return {
    success: true,
    insertedCount: totalAffected,
    hint: "Used DEFAULT VALUES for SERIAL-only table (no columns specified)",
    ...(allRows.length > 0 && { rows: allRows }),
  };
}

function buildBatchInsertParams(
  rows: readonly Record<string, unknown>[],
  columns: readonly string[],
): { values: unknown[]; placeholders: string } {
  const values: unknown[] = [];
  const rowPlaceholders: string[] = [];
  let paramIndex = 1;
  for (const row of rows) {
    const rowValues: string[] = [];
    for (const col of columns) {
      const raw = row[col] ?? null;
      values.push(raw !== null && typeof raw === "object" ? JSON.stringify(raw) : raw);
      rowValues.push(`$${String(paramIndex++)}`);
    }
    rowPlaceholders.push(`(${rowValues.join(", ")})`);
  }
  return { values, placeholders: rowPlaceholders.join(", ") };
}

async function handleBatchInsert(
  adapter: PostgresAdapter,
  params: unknown,
  context: RequestContext,
): Promise<unknown> {
  let table: string | undefined;
  let schemaName = "public";
  try {
    const parsed = BatchInsertSchema.parse(params);
    table = parsed.table;
    schemaName =
      parsed.schema !== undefined && parsed.schema.trim() !== ""
        ? parsed.schema
        : "public";

    if (parsed.rows.length === 0) {
      return {
        success: false,
        error:
          "Validation error: rows must not be empty. Provide at least one row to insert, " +
          'e.g., rows: [{ column: "value" }]',
        code: "VALIDATION_ERROR",
        category: ErrorCategory.VALIDATION,
        suggestion: "Check the input parameters match the expected schema.",
        recoverable: false,
        details: undefined,
      };
    }

    const txId = extractTransactionId(params);
    const validationError = await validateTableExists(
      adapter,
      parsed.table,
      schemaName,
      txId,
    );
    if (validationError) return validationError;

    const qualifiedTable = sanitizeTableName(parsed.table, schemaName);
    const allColumns = new Set<string>();
    for (const row of parsed.rows) {
      for (const col of Object.keys(row)) allColumns.add(col);
    }
    const columns = Array.from(allColumns);
    const returningClause =
      parsed.returning !== undefined && parsed.returning.length > 0
        ? ` RETURNING ${parsed.returning.map((c) => (c === "*" ? "*" : sanitizeIdentifier(c))).join(", ")}`
        : "";

    if (columns.length === 0) {
      return await insertDefaultValuesBatch(
        adapter,
        qualifiedTable,
        parsed.rows.length,
        returningClause,
        txId,
        buildProgressContext(context),
      );
    }

    const { values, placeholders } = buildBatchInsertParams(
      parsed.rows,
      columns,
    );
    const sql = `INSERT INTO ${qualifiedTable} (${sanitizeIdentifiers(columns).join(", ")}) VALUES ${placeholders}${returningClause}`;
    const result = await runWithOptionalTx(adapter, sql, values, txId);
    return {
      success: true,
      insertedCount: result.rowsAffected ?? 0,
      ...(result.rows && result.rows.length > 0 && { rows: result.rows }),
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_batch_insert",
      ...(table !== undefined && { table }),
      schema: schemaName,
    });
  }
}

/**
 * Batch insert (multi-row INSERT)
 */
export function createBatchInsertTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_batch_insert",
    description:
      "Insert multiple rows in a single statement. More efficient than individual inserts. Rows array must not be empty.",
    group: "core",
    inputSchema: BatchInsertSchemaBase,
    outputSchema: WriteQueryOutputSchema,
    annotations: write("Batch Insert"),
    icons: getToolIcons("core", write("Batch Insert")),
    handler: async (params: unknown, context: RequestContext) =>
      handleBatchInsert(adapter, params, context),
  };
}
