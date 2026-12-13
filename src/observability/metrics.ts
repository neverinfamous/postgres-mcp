/**
 * postgres-mcp — MetricsRegistry (`O1`, `O2`, `O3`, `O6`)
 *
 * Central telemetry registry coordinating per-tool call/error/latency/token
 * aggregators, resource read counters & byte totals, HTTP transport traffic,
 * `SystemDb` snapshot persistence, and Prometheus text exposition.
 */

import { logger } from "../utils/logger.js";
import { VERSION } from "../utils/version.js";
import {
  HttpErrorMetric,
  HttpTrafficMetric,
  ResourceMetric,
  ToolMetric,
} from "./models.js";
import { formatPrometheus } from "./prometheus.js";
import type { SystemDb } from "./system-db.js";
import type {
  HttpTrafficSummary,
  MetricSummary,
  ResourceMetricSummary,
  ServerInfoMetadata,
} from "./types.js";

export class MetricsRegistry {
  private readonly tools = new Map<string, ToolMetric>();
  private readonly resources = new Map<string, ResourceMetric>();
  private readonly httpTraffic = new HttpTrafficMetric();
  private readonly httpErrors = new HttpErrorMetric();
  private readonly serverInfo: ServerInfoMetadata = {
    version: VERSION,
    adapter: "postgresql",
    nodeVersion: process.version,
    platform: process.platform,
  };
  private systemDb: SystemDb | null = null;
  private flushTimer: ReturnType<typeof setInterval> | null = null;

  setSystemDb(systemDb: SystemDb): void {
    this.systemDb = systemDb;
    this.hydrateFromSystemDb();
    if (this.flushTimer !== null) {
      clearInterval(this.flushTimer);
    }
    this.flushTimer = setInterval(() => {
      this.flushToDb();
    }, 5 * 60_000);
    this.flushTimer.unref();
  }

  flushToDb(): void {
    if (!this.systemDb?.isReady()) return;
    try {
      this.systemDb.saveMetricsSnapshot(
        this.getToolSnapshot(),
        this.getResourceSnapshot(),
      );
    } catch (err: unknown) {
      logger.warn("Failed to flush metrics snapshot to SystemDb", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  close(): void {
    if (this.flushTimer !== null) {
      clearInterval(this.flushTimer);
      this.flushTimer = null;
    }
    this.flushToDb();
    this.systemDb = null;
  }

  reset(): void {
    this.tools.clear();
    this.resources.clear();
  }

  preRegisterTools(toolNames: readonly string[]): void {
    for (const name of toolNames) {
      if (!this.tools.has(name)) {
        this.tools.set(name, new ToolMetric());
      }
    }
  }

  preRegisterResources(uris: readonly string[]): void {
    for (const uri of uris) {
      if (!this.resources.has(uri)) {
        this.resources.set(uri, new ResourceMetric());
      }
    }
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
  }

  recordResourceRead(uri: string, bytes = 0): void {
    const metric = this.getOrCreateResource(uri);
    metric.record();
    if (bytes > 0) {
      metric.recordBytes(bytes);
    }
  }

  recordResourceReadBytes(uri: string, bytes: number): void {
    this.getOrCreateResource(uri).recordBytes(bytes);
  }

  recordHttpTraffic(rxBytes: number, txBytes: number): void {
    this.httpTraffic.record(rxBytes, txBytes);
  }

  recordHttpError(statusCode: number): void {
    this.httpErrors.record(statusCode);
  }

  getToolSnapshot(): Map<string, MetricSummary> {
    const snapshot = new Map<string, MetricSummary>();
    for (const [name, metric] of this.tools.entries()) {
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
    httpTraffic: HttpTrafficSummary;
    httpErrors: Record<string, number>;
    serverInfo: ServerInfoMetadata;
    uptimeSeconds: number;
    timestamp: string;
  } {
    const toolsSummary: Record<string, MetricSummary> = {};
    for (const [name, metric] of this.tools.entries()) {
      toolsSummary[name] = metric.getSummary();
    }
    const resourcesSummary: Record<string, ResourceMetricSummary> = {};
    for (const [uri, metric] of this.resources.entries()) {
      resourcesSummary[uri] = metric.getSummary();
    }
    const httpErrorsSummary: Record<string, number> = {};
    for (const [code, count] of this.httpErrors.getSnapshot().entries()) {
      httpErrorsSummary[String(code)] = count;
    }

    return {
      tools: toolsSummary,
      resources: resourcesSummary,
      httpTraffic: this.httpTraffic.getSummary(),
      httpErrors: httpErrorsSummary,
      serverInfo: this.getServerInfoSnapshot(),
      uptimeSeconds: Math.round(process.uptime()),
      timestamp: new Date().toISOString(),
    };
  }

  toPrometheus(): string {
    return formatPrometheus(this);
  }

  private hydrateFromSystemDb(): void {
    if (!this.systemDb?.isReady()) return;
    try {
      const { tools, resources } = this.systemDb.loadLatestMetricsSnapshot();
      for (const row of tools) {
        this.getOrCreateTool(row.tool).restoreFromSnapshot(row);
      }
      for (const row of resources) {
        this.getOrCreateResource(row.uri).restore(row.reads, row.readBytes);
      }
    } catch (err: unknown) {
      logger.warn("Failed to hydrate historical metrics from SystemDb", {
        error: err instanceof Error ? err.message : String(err),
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
