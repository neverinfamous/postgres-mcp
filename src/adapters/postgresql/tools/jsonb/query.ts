/**
 * PostgreSQL JSONB Tools — Query Operations
 *
 * Read-only JSONB tools for aggregation, key listing, and type inspection.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { asString, asNullableString } from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { executeReadOnlyQuery } from "../core/read-only-query.js";
import { ValidationError } from "../../../../types/errors.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import { sanitizeIdentifier } from "../../../../utils/identifiers.js";
import {
  DEFAULT_QUERY_LIMIT,
  coerceLimit,
} from "../../../../utils/query-helpers.js";
import { assertBoundedRawJson } from "../../schemas/jsonb/utils.js";
import { assertSafeSqlFragment } from "../../../../utils/pg-sql-fragments.js";
import {
  JsonbAggSchemaBase,
  JsonbKeysSchemaBase,
  JsonbTypeofSchemaBase,
  JsonbAggSchema,
  JsonbKeysSchema,
  JsonbTypeofSchema,
  normalizePathToArray,
  JsonbAggOutputSchema,
  JsonbKeysOutputSchema,
  JsonbTypeofOutputSchema,
} from "../../schemas/index.js";
import {
  resolveJsonbTable,
  parseSelectAlias,
  sanitizeJsonbSelectExpr,
} from "./read.js";

function hasAsciiControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const c = value.charCodeAt(i);
    if (c <= 0x1f || c === 0x7f) return true;
  }
  return false;
}

function sanitizeJsonbAliasKey(alias: string): string {
  if (!alias || hasAsciiControlChar(alias) || alias.length > 128) {
    throw new ValidationError("Invalid select alias in pg_jsonb_agg");
  }
  return `'${alias.replace(/'/g, "''")}'`;
}

function buildAggSelectExpr(select: string[] | undefined): string {
  if (select === undefined || select.length === 0) return "to_jsonb(t.*)";
  const selectParts = select.map((item) => {
    const { expr, alias } = parseSelectAlias(item);
    return `${sanitizeJsonbAliasKey(alias)}, ${sanitizeJsonbSelectExpr(expr)}`;
  });
  return `jsonb_build_object(${selectParts.join(", ")})`;
}

function rewriteTableAliasToSub(selectExpr: string): string {
  const chunks: string[] = [];
  let segStart = 0;
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < selectExpr.length; i++) {
    const ch = selectExpr[i];
    if (quote !== null) {
      if (ch === quote) {
        if (selectExpr[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (
      (ch === "t" || ch === "T") &&
      selectExpr[i + 1] === "." &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(selectExpr[i - 1] ?? ""))
    ) {
      chunks.push(selectExpr.slice(segStart, i), "sub");
      segStart = i + 1;
    }
  }
  if (segStart === 0) return selectExpr;
  chunks.push(selectExpr.slice(segStart));
  return chunks.join("");
}

async function handleJsonbAgg(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = JsonbAggSchema.parse(params);
    if (!parsed.table) throw new ValidationError("table is required");

    const [qualifiedTable, tableError] = await resolveJsonbTable(
      adapter,
      parsed.table,
      parsed.schema,
    );
    if (tableError) throw new ValidationError(tableError.error);

    const selectExpr = buildAggSelectExpr(parsed.select);
    const whereClause = parsed.where
      ? ` WHERE ${sanitizeWhereClause(parsed.where)}`
      : "";
    const orderByClause = parsed.orderBy
      ? ` ORDER BY ${assertSafeSqlFragment(parsed.orderBy, "orderBy")}`
      : "";
    const rawLimit = coerceLimit(parsed.limit, DEFAULT_QUERY_LIMIT);
    const limit =
      rawLimit === null ? 1000 : Math.min(rawLimit, 1000);
    const limitClause = ` LIMIT ${String(limit)}`;

    if (parsed.groupBy) {
      const trimmedGroup = parsed.groupBy.trim();
      const groupExpr = /^[a-zA-Z_][a-zA-Z0-9_$]*$/.test(trimmedGroup)
        ? sanitizeIdentifier(trimmedGroup)
        : assertSafeSqlFragment(trimmedGroup, "groupBy");
      const sql = `SELECT ${groupExpr} as group_key, jsonb_agg(${selectExpr}${orderByClause}) as items FROM ${qualifiedTable} t${whereClause} GROUP BY ${groupExpr}${limitClause}`;
      const result = await executeReadOnlyQuery(adapter, sql);
      const rows = result.rows ?? [];
      return { success: true, count: rows.length, grouped: true, result: rows };
    }

    const innerSelect =
      parsed.select !== undefined &&
      parsed.select.length > 0 &&
      !parsed.orderBy
        ? parsed.select
            .map((c) =>
              /^[a-zA-Z_][a-zA-Z0-9_$]*$/.test(c.trim())
                ? `t.${sanitizeIdentifier(c.trim())}`
                : "*",
            )
            .includes("*")
          ? "*"
          : parsed.select
              .map((c) => `t.${sanitizeIdentifier(c.trim())}`)
              .join(", ")
        : "*";
    const innerSql = `SELECT ${innerSelect} FROM ${qualifiedTable} t${whereClause}${orderByClause}${limitClause}`;
    const sql = `SELECT jsonb_agg(${rewriteTableAliasToSub(selectExpr)}) as result FROM (${innerSql}) sub`;
    const result = await executeReadOnlyQuery(adapter, sql);
    const arr = result.rows?.[0]?.["result"] ?? [];
    const count = Array.isArray(arr) ? arr.length : 0;
    const response: Record<string, unknown> = {
      success: true,
      count,
      grouped: false,
      result: arr,
    };
    if (count === 0) {
      response["hint"] = "No rows matched - returns empty array []";
    }
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_jsonb_agg" });
  }
}

export function createJsonbAggTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_jsonb_agg",
    description:
      "Aggregate rows into a JSONB array. Results and groupBy groups are bounded by limit (default: 100, max: 1000).",
    group: "jsonb",
    inputSchema: JsonbAggSchemaBase,
    outputSchema: JsonbAggOutputSchema,
    annotations: readOnly("JSONB Aggregate"),
    icons: getToolIcons("jsonb", readOnly("JSONB Aggregate")),
    handler: (params: unknown, _context: RequestContext) =>
      handleJsonbAgg(adapter, params),
  };
}

export function createJsonbKeysTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_jsonb_keys",
    description:
      "Get all unique keys from a JSONB object column (deduplicated across rows).",
    group: "jsonb",
    inputSchema: JsonbKeysSchemaBase,
    outputSchema: JsonbKeysOutputSchema,
    annotations: readOnly("JSONB Keys"),
    icons: getToolIcons("jsonb", readOnly("JSONB Keys")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        // Parse with preprocess schema to resolve aliases (tableName→table, col→column, filter→where)
        const parsed = JsonbKeysSchema.parse(params);
        const table = parsed.table;
        const column = parsed.column;
        let keys: string[] = [];

        if (parsed.json !== undefined) {
          if (typeof parsed.json === "string") assertBoundedRawJson(parsed.json);
          const sql = `SELECT DISTINCT jsonb_object_keys($1::jsonb) as key`;
          const result = await adapter.executeQuery(sql, [parsed.json]);
          keys = (result.rows ?? []).map((r) => asString(r["key"]));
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
          const sql = `SELECT DISTINCT jsonb_object_keys(${sanitizeIdentifier(column)}) as key FROM ${qualifiedTable}${whereClause} LIMIT 1000`;
          const result = await executeReadOnlyQuery(adapter, sql);
          keys = (result.rows ?? []).map((r) => asString(r["key"]));
        }

        const response: {
          success: boolean;
          keys: string[];
          count: number;
          hint: string;
        } = {
          success: true,
          count: keys.length,
          keys,
          hint: "Returns unique keys deduplicated across all matching rows",
        };
        return response;
      } catch (error: unknown) {
        // Improve error for array columns
        if (
          error instanceof Error &&
          error.message.includes("cannot call jsonb_object_keys")
        ) {
          return formatHandlerErrorResponse(
            new ValidationError(
              `pg_jsonb_keys requires object columns. For array columns, use pg_jsonb_normalize with mode: 'array'.`,
            ),
            { tool: "pg_jsonb_keys" },
          );
        }
        return formatHandlerErrorResponse(error, {
          tool: "pg_jsonb_keys",
        });
      }
    },
  };
}

export function createJsonbTypeofTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_jsonb_typeof",
    description:
      "Get JSONB type at path. Uses dot-notation (a.b.c), not JSONPath ($). Response includes columnNull to distinguish NULL columns.",
    group: "jsonb",
    inputSchema: JsonbTypeofSchemaBase,
    outputSchema: JsonbTypeofOutputSchema,
    annotations: readOnly("JSONB Typeof"),
    icons: getToolIcons("jsonb", readOnly("JSONB Typeof")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        // Parse with preprocess schema to resolve aliases (tableName→table, col→column, filter→where)
        const parsed = JsonbTypeofSchema.parse(params);
        const table = parsed.table;
        const column = parsed.column;
        let types: (string | null)[] = [];
        let columnNull = false;

        const pathArray =
          parsed.path !== undefined
            ? normalizePathToArray(parsed.path)
            : undefined;

        if (parsed.json !== undefined) {
          if (typeof parsed.json === "string") assertBoundedRawJson(parsed.json);
          const pathExpr = pathArray !== undefined ? ` #> $2` : "";
          const sql = `SELECT jsonb_typeof($1::jsonb${pathExpr}) as type, false as column_null`;
          const queryParams = pathArray
            ? [parsed.json, pathArray]
            : [parsed.json];
          const result = await executeReadOnlyQuery(adapter, sql, queryParams);
          types = (result.rows ?? []).map((r) => asNullableString(r["type"]));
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
          const pathExpr = pathArray !== undefined ? ` #> $1` : "";
          const quotedCol = sanitizeIdentifier(column);
          // Include column IS NULL check to disambiguate NULL column vs null path result
          const sql = `SELECT jsonb_typeof(${quotedCol}${pathExpr}) as type, (${quotedCol} IS NULL) as column_null FROM ${qualifiedTable}${whereClause} LIMIT 1000`;
          const queryParams = pathArray ? [pathArray] : [];
          const result = await executeReadOnlyQuery(adapter, sql, queryParams);
          types = (result.rows ?? []).map((r) => asNullableString(r["type"]));
          columnNull =
            result.rows?.some((r) => r["column_null"] === true) ?? false;
        }

        const response: {
          success: boolean;
          types?: (string | null)[];
          count: number;
          columnNull: boolean;
        } = {
          success: true,
          count: types?.length ?? 0,
          columnNull,
        };
        if (types.length > 0) response.types = types;
        return response;
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_jsonb_typeof",
        });
      }
    },
  };
}
