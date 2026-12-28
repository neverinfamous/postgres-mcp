/**
 * PostgreSQL pgvector - Performance Analysis
 *
 * Vector index effectiveness and EXPLAIN ANALYZE benchmarking tool.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import {
  sanitizeIdentifier,
  sanitizeTableName,
} from "../../../../utils/identifiers.js";
import { asNumber, asOptionalString } from "../../../../utils/type-guards.js";
import { logger } from "../../../../utils/logger.js";
import { createResponseFenceNonce, sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { sanitizeAndFenceSqlField } from "../schema/catalog-helpers.js";
import { fenceMetadataIdentifier } from "../../metadata-fencing.js";
import { executeReadOnlyQuery } from "../core/read-only-query.js";
import { checkVectorColumnType, parseVector } from "./data.js";
import { parseSchemaAndTable } from "./data-insert-helpers.js";
import {
  VectorPerformanceOutputSchema,
  PerformanceSchemaBase,
  PerformanceSchema,
} from "../../schemas/index.js";

function mapDimensionMismatch(
  error: unknown,
  providedDim: number,
): Record<string, unknown> | null {
  if (!(error instanceof Error)) return null;
  const dimMatch = /different vector dimensions (\d+) and (\d+)/.exec(
    error.message,
  );
  if (!dimMatch) return null;
  const dim1 = parseInt(dimMatch[1] ?? "0", 10);
  const dim2 = parseInt(dimMatch[2] ?? "0", 10);
  const expectedDim = dim1 === providedDim ? dim2 : dim1;
  return {
    success: false,
    error: `Vector dimension mismatch: column expects ${String(expectedDim)} dimensions, but you provided ${String(providedDim)} dimensions.`,
    code: "DIMENSION_MISMATCH",
    category: "query",
    expectedDimensions: expectedDim,
    providedDimensions: providedDim,
    suggestion:
      "Ensure your test vector has the same dimensions as the column.",
    recoverable: false,
  };
}

async function resolveTestVector(
  adapter: PostgresAdapter,
  tableName: string,
  columnName: string,
  provided: number[] | undefined,
): Promise<{ testVector: number[] | undefined; source: string | undefined }> {
  if (provided !== undefined) {
    return { testVector: provided, source: "user-provided" };
  }
  try {
    const sampleResult = await adapter.executeQuery(
      `SELECT ${columnName}::text as vec FROM ${tableName} WHERE ${columnName} IS NOT NULL LIMIT 1`,
    );
    const vecRaw = asOptionalString(sampleResult.rows?.[0]?.["vec"]);
    if (vecRaw !== undefined) {
      const parsedVec = parseVector(vecRaw);
      if (parsedVec !== null) {
        return {
          testVector: parsedVec,
          source: "auto-generated from first row",
        };
      }
    }
  } catch (err: unknown) {
    logger.debug("Auto-sampling test vector failed; benchmark unavailable", {
      error: sanitizeLogText(err instanceof Error ? err.message : String(err)),
    });
  }
  return { testVector: undefined, source: undefined };
}

async function runPerformanceBenchmark(
  adapter: PostgresAdapter,
  tableName: string,
  columnName: string,
  testVector: number[],
  fenceNonce: string,
): Promise<
  | { ok: true; rows: Record<string, unknown>[] }
  | { ok: false; error: Record<string, unknown> }
> {
  const vectorStr = `[${testVector.join(",")}]`;
  const benchSql = `
    EXPLAIN ANALYZE
    SELECT * FROM ${tableName}
    ORDER BY ${columnName} <-> $1::vector
    LIMIT 10
  `;
  let benchResult;
  try {
    benchResult = await executeReadOnlyQuery(adapter, benchSql, [vectorStr]);
  } catch (error: unknown) {
    const mapped = mapDimensionMismatch(error, testVector.length);
    if (mapped !== null) return { ok: false, error: mapped };
    throw error;
  }

  const vectorPattern = /\[[\d.,\s+\-eE]+\]'::vector/g;
  const rows = (benchResult.rows ?? []).map((row: Record<string, unknown>) => {
    const planLine = asOptionalString(row["QUERY PLAN"]);
    if (planLine !== undefined) {
      const redactedLine = planLine.replace(
        vectorPattern,
        `[...${String(testVector.length)} dims]'::vector`,
      );
      return {
        "QUERY PLAN": sanitizeAndFenceSqlField(redactedLine, fenceNonce),
      };
    }
    return row;
  });
  return { ok: true, rows };
}

function formatPerformanceResponse(
  table: string,
  column: string,
  statsRow: Record<string, unknown>,
  indexRows: Record<string, unknown>[],
  benchmark: Record<string, unknown>[] | null,
  testVectorSource: string | undefined,
  fenceNonce: string,
): Record<string, unknown> {
  const estimatedRows = asNumber(statsRow["estimated_rows"], 0);
  const indexes = indexRows.map((row) => {
    const next: Record<string, unknown> = {
      ...row,
      idx_scan: row["idx_scan"] != null ? Number(row["idx_scan"]) : null,
      idx_tup_read:
        row["idx_tup_read"] != null ? Number(row["idx_tup_read"]) : null,
    };
    if (typeof next["indexname"] === "string") {
      next["indexname"] = fenceMetadataIdentifier(next["indexname"], fenceNonce);
    }
    if (typeof next["indexdef"] === "string") {
      next["indexdef"] = sanitizeAndFenceSqlField(next["indexdef"], fenceNonce);
    }
    return next;
  });
  return {
    success: true,
    table,
    column,
    tableSize: asOptionalString(statsRow["table_size"]),
    estimatedRows: estimatedRows < 0 ? 0 : estimatedRows,
    indexes,
    benchmark,
    recommendations:
      indexRows.length === 0
        ? [
            "No vector index found - consider creating one for better performance",
          ]
        : [],
    ...(testVectorSource !== undefined ? { testVectorSource } : {}),
    ...(benchmark === null
      ? {
          hint: "No vectors in table to auto-generate test. Provide testVector param for benchmarking.",
        }
      : {}),
  };
}

async function handleVectorPerformance(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const parsed = PerformanceSchema.parse(params);
    if (parsed.table === "" || parsed.column === "") {
      return {
        success: false,
        error:
          parsed.table === ""
            ? "table (or tableName) parameter is required"
            : "column (or col) parameter is required for the vector column name",
        code: "VALIDATION_ERROR",
        category: "validation",
        suggestion: "Check the input parameters match the expected schema.",
        recoverable: false,
        requiredParams: ["table", "column"],
      };
    }

    const { resolvedTable, resolvedSchema } = parseSchemaAndTable(
      parsed.table,
      parsed.schema,
    );
    const schemaName = resolvedSchema ?? "public";
    const tableName = sanitizeTableName(resolvedTable, schemaName);
    const columnName = sanitizeIdentifier(parsed.column);
    const typeCheck = await checkVectorColumnType(
      adapter,
      resolvedTable,
      parsed.column,
      schemaName,
    );
    if (!typeCheck.ok) return typeCheck.error;

    const [indexResult, statsResult, { testVector, source }] = await Promise.all([
      adapter.executeQuery(
        `SELECT i.indexname, i.indexdef, pg_size_pretty(pg_relation_size((quote_ident(i.schemaname) || '.' || quote_ident(i.indexname))::regclass)) as index_size, s.idx_scan, s.idx_tup_read FROM pg_indexes i LEFT JOIN pg_stat_user_indexes s ON s.indexrelname = i.indexname AND s.schemaname = i.schemaname WHERE i.tablename = $1 AND i.schemaname = $2 AND i.indexdef LIKE '%vector%'`,
        [resolvedTable, schemaName],
      ),
      adapter.executeQuery(
        `SELECT reltuples::bigint as estimated_rows, pg_size_pretty(pg_relation_size(c.oid)) as table_size FROM pg_class c JOIN pg_namespace n ON c.relnamespace = n.oid WHERE c.relname = $1 AND n.nspname = $2`,
        [resolvedTable, schemaName],
      ),
      resolveTestVector(adapter, tableName, columnName, parsed.testVector),
    ]);

    const fenceNonce = createResponseFenceNonce();
    let benchmark: Record<string, unknown>[] | null = null;
    if (testVector !== undefined && testVector.length > 0) {
      const bench = await runPerformanceBenchmark(
        adapter,
        tableName,
        columnName,
        testVector,
        fenceNonce,
      );
      if (!bench.ok) return bench.error;
      benchmark = bench.rows;
    }

    return formatPerformanceResponse(
      parsed.table,
      parsed.column,
      statsResult.rows?.[0] ?? {},
      indexResult.rows ?? [],
      benchmark,
      source,
      fenceNonce,
    );
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_vector_performance",
    });
  }
}

export function createVectorPerformanceTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_vector_performance",
    description:
      "Analyze vector search performance and index effectiveness. Provide testVector for benchmarking (recommended).",
    group: "vector",
    inputSchema: PerformanceSchemaBase,
    outputSchema: VectorPerformanceOutputSchema,
    annotations: readOnly("Vector Performance"),
    icons: getToolIcons("vector", readOnly("Vector Performance")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleVectorPerformance(adapter, params),
  };
}
