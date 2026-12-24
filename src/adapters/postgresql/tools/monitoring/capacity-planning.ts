/**
 * PostgreSQL Monitoring — Capacity Planning
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import type {
  ToolDefinition,
  RequestContext,
} from "../../../../types/index.js";
import { readOnly } from "../../../../utils/annotations.js";
import { asNumber, asString } from "../../../../utils/type-guards.js";
import { formatHandlerErrorResponse } from "../core/error-helpers.js";
import { getToolIcons } from "../../../../utils/icons.js";
import {
  CapacityPlanningSchemaBase,
  CapacityPlanningSchema,
  CapacityPlanningOutputSchema,
} from "../../schemas/index.js";

// =============================================================================
// pg_capacity_planning
// =============================================================================

function getEstimationQuality(daysOfData: number): string {
  if (daysOfData < 1) return "Low confidence - less than 1 day of data";
  if (daysOfData < 7) return "Moderate confidence - less than 1 week of data";
  if (daysOfData < 30) return "Good confidence - more than 1 week of data";
  return "High confidence - more than 30 days of data";
}

function buildCapacityRecommendations(
  projectedTotalBytes: number,
  currentConnections: number,
  maxConnections: number,
  daysOfData: number,
): string[] {
  const recommendations: string[] = [];
  if (projectedTotalBytes > 100 * 1024 * 1024 * 1024) {
    recommendations.push(
      "Consider archiving old data or implementing table partitioning",
    );
  }
  if (currentConnections > maxConnections * 0.7) {
    recommendations.push(
      "Connection usage is high, consider increasing max_connections",
    );
  }
  if (daysOfData < 7) {
    recommendations.push(
      "Wait for more data accumulation for more accurate projections",
    );
  }
  return recommendations;
}

async function fetchCapacityInputs(adapter: PostgresAdapter): Promise<{
  dbSizeRow: Record<string, unknown> | undefined;
  tableData: Record<string, unknown> | undefined;
  connData: Record<string, unknown> | undefined;
  ageData: Record<string, unknown> | undefined;
}> {
  const [dbSize, tableStats, connStats, statsAge] = await Promise.all([
    adapter.executeQuery(`
      SELECT
          pg_database_size(current_database()) as current_size_bytes,
          pg_size_pretty(pg_database_size(current_database())) as current_size
    `),
    adapter.executeQuery(`
      SELECT
          count(*) as table_count,
          sum(n_live_tup) as total_rows,
          sum(n_tup_ins) as total_inserts,
          sum(n_tup_del) as total_deletes
      FROM pg_stat_user_tables
    `),
    adapter.executeQuery(`
      SELECT
          current_setting('max_connections')::int as max_connections,
          count(*) as current_connections
      FROM pg_stat_activity
      WHERE backend_type = 'client backend' AND datname = current_database()
    `),
    adapter.executeQuery(`
      SELECT
          COALESCE(
              (SELECT stats_reset FROM pg_stat_database WHERE datname = current_database()),
              pg_postmaster_start_time()
          ) as stats_since,
          EXTRACT(EPOCH FROM (now() - COALESCE(
              (SELECT stats_reset FROM pg_stat_database WHERE datname = current_database()),
              pg_postmaster_start_time()
          ))) / 86400.0 as days_of_data
    `),
  ]);
  return {
    dbSizeRow: dbSize.rows?.[0],
    tableData: tableStats.rows?.[0],
    connData: connStats.rows?.[0],
    ageData: statsAge.rows?.[0],
  };
}

async function handleCapacityPlanning(
  adapter: PostgresAdapter,
  params: unknown,
): Promise<Record<string, unknown>> {
  const parsed = CapacityPlanningSchema.parse(params ?? {});
  const projectionDays = parsed.projectionDays;
  const { dbSizeRow, tableData, connData, ageData } =
    await fetchCapacityInputs(adapter);

  const currentBytes = Number(dbSizeRow?.["current_size_bytes"] ?? 0);
  const totalInserts = Number(tableData?.["total_inserts"] ?? 0);
  const totalDeletes = Number(tableData?.["total_deletes"] ?? 0);
  const netRowGrowth = totalInserts - totalDeletes;

  const totalRows = Number(tableData?.["total_rows"] ?? 1);
  const avgRowSize = currentBytes / Math.max(totalRows, 1);

  const daysOfData = Number(ageData?.["days_of_data"] ?? 1);
  const dailyRowGrowth = daysOfData > 0.01 ? netRowGrowth / daysOfData : 0;
  const dailyGrowthBytes = dailyRowGrowth * avgRowSize;
  const projectedGrowthBytes = dailyGrowthBytes * projectionDays;
  const projectedTotalBytes = currentBytes + projectedGrowthBytes;

  const coercedDbSize = dbSizeRow
    ? {
        current_size_bytes: asNumber(dbSizeRow["current_size_bytes"]),
        current_size: asString(dbSizeRow["current_size"]),
      }
    : undefined;

  const currentConns = Number(connData?.["current_connections"] ?? 0);
  const maxConns = Number(connData?.["max_connections"] ?? 0);

  return {
    success: true,
    current: {
      databaseSize: coercedDbSize,
      tableCount: asNumber(tableData?.["table_count"]),
      totalRows: asNumber(tableData?.["total_rows"]),
      connections: `${String(currentConns)}/${String(maxConns)}`,
    },
    growth: {
      totalInserts: asNumber(tableData?.["total_inserts"]),
      totalDeletes: asNumber(tableData?.["total_deletes"]),
      netRowGrowth,
      daysOfData: parseFloat(daysOfData.toFixed(1)),
      statsSince: ageData?.["stats_since"],
      estimatedDailyRowGrowth: Math.round(dailyRowGrowth),
      estimatedDailyGrowthBytes: Math.round(dailyGrowthBytes),
      estimationQuality: getEstimationQuality(daysOfData),
    },
    projection: {
      days: projectionDays,
      projectedSizeBytes: Math.round(projectedTotalBytes),
      projectedSizePretty: `${(projectedTotalBytes / (1024 * 1024 * 1024)).toFixed(2)} GB`,
      growthPercentage:
        currentBytes > 0
          ? parseFloat(((projectedGrowthBytes / currentBytes) * 100).toFixed(1))
          : 0.0,
    },
    recommendations: buildCapacityRecommendations(
      projectedTotalBytes,
      currentConns,
      Number(connData?.["max_connections"] ?? 100),
      daysOfData,
    ),
  };
}

export function createCapacityPlanningTool(
  adapter: PostgresAdapter,
): ToolDefinition {
  return {
    name: "pg_capacity_planning",
    description:
      "Analyze database growth trends and provide capacity planning forecasts. Note: Growth estimates are based on pg_stat_user_tables counters since last stats reset; accuracy depends on how long stats have been accumulating.",
    group: "monitoring",
    inputSchema: CapacityPlanningSchemaBase,
    outputSchema: CapacityPlanningOutputSchema,
    annotations: readOnly("Capacity Planning"),
    icons: getToolIcons("monitoring", readOnly("Capacity Planning")),
    handler: async (params: unknown, _context: RequestContext) => {
      try {
        return await handleCapacityPlanning(adapter, params);
      } catch (err) {
        return formatHandlerErrorResponse(err, {
          tool: "pg_capacity_planning",
        });
      }
    },
  };
}
