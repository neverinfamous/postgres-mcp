/**
 * postgres-mcp — Adapter Metadata Cache
 *
 * Bounded TTL-based in-memory cache for schema metadata (table descriptions,
 * index lists) with comment-aware lexical DDL cache invalidation.
 */

import { tokenizePgSql, type PgToken } from "../../utils/pg-sql-lexer.js";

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

export function getCached(
  cache: MetadataCache,
  key: string,
  ttlMs: number,
): unknown {
  const entry = cache.get(key);
  if (!entry) return undefined;
  if (Date.now() - entry.timestamp > ttlMs) {
    cache.delete(key);
    return undefined;
  }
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
    }
  }
  cache.set(key, { data, timestamp: Date.now() });
}

export function invalidateTableCache(
  cache: MetadataCache,
  tableName: string,
  schemaName = "public",
): void {
  cache.delete(`describe:${schemaName}.${tableName}`);
  cache.delete("list_tables");
  cache.delete("all_indexes");
}

export function invalidateSchemaCache(cache: MetadataCache): void {
  for (const key of cache.keys()) {
    if (
      key.startsWith("describe:") ||
      key === "list_tables" ||
      key === "all_indexes"
    ) {
      cache.delete(key);
    }
  }
}

const DDL_VERBS = new Set(["ALTER", "CREATE", "DROP", "TRUNCATE"]);

export function isDdlStatement(sql: string): boolean {
  try {
    const tokens = tokenizePgSql(sql);
    const first = tokens[0];
    return first?.kind === "word" && DDL_VERBS.has(first.upper);
  } catch {
    return false;
  }
}

function readTargetRelation(
  tokens: readonly PgToken[],
  startIdx: number,
): { schema: string; table: string } | null {
  let idx = startIdx;
  while (
    tokens[idx]?.kind === "word" &&
    (tokens[idx]?.upper === "IF" ||
      tokens[idx]?.upper === "NOT" ||
      tokens[idx]?.upper === "EXISTS" ||
      tokens[idx]?.upper === "ONLY")
  ) {
    idx++;
  }
  const first = tokens[idx];
  if (first?.kind !== "word" && first?.kind !== "ident") return null;
  if (
    tokens[idx + 1]?.kind === "dot" &&
    (tokens[idx + 2]?.kind === "word" || tokens[idx + 2]?.kind === "ident")
  ) {
    const second = tokens[idx + 2];
    if (second !== undefined) {
      return { schema: first.raw, table: second.raw };
    }
  }
  return { schema: "public", table: first.raw };
}

/**
 * Detect DDL statements lexically (ignoring leading/inline comments) and invalidate cache entries.
 */
export function invalidateCacheForDdl(cache: MetadataCache, sql: string): void {
  let tokens: PgToken[];
  try {
    tokens = tokenizePgSql(sql);
  } catch {
    invalidateSchemaCache(cache);
    return;
  }
  const first = tokens[0];
  if (first?.kind !== "word" || !DDL_VERBS.has(first.upper)) {
    return;
  }
  const second = tokens[1];
  if (
    (first.upper === "ALTER" ||
      first.upper === "CREATE" ||
      first.upper === "DROP") &&
    second?.kind === "word" &&
    second.upper === "TABLE"
  ) {
    const target = readTargetRelation(tokens, 2);
    if (target !== null) {
      invalidateTableCache(cache, target.table, target.schema);
      return;
    }
  }
  if (first.upper === "TRUNCATE") {
    const startIdx =
      second?.kind === "word" && second.upper === "TABLE" ? 2 : 1;
    const target = readTargetRelation(tokens, startIdx);
    if (target !== null) {
      invalidateTableCache(cache, target.table, target.schema);
      return;
    }
  }
  invalidateSchemaCache(cache);
}
