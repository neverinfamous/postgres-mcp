/**
 * PostgreSQL citext Extension Tools - Candidates & Advisor
 *
 * Analyze candidate columns for citext conversion and provide schema recommendations.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import {
  type ToolDefinition,
  type RequestContext,
  ValidationError,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  asNullableNumber,
  asOptionalBoolean,
  asOptionalString,
  asString,
  asStringArray,
  isRecord,
} from "../../../../utils/type-guards.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  CitextAnalyzeCandidatesSchema,
  CitextAnalyzeCandidatesSchemaBase,
  CitextSchemaAdvisorSchema,
  CitextSchemaAdvisorSchemaBase,
  CitextAnalyzeCandidatesOutputSchema,
  CitextSchemaAdvisorOutputSchema,
} from "../../schemas/index.js";

const DEFAULT_PATTERNS = [
  "email",
  "e_mail",
  "mail",
  "username",
  "user_name",
  "login",
  "name",
  "first_name",
  "last_name",
  "full_name",
  "slug",
  "handle",
  "nickname",
  "code",
  "sku",
  "identifier",
];

const SYSTEM_SCHEMAS = ["cron", "topology", "partman", "tiger", "tiger_data"];

const HIGH_CONFIDENCE_PATTERNS = ["email", "username", "login", "user_name"];
const MEDIUM_CONFIDENCE_PATTERNS = [
  "name",
  "slug",
  "handle",
  "code",
  "sku",
  "identifier",
  "nickname",
];

function validateCandidateLimit(rawLimit: unknown): number {
  const safeLimit = asNullableNumber(rawLimit);
  if (safeLimit !== null) {
    if (!Number.isInteger(safeLimit) || safeLimit < 0) {
      throw new ValidationError("limit must be a non-negative integer", {
        code: "VALIDATION_ERROR",
      });
    }
    if (safeLimit === 0) {
      throw new ValidationError(
        "limit must be greater than 0 to prevent large payloads. Max limit is 100.",
        { code: "VALIDATION_ERROR" },
      );
    }
  }
  const DEFAULT_LIMIT = 50;
  const MAX_LIMIT = 100;
  const effectiveLimit = safeLimit ?? DEFAULT_LIMIT;
  if (effectiveLimit > MAX_LIMIT) {
    throw new ValidationError(`limit must not exceed ${String(MAX_LIMIT)}`, {
      code: "VALIDATION_ERROR",
    });
  }
  return effectiveLimit;
}

async function assertTargetExists(
  adapter: PostgresAdapter,
  schema: string | undefined,
  table: string | undefined,
): Promise<void> {
  if (table !== undefined) {
    const schemaName =
      schema !== undefined && schema.trim() !== "" ? schema : "public";
    const tableCheck = await adapter.executeQuery(
      `SELECT 1 FROM information_schema.tables
       WHERE table_schema = $1 AND table_name = $2`,
      [schemaName, table],
    );
    if (!tableCheck.rows || tableCheck.rows.length === 0) {
      throw new ValidationError(
        `Table "${schemaName}"."${table}" does not exist. Verify the table name and schema.`,
        { code: "TABLE_NOT_FOUND" },
      );
    }
    return;
  }
  if (schema !== undefined) {
    const schemaCheck = await adapter.executeQuery(
      `SELECT 1 FROM information_schema.schemata WHERE schema_name = $1`,
      [schema],
    );
    if (!schemaCheck.rows || schemaCheck.rows.length === 0) {
      throw new ValidationError(
        `Schema "${schema}" does not exist. Verify the schema name.`,
        { code: "SCHEMA_NOT_FOUND" },
      );
    }
  }
}

function buildCandidateWhereClause(options: {
  excludeSystemSchemas: boolean;
  schema: string | undefined;
  table: string | undefined;
  searchPatterns: string[];
}): { whereClause: string; queryParams: unknown[] } {
  const conditions: string[] = [
    "data_type IN ('text', 'character varying')",
    "table_schema NOT IN ('pg_catalog', 'information_schema')",
  ];
  const queryParams: unknown[] = [];
  let paramIndex = 1;

  if (
    options.excludeSystemSchemas &&
    options.schema === undefined &&
    options.table === undefined
  ) {
    const placeholders = SYSTEM_SCHEMAS.map(() => `$${String(paramIndex++)}`);
    conditions.push(`table_schema NOT IN (${placeholders.join(", ")})`);
    queryParams.push(...SYSTEM_SCHEMAS);
  }
  if (options.schema !== undefined) {
    conditions.push(`table_schema = $${String(paramIndex++)}`);
    queryParams.push(options.schema);
  }
  if (options.table !== undefined) {
    conditions.push(`table_name = $${String(paramIndex++)}`);
    queryParams.push(options.table);
  }

  const patternConditions = options.searchPatterns.map((p) => {
    const idx = paramIndex++;
    const escaped = p
      .toLowerCase()
      .replaceAll("\\", "\\\\")
      .replaceAll("%", "\\%")
      .replaceAll("_", "\\_");
    queryParams.push(`%${escaped}%`);
    return `LOWER(column_name) LIKE $${String(idx)} ESCAPE '\\'`;
  });
  conditions.push(`(${patternConditions.join(" OR ")})`);

  return { whereClause: conditions.join(" AND "), queryParams };
}

function countConfidence(candidates: readonly Record<string, unknown>[]): {
  highConfidence: number;
  mediumConfidence: number;
} {
  let highConfidence = 0;
  let mediumConfidence = 0;
  for (const row of candidates) {
    const colName = asString(row["columnName"]).toLowerCase();
    if (
      colName.includes("email") ||
      colName.includes("username") ||
      colName.includes("user_name") ||
      colName.includes("login")
    ) {
      highConfidence++;
    } else {
      mediumConfidence++;
    }
  }
  return { highConfidence, mediumConfidence };
}

async function handleCitextAnalyzeCandidates(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const parsed: unknown = CitextAnalyzeCandidatesSchema.parse(params);
  const record = isRecord(parsed) ? parsed : {};
  const patternsRaw = record["patterns"];
  const patterns = Array.isArray(patternsRaw) ? asStringArray(patternsRaw) : undefined;
  const rawSchema = asOptionalString(record["schema"]);
  const schema =
    rawSchema !== undefined && rawSchema.trim() !== ""
      ? rawSchema.trim()
      : undefined;
  const table = asOptionalString(record["table"]);
  const excludeSystemSchemas = asOptionalBoolean(record["excludeSystemSchemas"]) ?? true;
  const effectiveLimit = validateCandidateLimit(record["limit"]);

  await assertTargetExists(adapter, schema, table);
  const searchPatterns =
    patterns && patterns.length > 0 ? patterns : DEFAULT_PATTERNS;
  const { whereClause, queryParams } = buildCandidateWhereClause({
    excludeSystemSchemas, schema, table, searchPatterns,
  });

  const result = await adapter.executeQuery(
    `SELECT table_schema as "schema", table_name as "tableName", column_name as "columnName",
            data_type as "dataType", character_maximum_length as "maxLength", is_nullable as "isNullable",
            COUNT(*) OVER () as _total_count
     FROM information_schema.columns WHERE ${whereClause}
     ORDER BY table_schema, table_name, ordinal_position LIMIT ${String(effectiveLimit)}`,
    queryParams,
  );
  const rowsWithTotal = result.rows ?? [];
  const totalCount =
    rowsWithTotal.length > 0
      ? Number(rowsWithTotal[0]?.["_total_count"] ?? rowsWithTotal.length)
      : 0;
  const nonce = createResponseFenceNonce();
  const candidates = rowsWithTotal.map(({ _total_count, ...rest }) => ({
    ...rest,
    ...(typeof rest["schema"] === "string"
      ? { schema: fenceMetadataIdentifier(rest["schema"], nonce) }
      : {}),
    ...(typeof rest["tableName"] === "string"
      ? { tableName: fenceMetadataIdentifier(rest["tableName"], nonce) }
      : {}),
    ...(typeof rest["columnName"] === "string"
      ? { columnName: fenceMetadataIdentifier(rest["columnName"], nonce) }
      : {}),
  }));
  return {
    success: true,
    candidates,
    count: candidates.length,
    totalCount,
    truncated: candidates.length < totalCount,
    limit: effectiveLimit,
    ...(table !== undefined && { table: fenceMetadataIdentifier(table, nonce) }),
    ...(schema !== undefined && { schema: fenceMetadataIdentifier(schema, nonce) }),
    summary: countConfidence(rowsWithTotal),
    recommendation:
      candidates.length > 0
        ? "Consider converting these columns to citext for case-insensitive comparisons"
        : "No obvious candidates found. Use custom patterns if needed.",
    ...(excludeSystemSchemas && schema === undefined && table === undefined && {
      excludedSchemas: SYSTEM_SCHEMAS,
    }),
    ...(patterns !== undefined && { patternsUsed: searchPatterns }),
  };
}

/**
 * Analyze text columns that could benefit from citext
 */
export function createCitextAnalyzeCandidatesTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_citext_analyze_candidates",
    description: `Find TEXT columns that may benefit from case-insensitive comparisons.
Looks for common patterns like email, username, name, slug, etc.`,
    group: "citext",
    inputSchema: CitextAnalyzeCandidatesSchemaBase,
    outputSchema: CitextAnalyzeCandidatesOutputSchema,
    annotations: readOnly("Analyze Citext Candidates"),
    icons: getToolIcons("citext", readOnly("Analyze Citext Candidates")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleCitextAnalyzeCandidates(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_citext_analyze_candidates",
        });
      }
    },
  };
}

interface ColumnRecommendation {
  column: string;
  currentType: string;
  previousType?: string;
  recommendation: "convert" | "keep" | "already_citext";
  confidence: "high" | "medium" | "low";
  reason: string;
}

function classifyAdvisorColumn(
  col: Record<string, unknown>,
  compact: boolean,
  nonce: string,
): ColumnRecommendation | undefined {
  const rawColumn = asString(col["columnName"]);
  const column = fenceMetadataIdentifier(rawColumn, nonce);
  const colName = rawColumn.toLowerCase();
  const dataType = asString(col["dataType"]);
  const udtName = asString(col["udtName"]);

  if (udtName === "citext") {
    return {
      column,
      currentType: "citext",
      previousType: "text or varchar (converted)",
      recommendation: "already_citext",
      confidence: "high",
      reason: "Column is already using citext",
    };
  }
  if (HIGH_CONFIDENCE_PATTERNS.some((p) => colName.includes(p))) {
    return {
      column,
      currentType: dataType,
      recommendation: "convert",
      confidence: "high",
      reason: `Column name suggests case-insensitive data (${column} matches common identifier patterns)`,
    };
  }
  if (MEDIUM_CONFIDENCE_PATTERNS.some((p) => colName.includes(p))) {
    return {
      column,
      currentType: dataType,
      recommendation: "convert",
      confidence: "medium",
      reason: `Column name may benefit from case-insensitivity (${column})`,
    };
  }
  if (!compact) {
    return {
      column,
      currentType: dataType,
      recommendation: "keep",
      confidence: "low",
      reason: "No obvious case-insensitivity pattern detected",
    };
  }
  return undefined;
}

async function handleCitextSchemaAdvisor(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const parsed: unknown = CitextSchemaAdvisorSchema.parse(params);
  const record = isRecord(parsed) ? parsed : {};
  const table = asString(record["table"]);
  const rawSchema = asOptionalString(record["schema"]);
  const schemaName =
    rawSchema !== undefined && rawSchema.trim() !== ""
      ? rawSchema.trim()
      : "public";
  const compact = record["compact"] === true;

  await assertTargetExists(adapter, schemaName, table);

  const colResult = await adapter.executeQuery(
    `SELECT
        column_name as "columnName",
        data_type as "dataType",
        udt_name as "udtName",
        is_nullable as "isNullable",
        character_maximum_length as "maxLength"
     FROM information_schema.columns
     WHERE table_schema = $1
       AND table_name = $2
       AND (data_type IN ('text', 'character varying') OR (data_type = 'USER-DEFINED' AND udt_name = 'citext'))
     ORDER BY ordinal_position`,
    [schemaName, table],
  );

  const nonce = createResponseFenceNonce();
  const columns = colResult.rows ?? [];
  const recommendations: ColumnRecommendation[] = [];
  for (const col of columns) {
    const rec = classifyAdvisorColumn(col, compact, nonce);
    if (rec !== undefined) {
      recommendations.push(rec);
    }
  }

  const convertCount = recommendations.filter(
    (r) => r.recommendation === "convert",
  ).length;
  const highCount = recommendations.filter(
    (r) => r.recommendation === "convert" && r.confidence === "high",
  ).length;

  return {
    success: true,
    table: `${fenceMetadataIdentifier(schemaName, nonce)}.${fenceMetadataIdentifier(table, nonce)}`,
    recommendations,
    summary: {
      totalTextColumns: columns.length,
      recommendConvert: convertCount,
      highConfidence: highCount,
      alreadyCitext: recommendations.filter(
        (r) => r.recommendation === "already_citext",
      ).length,
    },
    nextSteps:
      convertCount > 0
        ? [
            "Review recommendations above",
            "Use pg_citext_convert_column to convert recommended columns",
            "Update application queries if they rely on case-sensitive comparisons",
          ]
        : ["No columns require conversion"],
  };
}

/**
 * Schema advisor for citext columns
 */
export function createCitextSchemaAdvisorTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_citext_schema_advisor",
    description: `Analyze a specific table and recommend which columns should use citext.
Provides schema design recommendations based on column names and types.
Requires the 'table' parameter to specify which table to analyze.`,
    group: "citext",
    inputSchema: CitextSchemaAdvisorSchemaBase,
    outputSchema: CitextSchemaAdvisorOutputSchema,
    annotations: readOnly("Citext Schema Advisor"),
    icons: getToolIcons("citext", readOnly("Citext Schema Advisor")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleCitextSchemaAdvisor(adapter, params);
      } catch (error: unknown) {
        return formatHandlerErrorResponse(error, {
          tool: "pg_citext_schema_advisor",
        });
      }
    },
  };
}
