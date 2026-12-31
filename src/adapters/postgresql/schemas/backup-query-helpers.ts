/**
 * postgres-mcp - Backup Copy-Export Query Helpers
 *
 * [INTENT]: Isolated SQL query resolution and LIMIT enforcement helpers for `CopyExportSchema`.
 */

import { sanitizeTableName } from "../../../utils/identifiers.js";
import {
  findLastTopLevelSemicolon,
  tokenizePgSql,
} from "../../../utils/pg-sql-lexer.js";

export type CopyExportTableQueryResult =
  | { ok: true; query: string }
  | { ok: false; message: string; path: string[] };

export function resolveCopyExportTableQuery(
  table: string,
  explicitSchema: string | undefined,
  effectiveLimit: number,
): CopyExportTableQueryResult {
  // Split as schema.table only when there are exactly two non-empty dot-separated parts;
  // reject malformed dot-separated names or conflicting explicit schemas immediately.
  let tableName = table;
  const normalizedExplicitSchema =
    explicitSchema !== undefined && explicitSchema.trim() !== ""
      ? explicitSchema
      : undefined;
  let schemaName = normalizedExplicitSchema ?? "public";

  if (table.includes(".")) {
    const parts = table.split(".");
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return {
        ok: false,
        message: `Invalid qualified table name "${table}". Use "schema.table" or separate schema and table parameters.`,
        path: ["table"],
      };
    }
    if (
      normalizedExplicitSchema !== undefined &&
      normalizedExplicitSchema !== parts[0]
    ) {
      return {
        ok: false,
        message: `Conflicting schema "${normalizedExplicitSchema}" and qualified table "${table}"`,
        path: ["schema"],
      };
    }
    schemaName = parts[0];
    tableName = parts[1];
  }

  try {
    // [INTENT]: Fetch effectiveLimit + 1 sentinel row so the handler detects truncation without COUNT(*).
    return {
      ok: true,
      query: `SELECT * FROM ${sanitizeTableName(tableName, schemaName)} LIMIT ${String(effectiveLimit + 1)}`,
    };
  } catch (err: unknown) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
      path: ["table"],
    };
  }
}

/**
 * Strip a trailing top-level semicolon (and any trailing SQL comments after it)
 * using the canonical PostgreSQL lexer scanners.
 */
function stripTrailingSemicolonAndComments(sql: string): string {
  const lastSemi = findLastTopLevelSemicolon(sql);
  return lastSemi === -1 ? sql : sql.slice(0, lastSemi).trimEnd();
}

export function enforceQueryExportLimit(
  query: string,
  effectiveLimit: number,
): string {
  const trimmed = query.trim();
  if (trimmed === "") return query;
  let tokens;
  try {
    tokens = tokenizePgSql(trimmed);
  } catch {
    // Defer invalid SQL syntax errors to executeReadQuery's read-only classifier.
    return query;
  }
  const hasTrailingSemi =
    tokens.length > 0 && tokens[tokens.length - 1]?.kind === "semi";
  const body = hasTrailingSemi ? tokens.slice(0, -1) : tokens;
  if (body.length === 0 || body.some((t) => t.kind === "semi")) {
    return query;
  }
  // If the statement already ends with a top-level `LIMIT <digits>` <= effectiveLimit, keep it.
  let digitEnd = body.length - 1;
  const digitChars: string[] = [];
  while (digitEnd >= 0) {
    const t = body[digitEnd];
    // [INVARIANT]: tokenizePgSql emits ASCII digits as single-char { kind: "op" } tokens.
    if (t?.kind === "op" && t.raw.length === 1 && t.raw >= "0" && t.raw <= "9") {
      digitChars.push(t.raw);
      digitEnd--;
    } else {
      break;
    }
  }
  const digits = digitChars.length > 0 ? digitChars.reverse().join("") : "";
  if (digits !== "" && digitEnd >= 0) {
    const limitKw = body[digitEnd];
    if (limitKw?.kind === "word" && limitKw.upper === "LIMIT") {
      const parsed = Number(digits);
      if (Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= effectiveLimit) {
        return query;
      }
    }
  }
  const inner = hasTrailingSemi
    ? stripTrailingSemicolonAndComments(trimmed)
    : trimmed;
  return `SELECT * FROM (\n${inner}\n) AS _mcp_export LIMIT ${String(effectiveLimit + 1)}`;
}
