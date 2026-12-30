/**
 * PostgreSQL JSONB Tools - Analytics Operations
 *
 * JSONB analytics tools: index suggestions, security scanning, and statistics.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  asString,
  asNullableString,
  asNumber,
} from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { executeReadOnlyQuery } from "../core/read-only-query.js";
import { ValidationError } from "../../../../types/errors.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import {
  createResponseFenceNonce,
  sanitizeLogText,
} from "../../../../utils/log-sanitizer.js";
import { logger } from "../../../../utils/logger.js";
import { tokenizePgSql } from "../../../../utils/pg-sql-lexer.js";
import {
  fenceMetadataComment,
  fenceMetadataIdentifier,
  fenceMetadataSqlExpr,
} from "../../metadata-fencing.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import {
  JsonbIndexSuggestOutputSchema,
  JsonbSecurityScanOutputSchema,
  JsonbStatsOutputSchema,
  JsonbStatsSchemaBase,
  JsonbIndexSuggestSchemaBase,
  JsonbSecurityScanSchemaBase,
  JsonbStatsSchema,
  JsonbIndexSuggestSchema,
  JsonbSecurityScanSchema,
} from "../../schemas/index.js";

async function prepareJsonbAnalyticsTarget(
  adapter: PostgresAdapter,
  parsed: {
    table?: string | undefined;
    column?: string | undefined;
    sampleSize?: unknown;
    where?: string | undefined;
    schema?: string | undefined;
  },
  defaultSample: number,
): Promise<{
  tableName: string;
  columnName: string;
  schemaName: string;
  sample: number;
  whereClause: string;
}> {
  if (!parsed.table || !parsed.column) {
    throw new ValidationError("table and column are required");
  }
  const rawSample =
    parsed.sampleSize === undefined ? defaultSample : Number(parsed.sampleSize);
  if (!Number.isSafeInteger(rawSample) || rawSample < 1 || rawSample > 10_000) {
    throw new ValidationError("sampleSize must be an integer between 1 and 10000");
  }
  const sample = rawSample;
  const whereClause = parsed.where
    ? ` WHERE ${sanitizeWhereClause(parsed.where)}`
    : "";
  const schemaName = parsed.schema !== undefined && parsed.schema.trim() !== "" ? parsed.schema.trim() : "public";
  if (schemaName !== "public") {
    const schemaResult = await adapter.executeQuery(
      `SELECT 1 FROM information_schema.schemata WHERE schema_name = $1`,
      [schemaName],
    );
    if (!schemaResult.rows || schemaResult.rows.length === 0) {
      throw new ValidationError(
        `Schema '${schemaName}' does not exist. Use pg_list_objects with type 'table' to see available schemas.`,
      );
    }
  }
  return {
    tableName: sanitizeTableName(parsed.table, schemaName),
    columnName: sanitizeIdentifier(parsed.column),
    schemaName,
    sample,
    whereClause,
  };
}

function fenceExistingIndexes(
  rows: readonly Record<string, unknown>[],
  nonce: string,
): Record<string, unknown>[] {
  return rows.map((row) => ({
    ...row,
    ...(typeof row["indexname"] === "string"
      ? { indexname: fenceMetadataIdentifier(row["indexname"], nonce) }
      : {}),
    ...(typeof row["indexdef"] === "string"
      ? { indexdef: fenceMetadataSqlExpr(row["indexdef"], nonce) }
      : {}),
  }));
}

// [INVARIANT]: Match the target column lexically inside the index key list (after the first `(`)
// so LIKE wildcards (`_`/`%`) and substring collisions (e.g. `data` vs `metadata`) never suppress recs.
function hasExistingColumnIndex(rows: Record<string, unknown>[], column: string): boolean {
  const colLower = column.toLowerCase();
  const quotedCol = `"${column.replace(/"/g, '""')}"`;
  return rows.some((row) => {
    const def = asString(row["indexdef"]);
    let tokens;
    try {
      tokens = tokenizePgSql(def);
    } catch (err: unknown) {
      logger.debug("Skipping unparseable indexdef in hasExistingColumnIndex", {
        error: sanitizeLogText(err instanceof Error ? err.message : String(err)),
      });
      return false;
    }
    let depth = 0;
    let inKeyList = false;
    for (const tok of tokens) {
      if (tok.kind === "lparen") {
        depth++;
        inKeyList = true;
      } else if (tok.kind === "rparen" && inKeyList) {
        depth--;
        if (depth === 0) break;
      } else if (inKeyList) {
        if (tok.kind === "word" && tok.lower === colLower) return true;
        if (tok.kind === "ident" && (tok.raw === column || tok.raw === quotedCol)) return true;
      }
    }
    return false;
  });
}

async function handleJsonbIndexSuggest(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = JsonbIndexSuggestSchema.parse(params);
    const { tableName, columnName, schemaName, sample, whereClause } =
      await prepareJsonbAnalyticsTarget(adapter, parsed, 1000);

    const [keyResult, indexResult] = await Promise.all([
      executeReadOnlyQuery(
        adapter,
        `WITH sample_rows AS (SELECT ${columnName} AS col_val FROM ${tableName}${whereClause} LIMIT ${String(sample)})
         SELECT key, COUNT(*) as frequency, jsonb_typeof(value) as value_type, (SELECT COUNT(*)::int FROM sample_rows) as _sample_count
         FROM sample_rows, jsonb_each(col_val) GROUP BY key, jsonb_typeof(value) ORDER BY frequency DESC LIMIT 20`,
      ),
      adapter.executeQuery(
        `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $2 AND tablename = $1`,
        [parsed.table, schemaName],
      ),
    ]);
    const actualSample = Math.max(1, asNumber(keyResult.rows?.[0]?.["_sample_count"]) || sample);
    const recommendations: string[] = [];
    const keys = (keyResult.rows ?? []).map((row) => ({
      key: asString(row["key"]),
      frequency: asNumber(row["frequency"]),
      value_type: asString(row["value_type"]),
    }));

    const hasExisting = hasExistingColumnIndex(indexResult.rows ?? [], parsed.column ?? "");
    if (!hasExisting && keys.length > 0) {
      recommendations.push(
        `CREATE INDEX ON ${tableName} USING GIN (${columnName})`,
      );
    }
    const nonce = createResponseFenceNonce();
    for (const keyInfo of keys.slice(0, 5)) {
      if (keyInfo.frequency > actualSample * 0.5) {
        const expr = `CREATE INDEX ON ${tableName} ((${columnName} ->> '${keyInfo.key.replace(/'/g, "''")}'))`;
        // [AGENT-HINT]: Use fenceMetadataComment (not fenceMetadataSqlExpr) so redactPgSqlLiterals preserves the recommended key literal.
        recommendations.push(fenceMetadataComment(expr, nonce));
      }
    }

    const response: Record<string, unknown> = { success: true };
    if (keys.length > 0) {
      response["keyDistribution"] = keys.map((k) => ({
        ...k,
        key: fenceMetadataComment(k.key, nonce),
      }));
    }
    if (hasExisting) response["existingIndexes"] = fenceExistingIndexes(indexResult.rows ?? [], nonce);
    if (recommendations.length > 0) {
      response["recommendations"] = recommendations;
    } else if (hasExisting) {
      response["hint"] =
        "No new recommendations - existing indexes already cover this column";
    } else if (keys.length === 0) {
      response["hint"] =
        "No recommendations - table is empty or column has no keys to analyze";
    } else {
      response["hint"] =
        "No recommendations - no keys appeared in >50% of sampled rows";
    }
    return response;
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      (error.message.includes("function jsonb_each") ||
        error.message.includes("cannot call jsonb_each"))
    ) {
      return formatHandlerErrorResponse(
        new ValidationError(
          `pg_jsonb_index_suggest requires JSONB objects (not arrays). Column may not be JSONB type or contains arrays.`,
        ),
        { tool: "pg_jsonb_index_suggest" },
      );
    }
    return formatHandlerErrorResponse(error, {
      tool: "pg_jsonb_index_suggest",
    });
  }
}

export function createJsonbIndexSuggestTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_jsonb_index_suggest",
    description:
      "Analyze JSONB column and suggest indexes. Only works on object-type JSONB (not arrays).",
    group: "jsonb",
    inputSchema: JsonbIndexSuggestSchemaBase,
    outputSchema: JsonbIndexSuggestOutputSchema,
    annotations: readOnly("JSONB Index Suggest"),
    icons: getToolIcons("jsonb", readOnly("JSONB Index Suggest")),
    handler: (params: unknown, _context: RequestContext) =>
      handleJsonbIndexSuggest(adapter, params),
  };
}

async function handleJsonbSecurityScan(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = JsonbSecurityScanSchema.parse(params);
    const { tableName, columnName, sample, whereClause } =
      await prepareJsonbAnalyticsTarget(adapter, parsed, 100);

    const sampleCte = `WITH sample_rows AS (SELECT ${columnName} FROM ${tableName}${whereClause} LIMIT ${String(sample)}),
      kv AS (SELECT key, value FROM sample_rows, jsonb_each_text(${columnName}))`;
    const combinedSql = `${sampleCte}
      SELECT 'sensitive_key' AS issue_type, key, COUNT(*) AS count FROM kv
      WHERE lower(key) IN ('password', 'secret', 'token', 'api_key', 'apikey', 'auth', 'credential', 'ssn', 'credit_card', 'cvv')
      GROUP BY key
      UNION ALL
      SELECT 'sql_injection_pattern' AS issue_type, key, COUNT(*) AS count FROM kv
      WHERE value ~* '(\\ySELECT\\s+.+\\yFROM\\y|\\yINSERT\\s+INTO\\y|\\yUPDATE\\s+.+\\ySET\\y|\\yDELETE\\s+FROM\\y|\\yDROP\\s+(TABLE|DATABASE|INDEX)\\y|\\yUNION\\s+(ALL\\s+)?SELECT\\y|--\\s*$|;\\s*(SELECT|INSERT|UPDATE|DELETE))'
      GROUP BY key
      UNION ALL
      SELECT 'xss_pattern' AS issue_type, key, COUNT(*) AS count FROM kv
      WHERE value ~* '(<script|javascript:|on(click|load|error|mouseover)\\s*=|<iframe|<object|<embed|<svg[^>]+on|<img[^>]+onerror)'
      GROUP BY key
      UNION ALL
      SELECT 'row_count' AS issue_type, '' AS key, COUNT(*) AS count FROM sample_rows`;

    const nonce = createResponseFenceNonce();
    const secResult = await executeReadOnlyQuery(adapter, combinedSql);
    let actualRowsScanned = 0;
    const issues: { type: string; key: string; count: number; severity: string }[] = [];
    for (const row of secResult.rows ?? []) {
      const issueType = asNullableString(row["issue_type"]) ?? "unknown";
      if (issueType === "row_count") {
        actualRowsScanned = asNumber(row["count"]);
      } else {
        issues.push({
          type: issueType,
          key: fenceMetadataComment(asNullableString(row["key"]) ?? "unknown", nonce),
          count: asNumber(row["count"]),
          severity: "high",
        });
      }
    }

    const response: Record<string, unknown> = {
      success: true,
      scannedRows: actualRowsScanned,
      riskLevel:
        issues.length === 0 ? "low" : issues.length < 3 ? "medium" : "high",
    };
    if (issues.length > 0) response["issues"] = issues;
    return response;
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      (error.message.includes("function jsonb_each") ||
        error.message.includes("cannot call jsonb_each"))
    ) {
      return formatHandlerErrorResponse(
        new ValidationError(
          `pg_jsonb_security_scan requires JSONB objects. Column may contain arrays or non-JSONB data.`,
        ),
        { tool: "pg_jsonb_security_scan" },
      );
    }
    return formatHandlerErrorResponse(error, {
      tool: "pg_jsonb_security_scan",
    });
  }
}

export function createJsonbSecurityScanTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_jsonb_security_scan",
    description:
      "Scan JSONB for security issues. Only works on object-type JSONB (not arrays). Use larger sampleSize for thorough scans.",
    group: "jsonb",
    inputSchema: JsonbSecurityScanSchemaBase,
    outputSchema: JsonbSecurityScanOutputSchema,
    annotations: readOnly("JSONB Security Scan"),
    icons: getToolIcons("jsonb", readOnly("JSONB Security Scan")),
    handler: (params: unknown, _context: RequestContext) =>
      handleJsonbSecurityScan(adapter, params),
  };
}

async function queryTopJsonbKeys(
  adapter: PostgresAdapter,
  tableName: string,
  columnName: string,
  whereClause: string,
  sample: number,
  keyLimit: number,
): Promise<{ key: string; frequency: number }[]> {
  try {
    const keyResult = await executeReadOnlyQuery(
      adapter,
      `SELECT key, COUNT(*) as frequency
       FROM (SELECT ${columnName} FROM ${tableName}${whereClause} LIMIT ${String(sample)}) t,
            jsonb_object_keys(${columnName}) key
       GROUP BY key ORDER BY frequency DESC LIMIT ${String(keyLimit)}`,
    );
    return (keyResult.rows ?? []).map((row) => ({
      key: asString(row["key"]),
      frequency: asNumber(row["frequency"]),
    }));
  } catch (error: unknown) {
    if (
      error instanceof Error &&
      error.message.includes("cannot call jsonb_object_keys")
    ) {
      return [];
    }
    throw error;
  }
}

function fenceTopJsonbKeys(
  topKeys: readonly { key: string; frequency: number }[],
): { key: string; frequency: number }[] {
  const nonce = createResponseFenceNonce();
  return topKeys.map((entry) => ({
    ...entry,
    key: fenceMetadataComment(entry.key, nonce),
  }));
}

async function handleJsonbStats(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = JsonbStatsSchema.parse(params);
    const { tableName, columnName, sample, whereClause } =
      await prepareJsonbAnalyticsTarget(adapter, parsed, 1000);

    const rawKeyLimit =
      typeof parsed.topKeysLimit === "number"
        ? parsed.topKeysLimit
        : parsed.topKeysLimit === undefined
          ? 20
          : Number(parsed.topKeysLimit);
    if (!Number.isSafeInteger(rawKeyLimit) || rawKeyLimit < 1 || rawKeyLimit > 1000) {
      throw new ValidationError("topKeysLimit must be an integer between 1 and 1000");
    }

    const [statsAndTypesResult, topKeys] = await Promise.all([
      executeReadOnlyQuery(
        adapter,
        `WITH sample_data AS (
           SELECT ${columnName} AS col, length(${columnName}::text) AS byte_len
           FROM ${tableName}${whereClause}
           LIMIT ${String(sample)}
         )
         SELECT
           GROUPING(jsonb_typeof(col)) AS is_total,
           jsonb_typeof(col) AS type,
           COUNT(*) AS total_rows,
           COUNT(col) AS non_null_count,
           AVG(byte_len)::int AS avg_size_bytes,
           MAX(byte_len) AS max_size_bytes
         FROM sample_data
         GROUP BY GROUPING SETS ((jsonb_typeof(col)), ())`,
      ),
      queryTopJsonbKeys(
        adapter,
        tableName,
        columnName,
        whereClause,
        sample,
        rawKeyLimit,
      ),
    ]);
    const statsRows = statsAndTypesResult.rows ?? [];
    const totalRow = statsRows.find((row) => asNumber(row["is_total"]) === 1);
    const basicsNormalized = totalRow
      ? {
          total_rows: asNumber(totalRow["total_rows"]),
          non_null_count: asNumber(totalRow["non_null_count"]),
          avg_size_bytes: asNumber(totalRow["avg_size_bytes"]),
          max_size_bytes: asNumber(totalRow["max_size_bytes"]),
        }
      : undefined;
    const typeDistribution = statsRows
      .filter((row) => asNumber(row["is_total"]) === 0)
      .map((row) => ({ type: asNullableString(row["type"]), count: asNumber(row["total_rows"]) }));

    const sqlNullCount =
      typeDistribution.find((t) => t.type === null)?.count ?? 0;
    const isArrayColumn = typeDistribution.some((t) => t.type === "array");
    let hint: string | undefined;
    if (sqlNullCount > 0) {
      hint =
        "typeDistribution null type represents SQL NULL columns, not JSON null values";
    } else if (topKeys.length === 0 && isArrayColumn) {
      hint =
        'topKeys empty for array columns - use pg_jsonb_normalize mode: "array" to analyze elements';
    }

    const response: Record<string, unknown> = { success: true, sqlNullCount };
    if (basicsNormalized) response["basics"] = basicsNormalized;
    if (topKeys.length > 0) response["topKeys"] = fenceTopJsonbKeys(topKeys);
    if (typeDistribution.length > 0) {
      response["typeDistribution"] = typeDistribution;
    }
    if (hint) response["hint"] = hint;
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, { tool: "pg_jsonb_stats" });
  }
}

export function createJsonbStatsTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_jsonb_stats",
    description:
      "Get statistics about JSONB column usage. Note: topKeys only applies to object-type JSONB, not arrays.",
    group: "jsonb",
    inputSchema: JsonbStatsSchemaBase,
    outputSchema: JsonbStatsOutputSchema,
    annotations: readOnly("JSONB Stats"),
    icons: getToolIcons("jsonb", readOnly("JSONB Stats")),
    handler: (params: unknown, _context: RequestContext) =>
      handleJsonbStats(adapter, params),
  };
}
