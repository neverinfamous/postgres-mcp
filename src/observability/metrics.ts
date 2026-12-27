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
  buildMetricsSummary,
  buildPoolSnapshot,
  consumeLocalRequestIdEntry,
  trackLocalRequestIdEntry,
} from "./metrics-helpers.js";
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

const MAX_TRACKED_TOOLS = 512;
const OVERFLOW_TOOL_NAME = "__other__";
const MAX_TRACKED_RESOURCES = 256;
const OVERFLOW_RESOURCE_URI = "postgres://other";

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
    trackLocalRequestIdEntry(this.localRequestIds, requestId, toolName);
  }

  flushToDb(): void {
    if (!this.systemDb?.isReady()) return;
    // [INVARIANT]: Sync sibling audit rows on dirty non-tool flushes even when
    // maxSeenAuditId === 0, otherwise saveMetricsSnapshot(..., 0) falls back to
    // MAX(id) and skips unsynced sibling rows on subsequent restarts.
    if (
      this.maxSeenAuditId > 0 ||
      this.localRequestIds.size > 0 ||
      this.dirtyVersion !== this.lastFlushedVersion
    ) {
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
        if (consumeLocalRequestIdEntry(this.localRequestIds, row.requestId, row.tool)) continue;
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
    this.otel.reset();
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
      if (this.tools.has(name)) continue;
      if (this.tools.size >= MAX_TRACKED_TOOLS) break;
      this.tools.set(name, new ToolMetric());
      changed = true;
    }
    if (changed) this.prefixVersion++;
  }

  preRegisterResources(uris: readonly string[]): void {
    let changed = false;
    for (const uri of uris) {
      if (this.resources.has(uri)) continue;
      if (this.resources.size >= MAX_TRACKED_RESOURCES) break;
      this.resources.set(uri, new ResourceMetric());
      changed = true;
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
    const { name: resolvedName, metric } = this.resolveToolBucket(toolName);
    metric.record(
      durationMs,
      success,
      inputTokens,
      outputTokens,
      errorCategory,
    );
    this.otel.recordToolCall(
      resolvedName,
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
    const prev = this.cache.items;
    this.cache.setItems(count);
    if (this.cache.items !== prev) {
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
    return buildPoolSnapshot(this.poolStatsProvider());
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

  getSummary(): ReturnType<typeof buildMetricsSummary> {
    return buildMetricsSummary({
      tools: this.tools,
      resources: this.resources,
      cache: this.getCacheSnapshot(),
      pool: this.getPoolSnapshot(),
      httpTraffic: this.httpTraffic.getSummary(),
      httpErrors: this.httpErrors.getSnapshot(),
      serverInfo: this.getServerInfoSnapshot(),
    });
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
    return this.resolveToolBucket(toolName).metric;
  }

  private resolveToolBucket(toolName: string): {
    name: string;
    metric: ToolMetric;
  } {
    let metric = this.tools.get(toolName);
    if (!metric) {
      if (this.tools.size >= MAX_TRACKED_TOOLS) {
        const overflow = this.tools.get(OVERFLOW_TOOL_NAME);
        if (overflow) return { name: OVERFLOW_TOOL_NAME, metric: overflow };
        metric = new ToolMetric();
        this.tools.set(OVERFLOW_TOOL_NAME, metric);
        return { name: OVERFLOW_TOOL_NAME, metric };
      }
      metric = new ToolMetric();
      this.tools.set(toolName, metric);
    }
    return { name: toolName, metric };
  }

  private getOrCreateResource(uri: string): ResourceMetric {
    let metric = this.resources.get(uri);
    if (!metric) {
      if (this.resources.size >= MAX_TRACKED_RESOURCES) {
        const overflow = this.resources.get(OVERFLOW_RESOURCE_URI);
        if (overflow) return overflow;
        metric = new ResourceMetric();
        this.resources.set(OVERFLOW_RESOURCE_URI, metric);
        return metric;
      }
      metric = new ResourceMetric();
      this.resources.set(uri, metric);
    }
    return metric;
  }
}

export const metrics = new MetricsRegistry();
