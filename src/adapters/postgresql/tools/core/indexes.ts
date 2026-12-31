/**
 * PostgreSQL Core Tools - Index Operations
 *
 * Index listing, creation, and deletion tools.
 */

import { z } from "zod";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly, write, destructive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { isRecord } from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse, getPgSqlState } from "./error-helpers.js";
import { fenceIndexColumns } from "../../metadata-fencing.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import { ValidationError } from "../../../../types/index.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { assertSafeSqlFragment } from "../../../../utils/pg-sql-fragments.js";
import {
  GetIndexesSchemaBase,
  GetIndexesSchema,
  CreateIndexSchemaBase,
  CreateIndexSchema,
} from "../../schemas/index.js";
import {
  IndexListOutputSchema,
  IndexOperationOutputSchema,
} from "./schemas/index.js";

const MAX_INDEX_LIMIT = 10_000;

function resolveIndexLimit(
  raw: number | undefined,
  defaultLimit: number,
): number {
  if (raw === undefined) return defaultLimit;
  if (!Number.isSafeInteger(raw) || raw < 1 || raw > MAX_INDEX_LIMIT) {
    throw new ValidationError(
      `limit must be a positive safe integer up to ${String(MAX_INDEX_LIMIT)}`,
    );
  }
  return raw;
}

async function listAllIndexes(
  adapter: PostgresAdapter,
  schema: string | undefined,
  limit: number | undefined,
): Promise<Record<string, unknown>> {
  const effectiveLimit = resolveIndexLimit(limit, 100);
  let limited: Awaited<ReturnType<PostgresAdapter["getAllIndexes"]>>;
  let totalCount: number;
  if (typeof adapter.getIndexesPage === "function") {
    const page = await adapter.getIndexesPage(schema, effectiveLimit);
    limited = page.indexes;
    totalCount = page.totalCount;
  } else {
    const indexes = schema !== undefined ? await adapter.getAllIndexes(schema) : await adapter.getAllIndexes();
    const filtered = schema !== undefined ? indexes.filter((idx) => idx.schemaName === schema) : indexes;
    limited = filtered.slice(0, effectiveLimit);
    totalCount = filtered.length;
  }
  const fenced = fenceIndexColumns(limited);
  return {
    indexes: fenced,
    count: fenced.length,
    totalCount,
    ...(totalCount > effectiveLimit && {
      truncated: true,
      hint: `Showing ${String(effectiveLimit)} of ${String(totalCount)} indexes. Use 'limit' to see more, 'schema' to filter, or 'table' for specific table.`,
    }),
  };
}

/**
 * Get indexes for a table
 */
export function createGetIndexesTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_get_indexes",
    description:
      "List indexes with usage statistics. When table is omitted, lists ALL database indexes (can be large). Use schema/limit to filter.",
    group: "core",
    inputSchema: GetIndexesSchemaBase,
    outputSchema: IndexListOutputSchema,
    annotations: readOnly("Get Indexes"),
    icons: getToolIcons("core", readOnly("Get Indexes")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { table, schema, limit } = GetIndexesSchema.parse(params);

        if (table === undefined || table === "") {
          const normalizedSchema =
            schema !== undefined && schema.trim() !== "" ? schema : undefined;
          return await listAllIndexes(adapter, normalizedSchema, limit);
        }

        const schemaName =
    schema !== undefined && schema.trim() !== "" ? schema : "public";
        const effectiveLimit = resolveIndexLimit(limit, 1000);
        const indexes = await adapter.getTableIndexes(table, schemaName);

        // Defer schema/table existence verification until empty result so populated tables skip the pre-flight existence RTT
        if (indexes.length === 0) {
          const existsCheck = await adapter.executeQuery(
            `SELECT
              EXISTS(SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1) AS schema_exists,
              EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2) AS table_exists`,
            [schemaName, table],
          );
          const row = existsCheck.rows?.[0];
          if (row?.["schema_exists"] !== true) {
            throw new Error(
              `Schema '${schemaName}' does not exist. Use pg_list_objects with type 'table' to see available schemas.`,
            );
          }
          if (row["table_exists"] !== true) {
            throw new Error(
              `Table '${schemaName}.${table}' not found. Use pg_list_tables to see available tables.`,
            );
          }
        }

        const totalCount = indexes.length;
        const limited = indexes.slice(0, effectiveLimit);

        const fenced = fenceIndexColumns(limited);
        return {
          indexes: fenced,
          count: fenced.length,
          totalCount,
          table: `${schemaName}.${table}`,
          ...(totalCount > effectiveLimit && {
            truncated: true,
            hint: `Showing ${String(effectiveLimit)} of ${String(totalCount)} indexes.`,
          }),
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_get_indexes" });
      }
    },
  };
}

const VALID_INDEX_METHODS = new Set([
  "btree",
  "hash",
  "gin",
  "gist",
  "spgist",
  "brin",
  "hnsw",
  "ivfflat",
]);

function buildCreateIndexSql(options: {
  name: string;
  table: string;
  schema: string | undefined;
  columns: string[];
  unique: boolean | undefined;
  type: string | undefined;
  where: string | undefined;
  concurrently: boolean | undefined;
}): string {
  const indexName = sanitizeIdentifier(options.name);
  const schemaName =
    options.schema !== undefined && options.schema.trim() !== ""
      ? options.schema
      : "public";
  const targetTable = sanitizeTableName(options.table, schemaName);
  const uniqueClause = options.unique ? "UNIQUE " : "";
  const concurrentlyClause = options.concurrently ? "CONCURRENTLY " : "";
  let usingClause = "";
  if (options.type !== undefined) {
    const normalizedMethod = options.type.trim().toLowerCase();
    if (!VALID_INDEX_METHODS.has(normalizedMethod)) {
      throw new ValidationError(
        `Invalid index type "${options.type}". Allowed: ${[...VALID_INDEX_METHODS].join(", ")}`,
      );
    }
    usingClause = `USING ${normalizedMethod} `;
  }
  const whereClause = options.where
    ? ` WHERE ${sanitizeWhereClause(options.where)}`
    : "";
  const isSimpleIdentifier = (col: string): boolean =>
    /^[a-zA-Z_][a-zA-Z0-9_$]*$/.test(col);
  const columnList = options.columns
    .map((c) =>
      isSimpleIdentifier(c)
        ? sanitizeIdentifier(c)
        : assertSafeSqlFragment(c, "index column expression"),
    )
    .join(", ");
  return (
    `CREATE ${uniqueClause}INDEX ${concurrentlyClause}${indexName} ` +
    `ON ${targetTable} ${usingClause}(${columnList})${whereClause}`
  );
}

async function handleCreateIndex(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  const { name, table, schema, columns, unique, type, where, concurrently, ifNotExists } =
    CreateIndexSchema.parse(params);
  const schemaName =
    schema !== undefined && schema.trim() !== "" ? schema : "public";
  const wasAutoGenerated =
    isRecord(params) &&
    params["name"] === undefined &&
    params["indexName"] === undefined &&
    params["index"] === undefined;
  const existsPayload = {
    success: true, index: name, indexName: name, table: `${schemaName}.${table}`,
    ifNotExists: true, alreadyExists: true, message: `Index ${name} already exists`,
    ...(wasAutoGenerated && { generatedName: true }),
  };

  if (ifNotExists === true) {
    const checkResult = await adapter.executeQuery(
      `SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = $2`,
      [schemaName, name],
    );
    if (checkResult.rows && checkResult.rows.length > 0) return existsPayload;
  }

  const sql = buildCreateIndexSql({ name, table, schema: schemaName, columns, unique, type, where, concurrently });
  try {
    await adapter.executeQuery(sql);
    return {
      success: true, index: name, indexName: name, table: `${schemaName}.${table}`, sql,
      ...(wasAutoGenerated && { generatedName: true }),
    };
  } catch (error: unknown) {
    if (ifNotExists === true && error instanceof Error) {
      const pgCode = getPgSqlState(error);
      if (
        pgCode === "42P07" ||
        (pgCode === undefined &&
          error.message.toLowerCase().includes("already exists"))
      ) {
        // [INVARIANT]: SQLSTATE 42P07 fires for any pg_class relation collision (e.g. table/sequence); recheck pg_indexes before reporting alreadyExists.
        const recheck = await adapter.executeQuery(
          `SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = $2`,
          [schemaName, name],
        );
        if (recheck.rows && recheck.rows.length > 0) {
          return existsPayload;
        }
      }
    }
    return formatHandlerErrorResponse(error, { tool: "pg_create_index", index: name, table, schema: schemaName });
  }
}

/**
 * Create an index
 */
export function createCreateIndexTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_create_index",
    description:
      "Create an index on a table. Supports btree, hash, gin, gist, spgist, brin, hnsw, and ivfflat index types.",
    group: "core",
    inputSchema: CreateIndexSchemaBase,
    outputSchema: IndexOperationOutputSchema,
    annotations: write("Create Index"),
    icons: getToolIcons("core", write("Create Index")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleCreateIndex(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, { tool: "pg_create_index" });
      }
    },
  };
}

/**
 * Preprocess index parameters for drop index
 */
function preprocessDropIndexParams(input: unknown): unknown {
  if (!isRecord(input)) return input;
  const result: Record<string, unknown> = { ...input };

  // Alias: index/indexName → name
  if (result["name"] === undefined) {
    if (result["index"] !== undefined) result["name"] = result["index"];
    else if (result["indexName"] !== undefined)
      result["name"] = result["indexName"];
  }

  // Parse schema.name format only when unambiguous and non-conflicting (invalid/conflicting cases fail in handler)
  if (typeof result["name"] === "string" && result["name"].includes(".")) {
    const parts = result["name"].split(".");
    if (
      parts.length === 2 &&
      parts[0] !== "" &&
      parts[1] !== "" &&
      (result["schema"] === undefined ||
        result["schema"] === "" ||
        result["schema"] === parts[0])
    ) {
      result["schema"] = parts[0];
      result["name"] = parts[1];
    }
  }

  return result;
}

// Base schema for MCP visibility - exported for inputSchema
export const DropIndexSchemaBase = z.object({
  name: z
    .string()
    .optional()
    .describe("Index name (supports schema.name format)"),
  index: z.string().optional().describe("Alias for name"),
  indexName: z.string().optional().describe("Alias for name"),
  schema: z.string().optional().describe("Schema name (default: public)"),
  ifExists: z
    .boolean()
    .optional()
    .describe("Use IF EXISTS to avoid errors if index does not exist"),
  cascade: z
    .boolean()
    .optional()
    .describe("Use CASCADE to drop dependent objects"),
  concurrently: z
    .boolean()
    .optional()
    .describe("Drop concurrently (does not lock table)"),
});

// Transformed schema for handler validation
export const DropIndexSchema = z
  .preprocess(preprocessDropIndexParams, DropIndexSchemaBase)
  .transform((data) => ({
    ...data,
    name: data.name ?? data.index ?? data.indexName ?? "",
  }))
  .refine((data) => data.name !== "", {
    error: "name (or index/indexName alias) is required",
  });

/**
 * Drop an index
 */
export function createDropIndexTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_drop_index",
    description:
      "Drop an index from a table. Supports IF EXISTS, CASCADE, and CONCURRENTLY options.",
    group: "core",
    inputSchema: DropIndexSchemaBase,
    outputSchema: IndexOperationOutputSchema,
    annotations: destructive("Drop Index"),
    icons: getToolIcons("core", destructive("Drop Index")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { name, schema, ifExists, cascade, concurrently } =
          DropIndexSchema.parse(params);

        if (name.includes(".")) {
          const parts = name.split(".");
          if (parts.length !== 2 || parts[0] === "" || parts[1] === "") {
            throw new ValidationError(
              `Invalid index name "${name}": expected "name" or "schema.name"`,
            );
          }
          if (schema !== undefined && schema !== "" && schema !== parts[0]) {
            throw new ValidationError(
              `Conflicting schema "${schema}" and qualified index name "${name}"`,
            );
          }
        }

        const schemaName =
    schema !== undefined && schema.trim() !== "" ? schema : "public";
        const qualifiedIndex = sanitizeTableName(name, schemaName);
        const ifExistsClause = ifExists === true ? "IF EXISTS " : "";
        const cascadeClause = cascade === true ? " CASCADE" : "";
        const concurrentlyClause = concurrently === true ? "CONCURRENTLY " : "";

        // Check if index exists before dropping (for existed property)
        const existsCheck = await adapter.executeQuery(
          `SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = $2`,
          [schemaName, name],
        );
        const existed = (existsCheck.rows?.length ?? 0) > 0;

        const sql = `DROP INDEX ${concurrentlyClause}${ifExistsClause}${qualifiedIndex}${cascadeClause}`;

        await adapter.executeQuery(sql);
        return {
          success: true,
          index: `${schemaName}.${name}`,
          existed,
          sql,
        };
      } catch (error: unknown) {
        const parsed = DropIndexSchema.safeParse(params);
        return formatHandlerErrorResponse(error, {
          tool: "pg_drop_index",
          ...(parsed.success &&
            parsed.data.name !== "" && { index: parsed.data.name }),
          ...(parsed.success &&
            parsed.data.schema && { schema: parsed.data.schema }),
        });
      }
    },
  };
}
