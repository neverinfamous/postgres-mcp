/**
 * PostgreSQL Schema Tools - Catalog Listing
 *
 * Listing tools for functions, triggers, and constraints.
 * 3 tools total.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
  ErrorResponse,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { ValidationError } from "../../../../types/errors.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import {
  CONSTRAINT_TYPE_MAP,
  MAX_CATALOG_LIMIT,
  MAX_CATALOG_SQL_CHARS,
  VALID_CONSTRAINT_TYPES,
  appendExcludeConditions,
  assertSchemaAndTableExist,
  assertSchemaExists,
  resolveCatalogLimit,
  sanitizeCatalogRow,
  splitSchemaTable,
} from "./catalog-helpers.js";
import {
  ListFunctionsSchemaBase,
  ListFunctionsSchema,
  ListTriggersSchemaBase,
  ListTriggersSchema,
  ListConstraintsSchemaBase,
  ListConstraintsSchema,
  ListFunctionsOutputSchema,
  ListTriggersOutputSchema,
  ListConstraintsOutputSchema,
} from "../../schemas/index.js";

async function handleListFunctions(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const parsed = ListFunctionsSchema.parse(params);
    const queryParams: unknown[] = [];

    const conditions: string[] = [
      "n.nspname NOT IN ('pg_catalog', 'information_schema')",
    ];

    if (parsed.schema !== undefined) {
      queryParams.push(parsed.schema);
      conditions.push(`n.nspname = $${String(queryParams.length)}`);
    }

    if (parsed.exclude !== undefined && parsed.exclude.length > 0) {
      appendExcludeConditions(parsed.exclude, queryParams, conditions);
    }

    if (parsed.language !== undefined) {
      queryParams.push(parsed.language);
      conditions.push(`l.lanname = $${String(queryParams.length)}`);
    }

    const limitVal = resolveCatalogLimit(parsed.limit);

    const sql = `WITH page AS (
                          SELECT p.oid, n.nspname as schema, p.proname as name,
                                 l.lanname as language, p.provolatile as volatility
                          FROM pg_proc p
                          JOIN pg_namespace n ON n.oid = p.pronamespace
                          JOIN pg_language l ON l.oid = p.prolang
                          WHERE ${conditions.join(" AND ")}
                          ORDER BY n.nspname, p.proname, p.oid
                          ${limitVal > 0 ? `LIMIT ${String(limitVal + 1)}` : ""}
                        )
                        SELECT schema, name,
                          LEFT(pg_get_function_arguments(oid), ${String(MAX_CATALOG_SQL_CHARS * 2 + 1)}) as arguments,
                          LEFT(pg_get_function_result(oid), ${String(MAX_CATALOG_SQL_CHARS * 2 + 1)}) as returns,
                          language, volatility
                        FROM page
                        ORDER BY schema, name, oid`;

    const result =
      queryParams.length > 0
        ? await adapter.executeQuery(sql, queryParams)
        : await adapter.executeQuery(sql);
    const allRows = result.rows ?? [];
    if (allRows.length === 0 && parsed.schema !== undefined) {
      await assertSchemaExists(adapter, parsed.schema);
    }
    const truncated = limitVal > 0 && allRows.length > limitVal;
    const nonce = createResponseFenceNonce();
    const rows = (truncated ? allRows.slice(0, limitVal) : allRows).map((r) =>
      sanitizeCatalogRow(
        r,
        ["schema", "name", "language"],
        ["arguments", "returns"],
        nonce,
      ),
    );
    return {
      functions: rows,
      count: rows.length,
      limit: limitVal,
      note: truncated
        ? limitVal < MAX_CATALOG_LIMIT
          ? `Results limited to ${String(limitVal)}. Use 'limit' param (max ${String(MAX_CATALOG_LIMIT)}) for more, or 'exclude' to filter out extension schemas.`
          : `Results capped at ${String(MAX_CATALOG_LIMIT)}. Use 'exclude' or 'schema' to filter results.`
        : undefined,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_list_functions" });
  }
}

export function createListFunctionsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_list_functions",
    description:
      "List user-defined functions with optional filtering. Use exclude (array) to filter out extension functions. Default limit=50 may need increasing for busy databases.",
    group: "schema",
    inputSchema: ListFunctionsSchemaBase,
    outputSchema: ListFunctionsOutputSchema,
    annotations: readOnly("List Functions"),
    icons: getToolIcons("schema", readOnly("List Functions")),
    handler: (params: unknown, _context: RequestContext) =>
      handleListFunctions(adapter, params),
  };
}

async function handleListTriggers(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const parsed = ListTriggersSchema.parse(params ?? {});
    const inputSchema =
      parsed.schema !== undefined && parsed.schema !== ""
        ? parsed.schema
        : undefined;
    const { schema: schemaName, table: tableName } = splitSchemaTable(
      parsed.table,
      inputSchema,
    );
    const resolvedSchema = schemaName ?? "public";

    const effectiveSchema =
      schemaName !== undefined && schemaName !== ""
        ? schemaName
        : tableName !== undefined && tableName !== ""
          ? resolvedSchema
          : undefined;
    const queryParams: unknown[] = [];
    let whereClause = "n.nspname NOT IN ('pg_catalog', 'information_schema')";
    if (effectiveSchema !== undefined) {
      queryParams.push(effectiveSchema);
      whereClause += ` AND n.nspname = $${String(queryParams.length)}`;
    }
    if (tableName !== undefined && tableName !== "") {
      queryParams.push(tableName);
      whereClause += ` AND c.relname = $${String(queryParams.length)}`;
    }

    const sql = `SELECT n.nspname as schema, c.relname as table_name, t.tgname as name,
                          CASE WHEN t.tgtype::int & 64 = 64 THEN 'INSTEAD OF' WHEN t.tgtype::int & 2 = 2 THEN 'BEFORE' ELSE 'AFTER' END as timing,
                          array_remove(ARRAY[
                              CASE WHEN t.tgtype::int & 4 = 4 THEN 'INSERT' END,
                              CASE WHEN t.tgtype::int & 8 = 8 THEN 'DELETE' END,
                              CASE WHEN t.tgtype::int & 16 = 16 THEN 'UPDATE' END,
                              CASE WHEN t.tgtype::int & 32 = 32 THEN 'TRUNCATE' END
                          ], NULL) as events,
                          p.proname as function_name,
                          t.tgenabled != 'D' as enabled
                          FROM pg_trigger t
                          JOIN pg_class c ON c.oid = t.tgrelid
                          JOIN pg_namespace n ON n.oid = c.relnamespace
                          JOIN pg_proc p ON p.oid = t.tgfoid
                          WHERE NOT t.tgisinternal
                          AND ${whereClause}
                          ORDER BY n.nspname, c.relname, t.tgname`;

    const limitVal = resolveCatalogLimit(parsed.limit);
    const finalSql =
      limitVal > 0 ? `${sql} LIMIT ${String(limitVal + 1)}` : sql;

    const result =
      queryParams.length > 0
        ? await adapter.executeQuery(finalSql, queryParams)
        : await adapter.executeQuery(finalSql);

    const allRows = result.rows ?? [];
    if (allRows.length === 0) {
      await assertSchemaAndTableExist(adapter, schemaName, resolvedSchema, tableName);
    }
    const truncated = limitVal > 0 && allRows.length > limitVal;
    const nonce = createResponseFenceNonce();
    const rows = (truncated ? allRows.slice(0, limitVal) : allRows).map((r) =>
      sanitizeCatalogRow(r, ["schema", "table_name", "name", "function_name"], [], nonce),
    );
    return {
      triggers: rows,
      count: rows.length,
      limit: limitVal,
      note: truncated
        ? limitVal < MAX_CATALOG_LIMIT
          ? `Results limited to ${String(limitVal)}. Use 'limit' param (max ${String(MAX_CATALOG_LIMIT)}) for more.`
          : `Results capped at ${String(MAX_CATALOG_LIMIT)}. Use 'schema' or 'table' to filter results.`
        : undefined,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_list_triggers" });
  }
}

export function createListTriggersTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_list_triggers",
    description: "List all triggers.",
    group: "schema",
    inputSchema: ListTriggersSchemaBase,
    outputSchema: ListTriggersOutputSchema,
    annotations: readOnly("List Triggers"),
    icons: getToolIcons("schema", readOnly("List Triggers")),
    handler: (params: unknown, _context: RequestContext) =>
      handleListTriggers(adapter, params),
  };
}

function buildConstraintWhereClause(
  schema: string | undefined,
  table: string | undefined,
  type: string | undefined,
  queryParams: unknown[],
): string {
  // [INVARIANT]: Restrict to the 5 mapped constraint types, excluding PG 18+ NOT NULL ('n') and trigger ('t').
  let whereClause =
    "n.nspname NOT IN ('pg_catalog', 'information_schema') AND con.contype IN ('p', 'f', 'u', 'c', 'x')";
  if (schema !== undefined && schema !== "") {
    queryParams.push(schema);
    whereClause += ` AND n.nspname = $${String(queryParams.length)}`;
  }
  if (table !== undefined && table !== "") {
    queryParams.push(table);
    whereClause += ` AND c.relname = $${String(queryParams.length)}`;
  }
  if (type !== undefined && type !== "") {
    queryParams.push(CONSTRAINT_TYPE_MAP[type] ?? "");
    whereClause += ` AND con.contype = $${String(queryParams.length)}`;
  }
  return whereClause;
}

async function handleListConstraints(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const parsed = ListConstraintsSchema.parse(params ?? {});

    if (
      parsed.type !== undefined &&
      !VALID_CONSTRAINT_TYPES.has(parsed.type)
    ) {
      throw new ValidationError(
        `type must be one of: primary_key, foreign_key, unique, check, exclusion`,
      );
    }

    const inputSchema =
      parsed.schema !== undefined && parsed.schema !== ""
        ? parsed.schema
        : undefined;
    const { schema, table } = splitSchemaTable(parsed.table, inputSchema);
    const schemaName = schema ?? "public";

    const effectiveSchema =
      schema !== undefined && schema !== ""
        ? schema
        : table !== undefined && table !== ""
          ? schemaName
          : undefined;
    const queryParams: unknown[] = [];
    const whereClause = buildConstraintWhereClause(
      effectiveSchema,
      table,
      parsed.type,
      queryParams,
    );

    const limitVal = resolveCatalogLimit(parsed.limit);
    const finalSql = `WITH page AS (
      SELECT con.oid, n.nspname as schema, c.relname as table_name, con.conname as name, con.contype
      FROM pg_constraint con JOIN pg_class c ON c.oid = con.conrelid JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE ${whereClause} ORDER BY n.nspname, c.relname, con.conname ${limitVal > 0 ? `LIMIT ${String(limitVal + 1)}` : ""}
    )
    SELECT schema, table_name, name, CASE contype WHEN 'p' THEN 'primary_key' WHEN 'f' THEN 'foreign_key' WHEN 'u' THEN 'unique' WHEN 'c' THEN 'check' WHEN 'x' THEN 'exclusion' END as type,
      LEFT(pg_get_constraintdef(oid), ${String(MAX_CATALOG_SQL_CHARS * 2 + 1)}) as definition FROM page ORDER BY schema, table_name, name`;

    const result =
      queryParams.length > 0
        ? await adapter.executeQuery(finalSql, queryParams)
        : await adapter.executeQuery(finalSql);

    const allRows = result.rows ?? [];
    if (allRows.length === 0) {
      await assertSchemaAndTableExist(adapter, schema, schemaName, table);
    }
    const truncated = limitVal > 0 && allRows.length > limitVal;
    const nonce = createResponseFenceNonce();
    const rows = (truncated ? allRows.slice(0, limitVal) : allRows).map((r) =>
      sanitizeCatalogRow(r, ["schema", "table_name", "name"], ["definition"], nonce),
    );
    return {
      constraints: rows,
      count: rows.length,
      limit: limitVal,
      note: truncated
        ? limitVal < MAX_CATALOG_LIMIT
          ? `Results limited to ${String(limitVal)}. Use 'limit' param (max ${String(MAX_CATALOG_LIMIT)}) for more.`
          : `Results capped at ${String(MAX_CATALOG_LIMIT)}. Use 'schema' or 'table' to filter results.`
        : undefined,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_list_constraints",
    });
  }
}

export function createListConstraintsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_list_constraints",
    description:
      "List table constraints (primary keys, foreign keys, unique, check, exclusion).",
    group: "schema",
    inputSchema: ListConstraintsSchemaBase,
    outputSchema: ListConstraintsOutputSchema,
    annotations: readOnly("List Constraints"),
    icons: getToolIcons("schema", readOnly("List Constraints")),
    handler: (params: unknown, _context: RequestContext) =>
      handleListConstraints(adapter, params),
  };
}
