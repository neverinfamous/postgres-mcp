/**
 * postgres-mcp - Performance Core Output Schemas
 *
 * Output validation schemas for explain, stats, locks, bloat, cache, and plan compare tools.
 */

import { z } from "zod";
import { ErrorResponseFields } from "./error-response-fields.js";

// Common schema for explain plan output
export const ExplainOutputSchema = z
  .object({
    plan: z.unknown().optional().describe("Query execution plan"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

// pg_index_stats
export const IndexStatsOutputSchema = z
  .object({
    indexes: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Index statistics"),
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

// pg_table_stats
export const TableStatsOutputSchema = z
  .object({
    tables: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Table statistics"),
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

// pg_stat_statements
export const StatStatementsOutputSchema = z
  .object({
    statements: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Query statistics"),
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

// pg_stat_activity
export const StatActivityOutputSchema = z
  .object({
    connections: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Active connections"),
    count: z.number().optional().describe("Number of connections"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether results were truncated"),
    backgroundWorkers: z
      .number()
      .optional()
      .describe("Number of filtered background worker processes"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

// pg_locks
export const LocksOutputSchema = z
  .object({
    locks: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Lock information"),
    count: z.number().optional().describe("Number of locks returned"),
    truncated: z
      .boolean()
      .optional()
      .describe("Whether results were truncated"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

// pg_bloat_check
export const BloatCheckOutputSchema = z
  .object({
    tables: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Tables with bloat"),
    count: z.number().optional().describe("Number of tables with bloat"),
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

// pg_cache_hit_ratio
export const CacheHitRatioOutputSchema = z
  .object({
    heap_read: z
      .number()
      .nullable()
      .optional()
      .describe("Heap blocks read from disk"),
    heap_hit: z
      .number()
      .nullable()
      .optional()
      .describe("Heap blocks hit in cache"),
    cache_hit_ratio: z
      .number()
      .nullable()
      .optional()
      .describe("Cache hit ratio percentage"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

// pg_seq_scan_tables
export const SeqScanTablesOutputSchema = z
  .object({
    tables: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Tables with sequential scans"),
    count: z.number().optional().describe("Number of tables"),
    minScans: z.number().optional().describe("Minimum scan threshold used"),
    hint: z.string().optional().describe("Recommendation hint"),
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

// pg_index_recommendations
export const IndexRecommendationsOutputSchema = z
  .object({
    queryAnalysis: z
      .boolean()
      .optional()
      .describe("Whether query was analyzed"),
    recommendations: z
      .array(z.record(z.string(), z.unknown()))
      .optional()
      .describe("Index recommendations"),
    hypopgAvailable: z
      .boolean()
      .optional()
      .describe("HypoPG extension available"),
    baselineCost: z
      .number()
      .nullable()
      .optional()
      .describe("Baseline query cost"),
    hint: z.string().optional().describe("Recommendation hint"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

// pg_query_plan_compare
export const QueryPlanCompareOutputSchema = z
  .object({
    query1: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Query 1 plan metrics"),
    query2: z
      .record(z.string(), z.unknown())
      .optional()
      .describe("Query 2 plan metrics"),
    analysis: z
      .object({
        costDifference: z
          .number()
          .nullable()
          .describe("Cost difference between plans"),
        recommendation: z.string().describe("Comparison recommendation"),
      })
      .optional()
      .describe("Plan comparison analysis"),
    fullPlans: z
      .object({
        plan1: z.unknown().optional().describe("Full plan for query 1"),
        plan2: z.unknown().optional().describe("Full plan for query 2"),
      })
      .optional()
      .describe("Full execution plans"),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);

// pg_performance_baseline
export const PerformanceBaselineOutputSchema = z
  .object({
    name: z.string().optional().describe("Baseline name"),
    timestamp: z.string().optional().describe("Capture timestamp"),
    metrics: z
      .object({
        cache: z
          .record(z.string(), z.unknown())
          .nullable()
          .describe("Cache metrics"),
        tables: z
          .record(z.string(), z.unknown())
          .nullable()
          .describe("Table metrics"),
        indexes: z
          .record(z.string(), z.unknown())
          .nullable()
          .describe("Index metrics"),
        connections: z
          .record(z.string(), z.unknown())
          .nullable()
          .describe("Connection metrics"),
        databaseSize: z
          .record(z.string(), z.unknown())
          .nullable()
          .describe("Database size"),
      })
      .optional(),
    success: z.boolean().optional().describe("Whether operation succeeded"),
    error: z.string().optional().describe("Error message if failed"),
  })
  .extend(ErrorResponseFields.shape);
