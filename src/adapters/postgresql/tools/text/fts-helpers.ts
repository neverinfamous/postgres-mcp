/**
 * PostgreSQL Text Tools — FTS Sanitization, Cursor Pagination & Facet Helpers
 */

import type { PostgresAdapter } from "../../postgres-adapter.js";
import { ValidationError } from "../../../../types/errors.js";
import { asNumber, isRecord } from "../../../../utils/type-guards.js";
import {
  decodeOffsetCursor,
  encodeOffsetCursor,
} from "../core/query-pagination.js";

export function resolveFtsLimit(safeLimit: number | undefined): number {
  if (safeLimit === undefined) return 100;
  if (!Number.isSafeInteger(safeLimit)) {
    throw new ValidationError("limit must be a positive integer", {
      code: "VALIDATION_ERROR",
    });
  }
  if (safeLimit < 0) {
    throw new ValidationError("limit must be non-negative", {
      code: "VALIDATION_ERROR",
    });
  }
  if (safeLimit === 0) {
    throw new ValidationError(
      "limit must be greater than 0 to prevent large payloads. Max limit is 100.",
      { code: "VALIDATION_ERROR" },
    );
  }
  if (safeLimit > 100) {
    throw new ValidationError(
      "limit must not exceed 100 to prevent large payloads",
      { code: "VALIDATION_ERROR" },
    );
  }
  return safeLimit;
}

export function resolveFtsColumns(
  columns: string[] | undefined,
  column: string | undefined,
  errorMessage: string,
): string[] {
  if (columns !== undefined && columns.length > 0) return columns;
  if (column !== undefined) return [column];
  throw new ValidationError(errorMessage);
}

const BINARY_BOOL_OPS = new Set(["AND", "OR", "&", "|", "&&", "||", "<->"]);
const UNARY_PREFIX_OPS = new Set(["NOT", "!"]);

function stripControlCharsAndQuotes(input: string): string {
  let cleaned = "";
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    cleaned += code < 32 || code === 127 ? " " : (input[i] ?? "");
  }

  let quoteCount = 0;
  for (const ch of cleaned) {
    if (ch === '"') quoteCount += 1;
  }
  if (quoteCount % 2 !== 0) {
    const lastQuote = cleaned.lastIndexOf('"');
    cleaned = `${cleaned.slice(0, lastQuote)} ${cleaned.slice(lastQuote + 1)}`;
  }
  return cleaned;
}

function balanceParensOutsideQuotes(cleaned: string): string {
  let out = "";
  let inQuotes = false;
  let openParens = 0;
  for (const ch of cleaned) {
    if (ch === '"') {
      inQuotes = !inQuotes;
      out += ch;
    } else if (!inQuotes && ch === "(") {
      openParens += 1;
      out += ch;
    } else if (!inQuotes && ch === ")") {
      if (openParens > 0) {
        openParens -= 1;
        out += ch;
      }
    } else {
      out += ch;
    }
  }
  while (openParens > 0) {
    out += ")";
    openParens -= 1;
  }
  return out.replace(/\(\s*\)/g, " ").trim().replace(/\s+/g, " ");
}

function stripLeadingParens(token: string): { prefix: string; core: string; suffix: string } {
  let start = 0;
  while (start < token.length && token[start] === "(") start += 1;
  let end = token.length;
  while (end > start && token[end - 1] === ")") end -= 1;
  return {
    prefix: token.slice(0, start),
    core: token.slice(start, end),
    suffix: token.slice(end),
  };
}

/**
 * Sanitize user FTS query text:
 * - Strips null bytes and control characters
 * - Balances unclosed quotes and parentheses
 * - Removes leading/trailing/consecutive dangling boolean operators (`AND`, `OR`, `NOT`, `&`, `|`, `!`, `&&`, `||`, `<->`)
 */
export function sanitizePgFtsQuery(rawQuery: string): string {
  const dequoted = stripControlCharsAndQuotes(rawQuery);
  const rawTokens = dequoted.trim().split(/\s+/).filter(Boolean);
  if (rawTokens.length === 0) return "";

  const filtered: { prefix: string; core: string; suffix: string }[] = [];
  for (const tok of rawTokens) {
    const parts = stripLeadingParens(tok);
    const upper = parts.core.toUpperCase();
    const isBinary = BINARY_BOOL_OPS.has(upper);
    const isUnary = UNARY_PREFIX_OPS.has(upper);
    const prev = filtered[filtered.length - 1];
    const prevUpper = prev?.core.toUpperCase();

    if (isBinary) {
      if (
        prev === undefined ||
        prev.core === "" ||
        (prevUpper !== undefined &&
          (BINARY_BOOL_OPS.has(prevUpper) || UNARY_PREFIX_OPS.has(prevUpper)))
      ) {
        if (parts.prefix || parts.suffix) {
          filtered.push({ prefix: parts.prefix, core: "", suffix: parts.suffix });
        }
        continue;
      }
      filtered.push(parts);
    } else if (isUnary) {
      if (prevUpper !== undefined && UNARY_PREFIX_OPS.has(prevUpper)) {
        if (parts.prefix || parts.suffix) {
          filtered.push({ prefix: parts.prefix, core: "", suffix: parts.suffix });
        }
        continue;
      }
      filtered.push(parts);
    } else {
      filtered.push(parts);
    }
  }

  for (let i = filtered.length - 1; i >= 0; i--) {
    const item = filtered[i];
    if (!item) continue;
    if (item.core === "") continue;
    const upper = item.core.toUpperCase();
    if (BINARY_BOOL_OPS.has(upper) || UNARY_PREFIX_OPS.has(upper)) {
      item.core = "";
    } else {
      break;
    }
  }

  const reassembled = filtered
    .map((p) => `${p.prefix}${p.core}${p.suffix}`)
    .filter((s) => s.length > 0)
    .join(" ");
  return balanceParensOutsideQuotes(reassembled);
}

export interface FtsPaginationPlan {
  readonly limitVal: number;
  readonly offset: number;
  readonly hasCursor: boolean;
  readonly limitClause: string;
}

export function buildFtsPaginationPlan(
  rawLimit: number | undefined,
  cursor: string | undefined,
): FtsPaginationPlan {
  const limitVal = resolveFtsLimit(rawLimit);
  if (cursor === undefined) {
    return {
      limitVal,
      offset: 0,
      hasCursor: false,
      limitClause: ` LIMIT ${String(limitVal + 1)}`,
    };
  }
  const offset = decodeOffsetCursor(cursor);
  return {
    limitVal,
    offset,
    hasCursor: true,
    limitClause: ` LIMIT ${String(limitVal + 1)} OFFSET ${String(offset)}`,
  };
}

export const FTS_TOTAL_WINDOW_COL = "_fts_total_count";

export function finalizeFtsRows(
  rawRows: readonly Record<string, unknown>[],
  plan: FtsPaginationPlan,
): {
  rows: Record<string, unknown>[];
  count: number;
  truncated: boolean;
  nextCursor?: string;
  windowTotal?: number;
} {
  let windowTotal: number | undefined;
  const first = rawRows[0];
  if (first && FTS_TOTAL_WINDOW_COL in first) {
    const rawTotal = first[FTS_TOTAL_WINDOW_COL];
    if (typeof rawTotal === "number" || typeof rawTotal === "string") {
      const parsedTotal = Number(rawTotal);
      if (Number.isFinite(parsedTotal)) windowTotal = parsedTotal;
    }
  }

  const cleanedRows = rawRows.map((row) => {
    if (!(FTS_TOTAL_WINDOW_COL in row)) return row;
    const { [FTS_TOTAL_WINDOW_COL]: _removed, ...rest } = row;
    return rest;
  });

  if (plan.hasCursor) {
    const hasMore = cleanedRows.length > plan.limitVal;
    const rows = hasMore ? cleanedRows.slice(0, plan.limitVal) : cleanedRows;
    return {
      rows,
      count: rows.length,
      truncated: hasMore,
      ...(hasMore
        ? { nextCursor: encodeOffsetCursor(plan.offset + plan.limitVal) }
        : {}),
      ...(windowTotal !== undefined ? { windowTotal } : {}),
    };
  }

  const hasMore = cleanedRows.length > plan.limitVal;
  const rows = hasMore ? cleanedRows.slice(0, plan.limitVal) : cleanedRows;
  const truncated =
    windowTotal !== undefined ? windowTotal > plan.limitVal : hasMore;
  return {
    rows,
    count: rows.length,
    truncated,
    ...(truncated ? { nextCursor: encodeOffsetCursor(plan.limitVal) } : {}),
    ...(windowTotal !== undefined ? { windowTotal } : {}),
  };
}

/**
 * [BOUNDARY]: Callers must pass pre-validated/sanitized SQL fragments for tableName, cfg, sanitizedCols, and tsvectorExpr; only sanitizedQuery is bound as $1. rawCols must align with sanitizedCols by index.
 */
export async function collectPgFtsFacets(
  adapter: PostgresAdapter,
  tableName: string,
  cfg: string,
  rawCols: readonly string[],
  sanitizedCols: readonly string[],
  tsvectorExpr: string,
  sanitizedQuery: string,
  windowTotal: number | undefined,
): Promise<Record<string, number>> {
  const projections = sanitizedCols.map(
    (col, idx) =>
      `COUNT(*) FILTER (WHERE to_tsvector('${cfg}', coalesce(${col}, '')) @@ plainto_tsquery('${cfg}', $1))::int AS "_f${String(idx)}"`,
  );
  if (windowTotal === undefined) {
    projections.push('COUNT(*)::int AS "_total"');
  }

  const sql = `SELECT ${projections.join(", ")} FROM ${tableName} WHERE to_tsvector('${cfg}', ${tsvectorExpr}) @@ plainto_tsquery('${cfg}', $1)`;
  const res = await adapter.executeQuery(sql, [sanitizedQuery]);
  const first: unknown = res.rows?.[0];
  const row = isRecord(first) ? first : {};

  const facets = new Map<string, number>();
  for (let i = 0; i < rawCols.length; i++) {
    const colName = rawCols[i];
    if (
      colName !== undefined &&
      colName !== "__proto__" &&
      colName !== "constructor" &&
      colName !== "prototype"
    ) {
      facets.set(colName, asNumber(row[`_f${String(i)}`], 0));
    }
  }
  facets.set("total", windowTotal ?? asNumber(row["_total"], 0));
  return Object.fromEntries(facets);
}
