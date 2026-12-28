/**
 * PostgreSQL Statistics Tools - Hypothesis Testing
 *
 * Perform one-sample t-test or z-test against a hypothesized mean.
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
import { sanitizeWhereClause } from "../../../../utils/where-clause.js";
import { validateIdentifier } from "../../../../utils/identifiers.js";
import { ValidationError } from "../../../../types/errors.js";
import {
  calculateTTestPValue,
  calculateZTestPValue,
  validateNumericColumn,
} from "./math-utils.js";
import {
  StatsHypothesisSchemaBase,
  StatsHypothesisSchema,
  HypothesisOutputSchema,
} from "../../schemas/index.js";

function interpretPValue(pValueRounded: number): string {
  if (pValueRounded < 0.001) {
    return "Highly significant (p < 0.001): Strong evidence against the null hypothesis";
  }
  if (pValueRounded < 0.01) {
    return "Very significant (p < 0.01): Strong evidence against the null hypothesis";
  }
  if (pValueRounded < 0.05) {
    return "Significant (p < 0.05): Evidence against the null hypothesis at α=0.05 level";
  }
  if (pValueRounded < 0.1) {
    return "Marginally significant (p < 0.1): Weak evidence against the null hypothesis";
  }
  return "Not significant (p ≥ 0.1): Insufficient evidence to reject the null hypothesis";
}

type HypothesisTestResult =
  | {
      sampleSize: number;
      sampleMean: number;
      sampleStdDev: number;
      populationStdDev: number | null;
      standardError: number;
      testStatistic: number;
      pValue: number;
      degreesOfFreedom: number | null;
      interpretation: string;
      note: string;
    }
  | { error: string; sampleSize: number };

function calculateHypothesisTestResults(
  n: number,
  sampleMean: number,
  sampleStdDev: number,
  testType: string,
  hypothesizedMean: number,
  populationStdDev: number | undefined,
): HypothesisTestResult {
  if (n < 2 || isNaN(sampleStdDev) || sampleStdDev === 0) {
    return { error: "Insufficient data or zero variance", sampleSize: n };
  }

  let stddevUsed = sampleStdDev;
  let stddevNote: string | undefined;
  if (testType === "z_test") {
    if (populationStdDev !== undefined) {
      if (!Number.isFinite(populationStdDev) || populationStdDev <= 0) {
        return {
          error: "populationStdDev must be a positive finite number",
          sampleSize: n,
        };
      }
      stddevUsed = populationStdDev;
    } else {
      stddevNote =
        "No populationStdDev provided; using sample stddev (less accurate for z-test)";
    }
  }

  const standardError = stddevUsed / Math.sqrt(n);
  if (!Number.isFinite(standardError) || standardError <= 0) {
    return {
      error: "Computed standard error must be a positive finite number",
      sampleSize: n,
    };
  }
  const testStatistic = (sampleMean - hypothesizedMean) / standardError;
  const degreesOfFreedom = n - 1;
  const pValue =
    testType === "z_test"
      ? calculateZTestPValue(testStatistic)
      : calculateTTestPValue(testStatistic, degreesOfFreedom);
  const pValueRounded = Math.round(pValue * 1e6) / 1e6;

  let noteText =
    stddevNote ?? "Two-tailed p-value calculated using numerical approximation";
  if (n < 30) {
    noteText =
      `Small sample size (n=${String(n)}): results may be less reliable. ` +
      noteText;
  }

  return {
    sampleSize: n,
    sampleMean,
    sampleStdDev,
    populationStdDev: testType === "z_test" ? (populationStdDev ?? null) : null,
    standardError,
    testStatistic,
    pValue: pValueRounded,
    degreesOfFreedom: testType === "t_test" ? degreesOfFreedom : null,
    interpretation: interpretPValue(pValueRounded),
    note: noteText,
  };
}

const DEFAULT_GROUPED_STATS_LIMIT = 100;
const MAX_GROUPED_STATS_LIMIT = 1000;

function resolveGroupedStatsLimit(limit: number | undefined): number {
  return Math.min(limit ?? DEFAULT_GROUPED_STATS_LIMIT, MAX_GROUPED_STATS_LIMIT);
}

async function fetchGroupedHypothesis(
  adapter: PostgresAdapter,
  schemaName: string,
  schemaPrefix: string,
  table: string,
  column: string,
  groupBy: string,
  whereClause: string,
  queryParams: unknown[] | undefined,
  testType: string,
  hypothesizedMean: number,
  effectiveLimit: number,
  runTest: (n: number, mean: number, stddev: number) => HypothesisTestResult,
): Promise<Record<string, unknown>> {
  const sql = `
    SELECT
      "${groupBy}" as group_key,
      COUNT("${column}") as n,
      AVG("${column}")::numeric(20,6) as mean,
      STDDEV_SAMP("${column}")::numeric(20,6) as stddev
    FROM ${schemaPrefix}"${table}"
    ${whereClause}
    GROUP BY "${groupBy}"
    ORDER BY "${groupBy}"
    LIMIT ${String(effectiveLimit + 1)}
  `;
  const result = await executeReadOnlyQuery(
    adapter,
    sql,
    ...(queryParams !== undefined && queryParams.length > 0
      ? [queryParams]
      : []),
  );
  const rawRows = result.rows ?? [];
  const truncated = rawRows.length > effectiveLimit;
  const rows = truncated ? rawRows.slice(0, effectiveLimit) : rawRows;
  const groups = rows.map((row) => ({
    groupKey: row["group_key"],
    results: runTest(
      Number(row["n"]),
      Number(row["mean"]),
      Number(row["stddev"]),
    ),
  }));
  return {
    success: true,
    table: `${schemaName}.${table}`,
    column,
    testType,
    hypothesizedMean,
    groupBy,
    groups,
    count: groups.length,
    ...(truncated ? { truncated: true } : {}),
  };
}

async function handleStatsHypothesis(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<unknown> {
  try {
    const {
      table, column, testType, hypothesizedMean, populationStdDev,
      schema, where, params: queryParams, groupBy, limit,
    } = StatsHypothesisSchema.parse(params);
    const schemaName = schema !== undefined && schema.trim() !== "" ? schema.trim() : "public";
    const schemaPrefix = `"${schemaName}".`;
    const whereClause = where ? `WHERE ${sanitizeWhereClause(where)}` : "";

    // [INVARIANT]: validateNumericColumn enforces validateIdentifier on schema/table/column before quoted SQL interpolation.
    await validateNumericColumn(adapter, table, column, schemaName);

    const resolvedHypothesizedMean =
      typeof hypothesizedMean === "number" ? hypothesizedMean : 0;
    const runTest = (
      n: number,
      sampleMean: number,
      sampleStdDev: number,
    ): HypothesisTestResult =>
      calculateHypothesisTestResults(
        n,
        sampleMean,
        sampleStdDev,
        testType,
        resolvedHypothesizedMean,
        typeof populationStdDev === "number" ? populationStdDev : undefined,
      );

    if (groupBy !== undefined) {
      validateIdentifier(groupBy);
      return await fetchGroupedHypothesis(
        adapter,
        schemaName,
        schemaPrefix,
        table,
        column,
        groupBy,
        whereClause,
        queryParams,
        testType,
        resolvedHypothesizedMean,
        resolveGroupedStatsLimit(limit),
        runTest,
      );
    }

    const result = await executeReadOnlyQuery(
      adapter,
      `SELECT COUNT("${column}") as n, AVG("${column}")::numeric(20,6) as mean, STDDEV_SAMP("${column}")::numeric(20,6) as stddev FROM ${schemaPrefix}"${table}" ${whereClause}`,
      ...(queryParams !== undefined && queryParams.length > 0
        ? [queryParams]
        : []),
    );
    const row = result.rows?.[0];
    if (!row) throw new ValidationError("No data found");

    const testResults = runTest(
      Number(row["n"]),
      Number(row["mean"]),
      Number(row["stddev"]),
    );
    if ("error" in testResults) throw new ValidationError(testResults.error);

    return {
      success: true,
      table: `${schemaName}.${table}`,
      column,
      testType,
      hypothesizedMean: resolvedHypothesizedMean,
      results: testResults,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_stats_hypothesis",
    });
  }
}

export function createStatsHypothesisTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_stats_hypothesis",
    description:
      "Perform one-sample t-test or z-test against a hypothesized mean. For z-test, provide populationStdDev (sigma) for accurate results. Use groupBy to test each group separately.",
    group: "stats",
    inputSchema: StatsHypothesisSchemaBase.partial(),
    outputSchema: HypothesisOutputSchema,
    annotations: readOnly("Hypothesis Testing"),
    icons: getToolIcons("stats", readOnly("Hypothesis Testing")),
    handler: async (params: unknown, _context: RequestContext) =>
      handleStatsHypothesis(adapter, params),
  };
}
