/**
 * PostgreSQL pgvector - Aggregate & Validate Operations
 *
 * Vector aggregation and dimension validation tools.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { z } from "zod";
import { readOnly } from "../../../../utils/annotations.js";
import { parseSchemaAndTable } from "./data-insert-helpers.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { executeReadOnlyQuery } from "../core/read-only-query.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import { parseVector, truncateVector, checkVectorColumnType } from "./data.js";
import {
  VectorAggregateOutputSchema,
  VectorValidateOutputSchema,
} from "../../schemas/index.js";
import { coerceStrictNumber } from "../../../../utils/query-helpers.js";
import { asOptionalString } from "../../../../utils/type-guards.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { logger } from "../../../../utils/logger.js";

const AggregateSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Vector column"),
  col: z.string().optional().describe("Alias for column"),
  where: z.string().optional(),
  groupBy: z.string().optional().describe("Column to group results by"),
  schema: z.string().optional().describe("Database schema (default: public)"),
  excludeNullGroups: z
    .boolean()
    .optional()
    .describe("Filter out groups with NULL average vectors"),
  summarizeVector: z
    .boolean()
    .optional()
    .describe("Truncate large vectors to preview (default: true)"),
  limit: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Max groups to return (default: 100, max: 1000)"),
});

const AggregateSchema = AggregateSchemaBase.extend({
  limit: z.preprocess(
    coerceStrictNumber,
    z.number().int().min(1).max(1000).refine(Number.isSafeInteger).optional(),
  ),
}).transform((data) => ({
  table: data.table ?? data.tableName ?? "",
  column: data.column ?? data.col ?? "",
  where: data.where,
  groupBy: data.groupBy,
  schema: data.schema,
  excludeNullGroups: data.excludeNullGroups,
  summarizeVector: data.summarizeVector ?? true,
  limit: data.limit,
}));

function isNullAverageVector(avg: unknown): boolean {
  return (
    avg === null ||
    (typeof avg === "object" &&
      avg !== null &&
      "preview" in avg &&
      avg.preview === null)
  );
}

async function runGroupedVectorAggregate(
  adapter: PostgresAdapter,
  tableName: string,
  columnName: string,
  whereClause: string,
  groupBy: string,
  limit: number | undefined,
  summarizeVector: boolean,
  excludeNullGroups: boolean | undefined,
): Promise<Record<string, unknown>> {
  let groupByCol: string;
  try {
    groupByCol = sanitizeIdentifier(groupBy);
  } catch {
    return {
      success: false,
      error: `Invalid groupBy value: '${sanitizeLogText(groupBy)}' is not a valid column name`,
      code: "VALIDATION_ERROR",
      category: "validation",
      suggestion:
        "groupBy only supports simple column names (not expressions like LOWER(column)). Use a direct column reference.",
      recoverable: false,
    };
  }
  const havingClause =
    excludeNullGroups === true ? ` HAVING avg(${columnName}) IS NOT NULL` : "";
  const limitClause =
    limit !== undefined ? ` LIMIT ${String(limit)}` : " LIMIT 100";
  const sql = `SELECT ${groupByCol} as group_key, avg(${columnName})::text as average_vector, count(*):: integer as count
    FROM ${tableName}${whereClause}
    GROUP BY ${groupByCol}${havingClause}
    ORDER BY ${groupByCol}${limitClause}`;

  const result = await executeReadOnlyQuery(adapter, sql);
  let groups =
    result.rows?.map((row: Record<string, unknown>) => {
      const vec = parseVector(row["average_vector"]);
      return {
        group_key: row["group_key"],
        average_vector:
          summarizeVector && vec !== null
            ? truncateVector(vec)
            : (vec ?? row["average_vector"]),
        count:
          typeof row["count"] === "string"
            ? parseInt(row["count"], 10)
            : (row["count"] ?? 0),
      };
    }) ?? [];

  const nullGroups = groups.filter((g) =>
    isNullAverageVector(g.average_vector),
  );
  if (excludeNullGroups === true) {
    groups = groups.filter((g) => !isNullAverageVector(g.average_vector));
  }

  const response: Record<string, unknown> = {
    success: true,
    groups,
    count: groups.length,
  };
  if (nullGroups.length > 0 && excludeNullGroups !== true) {
    response["note"] =
      `${String(nullGroups.length)} group(s) have NULL average_vector. Use excludeNullGroups: true to filter them.`;
  }
  return response;
}

async function verifyAggregateTarget(
  adapter: PostgresAdapter,
  table: string,
  column: string,
  schema: string | undefined,
): Promise<
  | { ok: true; tableName: string; columnName: string }
  | { ok: false; error: Record<string, unknown> }
> {
  if (table === "" || column === "") {
    return {
      ok: false,
      error: {
        success: false,
        error:
          table === ""
            ? "table (or tableName) parameter is required"
            : "column (or col) parameter is required for the vector column name",
        code: "VALIDATION_ERROR",
        category: "validation",
        suggestion: "Check the input parameters match the expected schema.",
        recoverable: false,
        requiredParams: ["table", "column"],
      },
    };
  }
  const { resolvedSchema, resolvedTable } = parseSchemaAndTable(
    table,
    schema,
  );
  const schemaName =
    resolvedSchema !== undefined && resolvedSchema.trim() !== ""
      ? resolvedSchema
      : "public";
  const colCheck = await checkVectorColumnType(
    adapter,
    resolvedTable,
    column,
    schemaName,
  );
  if (!colCheck.ok) {
    return colCheck;
  }
  return {
    ok: true,
    tableName: sanitizeTableName(resolvedTable, schemaName),
    columnName: sanitizeIdentifier(column),
  };
}

async function handleVectorAggregate(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = AggregateSchema.parse(params);
    const target = await verifyAggregateTarget(
      adapter,
      parsed.table,
      parsed.column,
      parsed.schema,
    );
    if (!target.ok) return target.error;

    const whereClause =
      parsed.where !== undefined
        ? ` WHERE ${sanitizeWhereClause(parsed.where)} `
        : "";
    if (parsed.groupBy !== undefined) {
      return await runGroupedVectorAggregate(
        adapter,
        target.tableName,
        target.columnName,
        whereClause,
        parsed.groupBy,
        parsed.limit,
        parsed.summarizeVector,
        parsed.excludeNullGroups,
      );
    }

    const result = await executeReadOnlyQuery(
      adapter,
      `SELECT avg(${target.columnName})::text as average_vector, count(*):: integer as count FROM ${target.tableName}${whereClause}`,
    );
    const row = result.rows?.[0] ?? {};
    const countVal = row["count"];
    const count =
      typeof countVal === "string"
        ? parseInt(countVal, 10)
        : typeof countVal === "number"
          ? countVal
          : 0;
    const vec = parseVector(row["average_vector"]);
    const response: Record<string, unknown> = {
      success: true,
      average_vector:
        parsed.summarizeVector && vec !== null
          ? truncateVector(vec)
          : (vec ?? row["average_vector"]),
      count,
    };
    if (vec === null && count === 0) {
      response["note"] =
        "No vectors found to aggregate (table empty or all vectors are NULL)";
    } else if (vec === null) {
      response["note"] = `All ${String(count)} rows have NULL vectors`;
    }
    return response;
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_vector_aggregate",
    });
  }
}

export function createVectorAggregateTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_vector_aggregate",
    description:
      "Calculate average vector. Requires: table, column. Optional: groupBy, where.",
    group: "vector",
    inputSchema: AggregateSchemaBase,
    outputSchema: VectorAggregateOutputSchema,
    annotations: readOnly("Vector Aggregate"),
    icons: getToolIcons("vector", readOnly("Vector Aggregate")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleVectorAggregate(adapter, params),
  };
}

const ValidateSchemaBase = z.object({
  table: z.string().optional().describe("Table name"),
  tableName: z.string().optional().describe("Alias for table"),
  column: z.string().optional().describe("Vector column"),
  col: z.string().optional().describe("Alias for column"),
  vector: z.array(z.number()).optional().describe("Vector to validate"),
  dimensions: z
    .union([z.number(), z.string()])
    .optional()
    .describe("Expected dimensions"),
  schema: z.string().optional().describe("Database schema (default: public)"),
});

const ValidateSchema = ValidateSchemaBase.extend({
  dimensions: z.preprocess(
    coerceStrictNumber,
    z.number().int().min(1).max(16_000).refine(Number.isSafeInteger).optional(),
  ),
}).transform((data) => ({
  table: data.table ?? data.tableName ?? "",
  column: data.column ?? data.col ?? "",
  vector: data.vector,
  dimensions: data.dimensions,
  schema: data.schema,
}));

async function lookupColumnDimensions(
  adapter: PostgresAdapter,
  schemaName: string,
  table: string,
  column: string,
): Promise<
  | { ok: true; dimensions: number | undefined }
  | { ok: false; error: Record<string, unknown> }
> {
  const existsResult = await adapter.executeQuery(
    `SELECT udt_name FROM information_schema.columns WHERE table_schema = $1 AND table_name = $2 AND column_name = $3`,
    [schemaName, table, column],
  );
  if ((existsResult.rows?.length ?? 0) === 0) {
    const tableCheckResult = await adapter.executeQuery(
      `SELECT 1 FROM information_schema.tables WHERE table_schema = $1 AND table_name = $2`,
      [schemaName, table],
    );
    if ((tableCheckResult.rows?.length ?? 0) === 0) {
      return {
        ok: false,
        error: {
          success: false,
          error: `Table "${sanitizeLogText(table)}" does not exist in schema "${sanitizeLogText(schemaName)}". Use pg_list_tables to see available tables.`,
          code: "TABLE_NOT_FOUND",
          category: "resource",
          suggestion: "Use pg_list_tables to find available tables",
          recoverable: false,
        },
      };
    }
    return {
      ok: false,
      error: {
        success: false,
        error: `Column '${sanitizeLogText(column)}' does not exist in table '${sanitizeLogText(table)}'`,
        code: "COLUMN_NOT_FOUND",
        category: "validation",
        suggestion: "Use pg_describe_table to find available columns",
        recoverable: false,
      },
    };
  }

  const udtName = asOptionalString(existsResult.rows?.[0]?.["udt_name"]);
  if (udtName !== "vector") {
    return {
      ok: false,
      error: {
        success: false,
        error: `Column '${sanitizeLogText(column)}' is not a vector column (type: ${sanitizeLogText(udtName ?? "unknown")})`,
        code: "INVALID_COLUMN_TYPE",
        category: "validation",
        suggestion:
          "Use a column with vector type, or use pg_vector_add_column to create one",
        recoverable: false,
      },
    };
  }

  let columnDimensions: number | undefined;
  try {
    const qualifiedTable = sanitizeTableName(table, schemaName);
    const quotedColumn = sanitizeIdentifier(column);
    const sampleResult = await adapter.executeQuery(
      `SELECT vector_dims(${quotedColumn}) as dimensions FROM ${qualifiedTable} WHERE ${quotedColumn} IS NOT NULL LIMIT 1`,
    );
    const dims = sampleResult.rows?.[0]?.["dimensions"];
    if (dims !== undefined && dims !== null) {
      columnDimensions =
        typeof dims === "string" ? parseInt(dims, 10) : Number(dims);
    }
  } catch (err: unknown) {
    logger.warning("Failed to inspect vector column dimensions via vector_dims", {
      code: "VECTOR_DIMS_CHECK_FAILED",
      error: sanitizeLogText(err instanceof Error ? err.message : String(err)),
    });
  }
  return { ok: true, dimensions: columnDimensions };
}

async function handleVectorValidate(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = ValidateSchema.parse(params);
    const hasVector = parsed.vector !== undefined;
    const hasTableColumn = parsed.table !== "" && parsed.column !== "";
    if ((parsed.table !== "") !== (parsed.column !== "")) {
      return { success: false, error: "Validation error: both table and column must be provided together", code: "VALIDATION_ERROR", category: "validation", suggestion: "Provide both table and column to inspect column dimensions, or omit both", recoverable: false };
    }
    const hasDimensions = parsed.dimensions !== undefined;

    if (!hasVector && !hasTableColumn && !hasDimensions) {
      return {
        success: false,
        error:
          "Validation error: at least one of vector, table+column, or dimensions is required",
        code: "VALIDATION_ERROR",
        category: "validation",
        suggestion:
          "Provide a vector to validate, or table+column to check column dimensions, or dimensions to compare against",
        recoverable: false,
      };
    }

    let columnDimensions: number | undefined;
    if (hasTableColumn) {
      const { resolvedTable, resolvedSchema } = parseSchemaAndTable(
        parsed.table,
        parsed.schema,
      );
      const schemaName =
        resolvedSchema !== undefined && resolvedSchema.trim() !== ""
          ? resolvedSchema
          : "public";
      const lookup = await lookupColumnDimensions(
        adapter,
        schemaName,
        resolvedTable,
        parsed.column,
      );
      if (!lookup.ok) return lookup.error;
      columnDimensions = lookup.dimensions;
    }

    const expectedDimensions = parsed.dimensions ?? columnDimensions;
    const vectorDimensions = parsed.vector?.length;
    const valid =
      vectorDimensions !== undefined && expectedDimensions !== undefined
        ? vectorDimensions === expectedDimensions
        : true;

    return {
      success: true,
      valid,
      vectorDimensions,
      columnDimensions,
      expectedDimensions,
      ...(parsed.vector !== undefined &&
      expectedDimensions !== undefined &&
      vectorDimensions !== undefined &&
      vectorDimensions !== expectedDimensions
        ? {
            error: `Vector has ${String(vectorDimensions)} dimensions but column expects ${String(expectedDimensions)} `,
            suggestion:
              vectorDimensions > expectedDimensions
                ? "Use pg_vector_dimension_reduce to reduce dimensions"
                : "Ensure your embedding model outputs the correct dimensions",
          }
        : {}),
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_vector_validate",
    });
  }
}

export function createVectorValidateTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_vector_validate",
    description:
      "Validate vector dimensions against column. Pass any combination of: vector (to check), table+column (for column dimensions), dimensions (expected).",
    group: "vector",
    inputSchema: ValidateSchemaBase,
    outputSchema: VectorValidateOutputSchema,
    annotations: readOnly("Validate Vector"),
    icons: getToolIcons("vector", readOnly("Validate Vector")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleVectorValidate(adapter, params),
  };
}
