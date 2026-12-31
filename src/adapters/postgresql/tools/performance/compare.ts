/**
 * PostgreSQL Performance Tools — Query Plan Comparison
 *
 * Side-by-side EXPLAIN plan comparison for SQL queries.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { isRecord } from "../../../../utils/type-guards.js";
import { createResponseFenceNonce } from "../../../../utils/log-sanitizer.js";
import { fenceJsonPlanValue } from "./helpers.js";
import {
  classifySqlForRead,
  classifySqlForWrite,
} from "../../../../utils/pg-sql-classifier.js";
import {
  QueryPlanCompareOutputSchema,
  QueryPlanCompareSchemaBase,
  QueryPlanCompareSchema,
} from "../../schemas/index.js";

const MAX_PLAN_DEPTH = 32;
const FORBIDDEN_PLAN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/**
 * Recursively strip zero-value block stats, empty Triggers arrays,
 * and empty Planning objects from EXPLAIN plan output to reduce payload noise.
 */
function stripZeroValuePlanFields(obj: unknown, depth = 0): unknown {
  if (depth > MAX_PLAN_DEPTH) return obj;
  if (obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) {
    const filtered = obj
      .map((item) => stripZeroValuePlanFields(item, depth + 1))
      .filter((v) => v !== undefined);
    return filtered.length > 0 ? filtered : undefined;
  }
  if (isRecord(obj)) {
    const result: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(obj)) {
      if (FORBIDDEN_PLAN_KEYS.has(key)) continue;
      if (typeof value === "number" && value === 0 && key.includes("Blocks"))
        continue;
      if (key === "Triggers" && Array.isArray(value) && value.length === 0)
        continue;
      if (
        key === "Planning" &&
        typeof value === "object" &&
        value !== null &&
        Object.keys(value).length === 0
      )
        continue;
      const cleaned = stripZeroValuePlanFields(value, depth + 1);
      if (cleaned !== undefined) {
        result[key] = cleaned;
      }
    }
    return Object.keys(result).length > 0 ? result : undefined;
  }
  return obj;
}

function extractPlanEntry(
  row: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (row === undefined) return undefined;
  const queryPlan = row["QUERY PLAN"];
  if (!Array.isArray(queryPlan) || queryPlan.length === 0) return undefined;
  const first: unknown = queryPlan[0];
  return isRecord(first) ? first : undefined;
}

function getPlanTotalCost(
  plan: Record<string, unknown> | undefined,
): unknown {
  if (plan === undefined) return undefined;
  const inner = plan["Plan"];
  return isRecord(inner) ? inner["Total Cost"] : undefined;
}

function toPlanMetrics(
  plan: Record<string, unknown> | undefined,
  totalCost: unknown,
): Record<string, unknown> {
  return {
    planningTime: plan?.["Planning Time"],
    executionTime: plan?.["Execution Time"],
    totalCost,
    sharedBuffersHit: plan?.["Shared Hit Blocks"],
    sharedBuffersRead: plan?.["Shared Read Blocks"],
  };
}

function buildCostRecommendation(costDifference: number | null): string {
  if (costDifference === null) return "";
  if (costDifference > 0) return "Query 2 has lower estimated cost";
  if (costDifference < 0) return "Query 1 has lower estimated cost";
  return "Both queries have similar estimated cost";
}

function validateComparedQueries(
  query1: string,
  query2: string,
  analyze: boolean,
): string {
  if (analyze) {
    classifySqlForRead(query1);
    classifySqlForRead(query2);
    return "EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON)";
  }
  // [INTENT]: Non-ANALYZE EXPLAIN uses classifySqlForWrite to plan DML without executing while rejecting stacked queries and COPY ... PROGRAM.
  classifySqlForWrite(query1);
  classifySqlForWrite(query2);
  return "EXPLAIN (FORMAT JSON)";
}

async function handleQueryPlanCompare(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = QueryPlanCompareSchema.parse(params);
    if (
      typeof parsed.query1 !== "string" ||
      !parsed.query1 ||
      typeof parsed.query2 !== "string" ||
      !parsed.query2
    ) {
      return {
        success: false as const,
        error: "Validation error: both query1 and query2 are required",
        code: "VALIDATION_ERROR",
        category: "validation",
        recoverable: false,
      };
    }

    const explainType = validateComparedQueries(
      parsed.query1,
      parsed.query2,
      parsed.analyze === true,
    );
    const execReadOnly = (
      sql: string,
      p: unknown[],
    ): ReturnType<PostgresAdapter["executeQuery"]> =>
      typeof adapter.executeReadOnlyPoolQuery === "function"
        ? adapter.executeReadOnlyPoolQuery(sql, p)
        : adapter.executeQuery(sql, p);

    const [result1, result2] = await Promise.all([
      execReadOnly(
        `${explainType} ${parsed.query1}`,
        Array.isArray(parsed.params1) ? parsed.params1 : [],
      ),
      execReadOnly(
        `${explainType} ${parsed.query2}`,
        Array.isArray(parsed.params2) ? parsed.params2 : [],
      ),
    ]);

    const plan1 = extractPlanEntry(result1.rows?.[0]);
    const plan2 = extractPlanEntry(result2.rows?.[0]);
    const cost1 = getPlanTotalCost(plan1);
    const cost2 = getPlanTotalCost(plan2);
    const costDifference =
      typeof cost1 === "number" &&
      typeof cost2 === "number" &&
      Number.isFinite(cost1) &&
      Number.isFinite(cost2)
        ? cost1 - cost2
        : null;
    const recommendation = buildCostRecommendation(costDifference);
    const nonce = createResponseFenceNonce();
    return {
      success: true as const,
      query1: toPlanMetrics(plan1, cost1),
      query2: toPlanMetrics(plan2, cost2),
      analysis: { costDifference, recommendation },
      ...(parsed.compact === true
        ? {}
        : {
            fullPlans: {
              plan1: fenceJsonPlanValue(stripZeroValuePlanFields(plan1), nonce),
              plan2: fenceJsonPlanValue(stripZeroValuePlanFields(plan2), nonce),
            },
          }),
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_query_plan_compare",
    });
  }
}

export function createQueryPlanCompareTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_query_plan_compare",
    description:
      "Compare execution plans of two SQL queries to identify performance differences.",
    group: "performance",
    inputSchema: QueryPlanCompareSchemaBase,
    outputSchema: QueryPlanCompareOutputSchema,
    annotations: readOnly("Query Plan Compare"),
    icons: getToolIcons("performance", readOnly("Query Plan Compare")),
    handler: (params: unknown, _context: RequestContext) =>
      handleQueryPlanCompare(adapter, params),
  };
}
