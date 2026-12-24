/**
 * PostgreSQL Document Store - Collection Tools
 *
 * Tools for listing, creating, dropping, and inspecting document collections.
 * 4 tools total.
 */

import { ZodError } from "zod";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly, write, destructive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import {
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
} from "../../metadata-fencing.js";
import {
  isRecord,
  asNumber,
  asOptionalString,
} from "../../../../utils/type-guards.js";
import {
  isValidSqlIdentifier,
  checkCollectionExists,
  escapeTableRef,
} from "./helpers.js";
import {
  ListCollectionsSchema,
  ListCollectionsSchemaBase,
  CreateCollectionSchema,
  CreateCollectionSchemaBase,
  DropCollectionSchema,
  DropCollectionSchemaBase,
  CollectionInfoSchema,
  CollectionInfoSchemaBase,
  // Output schemas
  ListCollectionsOutputSchema,
  CreateCollectionOutputSchema,
  DropCollectionOutputSchema,
  CollectionInfoOutputSchema,
} from "../../schemas/index.js";

function getFallbackCollectionName(params: unknown): string {
  if (!isRecord(params)) return "unknown";
  return (
    asOptionalString(params["collection"]) ??
    asOptionalString(params["name"]) ??
    "unknown"
  );
}

// =============================================================================
// pg_doc_list_collections
// =============================================================================

export function createListCollectionsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_doc_list_collections",
    description:
      "List JSONB document collections in a schema. Collections are tables with a 'doc' JSONB column and '_id' text column.",
    group: "docstore",
    inputSchema: ListCollectionsSchemaBase,
    outputSchema: ListCollectionsOutputSchema,
    annotations: readOnly("List Collections"),
    icons: getToolIcons("docstore", readOnly("List Collections")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const raw: unknown = ListCollectionsSchema.parse(params);
        const schema = isRecord(raw)
          ? asOptionalString(raw["schema"])
          : undefined;

        if (schema) {
          const schemaCheck = await adapter.executeQuery(
            "SELECT schema_name FROM information_schema.schemata WHERE schema_name = $1",
            [schema],
          );
          if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
            return formatHandlerErrorResponse(
              new Error(`Schema '${schema}' does not exist`),
              { tool: "pg_doc_list_collections" },
            );
          }
        }

        const query = `
          SELECT
            c.relname AS name,
            pg_stat_get_live_tuples(c.oid)::int AS "rowCount",
            pg_size_pretty(pg_total_relation_size(c.oid)) AS size
          FROM pg_catalog.pg_class c
          JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = COALESCE($1, current_schema())
            AND c.relkind IN ('r', 'p', 'm')
            AND EXISTS (
              SELECT 1 FROM pg_catalog.pg_attribute a1
              JOIN pg_catalog.pg_type t1 ON t1.oid = a1.atttypid
              WHERE a1.attrelid = c.oid AND a1.attnum > 0 AND NOT a1.attisdropped
                AND a1.attname = 'doc' AND t1.typname = 'jsonb'
            )
            AND EXISTS (
              SELECT 1 FROM pg_catalog.pg_attribute a2
              WHERE a2.attrelid = c.oid AND a2.attnum > 0 AND NOT a2.attisdropped
                AND a2.attname = '_id'
            )
          ORDER BY c.relname
          LIMIT 500`;

        const result = await adapter.executeQuery(query, [schema ?? null]);
        const nonce = createResponseFenceNonce();
        const collections = (result.rows ?? []).map((row) => ({
          ...row,
          ...(typeof row["name"] === "string"
            ? { name: fenceMetadataIdentifier(row["name"], nonce) }
            : {}),
        }));
        return {
          success: true,
          collections,
          count: collections.length,
        };
      } catch (err) {
        if (err instanceof ZodError) {
          return formatHandlerErrorResponse(err, {
            tool: "pg_doc_list_collections",
          });
        }
        return formatHandlerErrorResponse(err, {
          tool: "pg_doc_list_collections",
        });
      }
    },
  };
}

// =============================================================================
// pg_doc_create_collection
// =============================================================================

// [INVARIANT]: Existing relations with `relkind` outside ('r', 'p') must fail closed instead of returning `skipped: true`.
async function assertCollectionPrecheck(
  adapter: PostgresAdapter,
  name: string,
  schema: string | undefined,
): Promise<Record<string, unknown> | null> {
  const check = await checkCollectionExists(adapter, name, schema);
  if (check.exists) {
    if (
      check.relkind !== undefined &&
      check.relkind !== "r" &&
      check.relkind !== "p"
    ) {
      return formatHandlerErrorResponse(
        new Error(
          `Cannot create collection '${name}': relation already exists with incompatible type (relkind='${check.relkind}').`,
        ),
        { tool: "pg_doc_create_collection" },
      );
    }
    return {
      success: true,
      collection: name,
      skipped: true,
      reason: "Collection already exists",
    };
  }
  if (check.reason === "schema") {
    return formatHandlerErrorResponse(
      new Error(`Schema '${check.name}' does not exist`),
      { tool: "pg_doc_create_collection" },
    );
  }
  return null;
}

export function createCreateCollectionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_doc_create_collection",
    description:
      "Create a new JSONB document collection (table with doc JSONB + generated _id primary key).",
    group: "docstore",
    inputSchema: CreateCollectionSchemaBase,
    outputSchema: CreateCollectionOutputSchema,
    annotations: write("Create Collection"),
    icons: getToolIcons("docstore", write("Create Collection")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { name, schema, ifNotExists } =
          CreateCollectionSchema.parse(params);
        if (!isValidSqlIdentifier(name)) {
          return formatHandlerErrorResponse(
            new Error("Invalid collection name"),
            { tool: "pg_doc_create_collection" },
          );
        }
        if (schema && !isValidSqlIdentifier(schema)) {
          return formatHandlerErrorResponse(new Error("Invalid schema name"), {
            tool: "pg_doc_create_collection",
          });
        }

        // Pre-check existence
        if (ifNotExists) {
          const precheckResult = await assertCollectionPrecheck(
            adapter,
            name,
            schema,
          );
          if (precheckResult !== null) return precheckResult;
        }

        const tableRef = escapeTableRef(name, schema);
        const createClause = ifNotExists
          ? "CREATE TABLE IF NOT EXISTS"
          : "CREATE TABLE";

        const sql = `${createClause} ${tableRef} (
          doc JSONB NOT NULL,
          _id TEXT GENERATED ALWAYS AS (doc->>'_id') STORED PRIMARY KEY
        )`;

        await adapter.executeQuery(sql);
        adapter.invalidateSchemaCache();
        return { success: true, collection: name };
      } catch (err) {
        if (err instanceof ZodError) {
          return formatHandlerErrorResponse(err, {
            tool: "pg_doc_create_collection",
          });
        }
        const message = err instanceof Error ? err.message : String(err);
        if (message.toLowerCase().includes("already exists")) {
          return formatHandlerErrorResponse(
            new Error(
              `Collection '${getFallbackCollectionName(params)}' already exists`,
            ),
            { tool: "pg_doc_create_collection" },
          );
        }
        return formatHandlerErrorResponse(err, {
          tool: "pg_doc_create_collection",
        });
      }
    },
  };
}

// =============================================================================
// pg_doc_drop_collection
// =============================================================================

export function createDropCollectionTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_doc_drop_collection",
    description: "Drop a document collection (table).",
    group: "docstore",
    inputSchema: DropCollectionSchemaBase,
    outputSchema: DropCollectionOutputSchema,
    annotations: destructive("Drop Collection"),
    icons: getToolIcons("docstore", destructive("Drop Collection")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { name, schema, ifExists } = DropCollectionSchema.parse(params);
        if (!isValidSqlIdentifier(name)) {
          return formatHandlerErrorResponse(
            new Error("Invalid collection name"),
            { tool: "pg_doc_drop_collection" },
          );
        }
        if (schema && !isValidSqlIdentifier(schema)) {
          return formatHandlerErrorResponse(new Error("Invalid schema name"), {
            tool: "pg_doc_drop_collection",
          });
        }

        // Schema existence check
        if (schema) {
          const schemaCheck = await adapter.executeQuery(
            "SELECT schema_name FROM information_schema.schemata WHERE schema_name = $1",
            [schema],
          );
          if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
            return formatHandlerErrorResponse(
              new Error(`Schema '${schema}' does not exist`),
              { tool: "pg_doc_drop_collection" },
            );
          }
        }

        // Pre-check existence when ifExists is true
        if (ifExists) {
          const check = await checkCollectionExists(adapter, name, schema);
          if (!check.exists) {
            return {
              success: true,
              collection: name,
              message: "Collection did not exist",
            };
          }
        }

        const tableRef = escapeTableRef(name, schema);
        await adapter.executeQuery(
          `DROP TABLE ${ifExists ? "IF EXISTS " : ""}${tableRef}`,
        );
        adapter.invalidateSchemaCache();
        return { success: true, collection: name };
      } catch (err) {
        if (err instanceof ZodError) {
          return formatHandlerErrorResponse(err, {
            tool: "pg_doc_drop_collection",
          });
        }
        const message = err instanceof Error ? err.message : String(err);
        if (message.toLowerCase().includes("does not exist")) {
          return formatHandlerErrorResponse(
            new Error(
              `Collection '${getFallbackCollectionName(params)}' does not exist`,
            ),
            { tool: "pg_doc_drop_collection" },
          );
        }
        return formatHandlerErrorResponse(err, {
          tool: "pg_doc_drop_collection",
        });
      }
    },
  };
}

// =============================================================================
// pg_doc_collection_info
// =============================================================================

async function fetchCollectionStats(
  adapter: PostgresAdapter,
  collection: string,
  schema: string | undefined,
): Promise<Record<string, unknown>> {
  const tableRef = escapeTableRef(collection, schema);

  const [countResult, sizeResult, indexResult] = await Promise.all([
    adapter.executeQuery(`SELECT COUNT(*) AS "rowCount" FROM ${tableRef}`),
    adapter.executeQuery(
      `SELECT
        pg_size_pretty(pg_total_relation_size(c.oid)) AS "totalSize",
        pg_size_pretty(pg_relation_size(c.oid)) AS "tableSize",
        pg_size_pretty(pg_indexes_size(c.oid)) AS "indexSize"
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE c.relname = $1
        AND n.nspname = COALESCE($2, current_schema())`,
      [collection, schema ?? null],
    ),
    adapter.executeQuery(
      `SELECT
        i.relname AS "indexName",
        ix.indisunique AS "isUnique",
        pg_get_indexdef(ix.indexrelid) AS "definition"
      FROM pg_index ix
      JOIN pg_class i ON i.oid = ix.indexrelid
      JOIN pg_class t ON t.oid = ix.indrelid
      JOIN pg_namespace n ON n.oid = t.relnamespace
      WHERE t.relname = $1
        AND n.nspname = COALESCE($2, current_schema())`,
      [collection, schema ?? null],
    ),
  ]);
  const rowCount = asNumber(countResult.rows?.[0]?.["rowCount"]);
  const sizeRow = sizeResult.rows?.[0];

  const nonce = createResponseFenceNonce();
  const indexes = (indexResult.rows ?? []).map((row) => ({
    ...row,
    ...(typeof row["indexName"] === "string"
      ? { indexName: fenceMetadataIdentifier(row["indexName"], nonce) }
      : {}),
    ...(typeof row["definition"] === "string"
      ? { definition: fenceMetadataSqlExpr(row["definition"], nonce) }
      : {}),
  }));

  return {
    success: true,
    collection,
    stats: {
      rowCount,
      totalSize: sizeRow?.["totalSize"],
      tableSize: sizeRow?.["tableSize"],
      indexSize: sizeRow?.["indexSize"],
    },
    indexes,
  };
}

async function handleCollectionInfo(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const { collection, schema } = CollectionInfoSchema.parse(params);
    if (!isValidSqlIdentifier(collection)) {
      return formatHandlerErrorResponse(new Error("Invalid collection name"), {
        tool: "pg_doc_collection_info",
      });
    }
    if (schema && !isValidSqlIdentifier(schema)) {
      return formatHandlerErrorResponse(new Error("Invalid schema name"), {
        tool: "pg_doc_collection_info",
      });
    }

    const infoCheck = await checkCollectionExists(adapter, collection, schema);
    if (!infoCheck.exists) {
      return infoCheck.reason === "schema"
        ? formatHandlerErrorResponse(
            new Error(`Schema '${infoCheck.name}' does not exist`),
            { tool: "pg_doc_collection_info" },
          )
        : formatHandlerErrorResponse(
            new Error(`Collection '${collection}' does not exist`),
            { tool: "pg_doc_collection_info" },
          );
    }

    return await fetchCollectionStats(adapter, collection, schema);
  } catch (err) {
    if (err instanceof ZodError) {
      return formatHandlerErrorResponse(err, {
        tool: "pg_doc_collection_info",
      });
    }
    return formatHandlerErrorResponse(err, {
      tool: "pg_doc_collection_info",
    });
  }
}

export function createCollectionInfoTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_doc_collection_info",
    description:
      "Get document collection statistics: row count, size, and indexes.",
    group: "docstore",
    inputSchema: CollectionInfoSchemaBase,
    outputSchema: CollectionInfoOutputSchema,
    annotations: readOnly("Collection Info"),
    icons: getToolIcons("docstore", readOnly("Collection Info")),
    handler: (params: unknown, _context: RequestContext) =>
      handleCollectionInfo(adapter, params),
  };
}
