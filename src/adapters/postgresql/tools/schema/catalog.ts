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
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import { ValidationError } from "../../../../types/errors.js";
import {
  fenceUntrustedContent,
  redactPgSqlLiterals,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import {
  ListFunctionsSchemaBase,
  ListFunctionsSchema,
  ListTriggersSchemaBase,
  ListTriggersSchema,
  ListConstraintsSchemaBase,
  ListConstraintsSchema,
  // Output schemas
  ListFunctionsOutputSchema,
  ListTriggersOutputSchema,
  ListConstraintsOutputSchema,
} from "../../schemas/index.js";

const MAX_CATALOG_LIMIT = 10_000;
const MAX_CATALOG_SQL_CHARS = 4_096;

function sanitizeAndFenceSqlField(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  if (raw === "") return "";
  const bounded = raw.length > MAX_CATALOG_SQL_CHARS * 2 ? raw.slice(0, MAX_CATALOG_SQL_CHARS * 2) : raw;
  return fenceUntrustedContent(redactPgSqlLiterals(sanitizeLogText(bounded)), MAX_CATALOG_SQL_CHARS);
}

function sanitizeCatalogRow(
  row: Record<string, unknown>,
  identKeys: readonly string[],
  sqlKeys: readonly string[],
): Record<string, unknown> {
  const next: Record<string, unknown> = { ...row };
  for (const k of identKeys) {
    if (typeof next[k] === "string") next[k] = fenceMetadataIdentifier(next[k]);
  }
  for (const k of sqlKeys) next[k] = sanitizeAndFenceSqlField(next[k]);
  return next;
}

function resolveCatalogLimit(raw: number | undefined): number {
  if (raw === undefined) return 50;
  if (!Number.isSafeInteger(raw) || raw < 0 || raw > MAX_CATALOG_LIMIT) {
    throw new ValidationError(
      `limit must be a non-negative safe integer up to ${String(MAX_CATALOG_LIMIT)}`,
    );
  }
  return raw === 0 ? MAX_CATALOG_LIMIT : raw;
}

/**
 * Well-known aliases for PostgreSQL extension names.
 * Users naturally write "pgvector" but the extension registers as "vector".
 * This map normalizes user input so exclude filters work correctly.
 */
const EXTENSION_ALIASES: Record<string, string> = {
  pgvector: "vector",
  partman: "pg_partman",
  fuzzymatch: "fuzzystrmatch",
  fuzzy: "fuzzystrmatch",
};

const CONSTRAINT_TYPE_MAP: Record<string, string> = {
  primary_key: "p",
  foreign_key: "f",
  unique: "u",
  check: "c",
};

const VALID_CONSTRAINT_TYPES = new Set<string>([
  "primary_key",
  "foreign_key",
  "unique",
  "check",
]);

async function assertSchemaExists(
  adapter: PostgresAdapter,
  schema: string,
): Promise<void> {
  const schemaCheck = await adapter.executeQuery(
    `SELECT 1 FROM pg_namespace WHERE nspname = $1`,
    [schema],
  );
  if ((schemaCheck.rows?.length ?? 0) === 0) {
    throw new ValidationError(
      `Schema '${schema}' does not exist. Use pg_list_schemas to see available schemas.`,
    );
  }
}

async function assertSchemaAndTableExist(
  adapter: PostgresAdapter,
  schema: string | undefined,
  resolvedSchema: string,
  table: string | undefined,
): Promise<void> {
  const hasSchema = schema !== undefined && schema !== "";
  const hasTable = table !== undefined && table !== "";
  if (hasSchema && hasTable) {
    const res = await adapter.executeQuery(
      `SELECT EXISTS(SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = $1) AS schema_exists,
              EXISTS(SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2) AS table_exists`,
      [schema, table],
    );
    const row = res.rows?.[0];
    if (row?.["schema_exists"] !== true) {
      throw new ValidationError(
        `Schema '${schema}' does not exist. Use pg_list_schemas to see available schemas.`,
      );
    }
    if (row["table_exists"] !== true) {
      throw new ValidationError(
        `Table '${resolvedSchema}.${table}' not found. Use pg_list_tables to see available tables.`,
      );
    }
    return;
  }
  if (hasSchema) {
    await assertSchemaExists(adapter, schema);
  } else if (hasTable) {
    const tableCheck = await adapter.executeQuery(
      `SELECT 1 FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = $1 AND c.relname = $2`,
      [resolvedSchema, table],
    );
    if ((tableCheck.rows?.length ?? 0) === 0) {
      throw new ValidationError(
        `Table '${resolvedSchema}.${table}' not found. Use pg_list_tables to see available tables.`,
      );
    }
  }
}

function splitSchemaTable(
  table: string | undefined,
  schema: string | undefined,
): { table: string | undefined; schema: string | undefined } {
  if (typeof table === "string" && table.includes(".") && schema === undefined) {
    const parts = table.split(".");
    const s = parts[0];
    const t = parts[1];
    if (parts.length === 2 && s !== undefined && s !== "" && t !== undefined && t !== "") {
      return { schema: s, table: t };
    }
  }
  return { schema, table };
}

function appendExcludeConditions(
  exclude: readonly string[],
  queryParams: unknown[],
  conditions: string[],
): void {
  // Expand well-known aliases (e.g. "pgvector" -> ["pgvector", "vector"])
  const normalizedExclude = exclude.flatMap((s) => {
    const alias = Object.hasOwn(EXTENSION_ALIASES, s)
      ? EXTENSION_ALIASES[s]
      : undefined;
    return alias !== undefined && alias !== s ? [s, alias] : [s];
  });
  const uniqueExclude = [...new Set(normalizedExclude)];
  queryParams.push(uniqueExclude);
  const param = `$${String(queryParams.length)}`;
  conditions.push(`NOT (n.nspname = ANY(${param}::text[]))`);
  conditions.push(`NOT EXISTS (
                      SELECT 1 FROM pg_depend d
                      JOIN pg_extension e ON d.refobjid = e.oid
                      WHERE d.objid = p.oid
                      AND d.classid = 'pg_proc'::regclass
                      AND d.refclassid = 'pg_extension'::regclass
                      AND d.deptype = 'e'
                      AND e.extname = ANY(${param}::text[])
                  )`);
}

// =============================================================================
// pg_list_functions
// =============================================================================

async function handleListFunctions(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const parsed = ListFunctionsSchema.parse(params);
    const queryParams: unknown[] = [];

    if (parsed.schema !== undefined) {
      await assertSchemaExists(adapter, parsed.schema);
    }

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
                          ORDER BY n.nspname, p.proname
                          ${limitVal > 0 ? `LIMIT ${String(limitVal + 1)}` : ""}
                        )
                        SELECT schema, name,
                          LEFT(pg_get_function_arguments(oid), ${String(MAX_CATALOG_SQL_CHARS * 2 + 1)}) as arguments,
                          LEFT(pg_get_function_result(oid), ${String(MAX_CATALOG_SQL_CHARS * 2 + 1)}) as returns,
                          language, volatility
                        FROM page
                        ORDER BY schema, name`;

    const result =
      queryParams.length > 0
        ? await adapter.executeQuery(sql, queryParams)
        : await adapter.executeQuery(sql);
    const allRows = result.rows ?? [];
    const truncated = limitVal > 0 && allRows.length > limitVal;
    const rows = (truncated ? allRows.slice(0, limitVal) : allRows).map((r) =>
      sanitizeCatalogRow(r, ["schema", "name", "language"], ["arguments", "returns"]),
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
    // Use base schema for MCP visibility - ensures parameters are visible in Direct Tool Calls
    inputSchema: ListFunctionsSchemaBase,
    outputSchema: ListFunctionsOutputSchema,
    annotations: readOnly("List Functions"),
    icons: getToolIcons("schema", readOnly("List Functions")),
    handler: (params: unknown, _context: RequestContext) =>
      handleListFunctions(adapter, params),
  };
}

// =============================================================================
// pg_list_triggers
// =============================================================================

async function handleListTriggers(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown> | ErrorResponse> {
  try {
    const parsed = ListTriggersSchema.parse(params ?? {});
    const { schema: schemaName, table: tableName } = splitSchemaTable(
      parsed.table,
      parsed.schema,
    );
    const resolvedSchema = schemaName ?? "public";

    await assertSchemaAndTableExist(adapter, schemaName, resolvedSchema, tableName);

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
    const truncated = limitVal > 0 && allRows.length > limitVal;
    const rows = (truncated ? allRows.slice(0, limitVal) : allRows).map((r) => sanitizeCatalogRow(r, ["schema", "table_name", "name", "function_name"], []));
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

// =============================================================================
// pg_list_constraints
// =============================================================================

function buildConstraintWhereClause(
  schema: string | undefined,
  table: string | undefined,
  type: string | undefined,
  queryParams: unknown[],
): string {
  let whereClause =
    "n.nspname NOT IN ('pg_catalog', 'information_schema') AND con.contype != 'n'";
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
        `type must be one of: primary_key, foreign_key, unique, check`,
      );
    }

    const { schema, table } = splitSchemaTable(parsed.table, parsed.schema);
    const schemaName = schema ?? "public";

    await assertSchemaAndTableExist(adapter, schema, schemaName, table);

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
    SELECT schema, table_name, name, CASE contype WHEN 'p' THEN 'primary_key' WHEN 'f' THEN 'foreign_key' WHEN 'u' THEN 'unique' WHEN 'c' THEN 'check' END as type,
      LEFT(pg_get_constraintdef(oid), ${String(MAX_CATALOG_SQL_CHARS * 2 + 1)}) as definition FROM page ORDER BY schema, table_name, name`;

    const result =
      queryParams.length > 0
        ? await adapter.executeQuery(finalSql, queryParams)
        : await adapter.executeQuery(finalSql);

    const allRows = result.rows ?? [];
    const truncated = limitVal > 0 && allRows.length > limitVal;
    const rows = (truncated ? allRows.slice(0, limitVal) : allRows).map((r) =>
      sanitizeCatalogRow(r, ["schema", "table_name", "name"], ["definition"]),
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
      "List table constraints (primary keys, foreign keys, unique, check).",
    group: "schema",
    inputSchema: ListConstraintsSchemaBase,
    outputSchema: ListConstraintsOutputSchema,
    annotations: readOnly("List Constraints"),
    icons: getToolIcons("schema", readOnly("List Constraints")),
    handler: (params: unknown, _context: RequestContext) =>
      handleListConstraints(adapter, params),
  };
}
