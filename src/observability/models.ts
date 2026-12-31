/**
 * postgres-mcp — In-Memory Streaming Metric Aggregators
 *
 * Uses bounded 1,000-sample circular buffers for p50/p95/p99 latency
 * percentiles and supports hydration from `SystemDb` snapshots.
 */

import { exceedsJsonBracketDepth, isRecord } from "../utils/type-guards.js";
import { logger } from "../utils/logger.js";
import { sanitizeLogText } from "../utils/log-sanitizer.js";
import {
  normalizeMetricErrorCategory,
  type CacheMetricSummary,
  type HttpTrafficSummary,
  type MetricErrorCategory,
  type MetricSummary,
  type PersistedCacheMetricRow,
  type PersistedToolMetricRow,
  type ResourceMetricSummary,
} from "./types.js";

const MAX_SAMPLES = 1000;
const MAX_PERSISTED_CATEGORIES_CHARS = 65_536;
const MAX_PERSISTED_CATEGORIES_DEPTH = 64;

function clampNonNegativeNumber(value: number): number {
  return Number.isFinite(value) && value > 0
    ? Math.min(value, Number.MAX_SAFE_INTEGER)
    : 0;
}

function clampNonNegativeInt(value: number): number {
  return Number.isFinite(value) && value > 0
    ? Math.min(Math.trunc(value), Number.MAX_SAFE_INTEGER)
    : 0;
}

function saturatingAdd(a: number, b: number): number {
  const sum = a + b;
  return Number.isFinite(sum)
    ? Math.min(sum, Number.MAX_SAFE_INTEGER)
    : Number.MAX_SAFE_INTEGER;
}

function computePercentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = (sorted.length - 1) * p;
  const base = Math.floor(idx);
  const rest = idx - base;
  const v0 = sorted[base] ?? 0;
  const v1 = sorted[base + 1];
  const raw = v1 !== undefined ? v0 + rest * (v1 - v0) : v0;
  return Math.round(raw);
}

function parsePersistedCategories(
  categoriesJson: string | null,
): Map<MetricErrorCategory, number> | null {
  if (
    !categoriesJson ||
    categoriesJson.length > MAX_PERSISTED_CATEGORIES_CHARS ||
    exceedsJsonBracketDepth(categoriesJson, MAX_PERSISTED_CATEGORIES_DEPTH)
  ) {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(categoriesJson);
    if (!isRecord(parsed)) return null;
    const map = new Map<MetricErrorCategory, number>();
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "number" && v > 0) {
        const count = clampNonNegativeInt(v);
        if (count <= 0) continue;
        const cat = normalizeMetricErrorCategory(k);
        map.set(cat, saturatingAdd(map.get(cat) ?? 0, count));
      }
    }
    return map.size > 0 ? map : null;
  } catch (error: unknown) {
    logger.warn("Failed to parse persisted metric error categories JSON", {
      module: "SERVER",
      error: sanitizeLogText(error instanceof Error ? error.message : String(error)),
    });
    return null;
  }
}

export class ToolMetric {
  public calls = 0;
  public errors = 0;
  public totalDurationMs = 0;
  public inputTokens = 0;
  public outputTokens = 0;

  private errorCategories: Map<MetricErrorCategory, number> | null = null;
  private samples: number[] | null = null;
  private sampleIndex = 0;
  private sampleCount = 0;
  private percentilesDirty = false;
  private cachedP50 = 0;
  private cachedP95 = 0;
  private cachedP99 = 0;

  record(
    durationMs: number,
    success: boolean,
    inputTokens = 0,
    outputTokens = 0,
    errorCategory?: string,
  ): void {
    const safeDuration = clampNonNegativeNumber(durationMs);
    this.calls = saturatingAdd(this.calls, 1);
    this.totalDurationMs = saturatingAdd(this.totalDurationMs, safeDuration);
    if (!success) {
      this.errors = saturatingAdd(this.errors, 1);
      const cat = normalizeMetricErrorCategory(errorCategory);
      this.errorCategories ??= new Map<MetricErrorCategory, number>();
      this.errorCategories.set(
        cat,
        saturatingAdd(this.errorCategories.get(cat) ?? 0, 1),
      );
    }
    this.inputTokens = saturatingAdd(
      this.inputTokens,
      clampNonNegativeInt(inputTokens),
    );
    this.outputTokens = saturatingAdd(
      this.outputTokens,
      clampNonNegativeInt(outputTokens),
    );

    this.samples ??= new Array<number>(MAX_SAMPLES).fill(0);
    this.samples[this.sampleIndex] = safeDuration;
    this.sampleIndex = (this.sampleIndex + 1) % MAX_SAMPLES;
    if (this.sampleCount < MAX_SAMPLES) {
      this.sampleCount++;
    }
    this.percentilesDirty = true;
  }

  restoreFromSnapshot(row: PersistedToolMetricRow): void {
    // [INVARIANT]: Accumulate (+=) onto any early startup calls recorded while SystemDb initialized asynchronously.
    const prevCalls = this.calls;
    this.calls = saturatingAdd(this.calls, clampNonNegativeInt(row.calls));
    this.errors = saturatingAdd(this.errors, clampNonNegativeInt(row.errors));
    this.totalDurationMs = saturatingAdd(
      this.totalDurationMs,
      clampNonNegativeNumber(row.totalDurationMs),
    );
    this.inputTokens = saturatingAdd(
      this.inputTokens,
      clampNonNegativeInt(row.inputTokens),
    );
    this.outputTokens = saturatingAdd(
      this.outputTokens,
      clampNonNegativeInt(row.outputTokens),
    );
    if (prevCalls === 0) {
      this.cachedP50 = clampNonNegativeInt(row.p50);
      this.cachedP95 = clampNonNegativeInt(row.p95);
      this.cachedP99 = clampNonNegativeInt(row.p99);
      this.percentilesDirty = false;
    }

    const persistedCats = parsePersistedCategories(row.categoriesJson);
    if (persistedCats !== null) {
      this.errorCategories ??= new Map<MetricErrorCategory, number>();
      for (const [cat, count] of persistedCats) {
        this.errorCategories.set(
          cat,
          saturatingAdd(this.errorCategories.get(cat) ?? 0, count),
        );
      }
    }
  }

  get tokens(): number {
    return saturatingAdd(this.inputTokens, this.outputTokens);
  }

  private buildErrorCategoriesRecord(): Record<string, number> {
    const out: Record<string, number> = {};
    Object.setPrototypeOf(out, null);
    if (this.errorCategories === null || this.errorCategories.size === 0) {
      return out;
    }
    for (const [cat, count] of this.errorCategories) {
      out[cat] = count;
    }
    return out;
  }

  getSummary(): MetricSummary {
    const errorCategories = this.buildErrorCategoriesRecord();
    if (this.percentilesDirty && this.samples !== null && this.sampleCount > 0) {
      const activeSamples = this.samples
        .slice(0, this.sampleCount)
        .sort((a, b) => a - b);
      this.cachedP50 = computePercentile(activeSamples, 0.5);
      this.cachedP95 = computePercentile(activeSamples, 0.95);
      this.cachedP99 = computePercentile(activeSamples, 0.99);
      this.percentilesDirty = false;
    }

    return {
      calls: this.calls,
      errors: this.errors,
      errorCategories,
      totalDurationMs: this.totalDurationMs,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      tokens: this.tokens,
      p50: this.cachedP50,
      p95: this.cachedP95,
      p99: this.cachedP99,
    };
  }
}

export class ResourceMetric {
  public reads = 0;
  public readBytes = 0;

  record(): void {
    this.reads++;
  }

  recordBytes(bytes: number): void {
    this.readBytes = saturatingAdd(this.readBytes, clampNonNegativeInt(bytes));
  }

  restore(reads: number, readBytes: number): void {
    this.reads = saturatingAdd(this.reads, clampNonNegativeInt(reads));
    this.readBytes = saturatingAdd(
      this.readBytes,
      clampNonNegativeInt(readBytes),
    );
  }

  getSummary(): ResourceMetricSummary {
    return {
      reads: this.reads,
      readBytes: this.readBytes,
    };
  }
}

export class CacheMetric {
  public hits = 0;
  public misses = 0;
  public items = 0;
  public evictions = 0;

  recordHit(): void {
    this.hits++;
  }

  recordMiss(): void {
    this.misses++;
  }

  recordEviction(count = 1): void {
    this.evictions = saturatingAdd(this.evictions, clampNonNegativeInt(count));
  }

  setItems(count: number): void {
    this.items = clampNonNegativeInt(count);
  }

  restore(row: PersistedCacheMetricRow): void {
    this.hits = saturatingAdd(this.hits, clampNonNegativeInt(row.hits));
    this.misses = saturatingAdd(this.misses, clampNonNegativeInt(row.misses));
    this.evictions = saturatingAdd(
      this.evictions,
      clampNonNegativeInt(row.evictions),
    );
    if (this.items === 0) {
      this.items = clampNonNegativeInt(row.items);
    }
  }

  reset(): void {
    this.hits = 0;
    this.misses = 0;
    this.items = 0;
    this.evictions = 0;
  }

  getSummary(): CacheMetricSummary {
    return {
      hits: this.hits,
      misses: this.misses,
      items: this.items,
      evictions: this.evictions,
    };
  }
}

export class HttpTrafficMetric {
  public rxBytes = 0;
  public txBytes = 0;

  record(rxBytes: number, txBytes: number): void {
    this.rxBytes = saturatingAdd(this.rxBytes, clampNonNegativeInt(rxBytes));
    this.txBytes = saturatingAdd(this.txBytes, clampNonNegativeInt(txBytes));
  }

  getSummary(): HttpTrafficSummary {
    return {
      rxBytes: this.rxBytes,
      txBytes: this.txBytes,
    };
  }

  reset(): void {
    this.rxBytes = 0;
    this.txBytes = 0;
  }
}

export class HttpErrorMetric {
  private readonly counts = new Map<number, number>();

  record(statusCode: number): void {
    if (!Number.isInteger(statusCode) || statusCode < 100 || statusCode > 599) {
      return;
    }
    this.counts.set(statusCode, (this.counts.get(statusCode) ?? 0) + 1);
  }

  getSnapshot(): Map<number, number> {
    return new Map(this.counts);
  }

  reset(): void {
    this.counts.clear();
  }
}
