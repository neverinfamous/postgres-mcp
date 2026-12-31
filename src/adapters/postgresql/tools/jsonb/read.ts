/**
 * PostgreSQL JSONB Tools - Read Operations
 *
 * Read-only JSONB tools: extract, contains, pathQuery.
 * Also exports shared utilities: toJsonString, resolveJsonbTable, parseSelectAlias, sanitizeJsonbSelectExpr.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { executeReadOnlyQuery } from "../core/read-only-query.js";
import { ValidationError } from "../../../../types/errors.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import { tokenizePgSql } from "../../../../utils/pg-sql-lexer.js";
import {
  coerceLimit,
  DEFAULT_QUERY_LIMIT,
} from "../../../../utils/query-helpers.js";
import {
  sanitizeTableName,
  sanitizeIdentifier,
} from "../../../../utils/identifiers.js";
import { assertSafeSqlFragment } from "../../../../utils/pg-sql-fragments.js";
import { assertBoundedRawJson, exceedsJsonbDepth, MAX_JSONB_DEPTH } from "../../schemas/jsonb/utils.js";
import {
  JsonbExtractSchemaBase,
  JsonbContainsSchemaBase,
  JsonbPathQuerySchemaBase,
  JsonbExtractSchema,
  JsonbContainsSchema,
  JsonbPathQuerySchema,
  normalizePathToArray,
  parseJsonbValue,
  JsonbExtractOutputSchema,
  JsonbContainsOutputSchema,
  JsonbPathQueryOutputSchema,
} from "../../schemas/index.js";

/**
 * Convert value to a valid JSON string for PostgreSQL's ::jsonb cast
 * If the value is a string that looks like a JSON object or array, it is parsed and
 * validated to support raw JSON literals, throwing a ValidationError if malformed.
 */
export function toJsonString(value: unknown): string {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
      try {
        assertBoundedRawJson(trimmed);
        const parsed: unknown = JSON.parse(trimmed);
        if (exceedsJsonbDepth(parsed, MAX_JSONB_DEPTH)) throw new ValidationError(`JSONB value exceeds maximum nesting depth of ${String(MAX_JSONB_DEPTH)}`);
        return trimmed;
      } catch (err: unknown) {
        if (err instanceof ValidationError) throw err;
        throw new ValidationError(err instanceof Error && err.message.startsWith("JSONB ") ? err.message : "Invalid JSON string literal provided");
      }
    }
  } else if (value !== null && typeof value === "object" && exceedsJsonbDepth(value, MAX_JSONB_DEPTH)) {
    throw new ValidationError(`JSONB value exceeds maximum nesting depth of ${String(MAX_JSONB_DEPTH)}`);
  }
  return JSON.stringify(value);
}

/**
 * Resolve table and schema for JSONB tools.
 * Validates schema existence when non-public, returns schema-qualified table name.
 * Returns [qualifiedTable, null] on success, or [null, errorResponse] on failure.
 */
export async function resolveJsonbTable(
  adapter: PostgresAdapter,
  table: string,
  schema?: string,
): Promise<[string, null] | [null, { success: false; error: string }]> {
  const trimmed = schema?.trim();
  const schemaName = trimmed && trimmed.length > 0 ? trimmed : "public";
  if (schemaName !== "public") {
    const schemaResult = await adapter.executeQuery(
      `SELECT 1 FROM information_schema.schemata WHERE schema_name = $1`,
      [schemaName],
    );
    if (!schemaResult.rows || schemaResult.rows.length === 0) {
      return [
        null,
        {
          success: false,
          error: `Schema '${schemaName}' does not exist. Use pg_list_objects with type 'table' to see available schemas.`,
        },
      ];
    }
  }
  return [sanitizeTableName(table, schemaName), null];
}

/**
 * Validate a JSONB `select` item (either a plain column identifier or a bounded,
 * subquery-free SQL expression such as `data->>'name'`).
 */
export function sanitizeJsonbSelectExpr(expr: string): string {
  const trimmed = expr.trim();
  if (trimmed === "*") return "*";
  if (/^[a-zA-Z_][a-zA-Z0-9_$]*$/.test(trimmed)) {
    return sanitizeIdentifier(trimmed);
  }
  const tokens = tokenizePgSql(trimmed);
  for (const token of tokens) {
    if (
      (token.kind === "word" || token.kind === "ident") &&
      (token.upper === "NEXTVAL" || token.upper === "SETVAL")
    ) {
      throw new ValidationError(
        `Function '${token.lower}' is not permitted in read-only select expression`,
      );
    }
  }
  return assertSafeSqlFragment(trimmed, "select expression");
}

function buildExtractResponse(
  rawRows: Record<string, unknown>[],
  hasSelect: boolean,
): Record<string, unknown> {
  const rows = hasSelect
    ? rawRows.map((r) => {
        const row: Record<string, unknown> = {};
        for (const [key, val] of Object.entries(r)) {
          row[key === "extracted_value" ? "value" : key] = val;
        }
        return row;
      })
    : rawRows.map((r) => ({ value: r["extracted_value"] }));

  const allNulls = rows.every((r) => r["value"] === null);
  const response: Record<string, unknown> = {
    success: true,
    count: rows.length,
    rows,
  };
  if (allNulls && rows.length > 0) {
    response["hint"] =
      "All values are null - path may not exist in data. Use pg_jsonb_typeof to check.";
  }
  return response;
}

async function handleJsonbExtract(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = JsonbExtractSchema.parse(params);
    const limit = coerceLimit(parsed.limit, 100);
    const whereClause = parsed.where
      ? ` WHERE ${sanitizeWhereClause(parsed.where)}`
      : "";
    const limitClause =
      limit !== null && limit !== undefined ? ` LIMIT ${String(limit)}` : "";

    const table = parsed.table ?? parsed.tableName;
    const column = parsed.column ?? parsed.col;
    if (!table || !column) {
      throw new ValidationError("table and column are required");
    }
    if (parsed.path === undefined) {
      throw new ValidationError("path is required");
    }
    const pathArray = normalizePathToArray(parsed.path);
    const [qualifiedTable, tableError] = await resolveJsonbTable(
      adapter,
      table,
      parsed.schema,
    );
    if (tableError) throw new ValidationError(tableError.error);

    let selectExpr = `${sanitizeIdentifier(column)} #> $1 as extracted_value`;
    const hasSelect = parsed.select !== undefined && parsed.select.length > 0;
    if (hasSelect && parsed.select) {
      const additionalCols = parsed.select
        .map((c) => {
          const { expr, alias } = parseSelectAlias(c);
          const exprStr = sanitizeJsonbSelectExpr(expr);
          const sanitizedExpr = expr
            .replace(/[^\w]/g, "_")
            .replace(/_+/g, "_")
            .replace(/^_|_$/g, "");
          return alias !== expr && alias !== sanitizedExpr
            ? `${exprStr} AS ${sanitizeIdentifier(alias)}`
            : exprStr;
        })
        .join(", ");
      selectExpr = `${additionalCols}, ${selectExpr}`;
    }

    const sql = `SELECT ${selectExpr} FROM ${qualifiedTable}${whereClause}${limitClause}`;
    const result = await executeReadOnlyQuery(adapter, sql, [pathArray]);
    return buildExtractResponse(result.rows ?? [], hasSelect);
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_jsonb_extract" });
  }
}

export function createJsonbExtractTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_jsonb_extract",
    description:
      "Extract value from JSONB at specified path. Returns null if path does not exist in data structure. Use select param to include identifying columns.",
    group: "jsonb",
    inputSchema: JsonbExtractSchemaBase,
    outputSchema: JsonbExtractOutputSchema,
    annotations: readOnly("JSONB Extract"),
    icons: getToolIcons("jsonb", readOnly("JSONB Extract")),
    handler: (params: unknown, _context: RequestContext) =>
      handleJsonbExtract(adapter, params),
  };
}

function buildContainsSelectCols(select: string[] | undefined): string {
  if (select === undefined || select.length === 0) return "*";
  return select
    .map((item) => {
      const { expr, alias } = parseSelectAlias(item);
      const exprStr = sanitizeJsonbSelectExpr(expr);
      const sanitizedExpr = expr
        .replace(/[^\w]/g, "_")
        .replace(/_+/g, "_")
        .replace(/^_|_$/g, "");
      return alias !== expr && alias !== sanitizedExpr
        ? `${exprStr} AS ${sanitizeIdentifier(alias)}`
        : exprStr;
    })
    .join(", ");
}

async function handleJsonbContains(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = JsonbContainsSchema.parse(params);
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

    const value = parseJsonbValue(parsed.value);
    const effectiveLimit = coerceLimit(parsed.limit, DEFAULT_QUERY_LIMIT) ?? 0;
    const selectCols = buildContainsSelectCols(parsed.select);
    const containsClause = `${sanitizeIdentifier(column)} @> $1::jsonb`;
    const whereClause = parsed.where
      ? ` AND (${sanitizeWhereClause(parsed.where)})`
      : "";
    const baseSql = `SELECT ${selectCols} FROM ${qualifiedTable} WHERE ${containsClause}${whereClause}`;
    const fetchLimit = effectiveLimit > 0 ? effectiveLimit + 1 : 0;
    const sql =
      fetchLimit > 0 ? `${baseSql} LIMIT ${String(fetchLimit)}` : baseSql;
    const serialized = toJsonString(value);
    const result = await executeReadOnlyQuery(adapter, sql, [serialized]);
    const allRows = result.rows ?? [];
    const isTruncated = effectiveLimit > 0 && allRows.length > effectiveLimit;
    const rows = isTruncated ? allRows.slice(0, effectiveLimit) : allRows;

    const isEmptyObject =
      typeof value === "object" &&
      value !== null &&
      !Array.isArray(value) &&
      Object.keys(value).length === 0;
    const response: Record<string, unknown> = {
      success: true,
      count: rows.length,
      rows,
    };
    if (isTruncated) {
      response["truncated"] = true;
      const countSql = `SELECT COUNT(*) as total FROM ${qualifiedTable} WHERE ${containsClause}${whereClause}`;
      const countResult = await executeReadOnlyQuery(adapter, countSql, [
        serialized,
      ]);
      response["totalCount"] = Number(
        countResult.rows?.[0]?.["total"] ?? rows.length,
      );
    }
    if (isEmptyObject) {
      response["warning"] =
        "Empty {} matches ALL rows - this is PostgreSQL containment semantics";
    }
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_jsonb_contains" });
  }
}

export function createJsonbContainsTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_jsonb_contains",
    description:
      "Find rows where JSONB column contains the specified value. Note: Empty object {} matches all rows.",
    group: "jsonb",
    inputSchema: JsonbContainsSchemaBase,
    outputSchema: JsonbContainsOutputSchema,
    annotations: readOnly("JSONB Contains"),
    icons: getToolIcons("jsonb", readOnly("JSONB Contains")),
    handler: (params: unknown, _context: RequestContext) =>
      handleJsonbContains(adapter, params),
  };
}

async function runPathQueryWithCount(
  adapter: PostgresAdapter,
  baseSql: string,
  countSubSql: string,
  queryParams: unknown[],
  effectiveLimit: number,
): Promise<{
  results: unknown[];
  isTruncated: boolean;
  exactTotalCount: number | undefined;
}> {
  const fetchLimit = effectiveLimit > 0 ? effectiveLimit + 1 : 0;
  const sql =
    fetchLimit > 0 ? `${baseSql} LIMIT ${String(fetchLimit)}` : baseSql;
  const result = await executeReadOnlyQuery(adapter, sql, queryParams);
  const allResults = result.rows?.map((r) => r["result"]) ?? [];
  const isTruncated = effectiveLimit > 0 && allResults.length > effectiveLimit;

  let exactTotalCount: number | undefined;
  if (isTruncated) {
    const countResult = await executeReadOnlyQuery(
      adapter,
      `SELECT COUNT(*) as total FROM (${countSubSql}) sub`,
      queryParams,
    );
    exactTotalCount = Number(
      countResult.rows?.[0]?.["total"] ?? allResults.length,
    );
  }
  return {
    results: isTruncated ? allResults.slice(0, effectiveLimit) : allResults,
    isTruncated,
    exactTotalCount,
  };
}

async function handleJsonbPathQuery(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = JsonbPathQuerySchema.parse(params);
    const table = parsed.table ?? parsed.tableName;
    const column = parsed.column ?? parsed.col;
    const varsJson = parsed.vars ? JSON.stringify(parsed.vars) : "{}";
    const effectiveLimit = coerceLimit(parsed.limit, DEFAULT_QUERY_LIMIT) ?? 0;

    let queryOutcome: {
      results: unknown[];
      isTruncated: boolean;
      exactTotalCount: number | undefined;
    };

    if (parsed.json !== undefined) {
      if (typeof parsed.json === "string") assertBoundedRawJson(parsed.json);
      const subSql = `SELECT jsonb_path_query($1::jsonb, $2::jsonpath, $3::jsonb) as result`;
      queryOutcome = await runPathQueryWithCount(
        adapter,
        subSql,
        subSql,
        [parsed.json, parsed.path, varsJson],
        effectiveLimit,
      );
    } else {
      if (!table || !column) {
        throw new ValidationError("table and column are required");
      }
      const [qualifiedTable, tableError] = await resolveJsonbTable(
        adapter,
        table,
        parsed.schema,
      );
      if (tableError) throw new ValidationError(tableError.error);

      const whereClause = parsed.where
        ? ` WHERE ${sanitizeWhereClause(parsed.where)}`
        : "";
      const baseSql = `SELECT jsonb_path_query(${sanitizeIdentifier(column)}, $1::jsonpath, $2::jsonb) as result FROM ${qualifiedTable}${whereClause}`;
      queryOutcome = await runPathQueryWithCount(
        adapter,
        baseSql,
        baseSql,
        [parsed.path, varsJson],
        effectiveLimit,
      );
    }

    const response: Record<string, unknown> = {
      success: true,
      count: queryOutcome.results.length,
      results: queryOutcome.results,
    };
    if (queryOutcome.isTruncated) {
      response["truncated"] = true;
      if (queryOutcome.exactTotalCount !== undefined) {
        response["totalCount"] = queryOutcome.exactTotalCount;
      }
    }
    return response;
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      /syntax error/i.test(error.message) &&
      /jsonpath/i.test(error.message)
    ) {
      return formatHandlerErrorResponse(
        new ValidationError(
          "Invalid JSONPath syntax. Use $.key, $.array[*], or $.* ? (@.field > 10) syntax.",
        ),
        { tool: "pg_jsonb_path_query" },
      );
    }
    return formatHandlerErrorResponse(error, { tool: "pg_jsonb_path_query" });
  }
}

export function createJsonbPathQueryTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_jsonb_path_query",
    description:
      "Query JSONB using SQL/JSON path expressions (PostgreSQL 12+). Note: Recursive descent (..) syntax is not supported by PostgreSQL.",
    group: "jsonb",
    inputSchema: JsonbPathQuerySchemaBase,
    outputSchema: JsonbPathQueryOutputSchema,
    annotations: readOnly("JSONB Path Query"),
    icons: getToolIcons("jsonb", readOnly("JSONB Path Query")),
    handler: (params: unknown, _context: RequestContext) =>
      handleJsonbPathQuery(adapter, params),
  };
}

/**
 * Parse a select expression and extract the alias if present.
 * Handles: "column", "expression AS alias", "expression as alias"
 * Returns: { expr: string, alias: string }
 */
export function parseSelectAlias(selectItem: string): {
  expr: string;
  alias: string;
} {
  // Linear O(N) right-to-left scan for trailing "<ws>AS<ws><identifier>"
  const trimmed = selectItem.trimEnd();
  let aliasStart = trimmed.length;
  while (aliasStart > 0 && /\w/.test(trimmed[aliasStart - 1] ?? "")) {
    aliasStart--;
  }
  if (aliasStart > 0 && aliasStart < trimmed.length) {
    let ws2End = aliasStart;
    while (ws2End > 0 && /\s/.test(trimmed[ws2End - 1] ?? "")) ws2End--;
    if (
      ws2End < aliasStart &&
      ws2End >= 3 &&
      trimmed.slice(ws2End - 2, ws2End).toUpperCase() === "AS" &&
      /\s/.test(trimmed[ws2End - 3] ?? "")
    ) {
      const expr = trimmed.slice(0, ws2End - 2).trim();
      if (expr.length > 0) {
        return { expr, alias: trimmed.slice(aliasStart) };
      }
    }
  }
  // For simple column names, use them directly; for expressions, use a sanitized key
  const cleanKey =
    selectItem.includes("->") || selectItem.includes("(")
      ? selectItem
          .replace(/[^\w]/g, "_")
          .replace(/_+/g, "_")
          .replace(/^_|_$/g, "")
      : selectItem;
  return { expr: selectItem, alias: cleanKey };
}
