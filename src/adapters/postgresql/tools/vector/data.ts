/**
 * PostgreSQL pgvector - Data Operations
 *
 * Write tools: extension, addColumn.
 * Also exports shared utilities: parseVector, truncateVector, checkTableAndColumn, checkVectorColumnType.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  ValidationError,
  type ToolDefinition,
  type RequestContext,
} from "../../../../types/index.js";
import { z } from "zod";
import { adminIdempotent, write } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse, getPgSqlState } from "../core/error-helpers.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import {
  VectorCreateExtensionOutputSchema,
  VectorAddColumnOutputSchema,
  VectorCreateExtensionSchemaBase,
} from "../../schemas/index.js";
import { parseSchemaAndTable } from "./data-insert-helpers.js";

/**
 * Parse a PostgreSQL vector string to a number array.
 * Handles formats like "[0.1,0.2,0.3]" or "(0.1,0.2,0.3)"
 */
export function parseVector(vecStr: unknown): number[] | null {
  if (typeof vecStr !== "string") return null;
  try {
    const trimmed = vecStr.trim();
    const cleaned =
      trimmed.startsWith("[") && trimmed.endsWith("]")
        ? trimmed.slice(1, -1).trim()
        : trimmed.startsWith("(") && trimmed.endsWith(")")
          ? trimmed.slice(1, -1).trim()
          : trimmed;
    if (cleaned === "" || /[[\]()]/.test(cleaned)) return null;
    const nums: number[] = [];
    for (const part of cleaned.split(",")) {
      const token = part.trim();
      if (token === "") return null;
      const n = Number(token);
      if (!Number.isFinite(n)) return null;
      nums.push(n);
    }
    return nums;
  } catch {
    return null;
  }
}

/**
 * Truncate a vector for display, showing up to `maxDisplay` total elements
 * (`floor(maxDisplay / 2)` from each end, or the first element when `maxDisplay === 1`).
 * For vectors <= maxDisplay, returns the full vector.
 */
export function truncateVector(
  vec: number[] | null | undefined,
  maxDisplay = 10,
): {
  preview: number[] | null;
  dimensions: number;
  truncated: boolean;
} {
  if (vec === null || vec === undefined) {
    return { preview: null, dimensions: 0, truncated: false };
  }
  if (vec.length <= maxDisplay) {
    return { preview: vec, dimensions: vec.length, truncated: false };
  }
  const half = Math.floor(maxDisplay / 2);
  const preview =
    half > 0
      ? [...vec.slice(0, half), ...vec.slice(-half)]
      : maxDisplay === 1
        ? vec.slice(0, 1)
        : [];
  return { preview, dimensions: vec.length, truncated: true };
}

/**
 * Two-step existence check: column first (fast path), then table to disambiguate missing table vs column.
 * Returns null if both exist, or `{ error, code, category, suggestion, recoverable }` if either is missing.
 */
export async function checkTableAndColumn(
  adapter: PostgresAdapter,
  table: string,
  column: string,
  schema: string,
  transactionId?: string,
): Promise<{
  error: string;
  code: string;
  category: string;
  suggestion: string;
  recoverable: boolean;
} | null> {
  const client = transactionId
    ? adapter.getTransactionConnection(transactionId)
    : undefined;
  if (transactionId !== undefined && client === undefined) {
    throw new ValidationError(
      `Invalid or expired transactionId: ${transactionId}`,
    );
  }

  // Step 1: check column existence (fast path — covers the common success case)
  const colSql = `
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = $1 AND table_name = $2 AND column_name = $3
  `;
  const colResult = client
    ? await adapter.executeOnConnection(client, colSql, [schema, table, column])
    : await adapter.executeQuery(colSql, [schema, table, column]);
  if ((colResult.rows?.length ?? 0) > 0) return null;

  // Step 2: disambiguate — is it the table or the column?
  const tblSql = `
    SELECT 1 FROM information_schema.tables
    WHERE table_schema = $1 AND table_name = $2
  `;
  const tblResult = client
    ? await adapter.executeOnConnection(client, tblSql, [schema, table])
    : await adapter.executeQuery(tblSql, [schema, table]);
  if ((tblResult.rows?.length ?? 0) === 0) {
    return {
      error: `Table "${sanitizeLogText(table)}" does not exist in schema "${sanitizeLogText(schema)}". Use pg_list_tables to see available tables.`,
      code: "TABLE_NOT_FOUND",
      category: "resource",
      suggestion: "Use pg_list_tables to find available tables",
      recoverable: false,
    };
  }
  return {
    error: `Column '${sanitizeLogText(column)}' does not exist in table '${sanitizeLogText(table)}'`,
    code: "COLUMN_NOT_FOUND",
    category: "validation",
    suggestion: "Use pg_describe_table to find available columns",
    recoverable: false,
  };
}

/**
 * Fast-path single-query existence + `udt_name === 'vector'` validation (with table lookup fallback when the column is missing).
 */
export async function checkVectorColumnType(
  adapter: PostgresAdapter,
  table: string,
  column: string,
  schema: string,
): Promise<{ ok: true } | { ok: false; error: Record<string, unknown> }> {
  const colResult = await adapter.executeQuery(
    `SELECT udt_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
    [schema, table, column],
  );
  if ((colResult.rows?.length ?? 0) === 0) {
    const tblResult = await adapter.executeQuery(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
      [schema, table],
    );
    if ((tblResult.rows?.length ?? 0) === 0) {
      return {
        ok: false,
        error: {
          success: false,
          error: `Table "${sanitizeLogText(table)}" does not exist in schema "${sanitizeLogText(schema)}". Use pg_list_tables to see available tables.`,
          code: "TABLE_NOT_FOUND",
          category: "resource",
          suggestion: "Use pg_list_tables to find available tables",
          recoverable: false,
        },
      };
    }
    return {
      ok: false,
      error: {
        success: false,
        error: `Column '${sanitizeLogText(column)}' does not exist in table '${sanitizeLogText(table)}'`,
        code: "COLUMN_NOT_FOUND",
        category: "validation",
        suggestion: "Use pg_describe_table to find available columns",
        recoverable: false,
      },
    };
  }
  const udtName = colResult.rows?.[0]?.["udt_name"];
  if (udtName !== "vector") {
    return {
      ok: false,
      error: {
        success: false,
        error: `Column '${sanitizeLogText(column)}' is not a vector column (type: ${typeof udtName === "string" ? sanitizeLogText(udtName) : "unknown"})`,
        code: "INVALID_COLUMN_TYPE",
        category: "validation",
        suggestion:
          "Use a column with vector type, or use pg_vector_add_column to create one",
        recoverable: false,
      },
    };
  }
  return { ok: true };
}

export function createVectorExtensionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_vector_create_extension",
    description: "Enable the pgvector extension for vector similarity search.",
    group: "vector",
    inputSchema: VectorCreateExtensionSchemaBase,
    outputSchema: VectorCreateExtensionOutputSchema,
    annotations: adminIdempotent("Create Vector Extension"),
    icons: getToolIcons("vector", adminIdempotent("Create Vector Extension")),
    handler: async (_params: unknown, _context: RequestContext) => {
      try {
        const parsed = VectorCreateExtensionSchemaBase.parse(_params ?? {});

        const targetSchema = parsed.schema !== undefined && parsed.schema.trim() !== "" ? parsed.schema.trim() : undefined;
        if (targetSchema !== undefined) {
          const schemaCheck = await adapter.executeQuery(
            `SELECT 1 FROM information_schema.schemata WHERE schema_name = $1`,
            [targetSchema],
          );
          if ((schemaCheck.rows?.length ?? 0) === 0) {
            return {
              success: false,
              error: `Schema "${sanitizeLogText(targetSchema)}" does not exist.`,
              code: "SCHEMA_NOT_FOUND",
              category: "resource",
              suggestion:
                "Create the schema before enabling the extension in it.",
              recoverable: false,
            };
          }
        }

        const schemaClause = targetSchema
          ? ` SCHEMA ${sanitizeIdentifier(targetSchema)}`
          : "";
        await adapter.executeQuery(
          `CREATE EXTENSION IF NOT EXISTS vector${schemaClause}`,
        );
        return { success: true, message: "pgvector extension enabled" };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_vector_create_extension",
        });
      }
    },
  };
}

const AddColumnSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Column name"),
  col: z.string().optional().describe("Alias for column"),
  dimensions: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Vector dimensions (e.g., 1536 for OpenAI, max: 16000)"),
  schema: z.string().optional().describe("Database schema (default: public)"),
  ifNotExists: z
    .boolean()
    .optional()
    .describe("Skip if column already exists (default: false)"),
});

const AddColumnSchema = AddColumnSchemaBase.extend({
  dimensions: z
    .preprocess(
      coerceStrictNumber,
      z
        .number()
        .int("dimensions must be an integer between 1 and 16000")
        .min(1, "dimensions must be an integer between 1 and 16000")
        .max(16_000, "dimensions must be an integer between 1 and 16000")
        .refine(
          Number.isSafeInteger,
          "dimensions must be an integer between 1 and 16000",
        )
        .optional(),
    )
    .optional(),
}).transform((data) => {
  const { resolvedTable, resolvedSchema } = parseSchemaAndTable(
    data.table ?? data.tableName ?? "",
    data.schema,
  );
  return {
    table: resolvedTable,
    column: data.column ?? data.col ?? "",
    dimensions: data.dimensions,
    schema: resolvedSchema,
    ifNotExists: data.ifNotExists ?? false,
  };
});

function validateAddColumnInput(
  parsed: z.infer<typeof AddColumnSchema>,
): Record<string, unknown> | null {
  if (parsed.table === "") {
    return {
      success: false,
      error: "table (or tableName) parameter is required",
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion: "Provide a non-empty table (or tableName) parameter",
      recoverable: false,
      requiredParams: ["table", "column", "dimensions"],
    };
  }
  if (parsed.column === "") {
    return {
      success: false,
      error: "column (or col) parameter is required",
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion: "Provide a non-empty column (or col) parameter",
      recoverable: false,
      requiredParams: ["table", "column", "dimensions"],
    };
  }
  if (parsed.dimensions === undefined) {
    return {
      success: false,
      error: "dimensions parameter is required",
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion: "Provide an integer dimensions parameter between 1 and 16000",
      recoverable: false,
      requiredParams: ["table", "column", "dimensions"],
    };
  }
  if (
    !Number.isSafeInteger(parsed.dimensions) ||
    parsed.dimensions < 1 ||
    parsed.dimensions > 16_000
  ) {
    return {
      success: false,
      error: "dimensions must be an integer between 1 and 16000",
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion: "Provide an integer dimensions value between 1 and 16000",
      recoverable: false,
      requiredParams: ["table", "column", "dimensions"],
    };
  }
  return null;
}

async function checkVectorAddColumnTarget(
  adapter: PostgresAdapter,
  schemaName: string,
  parsed: { table: string; column: string; dimensions: number | undefined; ifNotExists?: boolean },
): Promise<Record<string, unknown> | null> {
  const tableNotFound = (): Record<string, unknown> => ({
    success: false,
    error: `Table "${sanitizeLogText(parsed.table)}" does not exist in schema "${sanitizeLogText(schemaName)}". Use pg_list_tables to see available tables.`,
    code: "TABLE_NOT_FOUND",
    category: "resource",
    suggestion: "Use pg_list_tables to find available tables",
    recoverable: false,
  });
  if (parsed.ifNotExists) {
    const checkResult = await adapter.executeQuery(
      `SELECT
        c.relkind,
        EXISTS(
          SELECT 1 FROM pg_attribute a
          WHERE a.attrelid = c.oid
            AND a.attname = $3
            AND a.attnum > 0
            AND NOT a.attisdropped
        ) AS col_exists
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = $1 AND c.relname = $2`,
      [schemaName, parsed.table, parsed.column],
    );
    const row = checkResult.rows?.[0];
    if (row === undefined) return tableNotFound();
    const relkind = row["relkind"];
    if (relkind !== "r" && relkind !== "p") {
      return {
        success: false,
        error: `Relation "${sanitizeLogText(parsed.table)}" in schema "${sanitizeLogText(schemaName)}" is not a table (relkind: ${sanitizeLogText(String(relkind))}).`,
        code: "INVALID_RELATION_TYPE",
        category: "validation",
        suggestion:
          "Target a regular or partitioned table rather than a view, sequence, or index",
        recoverable: false,
      };
    }
    if (row["col_exists"] === true) {
      return {
        success: true,
        table: parsed.table,
        column: parsed.column,
        dimensions: parsed.dimensions,
        ifNotExists: true,
        alreadyExists: true,
        message: `Column ${parsed.column} already exists on table ${parsed.table}`,
      };
    }
    return null;
  }
  const tblCheckResult = await adapter.executeQuery(
    `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
    [schemaName, parsed.table],
  );
  return (tblCheckResult.rows?.length ?? 0) === 0 ? tableNotFound() : null;
}

async function handleVectorAddColumn(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = AddColumnSchema.parse(params);
    const inputErr = validateAddColumnInput(parsed);
    if (inputErr !== null) return inputErr;

    const schemaName =
      parsed.schema !== undefined && parsed.schema.trim() !== ""
        ? parsed.schema
        : "public";
    const tableName = sanitizeTableName(parsed.table, schemaName);
    const columnName = sanitizeIdentifier(parsed.column);

    const targetErr = await checkVectorAddColumnTarget(adapter, schemaName, parsed);
    if (targetErr !== null) return targetErr;

    try {
      await adapter.executeQuery(
        `ALTER TABLE ${tableName} ADD COLUMN ${columnName} vector(${String(parsed.dimensions)})`,
      );
      return {
        success: true,
        table: parsed.table,
        column: parsed.column,
        dimensions: parsed.dimensions,
        ifNotExists: parsed.ifNotExists,
      };
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      const sqlState = getPgSqlState(err);
      if (sqlState === "42701" || (sqlState === undefined && msg.includes("already exists"))) {
        return {
          success: false,
          error: `Column '${sanitizeLogText(parsed.column)}' already exists on table '${sanitizeLogText(parsed.table)}'`,
          code: "COLUMN_ALREADY_EXISTS",
          category: "validation",
          suggestion:
            "Use ifNotExists: true to skip if column already exists",
          recoverable: false,
        };
      }
      throw err;
    }
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_vector_add_column",
    });
  }
}

export function createVectorAddColumnTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_vector_add_column",
    description:
      "Add a vector column to a table. Requires: table, column, dimensions.",
    group: "vector",
    inputSchema: AddColumnSchemaBase,
    outputSchema: VectorAddColumnOutputSchema,
    annotations: write("Add Vector Column"),
    icons: getToolIcons("vector", write("Add Vector Column")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleVectorAddColumn(adapter, params),
  };
}
