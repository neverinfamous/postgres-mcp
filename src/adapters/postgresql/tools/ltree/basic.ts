/**
 * PostgreSQL ltree Extension Tools — Basic Tree CRUD
 *
 * Contains the public entry point `getLtreeTools()` and 5 tool creators
 * for extension setup, querying, subpath extraction, LCA, and column listing.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
} from "../../../../types/index.js";

import { adminIdempotent, readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  asNullableString,
  asNumber,
  asString,
} from "../../../../utils/type-guards.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import {
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
} from "../../metadata-fencing.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import {
  LtreeCreateExtensionSchemaBase,
  LtreeCreateExtensionSchema,
  LtreeQuerySchema,
  LtreeQuerySchemaBase,
  LtreeSubpathSchema,
  LtreeSubpathSchemaBase,
  LtreeLcaSchemaBase,
  LtreeLcaSchema,
  LtreeListColumnsSchemaBase,
  LtreeListColumnsSchema,
  LtreeCreateExtensionOutputSchema,
  LtreeQueryOutputSchema,
  LtreeSubpathOutputSchema,
  LtreeLcaOutputSchema,
  LtreeListColumnsOutputSchema,
} from "../../schemas/index.js";
import { getOperationsTools } from "./operations.js";

export function getLtreeTools(adapter: PostgresAdapter): ToolDefinition[] {
  return [
    createLtreeExtensionTool(adapter),
    createLtreeQueryTool(adapter),
    createLtreeSubpathTool(adapter),
    createLtreeLcaTool(adapter),
    createLtreeListColumnsTool(adapter),
    ...getOperationsTools(adapter),
  ];
}

function createLtreeExtensionTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_ltree_create_extension",
    description:
      "Enable the ltree extension for hierarchical tree-structured labels.",
    group: "ltree",
    inputSchema: LtreeCreateExtensionSchemaBase,
    outputSchema: LtreeCreateExtensionOutputSchema,
    annotations: adminIdempotent("Create Ltree Extension"),
    icons: getToolIcons("ltree", adminIdempotent("Create Ltree Extension")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { schema } = LtreeCreateExtensionSchema.parse(params);
        const schemaName =
          schema !== undefined && schema.trim() !== "" ? schema : "public";
        const quotedSchema = sanitizeIdentifier(schemaName);

        const schemaCheck = await adapter.executeQuery(
          `SELECT 1 FROM information_schema.schemata WHERE schema_name = $1`,
          [schemaName],
        );
        if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
          throw new ValidationError(`Schema "${schemaName}" does not exist.`, {
            schema: schemaName,
          });
        }

        await adapter.executeQuery(
          `CREATE EXTENSION IF NOT EXISTS ltree SCHEMA ${quotedSchema}`,
        );
        return {
          success: true,
          message: `ltree extension enabled in schema ${schemaName}`,
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_ltree_create_extension",
        });
      }
    },
  };
}

function getLtreeOperator(queryMode: string): string {
  switch (queryMode) {
    case "ancestors":
      return "@>";
    case "exact":
      return "=";
    case "descendants":
    default:
      return "<@";
  }
}

async function assertLtreeColumn(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
  column: string,
  qualifiedTable: string,
): Promise<void> {
  const colCheck = await adapter.executeQuery(
    `SELECT udt_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
    [schemaName, table, column],
  );
  if (!colCheck.rows || colCheck.rows.length === 0) {
    const tableCheck = await adapter.executeQuery(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
      [schemaName, table],
    );
    if (!tableCheck.rows || tableCheck.rows.length === 0) {
      throw new ValidationError(`Table ${qualifiedTable} does not exist.`, {
        table: qualifiedTable,
      });
    }
    throw new ValidationError(
      `Column "${column}" not found in table ${qualifiedTable}.`,
      { column, table: qualifiedTable },
    );
  }
  const udtName = asString(colCheck.rows[0]?.["udt_name"]);
  if (udtName !== "ltree") {
    throw new ValidationError(
      `Column "${column}" is not an ltree type (found: ${udtName}). Use an ltree column or convert with pg_ltree_convert_column.`,
      { foundType: udtName, column },
    );
  }
}

async function handleLtreeQuery(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const { table, column, path, mode, schema, limit } =
    LtreeQuerySchema.parse(params);

  if (!Number.isInteger(limit) || limit < 1) {
    throw new ValidationError(
      `Limit must be at least 1, received: ${String(limit)}`,
      { limit },
    );
  }

  if (path === "") {
    throw new ValidationError(
      `Empty path "" is not allowed as it acts as an unconstrained match-all query. Please provide a specific path.`,
      { path },
    );
  }

  const schemaName = schema !== undefined && schema.trim() !== "" ? schema.trim() : "public";
  const queryMode = mode ?? "descendants";
  const qualifiedTable = sanitizeTableName(table, schemaName);
  const quotedCol = sanitizeIdentifier(column);
  const effectiveLimit = limit;
  if (!Number.isSafeInteger(effectiveLimit) || effectiveLimit < 1 || effectiveLimit > 10_000) {
    throw new ValidationError("limit must be an integer between 1 and 10000", { limit });
  }
  const limitClause = `LIMIT ${String(effectiveLimit)}`;

  await assertLtreeColumn(adapter, schemaName, table, column, qualifiedTable);

  const isLqueryPattern = /[*?{!@|]/.test(path);
  const operator = isLqueryPattern ? "~" : getLtreeOperator(queryMode);
  const castType = isLqueryPattern ? "lquery" : "ltree";

  const countSelect = ", COUNT(*) OVER () as _total_count";
  const sql = `SELECT *, nlevel(${quotedCol}) as depth${countSelect} FROM ${qualifiedTable} WHERE ${quotedCol} ${operator} $1::${castType} ORDER BY ${quotedCol} ${limitClause}`;
  const result = await adapter.executeQuery(sql, [path]);
  const rawRows = result.rows ?? [];
  const totalCount =
    rawRows.length > 0
      ? Number(rawRows[0]?.["_total_count"] ?? rawRows.length)
      : 0;
  const rows = rawRows.map(({ _total_count, ...rest }) => rest);
  const resultCount = rows.length;
  const response: Record<string, unknown> = {
    success: true,
    path,
    mode: isLqueryPattern ? "pattern" : queryMode,
    isPattern: isLqueryPattern,
    count: resultCount,
  };

  if (resultCount > 0) {
    response["rows"] = rows;
  }

  response["truncated"] = resultCount < totalCount;
  response["totalCount"] = totalCount;

  return response;
}

function createLtreeQueryTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_ltree_query",
    description:
      "Query hierarchical relationships in ltree columns. Supports exact paths (descendants/ancestors) and lquery patterns with wildcards.",
    group: "ltree",
    inputSchema: LtreeQuerySchemaBase,
    outputSchema: LtreeQueryOutputSchema,
    annotations: readOnly("Query Ltree"),
    icons: getToolIcons("ltree", readOnly("Query Ltree")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleLtreeQuery(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_ltree_query",
        });
      }
    },
  };
}

function createLtreeSubpathTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_ltree_subpath",
    description: "Extract a portion of an ltree path.",
    group: "ltree",
    inputSchema: LtreeSubpathSchemaBase,
    outputSchema: LtreeSubpathOutputSchema,
    annotations: readOnly("Ltree Subpath"),
    icons: getToolIcons("ltree", readOnly("Ltree Subpath")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { path, offset, length } = LtreeSubpathSchema.parse(params);

        const depthResult = await adapter.executeQuery(
          `SELECT nlevel($1::ltree) as depth`,
          [path],
        );
        const pathDepth = asNumber(depthResult.rows?.[0]?.["depth"]);

        if (length !== undefined && length < 0) {
          throw new ValidationError(
            `Invalid length: ${String(length)}. Length cannot be negative.`,
            { length },
          );
        }

        const effectiveOffset = offset < 0 ? pathDepth + offset : offset;
        if (effectiveOffset < 0 || effectiveOffset >= pathDepth) {
          throw new ValidationError(
            `Invalid offset: ${String(offset)}. Path "${path}" has ${String(pathDepth)} labels (valid offset range: 0 to ${String(pathDepth - 1)}, or -${String(pathDepth)} to -1 for negative indexing).`,
            { originalPath: path, pathDepth },
          );
        }

        const sql =
          length !== undefined
            ? `SELECT subpath($1::ltree, $2, $3) as subpath, nlevel($1::ltree) as original_depth`
            : `SELECT subpath($1::ltree, $2) as subpath, nlevel($1::ltree) as original_depth`;
        const queryParams =
          length !== undefined ? [path, offset, length] : [path, offset];
        const result = await adapter.executeQuery(sql, queryParams);
        const row = result.rows?.[0];
        return {
          success: true,
          originalPath: path,
          offset,
          length: length ?? "to end",
          subpath: asString(row?.["subpath"]),
          originalDepth: asNumber(row?.["original_depth"]),
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_ltree_subpath",
        });
      }
    },
  };
}

function createLtreeLcaTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_ltree_lca",
    description: "Find the longest common ancestor of multiple ltree paths.",
    group: "ltree",
    inputSchema: LtreeLcaSchemaBase,
    outputSchema: LtreeLcaOutputSchema,
    annotations: readOnly("Ltree LCA"),
    icons: getToolIcons("ltree", readOnly("Ltree LCA")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { paths } = LtreeLcaSchema.parse(params);
        if (paths.length < 1) {
          throw new ValidationError(
            `Minimum 1 path required for lca, received ${String(paths.length)}.`,
            { providedCount: paths.length },
          );
        }

        // [INVARIANT]: If all paths are identical, return the path itself (Postgres lca() returns the parent for identical paths).
        const allIdentical = paths.every((p) => p === paths[0]);
        if (allIdentical) {
          await adapter.executeQuery(`SELECT $1::ltree`, [paths[0]]);

          return {
            success: true,
            paths,
            longestCommonAncestor: paths[0],
            hasCommonAncestor: true,
          };
        }

        const sql = `SELECT lca($1::ltree[]) as lca`;
        const result = await adapter.executeQuery(sql, [paths]);
        const lca = asNullableString(result.rows?.[0]?.["lca"]);
        return {
          success: true,
          paths,
          longestCommonAncestor: lca ?? "",
          hasCommonAncestor: lca !== null && lca !== "",
        };
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_ltree_lca",
        });
      }
    },
  };
}

function createLtreeListColumnsTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_ltree_list_columns",
    description: "List all columns using the ltree type in the database.",
    group: "ltree",
    inputSchema: LtreeListColumnsSchemaBase,
    outputSchema: LtreeListColumnsOutputSchema,
    annotations: readOnly("List Ltree Columns"),
    icons: getToolIcons("ltree", readOnly("List Ltree Columns")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        const { schema, limit } = LtreeListColumnsSchema.parse(params);

        if (schema !== undefined) {
          const schemaCheck = await adapter.executeQuery(
            `SELECT 1 FROM information_schema.schemata WHERE schema_name = $1`,
            [schema],
          );
          if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
            throw new ValidationError(`Schema "${schema}" does not exist.`, {
              schema,
            });
          }
        }

        const conditions: string[] = [
          "udt_name = 'ltree'",
          "table_schema NOT IN ('pg_catalog', 'information_schema')",
        ];
        const queryParams: unknown[] = [];
        if (schema !== undefined) {
          conditions.push(`table_schema = $1`);
          queryParams.push(schema);
        }
        const sql = `SELECT table_schema, table_name, column_name, is_nullable, column_default, COUNT(*) OVER () AS _total_count FROM information_schema.columns WHERE ${conditions.join(" AND ")} ORDER BY table_schema, table_name, ordinal_position LIMIT ${String(limit)}`;
        const result = await adapter.executeQuery(sql, queryParams);
        const rows = result.rows ?? [];
        const count = rows.length;
        const totalCount =
          count > 0 ? Number(rows[0]?.["_total_count"] ?? count) : 0;
        const nonce = createResponseFenceNonce();
        const response: Record<string, unknown> = {
          success: true,
          count,
          totalCount,
          truncated: count < totalCount,
          limit,
        };
        if (count > 0) {
          response["columns"] = rows.map((row) => ({
            schema:
              typeof row["table_schema"] === "string"
                ? fenceMetadataIdentifier(row["table_schema"], nonce)
                : row["table_schema"],
            table:
              typeof row["table_name"] === "string"
                ? fenceMetadataIdentifier(row["table_name"], nonce)
                : row["table_name"],
            column:
              typeof row["column_name"] === "string"
                ? fenceMetadataIdentifier(row["column_name"], nonce)
                : row["column_name"],
            isNullable: row["is_nullable"],
            columnDefault:
              typeof row["column_default"] === "string"
                ? fenceMetadataSqlExpr(row["column_default"], nonce)
                : row["column_default"],
          }));
        }
        return response;
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_ltree_list_columns",
        });
      }
    },
  };
}
