/**
 * PostgreSQL JSONB Tools - Write Operations
 *
 * Mutation tools: set, insert, delete.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";

import { ValidationError } from "../../../../types/errors.js";
import { write } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import { toJsonString, resolveJsonbTable } from "./read.js";
import {
  JsonbSetSchemaBase,
  JsonbInsertSchemaBase,
  JsonbDeleteSchemaBase,
  JsonbSetSchema,
  JsonbInsertSchema,
  JsonbDeleteSchema,
  normalizePathToArray,
  normalizePathForInsert,
  JsonbSetOutputSchema,
  JsonbInsertOutputSchema,
  JsonbDeleteOutputSchema,
} from "../../schemas/index.js";

function buildWriteResponse(
  rowsAffected: number | undefined,
  hint?: string,
): Record<string, unknown> {
  const count = rowsAffected ?? 0;
  const response: Record<string, unknown> = {
    success: true,
    rowsAffected: count,
  };
  if (hint !== undefined) response["hint"] = hint;
  if (count === 0) {
    response["warning"] = "No rows found matching the WHERE clause";
  }
  return response;
}

function buildNestedSetExpr(column: string, path: string[]): string {
  let expr = `COALESCE("${column}", '{}'::jsonb)`;
  for (let i = 0; i < path.length - 1; i++) {
    const pathStr = "{" + path.slice(0, i + 1).join(",") + "}";
    expr = `jsonb_set(${expr}, '${pathStr}'::text[], COALESCE((${expr}) #> '${pathStr}'::text[], '{}'::jsonb), true)`;
  }
  const fullPathStr = "{" + path.join(",") + "}";
  return `jsonb_set(${expr}, '${fullPathStr}'::text[], $1::jsonb, true)`;
}

async function handleJsonbSet(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = JsonbSetSchema.parse(params);
    const table = parsed.table ?? parsed.tableName;
    const column = parsed.column ?? parsed.col;
    if (!table || !column) {
      throw new ValidationError("table and column are required");
    }
    const [qualifiedTable, tableError] = await resolveJsonbTable(
      adapter,
      table,
      parsed.schema,
    );
    if (tableError) throw new ValidationError(tableError.error);

    if (parsed.path === undefined) {
      throw new ValidationError("path is required");
    }
    const path = normalizePathToArray(parsed.path);
    if (!parsed.where || parsed.where.trim() === "") {
      throw new ValidationError(
        'pg_jsonb_set requires a WHERE clause to identify rows to update. Example: where: "id = 1"',
      );
    }
    if (parsed.value === undefined) {
      throw new ValidationError(
        "pg_jsonb_set requires a value parameter. To remove a key, use pg_jsonb_delete instead.",
      );
    }

    const createFlag = parsed.createMissing !== false;
    const whereClause = sanitizeWhereClause(parsed.where);
    const serialized = toJsonString(parsed.value);

    if (path.length === 0) {
      const result = await adapter.executeQuery(
        `UPDATE ${qualifiedTable} SET "${column}" = $1::jsonb WHERE ${whereClause}`,
        [serialized],
      );
      return buildWriteResponse(
        result.rowsAffected,
        "Replaced entire column value (empty path)",
      );
    }
    if (createFlag && path.length > 1) {
      const expr = buildNestedSetExpr(column, path);
      const result = await adapter.executeQuery(
        `UPDATE ${qualifiedTable} SET "${column}" = ${expr} WHERE ${whereClause}`,
        [serialized],
      );
      return buildWriteResponse(
        result.rowsAffected,
        "rowsAffected counts matched rows, not path creations",
      );
    }

    const result = await adapter.executeQuery(
      `UPDATE ${qualifiedTable} SET "${column}" = jsonb_set(COALESCE("${column}", '{}'::jsonb), $1, $2::jsonb, $3) WHERE ${whereClause}`,
      [path, serialized, createFlag],
    );
    const hint = createFlag
      ? "NULL columns initialized to {}; createMissing creates path if absent"
      : "createMissing=false: path must exist or value won't be set";
    return buildWriteResponse(result.rowsAffected, hint);
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_jsonb_set" });
  }
}

export function createJsonbSetTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_jsonb_set",
    description:
      "Set value in JSONB at path. Uses dot-notation by default; for literal dots in keys use array format [\"key.with.dots\"]. Use empty path ('' or []) to replace entire column value.",
    group: "jsonb",
    inputSchema: JsonbSetSchemaBase,
    outputSchema: JsonbSetOutputSchema,
    annotations: write("JSONB Set"),
    icons: getToolIcons("jsonb", write("JSONB Set")),
    handler: (params: unknown, _context: RequestContext) =>
      handleJsonbSet(adapter, params),
  };
}

async function handleJsonbInsert(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = JsonbInsertSchema.parse(params);
    const table = parsed.table ?? parsed.tableName;
    const column = parsed.column ?? parsed.col;
    if (!table || !column) {
      throw new ValidationError("table and column are required");
    }
    const [qualifiedTable, tableError] = await resolveJsonbTable(
      adapter,
      table,
      parsed.schema,
    );
    if (tableError) throw new ValidationError(tableError.error);
    if (parsed.path === undefined) {
      throw new ValidationError("path is required");
    }
    if (!parsed.where || parsed.where.trim() === "") {
      throw new ValidationError(
        'pg_jsonb_insert requires a WHERE clause to identify rows to update. Example: where: "id = 1"',
      );
    }

    const path = normalizePathForInsert(parsed.path);
    const whereClause = sanitizeWhereClause(parsed.where);
    const checkResult = await adapter.executeQuery(
      `SELECT COUNT(*) as null_count FROM ${qualifiedTable} WHERE ${whereClause} AND "${column}" IS NULL`,
    );
    if (Number(checkResult.rows?.[0]?.["null_count"] ?? 0) > 0) {
      throw new ValidationError(
        `pg_jsonb_insert cannot operate on NULL columns. Use pg_jsonb_set to initialize the column first: pg_jsonb_set({table: "${table}", column: "${column}", path: "myarray", value: [], where: "..."})`,
      );
    }

    const result = await adapter.executeQuery(
      `UPDATE ${qualifiedTable} SET "${column}" = jsonb_insert("${column}", $1, $2::jsonb, $3) WHERE ${whereClause}`,
      [path, toJsonString(parsed.value), parsed.insertAfter ?? false],
    );
    return buildWriteResponse(result.rowsAffected);
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.message.includes("cannot replace existing key")
    ) {
      return formatHandlerErrorResponse(
        new ValidationError(
          `Cannot substitute an existing key. For objects, use pg_jsonb_set to update existing keys. For arrays, use pg_jsonb_set to replace an element.`,
        ),
        { tool: "pg_jsonb_insert" },
      );
    }
    if (
      error instanceof Error &&
      error.message.includes("is not an integer") &&
      error.message.includes("path element")
    ) {
      return formatHandlerErrorResponse(
        new ValidationError(
          `pg_jsonb_insert requires numeric index for array position. Use array format with number: ["tags", 0] not ["tags", "0"] or "tags.0"`,
        ),
        { tool: "pg_jsonb_insert" },
      );
    }
    return formatHandlerErrorResponse(error, { tool: "pg_jsonb_insert" });
  }
}

export function createJsonbInsertTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_jsonb_insert",
    description:
      "Insert value into JSONB array or object. For arrays, index -1 inserts BEFORE last element (use insertAfter:true to append). For objects, throws error if key already exists.",
    group: "jsonb",
    inputSchema: JsonbInsertSchemaBase,
    outputSchema: JsonbInsertOutputSchema,
    annotations: write("JSONB Insert"),
    icons: getToolIcons("jsonb", write("JSONB Insert")),
    handler: (params: unknown, _context: RequestContext) =>
      handleJsonbInsert(adapter, params),
  };
}

function resolveDeletePath(rawPath: string | number | (string | number)[]): {
  pathForPostgres: string | string[];
  useArrayOperator: boolean;
} {
  if (typeof rawPath === "number") {
    return { pathForPostgres: [String(rawPath)], useArrayOperator: true };
  }
  if (Array.isArray(rawPath)) {
    return {
      pathForPostgres: normalizePathToArray(rawPath),
      useArrayOperator: true,
    };
  }
  if (rawPath.includes(".")) {
    return {
      pathForPostgres: rawPath.split(".").filter((p) => p !== ""),
      useArrayOperator: true,
    };
  }
  if (/^\d+$/.test(rawPath)) {
    return { pathForPostgres: [rawPath], useArrayOperator: true };
  }
  return { pathForPostgres: rawPath, useArrayOperator: false };
}

async function handleJsonbDelete(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = JsonbDeleteSchema.parse(params);
    const table = parsed.table ?? parsed.tableName;
    const column = parsed.column ?? parsed.col;
    if (!table || !column) {
      throw new ValidationError("table and column are required");
    }
    const [qualifiedTable, tableError] = await resolveJsonbTable(
      adapter,
      table,
      parsed.schema,
    );
    if (tableError) throw new ValidationError(tableError.error);
    if (!parsed.where || parsed.where.trim() === "") {
      throw new ValidationError(
        'pg_jsonb_delete requires a WHERE clause to identify rows to update. Example: where: "id = 1"',
      );
    }
    if (parsed.path === undefined) {
      throw new ValidationError("path is required");
    }
    if (
      parsed.path === "" ||
      (Array.isArray(parsed.path) && parsed.path.length === 0)
    ) {
      throw new ValidationError(
        "pg_jsonb_delete requires a non-empty path. Provide a key name or path to delete.",
      );
    }

    const { pathForPostgres, useArrayOperator } = resolveDeletePath(
      parsed.path,
    );
    const pathExpr = useArrayOperator ? `#- $1` : `- $1`;
    const result = await adapter.executeQuery(
      `UPDATE ${qualifiedTable} SET "${column}" = "${column}" ${pathExpr} WHERE ${sanitizeWhereClause(parsed.where)}`,
      [pathForPostgres],
    );
    return buildWriteResponse(
      result.rowsAffected,
      "rowsAffected counts matched rows, not whether key existed",
    );
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_jsonb_delete" });
  }
}

export function createJsonbDeleteTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_jsonb_delete",
    description:
      "Delete a key or array element from a JSONB column. Accepts path as string or array. Note: rowsAffected reflects matched rows, not whether key existed.",
    group: "jsonb",
    inputSchema: JsonbDeleteSchemaBase,
    outputSchema: JsonbDeleteOutputSchema,
    annotations: write("JSONB Delete"),
    icons: getToolIcons("jsonb", write("JSONB Delete")),
    handler: (params: unknown, _context: RequestContext) =>
      handleJsonbDelete(adapter, params),
  };
}
