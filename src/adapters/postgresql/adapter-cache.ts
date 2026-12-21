/**
 * postgres-mcp — Adapter Metadata Cache
 *
 * Bounded TTL-based in-memory cache for schema metadata (table descriptions,
 * index lists) with comment-aware lexical DDL cache invalidation.
 */

import { tokenizePgSql, type PgToken } from "../../utils/pg-sql-lexer.js";
import type { DdlTableTarget, SchemaChangeEvent } from "../../types/index.js";
import { metrics } from "../../observability/index.js";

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

export function describeCacheKey(
  schemaName: string,
  tableName: string,
): string {
  // JSON array encoding prevents cross-schema collisions on quoted identifiers containing '.'
  return `describe:${JSON.stringify([schemaName, tableName])}`;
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

const DDL_VERBS = new Set([
  "ALTER",
  "CREATE",
  "DO",
  "DROP",
  "IMPORT",
  "REINDEX",
  "REFRESH",
  "SECURITY",
  "TRUNCATE",
  "COMMENT",
]);

function identCacheKey(tok: PgToken): string {
  return tok.kind === "ident" ? tok.raw : tok.lower;
}

function readTargetRelation(
  tokens: readonly PgToken[],
  startIdx: number,
  endIdx: number,
): { target: DdlTableTarget; nextIdx: number; qualified: boolean } | null {
  let idx = startIdx;
  while (
    idx < endIdx &&
    tokens[idx]?.kind === "word" &&
    (tokens[idx]?.upper === "IF" ||
      tokens[idx]?.upper === "NOT" ||
      tokens[idx]?.upper === "EXISTS" ||
      tokens[idx]?.upper === "ONLY")
  ) {
    idx++;
  }
  if (idx >= endIdx) return null;
  const first = tokens[idx];
  if (first?.kind !== "word" && first?.kind !== "ident") return null;
  if (
    idx + 4 < endIdx &&
    tokens[idx + 1]?.kind === "dot" &&
    (tokens[idx + 2]?.kind === "word" || tokens[idx + 2]?.kind === "ident") &&
    tokens[idx + 3]?.kind === "dot" &&
    (tokens[idx + 4]?.kind === "word" || tokens[idx + 4]?.kind === "ident")
  ) {
    const second = tokens[idx + 2];
    const third = tokens[idx + 4];
    if (second !== undefined && third !== undefined) {
      return {
        target: {
          schema: identCacheKey(second),
          table: identCacheKey(third),
        },
        nextIdx: idx + 5,
        qualified: true,
      };
    }
  }
  if (
    idx + 2 < endIdx &&
    tokens[idx + 1]?.kind === "dot" &&
    (tokens[idx + 2]?.kind === "word" || tokens[idx + 2]?.kind === "ident")
  ) {
    const second = tokens[idx + 2];
    if (second !== undefined) {
      return {
        target: {
          schema: identCacheKey(first),
          table: identCacheKey(second),
        },
        nextIdx: idx + 3,
        qualified: true,
      };
    }
  }
  return {
    target: { schema: "public", table: identCacheKey(first) },
    nextIdx: idx + 1,
    qualified: false,
  };
}

function hasMultiTargetOrSetSchema(
  tokens: readonly PgToken[],
  startIdx: number,
  endIdx: number,
  checkSetSchema: boolean,
  checkCascade = false,
): boolean {
  for (let i = startIdx; i < endIdx; i++) {
    const tok = tokens[i];
    if (tok?.kind === "comma") return true;
    if (checkCascade && tok?.kind === "word" && tok.upper === "CASCADE") {
      return true;
    }
    if (
      checkSetSchema &&
      tok?.kind === "word" &&
      ((tok.upper === "SET" &&
        tokens[i + 1]?.kind === "word" &&
        tokens[i + 1]?.upper === "SCHEMA") ||
        tok.upper === "ATTACH" ||
        tok.upper === "DETACH" ||
        tok.upper === "INHERIT")
    ) {
      return true;
    }
  }
  return false;
}

function modifiesSearchPath(
  tokens: readonly PgToken[],
  startIdx: number,
  endIdx: number,
): boolean {
  const first = tokens[startIdx];
  if (first?.kind === "word" && first.upper === "SET") {
    let idx = startIdx + 1;
    if (
      idx < endIdx &&
      tokens[idx]?.kind === "word" &&
      (tokens[idx]?.upper === "LOCAL" || tokens[idx]?.upper === "SESSION")
    ) {
      idx++;
    }
    const target = tokens[idx];
    if (
      (target?.kind === "word" || target?.kind === "ident") &&
      (target.lower === "search_path" ||
        (target.kind === "word" && target.upper === "SCHEMA"))
    ) {
      return true;
    }
  }
  if (first?.kind === "word" && first.upper === "RESET") {
    const target = tokens[startIdx + 1];
    if (
      (target?.kind === "word" || target?.kind === "ident") &&
      (target.lower === "search_path" ||
        (target.kind === "word" && target.upper === "ALL"))
    ) {
      return true;
    }
  }
  for (let i = startIdx; i + 2 < endIdx; i++) {
    const fn = tokens[i];
    if (
      fn?.kind === "word" &&
      fn.lower === "set_config" &&
      tokens[i + 1]?.kind === "lparen" &&
      tokens[i + 2]?.kind === "string" &&
      tokens[i + 2]?.lower === "search_path"
    ) {
      return true;
    }
  }
  return false;
}

function analyzeSingleStatement(
  tokens: readonly PgToken[],
  startIdx: number,
  endIdx: number,
): {
  isDdl: boolean;
  target?: DdlTableTarget;
  schemaWide?: boolean;
  unqualified?: boolean;
} {
  const first = tokens[startIdx];
  if (first?.kind !== "word" || !DDL_VERBS.has(first.upper)) {
    return { isDdl: false };
  }

  let idx = startIdx + 1;
  while (
    idx < endIdx &&
    tokens[idx]?.kind === "word" &&
    (tokens[idx]?.upper === "TEMP" ||
      tokens[idx]?.upper === "TEMPORARY" ||
      tokens[idx]?.upper === "UNLOGGED")
  ) {
    idx++;
  }

  const next = idx < endIdx ? tokens[idx] : undefined;
  if (
    (first.upper === "ALTER" ||
      first.upper === "CREATE" ||
      first.upper === "DROP") &&
    next?.kind === "word" &&
    next.upper === "TABLE"
  ) {
    const parsed = readTargetRelation(tokens, idx + 1, endIdx);
    if (parsed !== null) {
      const checkSetSchema = first.upper === "ALTER";
      const checkComma = first.upper === "DROP";
      if (
        (checkComma || checkSetSchema) &&
        hasMultiTargetOrSetSchema(
          tokens,
          parsed.nextIdx,
          endIdx,
          checkSetSchema,
          true,
        )
      ) {
        return { isDdl: true, schemaWide: true };
      }
      return {
        isDdl: true,
        target: parsed.target,
        unqualified: !parsed.qualified,
      };
    }
    return { isDdl: true, schemaWide: true };
  }

  if (first.upper === "TRUNCATE") {
    const targetStart =
      next?.kind === "word" && next.upper === "TABLE" ? idx + 1 : startIdx + 1;
    const parsed = readTargetRelation(tokens, targetStart, endIdx);
    if (parsed !== null) {
      if (hasMultiTargetOrSetSchema(tokens, parsed.nextIdx, endIdx, false, true)) {
        return { isDdl: true, schemaWide: true };
      }
      return {
        isDdl: true,
        target: parsed.target,
        unqualified: !parsed.qualified,
      };
    }
    return { isDdl: true, schemaWide: true };
  }

  return { isDdl: true, schemaWide: true };
}

function analyzeDdlTokens(tokens: readonly PgToken[]): SchemaChangeEvent | null {
  if (tokens.length === 0) return null;

  let hasDdl = false;
  let schemaWide = false;
  let searchPathChanged = false;
  let hasUnqualifiedTarget = false;
  const targetsByKey = new Map<string, DdlTableTarget>();

  let stmtStart = 0;
  for (let i = 0; i <= tokens.length; i++) {
    if (i < tokens.length && tokens[i]?.kind !== "semi") {
      continue;
    }
    if (stmtStart >= i) {
      stmtStart = i + 1;
      continue;
    }
    if (modifiesSearchPath(tokens, stmtStart, i)) {
      searchPathChanged = true;
    }
    const result = analyzeSingleStatement(tokens, stmtStart, i);
    stmtStart = i + 1;
    if (!result.isDdl) {
      continue;
    }
    hasDdl = true;
    if (result.schemaWide) {
      schemaWide = true;
    } else if (result.target !== undefined) {
      if (result.unqualified === true) {
        hasUnqualifiedTarget = true;
      }
      targetsByKey.set(
        describeCacheKey(result.target.schema, result.target.table),
        result.target,
      );
    }
  }

  if (!hasDdl) return null;
  if (schemaWide || (searchPathChanged && hasUnqualifiedTarget) || targetsByKey.size === 0) {
    return { targets: "all" };
  }
  return { targets: Array.from(targetsByKey.values()) };
}

/**
 * Single-pass lexical DDL analysis across all semicolon-separated statements.
 * Returns `null` when no DDL statement is present, `{ targets: "all" }` when
 * schema-wide DDL (indexes, views, schemas, unparseable targets) is present,
 * or `{ targets }` with deduplicated table targets.
 * Any lexer/tokenization error thrown by `tokenizePgSql(sql)` also fails closed
 * to `{ targets: "all" }` (even if the SQL is not DDL).
 */
export function analyzeDdlStatement(sql: string): SchemaChangeEvent | null {
  try {
    return analyzeDdlTokens(tokenizePgSql(sql));
  } catch {
    return { targets: "all" };
  }
}

export function isDdlStatement(sql: string): boolean {
  return analyzeDdlStatement(sql) !== null;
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
