/**
 * postgres-mcp — Offset Cursor Pagination Helpers
 *
 * Uses `tokenizePgSql` at parenthesis depth 0 to safely detect limitable
 * read statements and encode/decode base64 JSON pagination cursors.
 */

import { ValidationError } from "../../../../types/errors.js";
import { tokenizePgSql, type PgToken } from "../../../../utils/pg-sql-lexer.js";
import { isRecord } from "../../../../utils/type-guards.js";

export const DEFAULT_CURSOR_PAGE_SIZE = 50;
export const MAX_NON_STREAM_ROWS = 500;

export function encodeOffsetCursor(offset: number): string {
  return Buffer.from(JSON.stringify({ offset }), "utf8").toString("base64");
}

export function decodeOffsetCursor(cursor: string): number {
  if (cursor.length > 512 || cursor.trim().length === 0) {
    throw new ValidationError(
      'Invalid pagination cursor: expected base64-encoded {"offset": <non-negative integer>}',
    );
  }
  let decodedJson: unknown;
  try {
    const raw = Buffer.from(cursor, "base64").toString("utf8");
    decodedJson = JSON.parse(raw) as unknown;
  } catch {
    throw new ValidationError(
      'Invalid pagination cursor: expected base64-encoded {"offset": <non-negative integer>}',
    );
  }
  if (
    !isRecord(decodedJson) ||
    typeof decodedJson["offset"] !== "number" ||
    !Number.isSafeInteger(decodedJson["offset"]) ||
    decodedJson["offset"] < 0
  ) {
    throw new ValidationError(
      'Invalid pagination cursor: "offset" must be a non-negative safe integer',
    );
  }
  return decodedJson["offset"];
}

const LIMITABLE_ROOT_KEYWORDS = new Set(["SELECT", "TABLE", "VALUES"]);
const BLOCKING_TOP_LEVEL_CLAUSES = new Set(["LIMIT", "FETCH", "OFFSET", "FOR"]);
const WRITE_DML_KEYWORDS = new Set([
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
]);

/**
 * Returns true when `sql` is a single top-level `SELECT`/`WITH ... SELECT`/`TABLE`/`VALUES`
 * query without non-trailing semicolons or an existing top-level `LIMIT`, `FETCH`, `OFFSET`, or `FOR` (e.g. `FOR UPDATE`/`FOR SHARE`) clause.
 */
export function canInjectSqlPagination(
  sql: string,
  preTokenized?: readonly PgToken[],
): boolean {
  const tokens = preTokenized ?? tokenizePgSql(sql);
  if (tokens.length === 0) return false;

  let depth = 0;
  let first: string | undefined;
  let hasSelectRoot = false;
  let sawSemi = false;

  for (const tok of tokens) {
    if (tok.kind === "semi") {
      sawSemi = true;
      continue;
    }
    if (sawSemi) return false;
    if (tok.kind === "lparen") {
      depth += 1;
    } else if (tok.kind === "rparen") {
      depth = Math.max(0, depth - 1);
    } else if (depth === 0 && tok.kind === "word") {
      const upper = tok.upper;
      if (first === undefined) {
        first = upper;
        if (first !== "WITH" && !LIMITABLE_ROOT_KEYWORDS.has(first)) {
          return false;
        }
      }
      if (first === "WITH") {
        if (WRITE_DML_KEYWORDS.has(upper)) return false;
        if (LIMITABLE_ROOT_KEYWORDS.has(upper)) hasSelectRoot = true;
      }
      if (BLOCKING_TOP_LEVEL_CLAUSES.has(upper)) return false;
    }
  }

  if (first === undefined) return false;
  return first !== "WITH" || hasSelectRoot;
}

function stripTrailingSemicolons(sql: string): string {
  let end = sql.length;
  while (end > 0) {
    const ch = sql[end - 1];
    if (ch !== undefined && (ch === ";" || ch.trim() === "")) {
      end -= 1;
    } else {
      break;
    }
  }
  return sql.slice(0, end);
}

export interface PreparedReadPagination {
  readonly effectiveSql: string;
  readonly pageSize: number | undefined;
  readonly offset: number;
  readonly injectedSqlLimit: boolean;
}

export function preparePaginatedReadSql(
  sql: string,
  limit: number | undefined,
  cursor: string | undefined,
  preTokenized?: readonly PgToken[],
): PreparedReadPagination {
  if (limit === undefined && cursor === undefined) {
    return {
      effectiveSql: sql,
      pageSize: undefined,
      offset: 0,
      injectedSqlLimit: false,
    };
  }

  if (
    limit !== undefined &&
    (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_NON_STREAM_ROWS)
  ) {
    throw new ValidationError(
      `limit must be an integer between 1 and ${String(MAX_NON_STREAM_ROWS)}`,
    );
  }

  const offset = cursor !== undefined ? decodeOffsetCursor(cursor) : 0;
  const pageSize = limit ?? DEFAULT_CURSOR_PAGE_SIZE;

  const tokens = preTokenized ?? tokenizePgSql(sql);
  if (canInjectSqlPagination(sql, tokens)) {
    const hasTrailingSemi = tokens[tokens.length - 1]?.kind === "semi";
    const baseSql = hasTrailingSemi ? stripTrailingSemicolons(sql) : sql;
    if (hasTrailingSemi && tokenizePgSql(baseSql).some((t) => t.kind === "semi")) {
      // A trailing semicolon was followed by a SQL comment (e.g. `SELECT 1; -- note` or `SELECT 1; /* note */;`).
      // Fall back to in-memory slicing rather than injecting LIMIT after the semicolon.
      return {
        effectiveSql: sql,
        pageSize,
        offset,
        injectedSqlLimit: false,
      };
    }
    const offsetSql = offset > 0 ? ` OFFSET ${String(offset)}` : "";
    return {
      effectiveSql: `${baseSql}\nLIMIT ${String(pageSize + 1)}${offsetSql}`,
      pageSize,
      offset,
      injectedSqlLimit: true,
    };
  }

  return {
    effectiveSql: sql,
    pageSize,
    offset,
    injectedSqlLimit: false,
  };
}

export function sliceReadPageRows(
  rawRows: readonly Record<string, unknown>[],
  pagination: PreparedReadPagination,
  isStreaming: boolean,
): {
  rows: readonly Record<string, unknown>[];
  nextCursor?: string;
  truncated?: boolean;
} {
  if (pagination.pageSize !== undefined) {
    const windowRows = pagination.injectedSqlLimit
      ? rawRows
      : rawRows.slice(
          pagination.offset,
          pagination.offset + pagination.pageSize + 1,
        );
    const hasMore = windowRows.length > pagination.pageSize;
    const rows = hasMore
      ? windowRows.slice(0, pagination.pageSize)
      : windowRows;
    return {
      rows,
      ...(hasMore
        ? {
            truncated: true,
            nextCursor: encodeOffsetCursor(
              pagination.offset + pagination.pageSize,
            ),
          }
        : {}),
    };
  }

  if (!isStreaming && rawRows.length > MAX_NON_STREAM_ROWS) {
    return {
      rows: rawRows.slice(0, MAX_NON_STREAM_ROWS),
      truncated: true,
      nextCursor: encodeOffsetCursor(MAX_NON_STREAM_ROWS),
    };
  }

  return { rows: rawRows };
}
