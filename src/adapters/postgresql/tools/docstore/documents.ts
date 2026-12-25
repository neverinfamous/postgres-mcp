/**
 * PostgreSQL Document Store - Document Tools
 *
 * Tools for finding, adding, modifying, and removing documents.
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
import { isRecord } from "../../../../utils/type-guards.js";
import {
  IDENTIFIER_RE,
  isValidSqlIdentifier,
  parseDocFilter,
  checkCollectionExists,
  escapeTableRef,
} from "./helpers.js";
import {
  FindSchema,
  FindSchemaBase,
  AddDocSchema,
  AddDocSchemaBase,
  ModifyDocSchema,
  ModifyDocSchemaBase,
  RemoveDocSchema,
  RemoveDocSchemaBase,
  // Output schemas
  FindOutputSchema,
  AddDocOutputSchema,
  ModifyDocOutputSchema,
  RemoveDocOutputSchema,
} from "../../schemas/index.js";

// =============================================================================
// pg_doc_find
// =============================================================================

function buildFindSelectClause(
  fields: string[] | undefined,
): { ok: true; selectClause: string } | { ok: false; error: Record<string, unknown> } {
  if (!fields || fields.length === 0) {
    return { ok: true, selectClause: "_id, doc" };
  }
  for (const f of fields) {
    if (!IDENTIFIER_RE.test(f)) {
      return {
        ok: false,
        error: formatHandlerErrorResponse(
          new Error(
            `Invalid field name: "${f}". Field names must be valid identifiers.`,
          ),
          { tool: "pg_doc_find" },
        ),
      };
    }
  }
  return {
    ok: true,
    selectClause:
      "jsonb_build_object(" +
      fields
        .map((f) => {
          const expr = f.includes(".")
            ? `doc #> '{${f.split(".").join(",")}}'`
            : `doc->'${f}'`;
          return `'${f}', ${expr}`;
        })
        .join(", ") +
      ") AS doc",
  };
}

function normalizeFoundDoc(row: Record<string, unknown>): unknown {
  const docValue = row["doc"];
  const idValue = row["_id"];
  const parsed: unknown =
    typeof docValue === "string" ? JSON.parse(docValue) : docValue;

  if (idValue !== undefined && isRecord(parsed) && !("_id" in parsed)) {
    parsed["_id"] = idValue;
  }
  return parsed;
}

async function handleFind(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const { collection, schema, filter, fields, limit, offset } =
      FindSchema.parse(params);
    if (!isValidSqlIdentifier(collection)) {
      return formatHandlerErrorResponse(new Error("Invalid collection name"), {
        tool: "pg_doc_find",
      });
    }
    if (schema && !isValidSqlIdentifier(schema)) {
      return formatHandlerErrorResponse(new Error("Invalid schema name"), {
        tool: "pg_doc_find",
      });
    }

    const findCheck = await checkCollectionExists(adapter, collection, schema);
    if (!findCheck.exists) {
      return findCheck.reason === "schema"
        ? formatHandlerErrorResponse(
            new Error(`Schema '${findCheck.name}' does not exist`),
            { tool: "pg_doc_find" },
          )
        : formatHandlerErrorResponse(
            new Error(`Collection '${collection}' does not exist`),
            { tool: "pg_doc_find" },
          );
    }

    const projection = buildFindSelectClause(fields);
    if (!projection.ok) return projection.error;

    const tableRef = escapeTableRef(collection, schema);
    let query = `SELECT ${projection.selectClause} FROM ${tableRef}`;
    let queryParams: unknown[] = [];

    if (filter) {
      const { where, params: whereParams } = parseDocFilter(filter);
      query += ` WHERE ${where}`;
      queryParams = whereParams;
    }

    const limitParamIdx = queryParams.length + 1;
    const offsetParamIdx = queryParams.length + 2;
    query += ` LIMIT $${String(limitParamIdx)} OFFSET $${String(offsetParamIdx)}`;
    queryParams.push(limit, offset);

    const result = await adapter.executeQuery(query, queryParams);
    const docs = (result.rows ?? []).map(normalizeFoundDoc);
    return { success: true, documents: docs, count: docs.length };
  } catch (err) {
    if (err instanceof ZodError) {
      return formatHandlerErrorResponse(err, { tool: "pg_doc_find" });
    }
    return formatHandlerErrorResponse(err, { tool: "pg_doc_find" });
  }
}

export function createFindTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_doc_find",
    description:
      "Query documents in a JSONB collection with optional filter, field projection, and pagination.",
    group: "docstore",
    inputSchema: FindSchemaBase,
    outputSchema: FindOutputSchema,
    annotations: readOnly("Find Documents"),
    icons: getToolIcons("docstore", readOnly("Find Documents")),
    handler: (params: unknown, _context: RequestContext) =>
      handleFind(adapter, params),
  };
}

// =============================================================================
// pg_doc_add
// =============================================================================

export function createAddTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_doc_add",
    description: "Add one or more JSON documents to a collection.",
    group: "docstore",
    inputSchema: AddDocSchemaBase,
    outputSchema: AddDocOutputSchema,
    annotations: write("Add Documents"),
    icons: getToolIcons("docstore", write("Add Documents")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { collection, schema, documents } = AddDocSchema.parse(params);
        if (documents.length === 0) {
          return formatHandlerErrorResponse(
            new Error("Validation error: documents array must not be empty"),
            { tool: "pg_doc_add" },
          );
        }
        if (!isValidSqlIdentifier(collection)) {
          return formatHandlerErrorResponse(
            new Error("Invalid collection name"),
            { tool: "pg_doc_add" },
          );
        }
        if (schema && !isValidSqlIdentifier(schema)) {
          return formatHandlerErrorResponse(new Error("Invalid schema name"), {
            tool: "pg_doc_add",
          });
        }

        const addCheck = await checkCollectionExists(
          adapter,
          collection,
          schema,
        );
        if (!addCheck.exists) {
          return addCheck.reason === "schema"
            ? formatHandlerErrorResponse(
                new Error(`Schema '${addCheck.name}' does not exist`),
                { tool: "pg_doc_add" },
              )
            : formatHandlerErrorResponse(
                new Error(`Collection '${collection}' does not exist`),
                { tool: "pg_doc_add" },
              );
        }

        const tableRef = escapeTableRef(collection, schema);
        const jsonDocs = documents.map((doc) => {
          doc["_id"] ??= crypto.randomUUID().replace(/-/g, "");
          return JSON.stringify(doc);
        });
        await adapter.executeQuery(
          `INSERT INTO ${tableRef} (doc) SELECT * FROM unnest($1::jsonb[])`,
          [jsonDocs],
        );
        return { success: true, inserted: jsonDocs.length };
      } catch (err) {
        if (err instanceof ZodError) {
          return formatHandlerErrorResponse(err, { tool: "pg_doc_add" });
        }
        return formatHandlerErrorResponse(err, { tool: "pg_doc_add" });
      }
    },
  };
}

// =============================================================================
// pg_doc_modify
// =============================================================================

function buildDocModifyExpr(
  set: Record<string, unknown> | undefined,
  unset: string[] | undefined,
):
  | { ok: true; docExpr: string; updateParams: unknown[] }
  | { ok: false; error: Record<string, unknown> } {
  let docExpr = "doc";
  const updateParams: unknown[] = [];
  let paramIdx = 1;

  if (set) {
    for (const [path, value] of Object.entries(set)) {
      if (!IDENTIFIER_RE.test(path)) {
        return {
          ok: false,
          error: formatHandlerErrorResponse(
            new Error(
              `Invalid field path: "${path}". Paths must be valid identifiers.`,
            ),
            { tool: "pg_doc_modify" },
          ),
        };
      }
      if (value === undefined) {
        return {
          ok: false,
          error: formatHandlerErrorResponse(
            new Error(
              `Invalid value for field "${path}": undefined is not valid JSONB. Use unset to remove a field or pass null explicitly.`,
            ),
            { tool: "pg_doc_modify" },
          ),
        };
      }
      const pgPath = path.split(".").join(",");
      docExpr = `jsonb_set(${docExpr}, '{${pgPath}}', $${String(paramIdx)}::jsonb, true)`;
      updateParams.push(JSON.stringify(value));
      paramIdx++;
    }
  }

  if (unset) {
    for (const path of unset) {
      if (!IDENTIFIER_RE.test(path)) {
        return {
          ok: false,
          error: formatHandlerErrorResponse(
            new Error(
              `Invalid field path: "${path}". Paths must be valid identifiers.`,
            ),
            { tool: "pg_doc_modify" },
          ),
        };
      }
      const pgPath = path.split(".").join(",");
      docExpr = `${docExpr} #- '{${pgPath}}'`;
    }
  }

  if (docExpr === "doc") {
    return {
      ok: false,
      error: formatHandlerErrorResponse(
        new Error("No modifications specified"),
        { tool: "pg_doc_modify" },
      ),
    };
  }
  return { ok: true, docExpr, updateParams };
}

async function handleModify(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const { collection, schema, filter, set, unset } =
      ModifyDocSchema.parse(params);
    if (!isValidSqlIdentifier(collection)) {
      return formatHandlerErrorResponse(new Error("Invalid collection name"), {
        tool: "pg_doc_modify",
      });
    }
    if (schema && !isValidSqlIdentifier(schema)) {
      return formatHandlerErrorResponse(new Error("Invalid schema name"), {
        tool: "pg_doc_modify",
      });
    }

    const modCheck = await checkCollectionExists(adapter, collection, schema);
    if (!modCheck.exists) {
      return modCheck.reason === "schema"
        ? formatHandlerErrorResponse(
            new Error(`Schema '${modCheck.name}' does not exist`),
            { tool: "pg_doc_modify" },
          )
        : formatHandlerErrorResponse(
            new Error(`Collection '${collection}' does not exist`),
            { tool: "pg_doc_modify" },
          );
    }

    const expr = buildDocModifyExpr(set, unset);
    if (!expr.ok) return expr.error;

    const { where, params: whereParams } = parseDocFilter(
      filter,
      expr.updateParams.length,
    );
    const allParams = [...expr.updateParams, ...whereParams];
    const tableRef = escapeTableRef(collection, schema);
    const query = `UPDATE ${tableRef} SET doc = ${expr.docExpr} WHERE ${where}`;
    const result = await adapter.executeQuery(query, allParams);
    return { success: true, modified: result.rowsAffected ?? 0 };
  } catch (err) {
    if (err instanceof ZodError) {
      return formatHandlerErrorResponse(err, { tool: "pg_doc_modify" });
    }
    return formatHandlerErrorResponse(err, { tool: "pg_doc_modify" });
  }
}

export function createModifyTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_doc_modify",
    description:
      "Update documents matching a filter. Set fields with 'set' and remove fields with 'unset'.",
    group: "docstore",
    inputSchema: ModifyDocSchemaBase,
    outputSchema: ModifyDocOutputSchema,
    annotations: write("Modify Documents"),
    icons: getToolIcons("docstore", write("Modify Documents")),
    handler: (params: unknown, _context: RequestContext) =>
      handleModify(adapter, params),
  };
}

// =============================================================================
// pg_doc_remove
// =============================================================================

export function createRemoveTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_doc_remove",
    description: "Remove documents matching a filter from a collection.",
    group: "docstore",
    inputSchema: RemoveDocSchemaBase,
    outputSchema: RemoveDocOutputSchema,
    annotations: destructive("Remove Documents"),
    icons: getToolIcons("docstore", destructive("Remove Documents")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { collection, schema, filter } = RemoveDocSchema.parse(params);
        if (!isValidSqlIdentifier(collection)) {
          return formatHandlerErrorResponse(
            new Error("Invalid collection name"),
            { tool: "pg_doc_remove" },
          );
        }
        if (schema && !isValidSqlIdentifier(schema)) {
          return formatHandlerErrorResponse(new Error("Invalid schema name"), {
            tool: "pg_doc_remove",
          });
        }

        const rmCheck = await checkCollectionExists(
          adapter,
          collection,
          schema,
        );
        if (!rmCheck.exists) {
          return rmCheck.reason === "schema"
            ? formatHandlerErrorResponse(
                new Error(`Schema '${rmCheck.name}' does not exist`),
                { tool: "pg_doc_remove" },
              )
            : formatHandlerErrorResponse(
                new Error(`Collection '${collection}' does not exist`),
                { tool: "pg_doc_remove" },
              );
        }

        const { where, params: whereParams } = parseDocFilter(filter);
        const tableRef = escapeTableRef(collection, schema);
        const query = `DELETE FROM ${tableRef} WHERE ${where}`;
        const result = await adapter.executeQuery(query, whereParams);
        return { success: true, removed: result.rowsAffected ?? 0 };
      } catch (err) {
        if (err instanceof ZodError) {
          return formatHandlerErrorResponse(err, { tool: "pg_doc_remove" });
        }
        return formatHandlerErrorResponse(err, { tool: "pg_doc_remove" });
      }
    },
  };
}
