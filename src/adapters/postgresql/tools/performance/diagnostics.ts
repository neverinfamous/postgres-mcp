/**
 * PostgreSQL Performance Tools - Database Diagnostics
 *
 * Consolidates key performance metrics into a single actionable report:
 * slow queries, blocking locks, connection pressure, cache hit ratio,
 * disk usage, and top tables by size/activity.
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";

import { readOnlySensitive } from "../../../../utils/annotations.js";
import { getToolIcons } from "../../../../utils/icons.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { validateIdentifier } from "../../../../utils/identifiers.js";
import { ValidationError } from "../../../../types/errors.js";
import {
  DiagnoseOutputSchema,
  DiagnoseInputSchemaBase,
  DiagnoseInputSchema,
} from "../../schemas/index.js";
import {
  assertDiagnoseSchemaExists,
  diagnoseBlockingLocks,
  diagnoseCacheHitRatio,
  diagnoseConnectionPressure,
  diagnoseDiskUsage,
  diagnoseSlowQueries,
  diagnoseTopTables,
  statusWeight,
  type HealthRating,
} from "./diagnostics-sections.js";

async function handleDiagnose(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  try {
    const parsed = DiagnoseInputSchema.safeParse(params);
    if (!parsed.success) {
      throw new ValidationError(
        `Validation error: ${parsed.error.issues.map((i) => i.message).join("; ")}`,
      );
    }
    const schema = parsed.data.schema;
    const topN = Math.max(1, Math.min(100, parsed.data.topN ?? 5));
    if (schema) {
      validateIdentifier(schema);
    }
    const [
      slowQueries,
      blockingLocks,
      connectionPressure,
      cacheHitRatio,
      diskUsage,
      topTables,
    ] = await Promise.all([
      diagnoseSlowQueries(adapter),
      diagnoseBlockingLocks(adapter),
      diagnoseConnectionPressure(adapter),
      diagnoseCacheHitRatio(adapter),
      diagnoseDiskUsage(adapter),
      diagnoseTopTables(adapter, topN, schema),
    ]);
    if (
      schema &&
      topTables.data.bySize.length === 0 &&
      topTables.data.byActivity.length === 0
    ) {
      await assertDiagnoseSchemaExists(adapter, schema);
    }
    // [INTENT]: Exclude `diskUsage` (always "healthy") so it does not skew the overallScore average.
    const sections = [
      slowQueries,
      blockingLocks,
      connectionPressure,
      cacheHitRatio,
      topTables,
    ];
    const overallScore = Math.round(
      sections.reduce((sum, s) => sum + statusWeight[s.status], 0) /
        sections.length,
    );
    const overallStatus: HealthRating =
      overallScore >= 90
        ? "healthy"
        : overallScore >= 60
          ? "warning"
          : "critical";
    const allRecommendations = sections.flatMap((s) => s.recommendations);
    return {
      success: true as const,
      sections: {
        slowQueries,
        blockingLocks,
        connectionPressure,
        cacheHitRatio,
        diskUsage,
        topTables,
      },
      overallScore,
      overallStatus,
      totalRecommendations: allRecommendations.length,
      allRecommendations,
    };
  } catch (error: unknown) {
    return formatHandlerErrorResponse(error, {
      tool: "pg_diagnose_database_performance",
    });
  }
}

export function createDiagnoseTool(adapter: PostgresAdapter): ToolDefinition {
  return {
    name: "pg_diagnose_database_performance",
    description:
      "Consolidates key performance metrics into a single actionable report: " +
      "slow queries, blocking locks, connection pressure, cache hit ratio, " +
      "disk usage, and top tables by size and activity. Returns per-section " +
      "health ratings and recommendations with an overall health score.",
    inputSchema: DiagnoseInputSchemaBase,
    outputSchema: DiagnoseOutputSchema,
    group: "performance",
    annotations: readOnlySensitive("Diagnose Database Performance"),
    icons: getToolIcons(
      "performance",
      readOnlySensitive("Diagnose Database Performance"),
    ),
    handler: (params: unknown, _context: RequestContext) =>
      handleDiagnose(adapter, params),
  };
}
