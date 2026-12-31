/**
 * postgres-mcp - Performance Diagnostic Output Schemas
 *
 * Output validation schemas for pool optimization, partitioning, index hygiene,
 * vacuum, diagnostics, and anomaly detection tools.
 */

import { z } from "zod";
import { ErrorResponseFields } from "./error-response-fields.js";

// pg_connection_pool_optimize
export const ConnectionPoolOptimizeOutputSchema = z
  .object({
    current: z
      .record(z.string(), z.unknown())
      .nullable()
      .optional()
      .describe("Current connection stats"),
    config: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Connection settings"),
    waitEvents: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Wait event statistics"),
    recommendations: z
      .array(z.string())
      .optional()
      .describe("Optimization recommendations"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

// pg_partition_strategy_suggest
export const PartitionStrategySuggestOutputSchema = z
  .object({
    table: z.string().optional().describe("Table analyzed"),
    tableStats: z
      .record(z.string(), z.unknown())
      .nullable()
      .optional()
      .describe("Table statistics"),
    tableSize: z
      .record(z.string(), z.unknown())
      .nullable()
      .optional()
      .describe("Table size info"),
    partitioningRecommended: z
      .boolean()
      .optional()
      .describe("Whether partitioning is recommended"),
    reason: z.string().optional().describe("Reason for recommendation"),
    suggestions: z
      .array(
        z.object({
          strategy: z.string().describe("Partition strategy type"),
          column: z.string().describe("Recommended partition column"),
          reason: z.string().describe("Reason for suggestion"),
        }),
      )
      .optional()
      .describe("Partition strategy suggestions"),
    note: z.string().optional().describe("Additional guidance"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

// pg_unused_indexes (supports both summary and list modes)
export const UnusedIndexesOutputSchema = z
  .object({
    unusedIndexes: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Unused indexes"),
    summary: z.boolean().optional().describe("Summary mode indicator"),
    bySchema: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Summary by schema"),
    totalCount: z.number().optional().describe("Total unused indexes"),
    totalSizeBytes: z.number().optional().describe("Total size in bytes"),
    count: z.number().optional().describe("Number of indexes returned"),
    hint: z.string().optional().describe("Guidance hint"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether results were truncated"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

// pg_duplicate_indexes
export const DuplicateIndexesOutputSchema = z
  .object({
    duplicateIndexes: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Duplicate index pairs"),
    count: z.number().optional().describe("Number of duplicate pairs"),
    hint: z.string().optional().describe("Guidance hint"),
    totalCount: z.number().optional().describe("Total pairs if truncated"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether results were truncated"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

// pg_vacuum_stats
export const VacuumStatsOutputSchema = z
  .object({
    tables: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Vacuum statistics per table"),
    count: z.number().optional().describe("Number of items returned"),
    totalCount: z
      .number()
      .optional()
      .describe("Total count if results truncated"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether results were truncated"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

export const QueryPlanStatsOutputSchema = z
  .object({
    queryPlanStats: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Query plan statistics"),
    count: z.number().optional().describe("Number of queries"),
    hint: z.string().optional().describe("Interpretation hint"),
    totalCount: z.number().optional().describe("Total if truncated"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether results were truncated"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

// pg_diagnose_database_performance
export const DiagnoseOutputSchema = z
  .object({
    sections: z
      .object({
        slowQueries: z.record(z.string(), z.unknown()),
        blockingLocks: z.record(z.string(), z.unknown()),
        connectionPressure: z.record(z.string(), z.unknown()),
        cacheHitRatio: z.record(z.string(), z.unknown()),
        diskUsage: z.record(z.string(), z.unknown()),
        topTables: z.record(z.string(), z.unknown()),
      })
      .optional()
      .describe("Per-section diagnostic results"),
    overallScore: z
      .number()
      .optional()
      .describe("Aggregate health score (0-100)"),
    overallStatus: z
      .enum(["healthy", "warning", "critical"])
      .optional()
      .describe("Overall health status"),
    totalRecommendations: z
      .number()
      .optional()
      .describe("Total recommendation count"),
    allRecommendations: z
      .array(z.string())
      .optional()
      .describe("All recommendations across sections"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

// pg_detect_query_anomalies
export const DetectQueryAnomaliesOutputSchema = z
  .object({
    anomalies: z.array(z.record(z.string(), z.unknown())).optional(),
    riskLevel: z.enum(["low", "moderate", "high", "critical"]).optional(),
    totalAnalyzed: z.number().optional(),
    anomalyCount: z.number().optional(),
    truncated: z.boolean().optional().describe("Whether results were truncated"),
    summary: z.string().optional(),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

// pg_detect_bloat_risk
export const DetectBloatRiskOutputSchema = z
  .object({
    tables: z.array(z.record(z.string(), z.unknown())).optional(),
    highRiskCount: z.number().optional(),
    totalAnalyzed: z.number().optional(),
    truncated: z.boolean().optional().describe("Whether results were truncated"),
    summary: z.string().optional(),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

// pg_detect_connection_spike
export const DetectConnectionSpikeOutputSchema = z
  .object({
    totalConnections: z.number().optional(),
    maxConnections: z.number().optional(),
    usagePercent: z.number().optional(),
    byState: z.array(z.record(z.string(), z.unknown())).optional(),
    concentrations: z.array(z.record(z.string(), z.unknown())).optional(),
    warnings: z.array(z.string()).optional(),
    riskLevel: z.enum(["low", "moderate", "high", "critical"]).optional(),
    summary: z.string().optional(),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);
