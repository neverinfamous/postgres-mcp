/**
 * PostgreSQL Document Store - Index Tools
 *
 * Tools for creating expression indexes on document fields.
 * 1 tool total.
 */

import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { write } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  MAX_IDENTIFIER_LENGTH,
  sanitizeIdentifier,
  truncateUtf8Bytes,
} from "../../../../utils/identifiers.js";
import {
  isValidSqlIdentifier,
  checkCollectionExists,
  escapeTableRef,
  normalizeDocSchema,
} from "./helpers.js";
import {
  CreateDocIndexSchema,
  CreateDocIndexSchemaBase,
  CreateDocIndexOutputSchema,
} from "../../schemas/index.js";

/** Map docstore field types to PostgreSQL cast expressions */
const TYPE_CAST_MAP: Record<string, string> = {
  TEXT: "TEXT",
  INT: "INTEGER",
  DOUBLE: "DOUBLE PRECISION",
  DATE: "DATE",
  TIMESTAMP: "TIMESTAMP",
  BOOLEAN: "BOOLEAN",
};

function buildIndexExpression(field: { path: string; type: string }): string {
  const pathParts = field.path.split(".");
  let expr: string;
  if (pathParts.length === 1) {
    expr = `(doc->>'${pathParts[0] ?? ""}')`;
  } else {
    const intermediate = pathParts
      .slice(0, -1)
      .map((p) => `'${p}'`)
      .join("->");
    const last = pathParts[pathParts.length - 1] ?? "";
    expr = `(doc->${intermediate}->>'${last}')`;
  }
  const castType = TYPE_CAST_MAP[field.type];
  if (field.type !== "TEXT" && castType) {
    expr = `(${expr}::${castType})`;
  }
  return expr;
}

function validateIndexFields(
  fields: readonly { path: string; type: string }[],
): string | null {
  for (const field of fields) {
    for (const part of field.path.split(".")) {
      if (!isValidSqlIdentifier(part)) {
        return `Invalid field path: "${field.path}". Path segments must be valid identifiers.`;
      }
    }
  }
  return null;
}

async function handleCreateDocIndex(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const { collection, schema, name, fields, unique } =
      CreateDocIndexSchema.parse(params);
    if (fields.length === 0) {
      return formatHandlerErrorResponse(
        new Error("Validation error: fields array must not be empty"),
        { tool: "pg_doc_create_index" },
      );
    }
    if (!isValidSqlIdentifier(collection)) {
      return formatHandlerErrorResponse(new Error("Invalid collection name"), {
        tool: "pg_doc_create_index",
      });
    }
    if (schema && !isValidSqlIdentifier(schema)) {
      return formatHandlerErrorResponse(new Error("Invalid schema name"), {
        tool: "pg_doc_create_index",
      });
    }
    const indexName =
      name ??
      truncateUtf8Bytes(
        `idx_${collection}_${(fields[0]?.path ?? "unknown").replace(/[^a-zA-Z0-9]/g, "_")}`,
        MAX_IDENTIFIER_LENGTH,
      );
    if (!isValidSqlIdentifier(indexName)) {
      return formatHandlerErrorResponse(new Error("Invalid index name"), {
        tool: "pg_doc_create_index",
      });
    }

    const schemaName = normalizeDocSchema(schema);
    const idxCheck = await checkCollectionExists(adapter, collection, schemaName);
    if (!idxCheck.exists) {
      return idxCheck.reason === "schema"
        ? formatHandlerErrorResponse(
            new Error(`Schema '${idxCheck.name}' does not exist`),
            { tool: "pg_doc_create_index" },
          )
        : formatHandlerErrorResponse(
            new Error(`Collection '${collection}' does not exist`),
            { tool: "pg_doc_create_index" },
          );
    }

    const fieldError = validateIndexFields(fields);
    if (fieldError !== null) {
      return formatHandlerErrorResponse(new Error(fieldError), {
        tool: "pg_doc_create_index",
      });
    }

    const tableRef = escapeTableRef(collection, schemaName);
    const uniqueClause = unique ? "UNIQUE " : "";
    const cols = fields.map(buildIndexExpression).join(", ");

    await adapter.executeQuery(
      `CREATE ${uniqueClause}INDEX ${sanitizeIdentifier(indexName)} ON ${tableRef} (${cols})`,
    );
    adapter.invalidateSchemaCache();
    return { success: true, index: indexName };
  } catch (err) {
    return formatHandlerErrorResponse(err, { tool: "pg_doc_create_index" });
  }
}

export function createDocIndexTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_doc_create_index",
    description:
      "Create an expression index on document fields for faster queries. Uses PostgreSQL expression indexes on JSONB paths.",
    group: "docstore",
    inputSchema: CreateDocIndexSchemaBase,
    outputSchema: CreateDocIndexOutputSchema,
    annotations: write("Create Doc Index"),
    icons: getToolIcons("docstore", write("Create Doc Index")),
    handler: (params: unknown, _context: RequestContext) =>
      handleCreateDocIndex(adapter, params),
  };
}
