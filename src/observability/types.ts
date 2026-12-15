/**
 * postgres-mcp — Observability & Metrics Types (`O1`, `O2`, `O3`, `O6`)
 */

import { ErrorCategory } from "../types/error-types.js";

export type MetricErrorCategory = ErrorCategory | "historical";

const KNOWN_ERROR_CATEGORIES = new Set<string>([
  ...Object.values(ErrorCategory),
  "historical",
]);

function isMetricErrorCategory(raw: string): raw is MetricErrorCategory {
  return KNOWN_ERROR_CATEGORIES.has(raw);
}

export function normalizeMetricErrorCategory(
  raw: string | undefined,
): MetricErrorCategory {
  if (raw !== undefined && isMetricErrorCategory(raw)) {
    return raw;
  }
  return ErrorCategory.INTERNAL;
}

export interface MetricSummary {
  calls: number;
  errors: number;
  errorCategories: Record<string, number>;
  totalDurationMs: number;
  inputTokens: number;
  outputTokens: number;
  tokens: number;
  p50: number;
  p95: number;
  p99: number;
}

export interface ResourceMetricSummary {
  reads: number;
  readBytes: number;
}

export interface CacheMetricSummary {
  hits: number;
  misses: number;
  items: number;
  evictions: number;
}

export interface PoolMetricSummary {
  total: number;
  active: number;
  idle: number;
  waiting: number;
  utilizationRatio: number;
  totalQueries: number;
  connectionErrors: number;
}

export interface HttpTrafficSummary {
  rxBytes: number;
  txBytes: number;
}

export interface ServerInfoMetadata {
  version: string;
  adapter: string;
  nodeVersion: string;
  platform: string;
}

export interface PersistedToolMetricRow {
  tool: string;
  calls: number;
  errors: number;
  totalDurationMs: number;
  p50: number;
  p95: number;
  p99: number;
  inputTokens: number;
  outputTokens: number;
  categoriesJson: string | null;
}

export interface PersistedResourceMetricRow {
  uri: string;
  reads: number;
  readBytes: number;
}

export interface PersistedCacheMetricRow {
  hits: number;
  misses: number;
  items: number;
  evictions: number;
}

export interface AuditDeltaRow {
  id: number;
  requestId: string;
  tool: string;
  durationMs: number;
  success: boolean;
  inputTokens: number;
  outputTokens: number;
  errorCategory: string | undefined;
}
