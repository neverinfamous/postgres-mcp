/**
 * PostgreSQL pgvector - Insert Tool Input Schemas
 *
 * Extracted from data-insert.ts to stay below the 500-line file ceiling while
 * keeping MCP-visible *SchemaBase definitions aligned with handler parsing.
 */

import { z } from "zod";
import { FiniteNumberArray } from "../../schemas/vector/input.js";

export const VectorInsertSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Column name"),
  col: z.string().optional().describe("Alias for column"),
  vector: FiniteNumberArray.optional(),
  additionalColumns: z.record(z.string(), z.unknown()).optional(),
  schema: z.string().optional(),
  transactionId: z
    .string()
    .optional()
    .describe("Optional active transaction ID"),
  updateExisting: z
    .boolean()
    .optional()
    .describe(
      "Update vector on existing row (requires conflictColumn and conflictValue)",
    ),
  conflictColumn: z
    .string()
    .optional()
    .describe("Column to match for updates (e.g., id)"),
  conflictValue: z
    .union([z.string(), z.number()])
    .optional()
    .describe("Value of conflictColumn to match (e.g., 123)"),
});

export const VectorInsertSchema = VectorInsertSchemaBase.transform((data) => ({
  table: data.table ?? data.tableName ?? "",
  column: data.column ?? data.col ?? "",
  vector: data.vector,
  additionalColumns: data.additionalColumns,
  schema: data.schema,
  transactionId: data.transactionId,
  updateExisting: data.updateExisting,
  conflictColumn: data.conflictColumn,
  conflictValue: data.conflictValue,
}));

export const BatchInsertSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Vector column"),
  col: z.string().optional().describe("Alias for column"),
  vectors: z
    .array(
      z.object({
        vector: FiniteNumberArray,
        data: z
          .record(z.string(), z.unknown())
          .optional()
          .describe("Additional column values"),
      }),
    )
    .optional()
    .describe("Array of vectors with optional additional data"),
  schema: z.string().optional().describe("Database schema (default: public)"),
  transactionId: z
    .string()
    .optional()
    .describe("Optional active transaction ID"),
});

export const BatchInsertSchema = BatchInsertSchemaBase.transform((data) => ({
  table: data.table ?? data.tableName ?? "",
  column: data.column ?? data.col ?? "",
  vectors: data.vectors,
  schema: data.schema,
  transactionId: data.transactionId,
}));
