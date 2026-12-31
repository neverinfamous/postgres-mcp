/**
 * postgres-mcp - Index Schemas
 *
 * Input validation schemas for index operations (get + create).
 */

import { createHash } from "node:crypto";
import { z } from "zod";
import { truncatePgIdentifier } from "../../../../utils/identifiers.js";
import { exceedsJsonBracketDepth, isRecord } from "../../../../utils/type-guards.js";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";
import {
  isUnqualifiedTableName,
  preprocessTableParams,
} from "./queries.js";


// Base schema for MCP visibility - exported for inputSchema (Dual-Schema pattern)
export const GetIndexesSchemaBase = z.object({
  table: z
    .string()
    .optional()
    .describe(
      "Table name (supports schema.table format). Omit to list all indexes.",
    ),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Alias for table"),
  schema: z
    .string()
    .optional()
    .describe("Schema name (default: public when table is specified, all user schemas otherwise)"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe(
      "Maximum indexes to return (default: 100 when no table specified, max: 10000)",
    ),
});

const GetIndexesSchemaStrict = GetIndexesSchemaBase.extend({
  limit: z
    .preprocess(
      coerceStrictNumber,
      z
        .number()
        .int("limit must be an integer")
        .min(1, "limit must be between 1 and 10000")
        .max(10_000, "limit must be between 1 and 10000")
        .refine(Number.isSafeInteger, "limit must be a safe integer")
        .optional(),
    )
    .optional(),
});

// Transformed schema with alias resolution and schema.table parsing
export const GetIndexesSchema = z
  .preprocess((val: unknown) => {
    const result = preprocessTableParams(val ?? {});
    return result;
  }, GetIndexesSchemaStrict)
  .transform((data) => ({
    table: data.table ?? data.tableName ?? data.name,
    schema: data.schema,
    limit: data.limit,
  }))
  .refine((data) => isUnqualifiedTableName(data.table), {
    error:
      'Conflicting or multi-part schema qualification in table name. Pass either "schema.table" without schema, or an unqualified table with schema.',
  });

/**
 * Preprocess create index params:
 * - Alias: tableName → table
 * - Alias: method → type (lowercased)
 * - Parse schema.table format (e.g., 'public.users' → schema: 'public', table: 'users')
 * - Parse JSON-encoded columns array
 */
function preprocessCreateIndexParams(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const result: Record<string, unknown> = { ...input };

  if (result["table"] === undefined && result["tableName"] !== undefined) {
    result["table"] = result["tableName"];
  }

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

  // Parse JSON-encoded columns array (bounded pre-parse length + depth and post-parse)
  if (typeof result["columns"] === "string") {
    if (
      result["columns"].length <= 8_192 &&
      !exceedsJsonBracketDepth(result["columns"], 1)
    ) {
      try {
        const parsed: unknown = JSON.parse(result["columns"]);
        if (
          Array.isArray(parsed) &&
          parsed.length <= 64 &&
          parsed.every((item): item is string => typeof item === "string")
        ) {
          result["columns"] = parsed;
        }
      } catch {
        // Not JSON — leave as string so Zod rejects invalid columns input.
      }
    }
  }

  // Support 'method' as alias for 'type' (common terminology)
  if (result["method"] !== undefined && result["type"] === undefined) {
    result["type"] = result["method"];
  }
  if (typeof result["method"] === "string") {
    result["method"] = result["method"].toLowerCase();
  }

  if (typeof result["type"] === "string") {
    result["type"] = result["type"].toLowerCase();
  }

  return result;
}

// Base schema for MCP visibility - exported for inputSchema
export const CreateIndexSchemaBase = z.object({
  table: z
    .string()
    .optional()
    .describe("Table name (supports schema.table format)"),
  tableName: z.string().optional().describe("Alias for table"),
  name: z.string().optional().describe("Index name"),
  indexName: z.string().optional().describe("Alias for name"),
  index: z.string().optional().describe("Alias for name"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  columns: z
    .union([z.array(z.string()), z.string()])
    .optional()
    .describe("Columns to index (array or JSON-encoded string array)"),
  column: z
    .string()
    .optional()
    .describe("Single column (auto-wrapped to array)"),
  unique: z.boolean().optional().describe("Create a unique index"),
  type: z
    .string()
    .optional()
    .describe("Index type (btree, hash, gist, gin, spgist, brin, hnsw, ivfflat)"),
  method: z
    .string()
    .optional()
    .describe("Alias for type (btree, hash, gist, gin, spgist, brin, hnsw, ivfflat)"),
  where: z.string().optional().describe("Partial index condition"),
  concurrently: z.boolean().optional().describe("Create index concurrently"),
  ifNotExists: z
    .boolean()
    .optional()
    .describe("Use IF NOT EXISTS (silently succeeds if index exists)"),
});

const INDEX_TYPE_ENUM = z.enum([
  "btree",
  "hash",
  "gist",
  "gin",
  "spgist",
  "brin",
  "hnsw",
  "ivfflat",
]);

const CreateIndexSchemaStrict = CreateIndexSchemaBase.extend({
  columns: z.array(z.string()).optional(),
  type: INDEX_TYPE_ENUM.optional(),
  method: INDEX_TYPE_ENUM.optional(),
});

const NON_IDENT_CHARS_RE = /[^a-zA-Z0-9_$]+/g;
const EDGE_UNDERSCORES_RE = /^_+|_+$/g;

function buildAutoIndexName(
  table: string,
  columns: readonly string[],
): string {
  let altered = false;
  const sanitizedColumns = columns.map((col) => {
    const cleaned = col
      .replace(NON_IDENT_CHARS_RE, "_")
      .replace(EDGE_UNDERSCORES_RE, "");
    if (cleaned !== col) {
      altered = true;
    }
    return cleaned !== "" ? cleaned : "expr";
  });
  const base = `idx_${table}_${sanitizedColumns.join("_")}`;
  if (!altered) {
    return truncatePgIdentifier(base);
  }
  const hashSuffix = createHash("sha256")
    .update(JSON.stringify(columns), "utf8")
    .digest("hex")
    .slice(0, 8);
  return truncatePgIdentifier(`${base}_${hashSuffix}`);
}

// Transformed schema with alias resolution and preprocessing
export const CreateIndexSchema = z
  .preprocess(preprocessCreateIndexParams, CreateIndexSchemaStrict)
  .transform((data) => {
    const table = data.table ?? data.tableName ?? "";

    const columns = data.columns ?? (data.column ? [data.column] : []);

    let name = data.name ?? data.indexName ?? data.index ?? "";

    if (name === "" && table !== "" && columns.length > 0) {
      name = buildAutoIndexName(table, columns);
    }

    return {
      name,
      table,
      schema: data.schema,
      columns,
      unique: data.unique,
      type: data.type,
      where: data.where,
      concurrently: data.concurrently,
      ifNotExists: data.ifNotExists,
    };
  })
  .refine((data) => data.table !== "", {
    error: "table (or tableName alias) is required",
  })
  .refine((data) => isUnqualifiedTableName(data.table), {
    error:
      'Conflicting or multi-part schema qualification in table name. Pass either "schema.table" without schema, or an unqualified table with schema.',
  })
  .refine((data) => data.name !== "", {
    error:
      "name (or indexName/index alias) is required (or provide table and columns to auto-generate)",
  })
  .refine((data) => data.columns.length > 0, {
    error: "columns (or column alias) is required",
  });
