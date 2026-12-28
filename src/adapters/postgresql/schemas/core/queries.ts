/**
 * postgres-mcp - Core Tool Schemas
 *
 * Input validation schemas for core database operations.
 */

import { z } from "zod";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";
import { isRecord } from "../../../../utils/type-guards.js";
import {
  parseColumnReference,
  resolveColumnDefault,
} from "./reference-helpers.js";

// Helper to handle undefined params (allows tools to be called without {})
export const defaultToEmpty = (val: unknown): unknown => val ?? {};

// =============================================================================
// Query Schemas
// =============================================================================

// MCP visibility schema - sql OR query required (both optional in schema, refine enforces)
export const ReadQuerySchemaBase = z.object({
  sql: z.string().optional().describe("SELECT query to execute"),
  query: z.string().optional().describe("Alias for sql"),
  params: z
    .array(z.unknown())
    .optional()
    .describe("Query parameters ($1, $2, etc.)"),
  transactionId: z
    .string()
    .optional()
    .describe("Transaction ID to execute within (from pg_transaction_begin)"),
  txId: z.string().optional().describe("Alias for transactionId"),
  tx: z.string().optional().describe("Alias for transactionId"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Page size for cursor pagination (1-500, default 50 when cursor is set)"),
  cursor: z
    .string()
    .optional()
    .describe("Opaque base64 pagination cursor from previous nextCursor"),
  stream: z
    .boolean()
    .optional()
    .describe("Stream result rows incrementally via MCP progress notifications"),
  chunkSize: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Rows per streamed MCP progress chunk (default: 10)"),
});

const ReadQueryParseSchema = ReadQuerySchemaBase.extend({
  limit: z
    .preprocess(
      coerceStrictNumber,
      z
        .number()
        .int("limit must be an integer")
        .min(1, "limit must be between 1 and 500")
        .max(500, "limit must be between 1 and 500")
        .refine(Number.isSafeInteger, "limit must be a safe integer")
        .optional(),
    )
    .optional(),
  chunkSize: z
    .preprocess(
      coerceStrictNumber,
      z
        .number()
        .int("chunkSize must be an integer")
        .min(1, "chunkSize must be between 1 and 500")
        .max(500, "chunkSize must be between 1 and 500")
        .refine(Number.isSafeInteger, "chunkSize must be a safe integer")
        .optional(),
    )
    .optional(),
});

// Transformed schema with alias resolution (for handler parsing)
export const ReadQuerySchema = ReadQueryParseSchema.transform((data) => ({
  sql: data.sql ?? data.query ?? "",
  params: data.params,
  transactionId: data.transactionId ?? data.txId ?? data.tx,
  limit: data.limit,
  cursor: data.cursor,
  stream: data.stream,
  chunkSize: data.chunkSize,
})).refine((data) => data.sql !== "", {
  error: "sql (or query alias) is required",
});

// MCP visibility schema - sql OR query required (both optional in schema, refine enforces)
export const WriteQuerySchemaBase = z.object({
  sql: z.string().optional().describe("INSERT/UPDATE/DELETE query to execute"),
  query: z.string().optional().describe("Alias for sql"),
  params: z
    .array(z.unknown())
    .optional()
    .describe("Query parameters ($1, $2, etc.)"),
  transactionId: z
    .string()
    .optional()
    .describe("Transaction ID to execute within (from pg_transaction_begin)"),
  txId: z.string().optional().describe("Alias for transactionId"),
  tx: z.string().optional().describe("Alias for transactionId"),
});

const WriteQueryParseSchema = z.object({
  sql: z.string().optional().describe("INSERT/UPDATE/DELETE query to execute"),
  query: z.string().optional().describe("Alias for sql"),
  params: z
    .array(z.unknown())
    .optional()
    .describe("Query parameters ($1, $2, etc.)"),
  transactionId: z
    .string()
    .optional()
    .describe("Transaction ID to execute within (from pg_transaction_begin)"),
  txId: z.string().optional().describe("Alias for transactionId"),
  tx: z.string().optional().describe("Alias for transactionId"),
});

// Transformed schema with alias resolution (for handler parsing)
export const WriteQuerySchema = WriteQueryParseSchema.transform((data) => ({
  sql: data.sql ?? data.query ?? "",
  params: data.params,
  transactionId: data.transactionId ?? data.txId ?? data.tx,
})).refine((data) => data.sql !== "", {
  error: "sql (or query alias) is required",
});

// =============================================================================
// Table Schemas
// =============================================================================

/**
 * Check that a preprocessed table name has no remaining dot-qualification
 * (rejects conflicting `{ schema, table: "other.tbl" }` and multi-dot names).
 */
export function isUnqualifiedTableName(table: string | undefined): boolean {
  return !table?.includes(".");
}

/**
 * Shared validation error message paired with `isUnqualifiedTableName` refinements
 * to reject conflicting `{ schema, table: "other.tbl" }` and multi-dot table names.
 */
export const CONFLICTING_SCHEMA_MSG =
  'Conflicting or multi-part schema qualification in table name. Pass either "schema.table" without schema, or an unqualified table with schema.';

/**
 * Preprocess table parameters:
 * - Alias: tableName/name → table
 * - Parse schema.table format (e.g., 'public.users' → schema: 'public', table: 'users')
 */
export function preprocessTableParams(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const result: Record<string, unknown> = { ...input };

  if (result["table"] === undefined) {
    if (result["tableName"] !== undefined)
      result["table"] = result["tableName"];
    else if (result["name"] !== undefined) result["table"] = result["name"];
  }

  // Parse schema.table format
  if (typeof result["table"] === "string" && result["table"].includes(".")) {
    const parts = result["table"].split(".");
    if (parts.length === 2 && parts[0] !== "" && parts[1] !== "") {
      if (result["schema"] === undefined) {
        result["schema"] = parts[0];
        result["table"] = parts[1];
      } else if (result["schema"] === parts[0]) {
        result["table"] = parts[1];
      }
    }
  }

  return result;
}

// Base schema for MCP visibility - exported for inputSchema (Dual-Schema pattern)
export const ListTablesSchemaBase = z.object({
  schema: z
    .string()
    .optional()
    .describe("Schema name (default: all user schemas)"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Maximum number of tables to return (default: 20, 0 = all up to 10,000)"),
  exclude: z
    .array(z.string())
    .optional()
    .describe(
      "Schema/extension names to exclude (e.g., ['cron', 'topology', 'partman']). Filters by schema name.",
    ),
});

const ListTablesParseSchema = ListTablesSchemaBase.extend({
  limit: z
    .preprocess(
      coerceStrictNumber,
      z
        .number()
        .int("limit must be an integer")
        .min(0, "limit must be between 0 and 10000")
        .max(10_000, "limit must be between 0 and 10000")
        .refine(Number.isSafeInteger, "limit must be a safe integer")
        .optional(),
    )
    .optional(),
  exclude: z.array(z.string()).max(100).optional(),
});

// Full schema with preprocess for handler parsing (handles undefined params)
export const ListTablesSchema = z.preprocess(
  defaultToEmpty,
  ListTablesParseSchema,
);

// MCP visibility schema - table OR tableName/name required (all optional in schema, refine enforces)
export const DescribeTableSchemaBase = z.object({
  table: z
    .string()
    .optional()
    .describe("Table name (supports schema.table format)"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

const DescribeTableParseSchema = z.object({
  table: z
    .string()
    .optional()
    .describe("Table name (supports schema.table format)"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (default: public)"),
});

// Transformed schema with alias resolution and schema.table parsing
export const DescribeTableSchema = z
  .preprocess(preprocessTableParams, DescribeTableParseSchema)
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? "",
    schema: data.schema,
  }))
  .refine((data) => data.table !== "", {
    error:
      'table (or tableName/name alias) is required. Usage: pg_describe_table({ table: "users" }) or pg_describe_table({ table: "public.users" })',
  })
  .refine((data) => isUnqualifiedTableName(data.table), {
    error: CONFLICTING_SCHEMA_MSG,
  });

// Base schema for MCP visibility - exported for inputSchema
export const CreateTableSchemaBase = z.object({
  table: z
    .string()
    .optional()
    .describe("Table name (supports schema.table format)"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  columns: z
    .array(
      z.object({
        name: z.string(),
        type: z.string(),
        nullable: z
          .boolean()
          .optional()
          .describe("Allow NULL values (default: true)"),
        notNull: z
          .boolean()
          .optional()
          .describe("Alias: notNull=true ≡ nullable=false"),
        primaryKey: z.boolean().optional(),
        unique: z.boolean().optional(),
        default: z
          .union([z.string(), z.number(), z.boolean()])
          .optional()
          .describe(
            "Default value (raw SQL expression). Numbers/booleans auto-coerced to string.",
          ),
        defaultValue: z
          .union([z.string(), z.number(), z.boolean()])
          .optional()
          .describe(
            "Alias for default. Numbers/booleans auto-coerced to string.",
          ),
        check: z.string().optional().describe("CHECK constraint expression"),
        // Support both object {table, column} and string 'table(column)' syntax
        references: z
          .unknown()
          .optional()
          .describe(
            'Foreign key reference: {table, column} or "table(column)"',
          ),
      }),
    )
    .optional()
    .describe("Column definitions"),
  primaryKey: z
    .array(z.string())
    .optional()
    .describe(
      "Composite primary key columns (alternative to column-level primaryKey: true)",
    ),
  constraints: z
    .array(
      z.object({
        name: z.string().optional().describe("Constraint name"),
        type: z.string().describe("Constraint type (check, unique)"),
        expression: z
          .string()
          .optional()
          .describe("CHECK expression or columns for UNIQUE"),
        columns: z
          .array(z.string())
          .optional()
          .describe("Columns for UNIQUE constraint"),
      }),
    )
    .optional()
    .describe("Table-level constraints (CHECK, UNIQUE)"),
  ifNotExists: z.boolean().optional().describe("Use IF NOT EXISTS"),
});

/**
 * Preprocess create table params for schema.table parsing
 */
function preprocessCreateTableParams(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const result: Record<string, unknown> = { ...input };

  const tableName = result["table"] ?? result["tableName"] ?? result["name"];

  // Parse schema.table format if schema not explicitly provided
  if (
    typeof tableName === "string" &&
    tableName.includes(".") &&
    result["schema"] === undefined
  ) {
    const parts = tableName.split(".");
    if (parts.length === 2 && parts[0] !== "" && parts[1] !== "") {
      result["schema"] = parts[0];
          if (result["table"] !== undefined) {
        result["table"] = parts[1];
      } else if (result["tableName"] !== undefined) {
        result["tableName"] = parts[1];
      } else {
        result["name"] = parts[1];
      }
    }
  }

  return result;
}

// Transformed schema with alias resolution and preprocessing
export const CreateTableSchema = z
  .preprocess(preprocessCreateTableParams, CreateTableSchemaBase)
  .transform((data, ctx) => {
    const columns: {
      name: string;
      type: string;
      nullable: boolean | undefined;
      primaryKey: boolean | undefined;
      unique: boolean | undefined;
      default: string | undefined;
      check: string | undefined;
      references:
        | {
            table: string;
            column: string;
            onDelete?: string;
            onUpdate?: string;
          }
        | undefined;
    }[] = [];

    for (const col of data.columns ?? []) {
      const refResult = parseColumnReference(col.references);
      if (!refResult.ok) {
        ctx.addIssue({
          code: "custom",
          message: refResult.message,
          path: ["columns"],
        });
        return z.NEVER;
      }

      const defaultValue = resolveColumnDefault(
        col.default ?? col.defaultValue,
      );

      columns.push({
        name: col.name,
        type: col.type,
        nullable: col.nullable ?? (col.notNull === true ? false : undefined),
        primaryKey: col.primaryKey,
        unique: col.unique,
        default: defaultValue,
        check: col.check,
        references: refResult.value,
      });
    }

    const validConstraints: {
      name?: string | undefined;
      type: "check" | "unique";
      expression?: string | undefined;
      columns?: string[] | undefined;
    }[] = [];
    if (data.constraints !== undefined) {
      for (const c of data.constraints) {
        if (c.type !== "check" && c.type !== "unique") {
          ctx.addIssue({
            code: "custom",
            message: `Invalid constraint type '${c.type}'. Expected 'check' or 'unique'.`,
            path: ["constraints"],
          });
          return z.NEVER;
        }
        validConstraints.push({ ...c, type: c.type });
      }
    }

    return {
      name: data.table ?? data.tableName ?? data.name ?? "",
      schema: data.schema,
      columns,
      primaryKey: data.primaryKey,
      constraints: data.constraints !== undefined ? validConstraints : undefined,
      ifNotExists: data.ifNotExists,
    };
  })
  .refine((data) => data.name !== "", {
    error: "name (or table alias) is required",
  })
  .refine((data) => isUnqualifiedTableName(data.name), {
    error: CONFLICTING_SCHEMA_MSG,
  })
  .refine((data) => data.columns !== undefined && data.columns.length > 0, {
    error: "columns must not be empty",
  });

// Base schema for MCP visibility - exported for inputSchema
export const DropTableSchemaBase = z.object({
  table: z
    .string()
    .optional()
    .describe("Table name (supports schema.table format)"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  ifExists: z.boolean().optional().describe("Use IF EXISTS"),
  cascade: z.boolean().optional().describe("Use CASCADE"),
});

// Transformed schema with alias resolution and schema.table parsing
export const DropTableSchema = z
  .preprocess(preprocessTableParams, DropTableSchemaBase)
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name ?? "",
    schema: data.schema,
    ifExists: data.ifExists,
    cascade: data.cascade,
  }))
  .refine((data) => data.table !== "", {
    error: "table (or tableName/name alias) is required",
  })
  .refine((data) => isUnqualifiedTableName(data.table), {
    error: CONFLICTING_SCHEMA_MSG,
  });
