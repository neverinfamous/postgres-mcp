/**
 * postgres-mcp - Backup Copy-Export Query Helpers
 *
 * [INTENT]: Isolated SQL query resolution and LIMIT enforcement helpers for `CopyExportSchema`.
 */

import { z } from "zod";
import { sanitizeTableName } from "../../../utils/identifiers.js";
import { tokenizePgSql } from "../../../utils/pg-sql-lexer.js";

export function resolveCopyExportTableQuery(
  table: string,
  explicitSchema: string | undefined,
  effectiveLimit: number,
  ctx: z.RefinementCtx,
): string | typeof z.NEVER {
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
      ctx.addIssue({
        code: "custom",
        message: `Invalid qualified table name "${table}". Use "schema.table" or separate schema and table parameters.`,
        path: ["table"],
      });
      return z.NEVER;
    }
    if (
      normalizedExplicitSchema !== undefined &&
      normalizedExplicitSchema !== parts[0]
    ) {
      ctx.addIssue({
        code: "custom",
        message: `Conflicting schema "${normalizedExplicitSchema}" and qualified table "${table}"`,
        path: ["schema"],
      });
      return z.NEVER;
    }
    schemaName = parts[0];
    tableName = parts[1];
  }

  try {
    // [INTENT]: Fetch effectiveLimit + 1 sentinel row so the handler detects truncation without COUNT(*).
    return `SELECT * FROM ${sanitizeTableName(tableName, schemaName)} LIMIT ${String(effectiveLimit + 1)}`;
  } catch (err: unknown) {
    ctx.addIssue({
      code: "custom",
      message: err instanceof Error ? err.message : String(err),
      path: ["table"],
    });
    return z.NEVER;
  }
}

function skipDollarTag(sql: string, start: number): number | null {
  let j = start + 1;
  while (j < sql.length && sql[j] !== "$") {
    const ch = sql[j] ?? "";
    const valid = j === start + 1 ? /[a-zA-Z_]/.test(ch) : /[a-zA-Z0-9_]/.test(ch);
    if (!valid) return null;
    j++;
  }
  if (j >= sql.length) return null;
  const tag = sql.slice(start, j + 1);
  const closeIdx = sql.indexOf(tag, j + 1);
  return closeIdx === -1 ? sql.length : closeIdx + tag.length;
}

function skipBlockComment(sql: string, start: number): number {
  let depth = 1;
  let i = start + 2;
  while (i < sql.length && depth > 0) {
    if (sql[i] === "/" && sql[i + 1] === "*") {
      depth++;
      i += 2;
    } else if (sql[i] === "*" && sql[i + 1] === "/") {
      depth--;
      i += 2;
    } else {
      i++;
    }
  }
  return i;
}

/**
 * Strip a trailing top-level semicolon (and any trailing SQL comments after it)
 * using an O(N) lexical scan that skips strings, dollar-quotes, and nested comments.
 */
function stripTrailingSemicolonAndComments(sql: string): string {
  let lastSemi = -1;
  for (let i = 0; i < sql.length; i++) {
    const ch = sql[i];
    const next = sql[i + 1];
    if (
      (ch === "E" || ch === "e") &&
      next === "'" &&
      (i === 0 || !/[A-Za-z0-9_$]/.test(sql[i - 1] ?? ""))
    ) {
      for (i += 2; i < sql.length; i++) {
        if (sql[i] === "\\") {
          i++;
          continue;
        }
        if (sql[i] !== "'") continue;
        if (sql[i + 1] === "'") {
          i++;
          continue;
        }
        break;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      for (i++; i < sql.length; i++) {
        if (sql[i] !== q) continue;
        if (sql[i + 1] === q) {
          i++;
          continue;
        }
        break;
      }
      continue;
    }
    if (ch === "-" && next === "-") {
      const nl = sql.indexOf("\n", i + 2);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === "/" && next === "*") {
      i = skipBlockComment(sql, i) - 1;
      continue;
    }
    if (ch === "$") {
      const after = skipDollarTag(sql, i);
      if (after !== null) {
        i = after - 1;
        continue;
      }
    }
    if (ch === ";") lastSemi = i;
  }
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
