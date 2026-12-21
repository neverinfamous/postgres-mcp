/**
 * postgres-mcp — Adapter Metadata Cache
 *
 * Bounded TTL-based in-memory cache for schema metadata (table descriptions,
 * index lists) with comment-aware lexical DDL cache invalidation.
 */

import { tokenizePgSql } from "../../utils/pg-sql-lexer.js";
import type { DdlTableTarget, SchemaChangeEvent } from "../../types/index.js";
import { metrics } from "../../observability/index.js";
import {
  analyzeDdlStatement,
  analyzeDdlTokens,
  containsSearchPathChange,
  describeCacheKey,
  isDdlStatement,
} from "./ddl-analyzer.js";

export {
  analyzeDdlStatement,
  containsSearchPathChange,
  describeCacheKey,
  isDdlStatement,
};

const MAX_METADATA_CACHE_ENTRIES = 500;
const rawTtl = process.env["METADATA_CACHE_TTL_MS"] ?? "30000";
const parsedCacheTtlMs = /^\d+$/.test(rawTtl) ? Number(rawTtl) : 30000;
export const DEFAULT_CACHE_TTL_MS =
  Number.isSafeInteger(parsedCacheTtlMs) && parsedCacheTtlMs > 0
    ? parsedCacheTtlMs
    : 30000;

export interface CacheEntry<T> {
  data: T;
  timestamp: number;
}

export type MetadataCache = Map<string, CacheEntry<unknown>>;

// [INVARIANT]: Monotonic per-cache invalidation epoch prevents concurrent in-flight
// describeTable() calls from repopulating stale pre-DDL entries after invalidation.
const cacheInvalidationEpochs = new WeakMap<MetadataCache, number>();

export function getInvalidationEpoch(cache: MetadataCache): number {
  return cacheInvalidationEpochs.get(cache) ?? 0;
}

function bumpInvalidationEpoch(cache: MetadataCache): void {
  cacheInvalidationEpochs.set(cache, (cacheInvalidationEpochs.get(cache) ?? 0) + 1);
}

export function getCached(
  cache: MetadataCache,
  key: string,
  ttlMs: number,
): unknown {
  const entry = cache.get(key);
  if (!entry) {
    metrics.recordCacheMiss();
    return undefined;
  }
  if (Date.now() - entry.timestamp > ttlMs) {
    cache.delete(key);
    metrics.recordCacheEviction(1);
    metrics.recordCacheMiss();
    metrics.setCacheItems(cache.size);
    return undefined;
  }
  metrics.recordCacheHit();
  return entry.data;
}

export function setCache(
  cache: MetadataCache,
  key: string,
  data: unknown,
): void {
  if (!cache.has(key) && cache.size >= MAX_METADATA_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey !== undefined) {
      cache.delete(oldestKey);
      metrics.recordCacheEviction(1);
    }
  }
  cache.set(key, { data, timestamp: Date.now() });
  metrics.setCacheItems(cache.size);
}

export function invalidateTableCache(
  cache: MetadataCache,
  tableName: string,
  schemaName = "public",
): void {
  bumpInvalidationEpoch(cache);
  let removed = 0;
  if (cache.delete(describeCacheKey(schemaName, tableName))) removed++;
  if (cache.delete("list_tables")) removed++;
  if (cache.delete("all_indexes")) removed++;
  if (cache.delete(`all_indexes:${schemaName}`)) removed++;
  if (removed > 0) {
    metrics.recordCacheEviction(removed);
    metrics.setCacheItems(cache.size);
  }
}

export function invalidateSchemaCache(cache: MetadataCache): void {
  bumpInvalidationEpoch(cache);
  let removed = 0;
  for (const key of cache.keys()) {
    if (
      key.startsWith("describe:") ||
      key === "list_tables" ||
      key === "all_indexes" ||
      key.startsWith("all_indexes:")
    ) {
      cache.delete(key);
      removed++;
    }
  }
  if (removed > 0) {
    metrics.recordCacheEviction(removed);
    metrics.setCacheItems(cache.size);
  }
}

/**
 * Detect DDL statements lexically (ignoring leading/inline comments) and invalidate cache entries.
 * Returns the analyzed `SchemaChangeEvent` when DDL was detected, or `null` otherwise.
 * Tokenization errors fail closed by calling `invalidateSchemaCache(cache)` and returning `{ targets: "all" }`.
 */
export function invalidateCacheForDdl(
  cache: MetadataCache,
  sql: string,
): SchemaChangeEvent | null {
  let event: SchemaChangeEvent | null;
  try {
    event = analyzeDdlTokens(tokenizePgSql(sql));
  } catch {
    invalidateSchemaCache(cache);
    return { targets: "all" };
  }

  if (event === null) {
    return null;
  }
  if (event.targets === "all") {
    invalidateSchemaCache(cache);
    return event;
  }
  for (const target of event.targets) {
    invalidateTableCache(cache, target.table, target.schema);
  }
  return event;
}

export function mergeTransactionDdlTargets(
  current: Map<string, DdlTableTarget> | "all" | null,
  ddlChange: SchemaChangeEvent,
): Map<string, DdlTableTarget> | "all" {
  if (ddlChange.targets === "all" || current === "all") {
    return "all";
  }
  const targetMap = current ?? new Map<string, DdlTableTarget>();
  for (const t of ddlChange.targets) {
    targetMap.set(describeCacheKey(t.schema, t.table), t);
  }
  return targetMap;
}
