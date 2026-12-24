/**
 * postgres-mcp — Schema Operations: Describe
 *
 * Types, pure parsing helpers, and the `queryDescribeTable` function
 * for detailed table inspection (columns, indexes, constraints, foreign keys).
 */

import type { QueryResult, TableInfo } from "../../../types/index.js";
import { ValidationError } from "../../../types/index.js";
import { asBoolean, asString } from "../../../utils/type-guards.js";
import { describeCacheKey } from "../adapter-cache.js";
import {
  DESCRIBE_COLUMNS_SQL,
  DESCRIBE_CONSTRAINTS_SQL,
  DESCRIBE_FOREIGN_KEYS_SQL,
  DESCRIBE_INDEXES_SQL,
  DESCRIBE_TABLE_SQL,
  buildTableInfo,
  enrichColumnsWithKeys,
  isTableInfo,
  mapConstraintRow,
  mapForeignKeyRow,
} from "./describe-helpers.js";

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/**
 * A function that executes SQL and returns rows.
 * Matches PostgresAdapter.executeQuery signature.
 */
export type QueryExecutor = (
  sql: string,
  params?: unknown[],
) => Promise<QueryResult>;

/**
 * Cache helpers matching `adapter-cache.ts` (`getCached`/`setCache`/`getInvalidationEpoch`) wrapped by `PostgresAdapter.cachedHelpers`.
 */
export interface CacheHelpers {
  getCached(key: string): unknown;
  setCache(key: string, data: unknown): void;
  getInvalidationEpoch?(): number;
}

// ---------------------------------------------------------------------------
// Pure parsing helpers (no DB access)
// ---------------------------------------------------------------------------

/**
 * Parse columns from PostgreSQL array format.
 * Handles native arrays and raw PG `{...}` text representations with quoted
 * identifiers containing commas, escaped quotes, backslashes, and unquoted NULL.
 */
export function parseColumnsArray(columns: unknown): string[] {
  if (Array.isArray(columns)) {
    return columns.map((item) => (typeof item === "string" ? item : ""));
  }
  if (typeof columns !== "string") {
    return [];
  }
  const s = columns.trim();
  if (s.length < 2 || !s.startsWith("{") || !s.endsWith("}")) {
    return s === "" ? [] : [s.replace(/^"|"$/g, "")];
  }
  const inner = s.slice(1, -1);
  if (inner === "") return [];
  const result: string[] = [];
  let i = 0;
  while (i < inner.length) {
    while (i < inner.length && inner[i] === " ") i++;
    if (i >= inner.length) break;
    if (inner[i] === '"') {
      i++;
      let buf = "";
      while (i < inner.length) {
        const ch = inner[i];
        if (ch === "\\" && i + 1 < inner.length) {
          buf += inner[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (ch === '"') {
          i++;
          break;
        }
        buf += ch ?? "";
        i++;
      }
      result.push(buf);
      while (i < inner.length && inner[i] !== ",") i++;
      if (inner[i] === ",") i++;
    } else {
      const start = i;
      while (i < inner.length && inner[i] !== ",") i++;
      const token = inner.slice(start, i).trim();
      result.push(token);
      if (inner[i] === ",") i++;
    }
  }
  return result;
}

/**
 * Extract expression columns from index definition when column names are NULL.
 * Expression indexes (like LOWER(name)) have attnum=0 which returns NULL from pg_attribute.
 * This parses the index definition to extract the actual expressions.
 */
export function extractIndexColumns(
  columns: string[],
  definition: string,
): string[] {
  if (!columns.some((c) => c === null || c === "NULL" || c === "")) {
    return columns;
  }

  // Find the expression portion with balanced parentheses
  // Format: CREATE [UNIQUE] INDEX name ON table USING method (col1, expr1, ...) [WHERE ...]
  const exprPart = extractIndexExpressionPart(definition);
  if (!exprPart) {
    return columns;
  }

  const exprs = parseIndexExpressions(exprPart);

  if (exprs.length !== columns.length) {
    return columns;
  }

  return columns.map((col, i) => {
    if (col === null || col === "NULL" || col === "") {
      return exprs[i]?.trim() ?? col;
    }
    return col;
  });
}

/**
 * Extract the column expression part from an index definition, handling nested parentheses.
 * E.g., "CREATE INDEX idx ON tbl USING btree (lower(name))" → "lower(name)"
 */
const USING_OPEN_PAREN_RE = /USING\s+\w+\s*\(/iy;

function findUnquotedUsingOpenParen(definition: string): number {
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < definition.length; i++) {
    const ch = definition[i];
    if (quote !== null) {
      if (ch === quote) {
        if (definition[i + 1] === quote) i++;
        else quote = null;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (
      (ch === "U" || ch === "u") &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(definition[i - 1] ?? ""))
    ) {
      USING_OPEN_PAREN_RE.lastIndex = i;
      const m = USING_OPEN_PAREN_RE.exec(definition);
      if (m) return i + m[0].length - 1;
    }
  }
  return -1;
}

export function extractIndexExpressionPart(definition: string): string | null {
  // Find the opening "(" of the unquoted USING <method> (...) column list
  const startIdx = findUnquotedUsingOpenParen(definition);
  if (startIdx === -1) {
    return null;
  }
  let depth = 0;
  let endIdx = -1;
  let quote: "'" | '"' | null = null;

  for (let i = startIdx; i < definition.length; i++) {
    const ch = definition[i];
    if (quote !== null) {
      if (ch === quote) {
        if (definition[i + 1] === quote) {
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
    } else if (ch === "(") {
      depth++;
    } else if (ch === ")") {
      depth--;
      if (depth === 0) {
        endIdx = i;
        break;
      }
    }
  }

  if (endIdx === -1) {
    return null;
  }

  return definition.substring(startIdx + 1, endIdx);
}

/**
 * Parse index expressions from the column list, handling nested parentheses and quotes.
 * E.g., "LOWER(name), id, UPPER(TRIM(email))" → ["LOWER(name)", "id", "UPPER(TRIM(email))"]
 */
export function parseIndexExpressions(columnList: string): string[] {
  const result: string[] = [];
  let current = "";
  let depth = 0;
  let quote: "'" | '"' | null = null;

  for (let i = 0; i < columnList.length; i++) {
    const char = columnList[i] ?? "";
    if (quote !== null) {
      current += char;
      if (char === quote) {
        if (columnList[i + 1] === quote) {
          current += quote;
          i++;
        } else {
          quote = null;
        }
      }
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      current += char;
    } else if (char === "(") {
      depth++;
      current += char;
    } else if (char === ")") {
      depth--;
      current += char;
    } else if (char === "," && depth === 0) {
      result.push(current.trim());
      current = "";
    } else {
      current += char;
    }
  }

  if (current.trim()) {
    result.push(current.trim());
  }

  return result;
}

// ---------------------------------------------------------------------------
// Describe table query function
// ---------------------------------------------------------------------------

// Per-cache coalescing map preventing duplicate concurrent 5-query describe bursts
const inFlightDescribes = new WeakMap<
  CacheHelpers,
  Map<string, { promise: Promise<TableInfo>; epoch: number }>
>();

async function fetchDescribeTable(
  executeQuery: QueryExecutor,
  cache: CacheHelpers,
  cacheKey: string,
  tableName: string,
  schemaName: string,
  startEpoch: number,
): Promise<TableInfo> {
  // Performance optimization: run all 5 independent queries in parallel.
  // DESCRIBE_COLUMNS_SQL binds [schemaName, tableName]; the other 4 bind [tableName, schemaName].
  const [
    columnsResult,
    tableResult,
    indexesResult,
    constraintsResult,
    foreignKeysResult,
  ] = await Promise.all([
    executeQuery(DESCRIBE_COLUMNS_SQL, [schemaName, tableName]),
    executeQuery(DESCRIBE_TABLE_SQL, [tableName, schemaName]),
    executeQuery(DESCRIBE_INDEXES_SQL, [tableName, schemaName]),
    executeQuery(DESCRIBE_CONSTRAINTS_SQL, [tableName, schemaName]),
    executeQuery(DESCRIBE_FOREIGN_KEYS_SQL, [tableName, schemaName]),
  ]);

  const tableRow = tableResult.rows?.[0];
  if (!tableRow) {
    throw new ValidationError(
      `Table or view '${schemaName}.${tableName}' not found.`,
      { tableName, schemaName, code: "TABLE_NOT_FOUND" },
    );
  }

  const indexes = (indexesResult.rows ?? []).map((row) => {
    const rawColumns = parseColumnsArray(row["columns"]);
    const definition = asString(row["definition"]);
    return {
      name: asString(row["name"]),
      type: asString(row["type"]),
      isUnique: asBoolean(row["is_unique"]),
      isPrimary: asBoolean(row["is_primary"]),
      columns: extractIndexColumns(rawColumns, definition),
      definition,
    };
  });
  const constraints = (constraintsResult.rows ?? []).map((row) =>
    mapConstraintRow(row, parseColumnsArray),
  );
  const foreignKeys = (foreignKeysResult.rows ?? []).map(mapForeignKeyRow);
  const columns = enrichColumnsWithKeys(
    columnsResult.rows ?? [],
    constraints,
    foreignKeys,
  );

  const tableInfo = buildTableInfo(
    tableName,
    schemaName,
    tableRow,
    columns,
    indexes,
    constraints,
    foreignKeys,
  );
  // [INVARIANT]: Do not cache results if a DDL invalidation bumped the epoch mid-flight.
  const currentEpoch = cache.getInvalidationEpoch?.() ?? 0;
  if (currentEpoch === startEpoch) {
    cache.setCache(cacheKey, tableInfo);
  }
  return tableInfo;
}

/**
 * Describe a single table with columns, indexes, constraints, and foreign keys.
 */
export async function queryDescribeTable(
  executeQuery: QueryExecutor,
  cache: CacheHelpers,
  tableName: string,
  schemaName = "public",
): Promise<TableInfo> {
  // Performance optimization: return cached result if within TTL
  const cacheKey = describeCacheKey(schemaName, tableName);
  const cached = cache.getCached(cacheKey);
  if (isTableInfo(cached)) return cached;

  const currentEpoch = cache.getInvalidationEpoch?.() ?? 0;
  let cacheMap = inFlightDescribes.get(cache);
  if (!cacheMap) {
    cacheMap = new Map();
    inFlightDescribes.set(cache, cacheMap);
  }
  const existing = cacheMap.get(cacheKey);
  if (existing?.epoch === currentEpoch) {
    return existing.promise;
  }

  const ref: { entry?: { epoch: number; promise: Promise<TableInfo> } } = {};
  const promise = fetchDescribeTable(
    executeQuery,
    cache,
    cacheKey,
    tableName,
    schemaName,
    currentEpoch,
  ).finally(() => {
    if (ref.entry !== undefined && cacheMap.get(cacheKey) === ref.entry) {
      cacheMap.delete(cacheKey);
    }
  });
  ref.entry = { epoch: currentEpoch, promise };
  cacheMap.set(cacheKey, ref.entry);
  return promise;
}
