/**
 * PostgreSQL JSONB Tools - Normalize Operations
 *
 * Normalize JSONB objects/arrays to relational key-value or flattened rows.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { logger } from "../../../../utils/logger.js";
import {
  isRecord,
  asOptionalString,
} from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { executeReadOnlyQuery } from "../core/read-only-query.js";
import { ValidationError } from "../../../../types/errors.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import {
  coerceLimit,
  DEFAULT_QUERY_LIMIT,
} from "../../../../utils/query-helpers.js";
import {
  JsonbNormalizeOutputSchema,
  JsonbNormalizeSchemaBase,
  JsonbNormalizeSchema,
} from "../../schemas/index.js";
import { exceedsJsonBracketDepth } from "../../schemas/jsonb/utils.js";

const VALID_NORMALIZE_MODES = ["keys", "array", "pairs", "flatten"];
const MAX_JSONB_NORMALIZE_BYTES = 2 * 1024 * 1024;
const MAX_JSONB_NORMALIZE_DEPTH = 64;
const MAX_NORMALIZE_LIMIT = 1_000;

interface NormalizeSqlParts {
  baseSql: string;
  orderByClause?: string;
}

function buildRawNormalizeSql(mode: string): NormalizeSqlParts {
  if (mode === "array") {
    return {
      baseSql: `SELECT 'raw_json' as source_id, jsonb_array_elements($1::jsonb) as element`,
    };
  }
  if (mode === "flatten") {
    return {
      baseSql: `
      WITH RECURSIVE
      source_rows AS (SELECT 'raw_json' as source_id, $1::jsonb as doc),
      flattened AS (
        SELECT sr.source_id, kv.key as path, kv.value, jsonb_typeof(kv.value) as value_type, 1 as depth
        FROM source_rows sr, jsonb_each(sr.doc) kv
        UNION ALL
        SELECT f.source_id, f.path || '.' || kv.key, kv.value, jsonb_typeof(kv.value), f.depth + 1
        FROM flattened f, jsonb_each(f.value) kv
        WHERE f.value_type = 'object' AND f.depth < ${String(MAX_JSONB_NORMALIZE_DEPTH)}
      )
      SELECT source_id, path as key, value, value_type FROM flattened
      WHERE value_type != 'object' OR value = '{}'::jsonb`,
      orderByClause: "ORDER BY source_id, path",
    };
  }
  if (mode === "pairs") {
    return {
      baseSql: `SELECT 'raw_json' as source_id, key, value FROM jsonb_each($1::jsonb)`,
    };
  }
  return {
    baseSql: `SELECT 'raw_json' as source_id, key, value FROM jsonb_each_text($1::jsonb)`,
  };
}

function buildTableNormalizeSql(
  mode: string,
  rowIdExpr: string,
  rowIdAlias: string,
  columnName: string,
  tableName: string,
  whereClause: string,
): NormalizeSqlParts {
  if (mode === "array") {
    return {
      baseSql: `SELECT ${rowIdExpr} as ${rowIdAlias}, jsonb_array_elements(${columnName}) as element FROM ${tableName}${whereClause}`,
    };
  }
  if (mode === "flatten") {
    return {
      baseSql: `
      WITH RECURSIVE
      source_rows AS (
        SELECT ${rowIdExpr} as ${rowIdAlias}, ${columnName} as doc
        FROM ${tableName}${whereClause}
      ),
      flattened AS (
        SELECT sr.${rowIdAlias}, kv.key as path, kv.value, jsonb_typeof(kv.value) as value_type, 1 as depth
        FROM source_rows sr, jsonb_each(sr.doc) kv
        UNION ALL
        SELECT f.${rowIdAlias}, f.path || '.' || kv.key, kv.value, jsonb_typeof(kv.value), f.depth + 1
        FROM flattened f, jsonb_each(f.value) kv
        WHERE f.value_type = 'object' AND f.depth < ${String(MAX_JSONB_NORMALIZE_DEPTH)}
      )
      SELECT ${rowIdAlias}, path as key, value, value_type FROM flattened
      WHERE value_type != 'object' OR value = '{}'::jsonb`,
      orderByClause: `ORDER BY ${rowIdAlias}, path`,
    };
  }
  if (mode === "pairs") {
    return {
      baseSql: `SELECT ${rowIdExpr} as ${rowIdAlias}, key, value FROM ${tableName}, jsonb_each(${columnName}) ${whereClause}`,
    };
  }
  return {
    baseSql: `SELECT ${rowIdExpr} as ${rowIdAlias}, key, value FROM ${tableName}, jsonb_each_text(${columnName}) ${whereClause}`,
  };
}

async function resolveRowIdExpr(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
  idColumn: string | undefined,
): Promise<{ rowIdExpr: string; rowIdAlias: string }> {
  if (idColumn) {
    return {
      rowIdExpr: sanitizeIdentifier(idColumn),
      rowIdAlias: "source_id",
    };
  }
  try {
    const checkResult = await adapter.executeQuery(
      `SELECT column_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = 'id' LIMIT 1`,
      [schemaName, table],
    );
    if (checkResult.rows && checkResult.rows.length > 0) {
      return { rowIdExpr: '"id"', rowIdAlias: "source_id" };
    }
  } catch (err: unknown) {
    logger.debug(
      "Falling back to ctid for JSONB normalization after information_schema lookup failed",
      {
        schema: schemaName,
        table,
        error: err instanceof Error ? err.message : String(err),
      },
    );
  }
  return { rowIdExpr: "ctid::text", rowIdAlias: "source_ctid" };
}

function buildNormalizeResponse(
  mode: string,
  rows: Record<string, unknown>[],
  isTruncated: boolean,
  exactTotalCount: number | undefined,
): Record<string, unknown> {
  const response: Record<string, unknown> = {
    success: true,
    count: rows.length,
    mode,
  };
  if (rows.length > 0) response["rows"] = rows;
  if (isTruncated) {
    response["truncated"] = true;
    if (exactTotalCount !== undefined) {
      response["totalCount"] = exactTotalCount;
    }
  }
  return response;
}

async function runNormalizeQuery(
  adapter: PostgresAdapter,
  sqlParts: NormalizeSqlParts,
  queryParams: unknown[] | undefined,
  effectiveLimit: number,
  mode: string,
  checkArraySql: string,
  checkArrayParams: unknown[] | undefined,
): Promise<Record<string, unknown>> {
  const fetchLimit = effectiveLimit > 0 ? effectiveLimit + 1 : 0;
  const orderedSql = sqlParts.orderByClause
    ? `${sqlParts.baseSql} ${sqlParts.orderByClause}`
    : sqlParts.baseSql;
  const finalSql =
    fetchLimit > 0 ? `${orderedSql} LIMIT ${String(fetchLimit)}` : orderedSql;
  const result =
    queryParams !== undefined
      ? await executeReadOnlyQuery(adapter, finalSql, queryParams)
      : await executeReadOnlyQuery(adapter, finalSql);

  let rows = result.rows ?? [];
  let isTruncated = false;
  let exactTotalCount: number | undefined;

  if (effectiveLimit > 0 && rows.length > effectiveLimit) {
    isTruncated = true;
    rows = rows.slice(0, effectiveLimit);
    const countResult =
      queryParams !== undefined
        ? await executeReadOnlyQuery(
            adapter,
            `SELECT COUNT(*) as total FROM (${sqlParts.baseSql}) sub`,
            queryParams,
          )
        : await executeReadOnlyQuery(
            adapter,
            `SELECT COUNT(*) as total FROM (${sqlParts.baseSql}) sub`,
          );
    exactTotalCount = Number(countResult.rows?.[0]?.["total"] ?? rows.length);
  }

  if (mode === "flatten" && rows.length === 0) {
    const typeResult = await executeReadOnlyQuery(
      adapter,
      checkArraySql,
      checkArrayParams,
    );
    if (typeResult.rows?.[0]?.["type"] === "array") {
      throw new ValidationError(
        "pg_jsonb_normalize flatten mode requires object columns. Column appears to contain arrays - use 'array' mode instead.",
      );
    }
  }

  return buildNormalizeResponse(mode, rows, isTruncated, exactTotalCount);
}

async function handleTableNormalize(
  adapter: PostgresAdapter,
  parsed: Record<string, unknown>,
  mode: string,
  effectiveLimit: number,
): Promise<Record<string, unknown>> {
  const table = asOptionalString(parsed["table"]);
  const column = asOptionalString(parsed["column"]);
  if (!table || !column) {
    throw new ValidationError(
      "Either 'json' (raw string) or 'table' + 'column' (table mode) is required",
    );
  }
  const where = asOptionalString(parsed["where"]);
  const whereClause = where ? ` WHERE ${sanitizeWhereClause(where)}` : "";
  const rawSchema = asOptionalString(parsed["schema"])?.trim();
  const schemaName = rawSchema && rawSchema.length > 0 ? rawSchema : "public";
  const tableName = sanitizeTableName(table, schemaName);
  const columnName = sanitizeIdentifier(column);
  const [schemaResult, rowIdInfo] = await Promise.all([
    schemaName !== "public"
      ? adapter.executeQuery(
          `SELECT 1 FROM information_schema.schemata WHERE schema_name = $1`,
          [schemaName],
        )
      : Promise.resolve(null),
    resolveRowIdExpr(
      adapter,
      schemaName,
      table,
      asOptionalString(parsed["idColumn"]),
    ),
  ]);
  if (schemaResult !== null && (!schemaResult.rows || schemaResult.rows.length === 0)) {
    throw new ValidationError(
      `Schema '${schemaName}' does not exist. Use pg_list_objects with type 'table' to see available schemas.`,
    );
  }
  const { rowIdExpr, rowIdAlias } = rowIdInfo;
  const sql = buildTableNormalizeSql(
    mode,
    rowIdExpr,
    rowIdAlias,
    columnName,
    tableName,
    whereClause,
  );
  return runNormalizeQuery(
    adapter,
    sql,
    undefined,
    effectiveLimit,
    mode,
    `SELECT jsonb_typeof(${columnName}) as type FROM ${tableName}${whereClause} LIMIT 1`,
    undefined,
  );
}

async function handleJsonbNormalize(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const raw: unknown = JsonbNormalizeSchema.parse(params);
    const parsed = isRecord(raw) ? raw : {};
    const mode = asOptionalString(parsed["mode"]) ?? "keys";
    if (!VALID_NORMALIZE_MODES.includes(mode)) {
      throw new ValidationError(
        `pg_jsonb_normalize: Invalid mode '${mode}'. Valid modes: ${VALID_NORMALIZE_MODES.join(", ")}`,
      );
    }
    const rawLimit = parsed["limit"];
    const limitInput =
      typeof rawLimit === "number" || typeof rawLimit === "string"
        ? rawLimit
        : undefined;
    const coercedLimit = coerceLimit(limitInput, DEFAULT_QUERY_LIMIT);
    const effectiveLimit =
      coercedLimit === null || coercedLimit === 0
        ? MAX_NORMALIZE_LIMIT
        : Math.min(coercedLimit, MAX_NORMALIZE_LIMIT);

    const json = asOptionalString(parsed["json"]);
    if (json) {
      if (Buffer.byteLength(json, "utf8") > MAX_JSONB_NORMALIZE_BYTES) {
        throw new ValidationError(
          `pg_jsonb_normalize: JSON payload exceeds maximum size of ${String(MAX_JSONB_NORMALIZE_BYTES)} bytes`,
        );
      }
      if (exceedsJsonBracketDepth(json, MAX_JSONB_NORMALIZE_DEPTH)) {
        throw new ValidationError(
          `pg_jsonb_normalize: JSON nesting depth exceeds maximum of ${String(MAX_JSONB_NORMALIZE_DEPTH)}`,
        );
      }
      return await runNormalizeQuery(
        adapter,
        buildRawNormalizeSql(mode),
        [json],
        effectiveLimit,
        mode,
        `SELECT jsonb_typeof($1::jsonb) as type`,
        [json],
      );
    }
    return await handleTableNormalize(adapter, parsed, mode, effectiveLimit);
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.message.includes("cannot call jsonb_each")
    ) {
      return formatHandlerErrorResponse(
        new ValidationError(
          `pg_jsonb_normalize requires object columns for this mode. For array columns, use mode: 'array'.`,
        ),
        { tool: "pg_jsonb_normalize" },
      );
    }
    if (
      error instanceof Error &&
      error.message.includes("cannot extract elements from an object")
    ) {
      return formatHandlerErrorResponse(
        new ValidationError(
          `pg_jsonb_normalize 'array' mode requires array columns. For object columns, use mode: 'keys' or 'pairs'.`,
        ),
        { tool: "pg_jsonb_normalize" },
      );
    }
    return formatHandlerErrorResponse(error, { tool: "pg_jsonb_normalize" });
  }
}

/**
 * Normalize JSONB to relational form (key-value pairs)
 */
export function createJsonbNormalizeTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_jsonb_normalize",
    description:
      'Normalize JSONB to key-value pairs. Use idColumn to specify row identifier (default: "id" if exists, else ctid).',
    group: "jsonb",
    inputSchema: JsonbNormalizeSchemaBase,
    outputSchema: JsonbNormalizeOutputSchema,
    annotations: readOnly("JSONB Normalize"),
    icons: getToolIcons("jsonb", readOnly("JSONB Normalize")),
    handler: (params: unknown, _context: RequestContext) =>
      handleJsonbNormalize(adapter, params),
  };
}
