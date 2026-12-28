/**
 * postgres-mcp — MetricsRegistry Stateless Helpers
 *
 * Summary assembly, pool snapshot normalization, and ref-counted local request-ID
 * deduplication helpers for `MetricsRegistry`.
 */

import type { PoolStats } from "../types/index.js";
import { ResourceMetric, ToolMetric } from "./models.js";
import type {
  CacheMetricSummary,
  HttpTrafficSummary,
  MetricSummary,
  PoolMetricSummary,
  ResourceMetricSummary,
  ServerInfoMetadata,
} from "./types.js";

const MAX_LOCAL_REQUEST_IDS = 10_000;
const MAX_TRACKED_TOOLS = 512;
const OVERFLOW_TOOL_NAME = "__other__";
const MAX_TRACKED_RESOURCES = 256;
const OVERFLOW_RESOURCE_URI = "postgres://other";

export function preRegisterToolEntries(
  tools: Map<string, ToolMetric>,
  toolNames: readonly string[],
): boolean {
  let changed = false;
  for (const name of toolNames) {
    if (tools.has(name)) continue;
    if (tools.size >= MAX_TRACKED_TOOLS) break;
    tools.set(name, new ToolMetric());
    changed = true;
  }
  return changed;
}

export function preRegisterResourceEntries(
  resources: Map<string, ResourceMetric>,
  uris: readonly string[],
): boolean {
  let changed = false;
  for (const uri of uris) {
    if (resources.has(uri)) continue;
    if (resources.size >= MAX_TRACKED_RESOURCES) break;
    resources.set(uri, new ResourceMetric());
    changed = true;
  }
  return changed;
}

export function resolveToolBucketEntry(
  tools: Map<string, ToolMetric>,
  toolName: string,
): { name: string; metric: ToolMetric } {
  let metric = tools.get(toolName);
  if (!metric) {
    if (tools.size >= MAX_TRACKED_TOOLS) {
      const overflow = tools.get(OVERFLOW_TOOL_NAME);
      if (overflow) return { name: OVERFLOW_TOOL_NAME, metric: overflow };
      metric = new ToolMetric();
      tools.set(OVERFLOW_TOOL_NAME, metric);
      return { name: OVERFLOW_TOOL_NAME, metric };
    }
    metric = new ToolMetric();
    tools.set(toolName, metric);
  }
  return { name: toolName, metric };
}

export function getOrCreateResourceEntry(
  resources: Map<string, ResourceMetric>,
  uri: string,
): ResourceMetric {
  let metric = resources.get(uri);
  if (!metric) {
    if (resources.size >= MAX_TRACKED_RESOURCES) {
      const overflow = resources.get(OVERFLOW_RESOURCE_URI);
      if (overflow) return overflow;
      metric = new ResourceMetric();
      resources.set(OVERFLOW_RESOURCE_URI, metric);
      return metric;
    }
    metric = new ResourceMetric();
    resources.set(uri, metric);
  }
  return metric;
}

export function buildToolSnapshot(
  tools: Map<string, ToolMetric>,
  activeOnly = false,
): Map<string, MetricSummary> {
  const snapshot = new Map<string, MetricSummary>();
  for (const [name, metric] of tools.entries()) {
    if (activeOnly && metric.calls === 0) continue;
    snapshot.set(name, metric.getSummary());
  }
  return snapshot;
}

export function buildResourceSnapshot(
  resources: Map<string, ResourceMetric>,
): Map<string, ResourceMetricSummary> {
  const snapshot = new Map<string, ResourceMetricSummary>();
  for (const [uri, metric] of resources.entries()) {
    snapshot.set(uri, metric.getSummary());
  }
  return snapshot;
}

function clampNonNegativeInt(v: number | undefined): number {
  return typeof v === "number" && Number.isFinite(v) && v > 0
    ? Math.trunc(v)
    : 0;
}

export function buildPoolSnapshot(
  stats: PoolStats | null,
): PoolMetricSummary | null {
  if (stats === null) return null;
  const total = clampNonNegativeInt(stats.total);
  const active = clampNonNegativeInt(stats.active);
  const rawRatio =
    total > 0 ? Math.min(1, Math.round((active / total) * 10_000) / 10_000) : 0;
  const utilizationRatio = Number.isFinite(rawRatio) ? rawRatio : 0;
  return {
    total,
    active,
    idle: clampNonNegativeInt(stats.idle),
    waiting: clampNonNegativeInt(stats.waiting),
    utilizationRatio,
    totalQueries: clampNonNegativeInt(stats.totalQueries),
    connectionErrors: clampNonNegativeInt(stats.connectionErrors),
  };
}

export function trackLocalRequestIdEntry(
  localRequestIds: Map<string, number>,
  requestId: string,
  toolName: string,
): void {
  const key = `${requestId}\0${toolName}`;
  localRequestIds.set(key, (localRequestIds.get(key) ?? 0) + 1);
  if (localRequestIds.size > MAX_LOCAL_REQUEST_IDS) {
    const oldest = localRequestIds.keys().next().value;
    if (oldest !== undefined) localRequestIds.delete(oldest);
  }
}

export function consumeLocalRequestIdEntry(
  localRequestIds: Map<string, number>,
  requestId: string,
  toolName: string,
): boolean {
  const key = `${requestId}\0${toolName}`;
  const count = localRequestIds.get(key);
  if (count === undefined || count <= 0) return false;
  if (count === 1) localRequestIds.delete(key);
  else localRequestIds.set(key, count - 1);
  return true;
}

export function buildMetricsSummary(opts: {
  tools: Map<string, ToolMetric>;
  resources: Map<string, ResourceMetric>;
  cache: CacheMetricSummary;
  pool: PoolMetricSummary | null;
  httpTraffic: HttpTrafficSummary;
  httpErrors: Map<number, number>;
  serverInfo: ServerInfoMetadata;
}): {
  tools: Record<string, MetricSummary>;
  resources: Record<string, ResourceMetricSummary>;
  cache: CacheMetricSummary;
  pool: PoolMetricSummary | null;
  httpTraffic: HttpTrafficSummary;
  httpErrors: Record<string, number>;
  serverInfo: ServerInfoMetadata;
  uptimeSeconds: number;
  timestamp: string;
} {
  const toolsSummary: Record<string, MetricSummary> = {};
  Object.setPrototypeOf(toolsSummary, null);
  for (const [name, metric] of opts.tools.entries()) {
    toolsSummary[name] = metric.getSummary();
  }
  const resourcesSummary: Record<string, ResourceMetricSummary> = {};
  Object.setPrototypeOf(resourcesSummary, null);
  for (const [uri, metric] of opts.resources.entries()) {
    resourcesSummary[uri] = metric.getSummary();
  }
  const httpErrorsSummary: Record<string, number> = {};
  Object.setPrototypeOf(httpErrorsSummary, null);
  for (const [code, count] of opts.httpErrors.entries()) {
    httpErrorsSummary[String(code)] = count;
  }

  return {
    tools: toolsSummary,
    resources: resourcesSummary,
    cache: opts.cache,
    pool: opts.pool,
    httpTraffic: opts.httpTraffic,
    httpErrors: httpErrorsSummary,
    serverInfo: opts.serverInfo,
    uptimeSeconds: Math.round(process.uptime()),
    timestamp: new Date().toISOString(),
  };
}
