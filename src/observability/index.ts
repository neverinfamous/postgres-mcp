/**
 * postgres-mcp — Observability Barrel Export
 */

export { MetricsRegistry, metrics } from "./metrics.js";
export {
  SystemDb,
  mapSqliteRowToAuditEntry,
  type AuditSearchFilters,
  type SystemDbConfig,
} from "./system-db.js";
export { escapePromLabel, formatPrometheus } from "./prometheus.js";
export { getMeter } from "./tracing.js";
export {
  createOtelMetricsBundle,
  type OtelMetricsBundle,
} from "./otel-instruments.js";
export type {
  AuditDeltaRow,
  CacheMetricSummary,
  HttpTrafficSummary,
  MetricErrorCategory,
  MetricSummary,
  PoolMetricSummary,
  ResourceMetricSummary,
  ServerInfoMetadata,
} from "./types.js";
