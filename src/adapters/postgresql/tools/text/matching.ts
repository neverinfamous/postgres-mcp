/**
 * PostgreSQL Text Tools - Pattern Matching & Similarity
 *
 * Trigram similarity, fuzzy matching, and regex.
 * 3 tools total.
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
import { logger } from "../../../../utils/logger.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import {
  sanitizeIdentifier,
  sanitizeIdentifiers,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import { buildLimitClause } from "../../../../utils/query-helpers.js";

function formatMatchLimitHint(limitVal: number): string {
  return limitVal < 100
    ? `Results limited to ${String(limitVal)}. Use a higher limit (max 100) or refine your query.`
    : "Results capped at maximum limit of 100. Refine your query.";
}
import {
  TrigramSimilaritySchema,
  TrigramSimilaritySchemaBase,
  RegexpMatchSchema,
  RegexpMatchSchemaBase,
  FuzzyMatchSchema,
  FuzzyMatchSchemaBase,
  TextRowsOutputSchema,
} from "../../schemas/index.js";

function resolveMatchLimit(safeLimit: number | undefined): number {
  if (safeLimit === undefined) return 100;
  if (!Number.isSafeInteger(safeLimit)) {
    throw new ValidationError("limit must be a positive integer", {
      code: "VALIDATION_ERROR",
    });
  }
  if (safeLimit < 0) {
    throw new ValidationError("limit must be non-negative", {
      code: "VALIDATION_ERROR",
    });
  }
  if (safeLimit === 0) {
    throw new ValidationError(
      "limit must be greater than 0 to prevent large payloads. Max limit is 100.",
      { code: "VALIDATION_ERROR" },
    );
  }
  if (safeLimit > 100) {
    throw new ValidationError(
      "limit must not exceed 100 to prevent large payloads",
      { code: "VALIDATION_ERROR" },
    );
  }
  return safeLimit;
}

// =============================================================================
// pg_trigram_similarity
// =============================================================================

async function handleTrigramSimilarity(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = TrigramSimilaritySchema.parse(params);
    const thresh = parsed.threshold ?? 0.3;
    const limitVal = resolveMatchLimit(parsed.limit);
    const limitClause = buildLimitClause(limitVal + 1);

    const resolvedTable = parsed.table ?? parsed.tableName;
    if (!resolvedTable) {
      throw new ValidationError("Either 'table' or 'tableName' is required");
    }
    const schemaName = parsed.schema !== undefined && parsed.schema.trim() !== "" ? parsed.schema : "public";
    const tableName = sanitizeTableName(resolvedTable, schemaName);
    if (!parsed.column || !parsed.value) {
      throw new ValidationError("column and value are required");
    }
    const columnName = sanitizeIdentifier(parsed.column);
    const selectCols =
      parsed.select !== undefined && parsed.select.length > 0
        ? sanitizeIdentifiers(parsed.select).join(", ")
        : "*";
    const additionalWhere = parsed.where
      ? ` AND (${sanitizeWhereClause(parsed.where)})`
      : "";

    const sql = `SELECT ${selectCols}, similarity(${columnName}, $1) as similarity
                        FROM ${tableName}
                        WHERE ${columnName} % $1 AND similarity(${columnName}, $1) > ${String(thresh)}${additionalWhere}
                        ORDER BY similarity DESC${limitClause}`;

    let resultRows: Record<string, unknown>[] | undefined;
    const pool =
      typeof adapter.getPool === "function" ? adapter.getPool() : null;
    if (pool !== null) {
      const client = await pool.getConnection();
      let destroyClient = false;
      try {
        // [INVARIANT]: Transaction-local set_config(..., true) + ROLLBACK prevents pg_trgm.similarity_threshold from leaking across pooled connections.
        await client.query("BEGIN TRANSACTION READ ONLY");
        await client.query(
          "SELECT set_config('pg_trgm.similarity_threshold', $1::text, true)",
          [String(thresh)],
        );
        const queryResult = await client.query(sql, [parsed.value]);
        await client.query("ROLLBACK");
        resultRows = queryResult.rows as Record<string, unknown>[] | undefined;
      } catch (txErr: unknown) {
        await client.query("ROLLBACK").catch((rbErr: unknown) => {
          destroyClient = true;
          const msg = rbErr instanceof Error ? rbErr.message : String(rbErr);
          logger.warning(`Failed to roll back read-only trigram transaction: ${sanitizeLogText(msg)}`);
        });
        throw txErr;
      } finally {
        if (destroyClient) client.release(true);
        else pool.releaseConnection(client);
      }
    } else {
      const result = await executeReadOnlyQuery(adapter, sql, [parsed.value]);
      resultRows = result.rows;
    }

    const allRows = resultRows ?? [];
    const truncated = allRows.length > limitVal;
    const rows = truncated ? allRows.slice(0, limitVal) : allRows;
    return {
      success: true,
      rows,
      count: rows.length,
      ...(truncated
        ? {
            truncated: true,
            hint: formatMatchLimitHint(limitVal),
          }
        : {}),
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_trigram_similarity",
    });
  }
}

export function createTrigramSimilarityTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_trigram_similarity",
    description:
      "Find similar strings using pg_trgm trigram matching. Returns similarity score (0-1). Default threshold 0.3; use lower (e.g., 0.1) for partial matches.",
    group: "text",
    inputSchema: TrigramSimilaritySchemaBase,
    outputSchema: TextRowsOutputSchema,
    annotations: readOnly("Trigram Similarity"),
    icons: getToolIcons("text", readOnly("Trigram Similarity")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleTrigramSimilarity(adapter, params),
  };
}

// =============================================================================
// pg_fuzzy_match
// =============================================================================

const VALID_FUZZY_METHODS: ReadonlySet<string> = new Set([
  "levenshtein",
  "damerau-levenshtein",
  "soundex",
  "metaphone",
]);
const VALID_FUZZY_METHODS_LIST = "levenshtein, damerau-levenshtein, soundex, metaphone";

async function handleFuzzyMatch(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = FuzzyMatchSchema.parse(params);

    const rawMethod = parsed.method ?? "levenshtein";
    if (!VALID_FUZZY_METHODS.has(rawMethod)) {
      throw new ValidationError(
        `Invalid method "${sanitizeLogText(rawMethod)}". Valid methods: ${VALID_FUZZY_METHODS_LIST}`,
      );
    }
    const method = rawMethod;
    const maxDist = parsed.maxDistance ?? 3;
    if (!Number.isSafeInteger(maxDist) || maxDist < 0 || maxDist > 100) {
      throw new ValidationError(
        "maxDistance must be an integer between 0 and 100",
        {
          code: "VALIDATION_ERROR",
        },
      );
    }
    const limitVal = resolveMatchLimit(parsed.limit);
    const limitClause = buildLimitClause(limitVal + 1);

    const resolvedTable = parsed.table ?? parsed.tableName;
    if (!resolvedTable) {
      throw new ValidationError("Either 'table' or 'tableName' is required");
    }
    const schemaName = parsed.schema !== undefined && parsed.schema.trim() !== "" ? parsed.schema : "public";
    const tableName = sanitizeTableName(resolvedTable, schemaName);
    if (!parsed.column || !parsed.value) {
      throw new ValidationError("column and value are required");
    }
    const columnName = sanitizeIdentifier(parsed.column);
    const selectCols =
      parsed.select !== undefined && parsed.select.length > 0
        ? sanitizeIdentifiers(parsed.select).join(", ")
        : "*";
    const additionalWhere = parsed.where
      ? ` AND (${sanitizeWhereClause(parsed.where)})`
      : "";

    let sql: string;
    if (method === "soundex") {
      sql = `SELECT ${selectCols}, soundex(${columnName}) as code FROM ${tableName} WHERE soundex(${columnName}) = soundex($1)${additionalWhere}${limitClause}`;
    } else if (method === "metaphone") {
      sql = `SELECT ${selectCols}, metaphone(${columnName}, 10) as code FROM ${tableName} WHERE metaphone(${columnName}, 10) = metaphone($1, 10)${additionalWhere}${limitClause}`;
    } else if (method === "damerau-levenshtein") {
      // [INVARIANT]: PostgreSQL fuzzystrmatch lacks true Damerau-Levenshtein; falls back to bounded levenshtein_less_equal (no transposition handling).
      sql = `SELECT ${selectCols}, d.distance FROM ${tableName} CROSS JOIN LATERAL (SELECT levenshtein_less_equal(${columnName}, $1, ${String(maxDist)}) as distance) d WHERE d.distance <= ${String(maxDist)}${additionalWhere} ORDER BY d.distance${limitClause}`;
    } else {
      sql = `SELECT ${selectCols}, d.distance FROM ${tableName} CROSS JOIN LATERAL (SELECT levenshtein(${columnName}, $1) as distance) d WHERE d.distance <= ${String(maxDist)}${additionalWhere} ORDER BY d.distance${limitClause}`;
    }

    const result = await executeReadOnlyQuery(adapter, sql, [parsed.value]);
    const allRows = result.rows ?? [];
    const truncated = allRows.length > limitVal;
    const rows = truncated ? allRows.slice(0, limitVal) : allRows;
    return {
      success: true,
      rows,
      count: rows.length,
      ...(truncated
        ? {
            truncated: true,
            hint: formatMatchLimitHint(limitVal),
          }
        : {}),
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_fuzzy_match",
    });
  }
}

export function createFuzzyMatchTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_fuzzy_match",
    description:
      "Fuzzy string matching using fuzzystrmatch extension. Levenshtein (default): returns distance; use maxDistance=5+ for longer strings. Soundex/metaphone: returns phonetic code for exact matches only.",
    group: "text",
    inputSchema: FuzzyMatchSchemaBase,
    outputSchema: TextRowsOutputSchema,
    annotations: readOnly("Fuzzy Match"),
    icons: getToolIcons("text", readOnly("Fuzzy Match")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleFuzzyMatch(adapter, params),
  };
}

// =============================================================================
// pg_regexp_match
// =============================================================================

async function handleRegexpMatch(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = RegexpMatchSchema.parse(params);
    const resolvedTable = parsed.table ?? parsed.tableName;
    if (!resolvedTable) {
      throw new ValidationError("Either 'table' or 'tableName' is required");
    }
    const schemaName = parsed.schema !== undefined && parsed.schema.trim() !== "" ? parsed.schema : "public";
    const tableName = sanitizeTableName(resolvedTable, schemaName);
    if (!parsed.column || !parsed.pattern) {
      throw new ValidationError("column and pattern are required");
    }
    const columnName = sanitizeIdentifier(parsed.column);
    const selectCols =
      parsed.select !== undefined && parsed.select.length > 0
        ? sanitizeIdentifiers(parsed.select).join(", ")
        : "*";
    if (
      parsed.flags !== undefined &&
      parsed.flags !== "" &&
      parsed.flags !== "i"
    ) {
      throw new ValidationError(
        'Invalid flags: only "i" (case-insensitive) is supported',
      );
    }
    const op = parsed.flags === "i" ? "~*" : "~";
    const additionalWhere = parsed.where
      ? ` AND (${sanitizeWhereClause(parsed.where)})`
      : "";
    const limitVal = resolveMatchLimit(parsed.limit);
    const limitClause = buildLimitClause(limitVal + 1);

    const sql = `SELECT ${selectCols} FROM ${tableName} WHERE ${columnName} ${op} $1${additionalWhere}${limitClause}`;
    const result = await executeReadOnlyQuery(adapter, sql, [parsed.pattern]);
    const allRows = result.rows ?? [];
    const truncated = allRows.length > limitVal;
    const rows = truncated ? allRows.slice(0, limitVal) : allRows;
    return {
      success: true,
      rows,
      count: rows.length,
      ...(truncated
        ? {
            truncated: true,
            hint: formatMatchLimitHint(limitVal),
          }
        : {}),
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_regexp_match",
    });
  }
}

export function createRegexpMatchTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_regexp_match",
    description: "Match text using POSIX regular expressions.",
    group: "text",
    inputSchema: RegexpMatchSchemaBase,
    outputSchema: TextRowsOutputSchema,
    annotations: readOnly("Regexp Match"),
    icons: getToolIcons("text", readOnly("Regexp Match")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleRegexpMatch(adapter, params),
  };
}
