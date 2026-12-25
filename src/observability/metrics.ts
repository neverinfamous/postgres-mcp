/**
 * postgres-mcp — MetricsRegistry
 *
 * Central telemetry registry coordinating per-tool call/error/latency/token
 * aggregators, resource read counters & byte totals, schema cache metrics,
 * live `pg.Pool` telemetry, HTTP transport traffic, `@opentelemetry/api`
 * `gen_ai.server.*` instruments, `SystemDb` snapshot persistence & same-OS
 * watermark sync, Split-Path `:ro` JSONL delta tailing, and cached Prometheus
 * text exposition.
 */

import type { PoolStats } from "../types/index.js";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import { VERSION } from "../utils/version.js";
import {
  CacheMetric,
  HttpErrorMetric,
  HttpTrafficMetric,
  ResourceMetric,
  ToolMetric,
} from "./models.js";
import { createOtelMetricsBundle } from "./otel-instruments.js";
import {
  formatPrometheusRuntimeTail,
  formatPrometheusStaticPrefix,
} from "./prometheus.js";
import type { SystemDb } from "./system-db.js";
import type { JsonlDeltaLoader } from "./jsonl-loader.js";
import type {
  CacheMetricSummary,
  HttpTrafficSummary,
  MetricSummary,
  PoolMetricSummary,
  ResourceMetricSummary,
  ServerInfoMetadata,
} from "./types.js";

const MAX_LOCAL_REQUEST_IDS = 10_000;
const DEFAULT_FLUSH_INTERVAL_MS = 30_000;
const DEFAULT_SYNC_INTERVAL_MS = 5_000;

export type PoolStatsProvider = () => PoolStats | null;

export class MetricsRegistry {
  private readonly tools = new Map<string, ToolMetric>();
  private readonly resources = new Map<string, ResourceMetric>();
  private readonly cache = new CacheMetric();
  private readonly httpTraffic = new HttpTrafficMetric();
  private readonly httpErrors = new HttpErrorMetric();
  private readonly otel = createOtelMetricsBundle();
  private readonly serverInfo: ServerInfoMetadata = {
    version: VERSION,
    adapter: "postgresql",
    nodeVersion: process.version,
    platform: process.platform,
  };
  private poolStatsProvider: PoolStatsProvider | null = null;
  private systemDb: SystemDb | null = null;
  private jsonlLoader: JsonlDeltaLoader | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private maxSeenAuditId = 0;
  private lastFlushedAuditId = 0;
  private readonly localRequestIds = new Map<string, number>();

  // [INVARIANT]: `preRegisterTools`/`preRegisterResources` bump only `prefixVersion`
  // to invalidate the cached Prometheus static prefix without marking the registry
  // dirty for `SystemDb` flushes. `toPrometheus()` sums `dirtyVersion + prefixVersion`
  // so neither counter can be collapsed or omitted safely.
  private dirtyVersion = 0;
  private prefixVersion = 0;
  private lastFlushedVersion = 0;
  private cachedPrefixVersion = -1;
  private cachedPrefixText = "";

  setPoolStatsProvider(provider: PoolStatsProvider | null): void {
    this.poolStatsProvider = provider;
  }

  setSystemDb(systemDb: SystemDb): void {
    this.systemDb = systemDb;
    this.hydrateFromSystemDb();
    if (this.flushTimer !== null) clearInterval(this.flushTimer);
    this.flushTimer = setInterval(() => {
      this.flushToDb();
    }, DEFAULT_FLUSH_INTERVAL_MS);
    this.flushTimer.unref();

    if (this.syncTimer !== null) clearInterval(this.syncTimer);
    this.syncTimer = setInterval(() => {
      this.syncFromDb();
    }, DEFAULT_SYNC_INTERVAL_MS);
    this.syncTimer.unref();
  }

  /**
   * Enable Split-Path `:ro` JSONL delta syncing (used by containerized
   * `postgres-mcp-exporter` reading Windows host `mcp-audit.jsonl` over WSL2 `9p`
   * without touching host SQLite WAL `-shm` files).
   */
  enableJsonlDeltaSync(loader: JsonlDeltaLoader): void {
    this.jsonlLoader = loader;
    this.syncFromJsonl();
    if (this.syncTimer !== null) clearInterval(this.syncTimer);
    this.syncTimer = setInterval(() => {
      this.syncFromJsonl();
    }, DEFAULT_SYNC_INTERVAL_MS);
    this.syncTimer.unref();
  }

  // [INTENT]: Ref-counted NUL-delimited deduplication so syncFromDb() skips audit rows already recorded in-process via recordToolCall().
  trackLocalRequestId(requestId: string, toolName: string): void {
    const key = `${requestId}\0${toolName}`;
    this.localRequestIds.set(key, (this.localRequestIds.get(key) ?? 0) + 1);
    if (this.localRequestIds.size > MAX_LOCAL_REQUEST_IDS) {
      const oldest = this.localRequestIds.keys().next().value;
      if (oldest !== undefined) this.localRequestIds.delete(oldest);
    }
  }

  private consumeLocalRequestId(requestId: string, toolName: string): boolean {
    const key = `${requestId}\0${toolName}`;
    const count = this.localRequestIds.get(key);
    if (count === undefined || count <= 0) return false;
    if (count === 1) this.localRequestIds.delete(key);
    else this.localRequestIds.set(key, count - 1);
    return true;
  }

  flushToDb(): void {
    if (!this.systemDb?.isReady()) return;
    if (this.maxSeenAuditId > 0 || this.localRequestIds.size > 0) {
      this.syncFromDb();
    }
    if (
      this.dirtyVersion === this.lastFlushedVersion &&
      this.maxSeenAuditId === this.lastFlushedAuditId
    ) {
      return;
    }
    try {
      this.systemDb.saveMetricsSnapshot(
        this.getToolSnapshot(true),
        this.getResourceSnapshot(),
        this.getCacheSnapshot(),
        this.maxSeenAuditId,
      );
      this.lastFlushedVersion = this.dirtyVersion;
      this.lastFlushedAuditId = this.maxSeenAuditId;
    } catch (err: unknown) {
      logger.warn("Failed to flush metrics snapshot to SystemDb", {
        error: sanitizeLogText(err instanceof Error ? err.message : String(err)),
      });
    }
  }

  syncFromDb(): void {
    if (!this.systemDb?.isReady()) return;
    try {
      const rows = this.systemDb.queryAuditDeltaRows(this.maxSeenAuditId, 1000);
      for (const row of rows) {
        if (row.id > this.maxSeenAuditId) this.maxSeenAuditId = row.id;
        if (this.consumeLocalRequestId(row.requestId, row.tool)) continue;
        this.getOrCreateTool(row.tool).record(
          row.durationMs,
          row.success,
          row.inputTokens,
          row.outputTokens,
          row.errorCategory,
        );
        this.dirtyVersion++;
      }
    } catch (err: unknown) {
      logger.warn("Failed to sync audit deltas from SystemDb", {
        error: sanitizeLogText(err instanceof Error ? err.message : String(err)),
      });
    }
  }

  syncFromJsonl(): void {
    if (this.jsonlLoader === null) return;
    try {
      const entries = this.jsonlLoader.readNewEntries();
      for (const entry of entries) {
        this.getOrCreateTool(entry.tool).record(
          entry.durationMs,
          entry.success,
          entry.inputTokens,
          entry.outputTokens,
          entry.errorCategory,
        );
        this.dirtyVersion++;
      }
    } catch (err: unknown) {
      logger.warn("Failed to sync Split-Path JSONL audit deltas", {
        error: sanitizeLogText(err instanceof Error ? err.message : String(err)),
      });
    }
  }

  close(): void {
    if (this.flushTimer !== null) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.syncTimer !== null) {
      clearInterval(this.syncTimer);
      this.syncTimer = null;
    }
    this.flushToDb();
    this.systemDb = null;
    this.jsonlLoader = null;
  }

  reset(): void {
    this.tools.clear();
    this.resources.clear();
    this.cache.reset();
    this.httpTraffic.reset();
    this.httpErrors.reset();
    this.localRequestIds.clear();
    this.maxSeenAuditId = 0;
    this.lastFlushedAuditId = 0;
    this.dirtyVersion++;
    this.prefixVersion++;
    this.lastFlushedVersion = this.dirtyVersion;
    this.cachedPrefixVersion = -1;
  }

  preRegisterTools(toolNames: readonly string[]): void {
    let changed = false;
    for (const name of toolNames) {
      if (!this.tools.has(name)) {
        this.tools.set(name, new ToolMetric());
        changed = true;
      }
    }
    if (changed) this.prefixVersion++;
  }

  preRegisterResources(uris: readonly string[]): void {
    let changed = false;
    for (const uri of uris) {
      if (!this.resources.has(uri)) {
        this.resources.set(uri, new ResourceMetric());
        changed = true;
      }
    }
    if (changed) this.prefixVersion++;
  }

  recordToolCall(
    toolName: string,
    durationMs: number,
    success: boolean,
    inputTokens = 0,
    outputTokens = 0,
    errorCategory?: string,
  ): void {
    this.getOrCreateTool(toolName).record(
      durationMs,
      success,
      inputTokens,
      outputTokens,
      errorCategory,
    );
    this.otel.recordToolCall(
      toolName,
      durationMs,
      success,
      inputTokens,
      outputTokens,
    );
    this.dirtyVersion++;
  }

  recordResourceRead(uri: string, bytes = 0): void {
    const metric = this.getOrCreateResource(uri);
    metric.record();
    if (bytes > 0) metric.recordBytes(bytes);
    this.dirtyVersion++;
  }

  recordResourceReadBytes(uri: string, bytes: number): void {
    this.getOrCreateResource(uri).recordBytes(bytes);
    this.dirtyVersion++;
  }

  recordCacheHit(): void {
    this.cache.recordHit();
    this.dirtyVersion++;
  }

  recordCacheMiss(): void {
    this.cache.recordMiss();
    this.dirtyVersion++;
  }

  recordCacheEviction(count = 1): void {
    this.cache.recordEviction(count);
    this.dirtyVersion++;
  }

  setCacheItems(count: number): void {
    if (this.cache.items !== count) {
      this.cache.setItems(count);
      this.dirtyVersion++;
    }
  }

  recordHttpTraffic(rxBytes: number, txBytes: number): void {
    this.httpTraffic.record(rxBytes, txBytes);
  }

  recordHttpError(statusCode: number): void {
    this.httpErrors.record(statusCode);
  }

  getToolSnapshot(activeOnly = false): Map<string, MetricSummary> {
    const snapshot = new Map<string, MetricSummary>();
    for (const [name, metric] of this.tools.entries()) {
      if (activeOnly && metric.calls === 0) continue;
      snapshot.set(name, metric.getSummary());
    }
    return snapshot;
  }

  getResourceSnapshot(): Map<string, ResourceMetricSummary> {
    const snapshot = new Map<string, ResourceMetricSummary>();
    for (const [uri, metric] of this.resources.entries()) {
      snapshot.set(uri, metric.getSummary());
    }
    return snapshot;
  }

  getCacheSnapshot(): CacheMetricSummary {
    return this.cache.getSummary();
  }

  getPoolSnapshot(): PoolMetricSummary | null {
    if (this.poolStatsProvider === null) return null;
    const stats = this.poolStatsProvider();
    if (stats === null) return null;
    const utilizationRatio =
      stats.total > 0
        ? Math.round((stats.active / stats.total) * 10_000) / 10_000
        : 0;
    return {
      total: stats.total,
      active: stats.active,
      idle: stats.idle,
      waiting: stats.waiting,
      utilizationRatio,
      totalQueries: stats.totalQueries,
      connectionErrors: stats.connectionErrors ?? 0,
    };
  }

  getHttpTrafficSnapshot(): HttpTrafficSummary {
    return this.httpTraffic.getSummary();
  }

  getHttpErrorSnapshot(): Map<number, number> {
    return this.httpErrors.getSnapshot();
  }

  getServerInfoSnapshot(): ServerInfoMetadata {
    return { ...this.serverInfo };
  }

  getSummary(): {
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
    for (const [name, metric] of this.tools.entries()) {
      toolsSummary[name] = metric.getSummary();
    }
    const resourcesSummary: Record<string, ResourceMetricSummary> = {};
    Object.setPrototypeOf(resourcesSummary, null);
    for (const [uri, metric] of this.resources.entries()) {
      resourcesSummary[uri] = metric.getSummary();
    }
    const httpErrorsSummary: Record<string, number> = {};
    Object.setPrototypeOf(httpErrorsSummary, null);
    for (const [code, count] of this.httpErrors.getSnapshot().entries()) {
      httpErrorsSummary[String(code)] = count;
    }

    return {
      tools: toolsSummary,
      resources: resourcesSummary,
      cache: this.getCacheSnapshot(),
      pool: this.getPoolSnapshot(),
      httpTraffic: this.httpTraffic.getSummary(),
      httpErrors: httpErrorsSummary,
      serverInfo: this.getServerInfoSnapshot(),
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  }

  toPrometheus(): string {
    const currentPrefixVersion = this.dirtyVersion + this.prefixVersion;
    if (this.cachedPrefixVersion !== currentPrefixVersion) {
      this.cachedPrefixText = formatPrometheusStaticPrefix(this);
      this.cachedPrefixVersion = currentPrefixVersion;
    }
    const tail = formatPrometheusRuntimeTail(this);
    return this.cachedPrefixText.length > 0
      ? `${this.cachedPrefixText}\n${tail}`
      : tail;
  }

  private hydrateFromSystemDb(): void {
    if (!this.systemDb?.isReady()) return;
    try {
      const hadPendingChanges = this.dirtyVersion !== this.lastFlushedVersion;
      const { tools, resources, cache, maxAuditId } =
        this.systemDb.loadLatestMetricsSnapshot();
      this.maxSeenAuditId = maxAuditId;
      this.lastFlushedAuditId = maxAuditId;
      for (const row of tools) {
        this.getOrCreateTool(row.tool).restoreFromSnapshot(row);
      }
      for (const row of resources) {
        this.getOrCreateResource(row.uri).restore(row.reads, row.readBytes);
      }
      if (cache !== null) {
        this.cache.restore(cache);
      }
      this.dirtyVersion++;
      // Preserve dirty flag if early calls arrived before setSystemDb() attached
      if (!hadPendingChanges) {
        this.lastFlushedVersion = this.dirtyVersion;
      }
    } catch (err: unknown) {
      logger.warn("Failed to hydrate historical metrics from SystemDb", {
        error: sanitizeLogText(
          err instanceof Error ? err.message : String(err),
        ),
      });
    }
  }

  private getOrCreateTool(toolName: string): ToolMetric {
    let metric = this.tools.get(toolName);
    if (!metric) {
      metric = new ToolMetric();
      this.tools.set(toolName, metric);
    }
    return metric;
  }

  private getOrCreateResource(uri: string): ResourceMetric {
    let metric = this.resources.get(uri);
    if (!metric) {
      metric = new ResourceMetric();
      this.resources.set(uri, metric);
    }
    return metric;
  }
}

export const metrics = new MetricsRegistry();
