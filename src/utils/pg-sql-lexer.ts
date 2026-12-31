/**
 * postgres-mcp - PostgreSQL 17-19 Spec-Compliant SQL Lexer
 *
 * [BOUNDARY]: Single-pass O(N) PostgreSQL lexical scanner used across:
 *   1. `validateQuery()` / `classifySqlForRead()` / `classifySqlForWrite()`
 *   2. `validateWhereClause()` / `sanitizeWhereClause()`
 *   3. `isReadOnlyPostgresStatement()` (Code Mode AsyncLocalStorage barrier)
 *   4. `extractSqlRelations()` (execution-time `schema:*` & `table:*:*` OAuth scopes)
 *   5. `detectsSessionDirtyingSql()` (ConnectionPool dirty-client destruction)
 */

import { ValidationError } from "../types/index.js";
import {
  DISALLOWED_UESCAPE_RE,
  decodeUnicodeEscapes,
  scanQuotedSequence,
} from "./pg-sql-lexer-escapes.js";

export const MAX_SQL_BYTES = 100 * 1024;
export const MAX_WHERE_BYTES = 10 * 1024;

export type PgTokenKind =
  | "word"
  | "ident"
  | "string"
  | "param"
  | "semi"
  | "lparen"
  | "rparen"
  | "dot"
  | "comma"
  | "op";

export interface PgToken {
  readonly kind: PgTokenKind;
  readonly raw: string;
  readonly upper: string;
  readonly lower: string;
}

export interface LexOptions {
  readonly maxBytes?: number;
  readonly forbidComments?: boolean;
}

function isIdentStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code >= 0x80
  );
}

function isIdentPart(code: number): boolean {
  return (
    isIdentStart(code) || (code >= 48 && code <= 57) || code === 36 // '$'
  );
}

function isDollarTagPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function skipWhitespaceAndComments(
  sql: string,
  start: number,
  forbidComments: boolean,
): number {
  let i = start;
  while (i < sql.length) {
    const ch = sql[i] ?? "";
    const code = sql.charCodeAt(i);
    if (code <= 32 || (code > 0x7f && /\s/.test(ch))) {
      i++;
      continue;
    }
    const next = sql[i + 1] ?? "";
    if ((ch === "-" && next === "-") || (ch === "/" && next === "*")) {
      i = skipCommentOrThrow(sql, i, forbidComments, true);
      continue;
    }
    break;
  }
  return i;
}

function readOptionalUescape(
  sql: string,
  afterQuoteIdx: number,
  forbidComments: boolean,
): { escChar: string; nextIndex: number } {
  let i = skipWhitespaceAndComments(sql, afterQuoteIdx, forbidComments);
  if (sql.slice(i, i + 7).toUpperCase() !== "UESCAPE") {
    return { escChar: "\\", nextIndex: afterQuoteIdx };
  }
  const afterKw = sql[i + 7] ?? "";
  if (afterKw !== "" && isIdentPart(sql.charCodeAt(i + 7))) {
    return { escChar: "\\", nextIndex: afterQuoteIdx };
  }
  i = skipWhitespaceAndComments(sql, i + 7, forbidComments);
  if (sql[i] !== "'") {
    throw new ValidationError("Invalid UESCAPE clause in SQL");
  }
  const escLit = scanQuotedSequence(sql, i, "'", false);
  if (escLit.content.length !== 1 || DISALLOWED_UESCAPE_RE.test(escLit.content)) {
    throw new ValidationError("UESCAPE must be a valid single character");
  }
  return { escChar: escLit.content, nextIndex: escLit.nextIndex };
}

function scanDollarTokenSpan(
  sql: string,
  start: number,
):
  | { kind: "param"; nextIndex: number }
  | { kind: "string"; contentStart: number; closeIdx: number; nextIndex: number }
  | null {
  const second = sql.charCodeAt(start + 1);
  if (second >= 48 && second <= 57) {
    let end = start + 2;
    while (end < sql.length) {
      const c = sql.charCodeAt(end);
      if (c < 48 || c > 57) break;
      end++;
    }
    return { kind: "param", nextIndex: end };
  }
  let tagEnd = start + 1;
  if (tagEnd < sql.length && sql[tagEnd] !== "$") {
    if (!isIdentStart(sql.charCodeAt(tagEnd))) return null;
    tagEnd++;
    while (tagEnd < sql.length && sql[tagEnd] !== "$") {
      if (!isDollarTagPart(sql.charCodeAt(tagEnd))) return null;
      tagEnd++;
    }
  }
  if (sql[tagEnd] !== "$") return null;
  const tag = sql.slice(start, tagEnd + 1);
  const closeIdx = sql.indexOf(tag, tagEnd + 1);
  if (closeIdx === -1) {
    throw new ValidationError(`Unterminated dollar-quoted string (${tag})`);
  }
  return {
    kind: "string",
    contentStart: tagEnd + 1,
    closeIdx,
    nextIndex: closeIdx + tag.length,
  };
}

function tryScanDollarToken(
  sql: string,
  start: number,
): { token: PgToken; nextIndex: number } | null {
  const span = scanDollarTokenSpan(sql, start);
  if (span === null) return null;
  if (span.kind === "param") {
    const raw = sql.slice(start, span.nextIndex);
    return {
      token: { kind: "param", raw, upper: raw, lower: raw },
      nextIndex: span.nextIndex,
    };
  }
  const content = sql.slice(span.contentStart, span.closeIdx);
  return {
    token: {
      kind: "string",
      raw: content,
      upper: content.toUpperCase(),
      lower: content.toLowerCase(),
    },
    nextIndex: span.nextIndex,
  };
}

const PREFIXED_QUOTE_CHARS = new Set(["E", "e", "B", "b", "X", "x", "N", "n"]);

function tryScanLiteralOrIdent(
  sql: string,
  i: number,
  forbidComments: boolean,
): { token: PgToken; nextIndex: number } | null {
  const ch = sql[i] ?? "";
  const next = sql[i + 1] ?? "";
  if ((ch === "U" || ch === "u") && next === "&") {
    const q = sql[i + 2];
    if (q === "'" || q === '"') {
      const scanned = scanQuotedSequence(sql, i + 2, q, false);
      const uesc = readOptionalUescape(sql, scanned.nextIndex, forbidComments);
      const decoded = decodeUnicodeEscapes(
        scanned.content,
        uesc.escChar,
      ).normalize("NFC");
      if (q === '"' && (decoded.length === 0 || decoded.includes("\x00"))) {
        throw new ValidationError("Invalid Unicode quoted identifier");
      }
      return {
        token: {
          kind: q === '"' ? "ident" : "string",
          raw: decoded,
          upper: decoded.toUpperCase(),
          lower: decoded.toLowerCase(),
        },
        nextIndex: uesc.nextIndex,
      };
    }
  }
  if (PREFIXED_QUOTE_CHARS.has(ch) && next === "'") {
    const scanned = scanQuotedSequence(
      sql,
      i + 1,
      "'",
      ch === "E" || ch === "e",
    );
    return {
      token: {
        kind: "string",
        raw: scanned.content,
        upper: scanned.content.toUpperCase(),
        lower: scanned.content.toLowerCase(),
      },
      nextIndex: scanned.nextIndex,
    };
  }
  if (ch === "'" || ch === '"') {
    const scanned = scanQuotedSequence(sql, i, ch, false);
    const norm = scanned.hasNonAscii
      ? scanned.content.normalize("NFC")
      : scanned.content;
    if (ch === '"' && norm.length === 0) {
      throw new ValidationError("Empty quoted identifier is not allowed");
    }
    return {
      token: {
        kind: ch === '"' ? "ident" : "string",
        raw: norm,
        upper: norm.toUpperCase(),
        lower: norm.toLowerCase(),
      },
      nextIndex: scanned.nextIndex,
    };
  }
  if (ch === "$") {
    return tryScanDollarToken(sql, i);
  }
  return null;
}

function skipCommentOrThrow(
  sql: string,
  i: number,
  forbidComments: boolean,
  hasPrecedingTokens: boolean,
): number {
  const next = sql[i + 1] ?? "";
  if (sql[i] === "-" && next === "-") {
    if (forbidComments) {
      throw new ValidationError("contains SQL line comment");
    }
    const nlIdx = sql.indexOf("\n", i + 2);
    const lineRest = nlIdx === -1 ? sql.slice(i + 2) : sql.slice(i + 2, nlIdx);
    if (hasPrecedingTokens && lineRest.trim() === "") {
      throw new ValidationError(
        "Query contains potentially dangerous patterns: trailing line comment",
      );
    }
    return nlIdx === -1 ? sql.length : nlIdx + 1;
  }
  if (forbidComments) {
    throw new ValidationError("contains SQL block comment");
  }
  let pos = i + 2;
  let depth = 1;
  while (pos < sql.length && depth > 0) {
    if (sql[pos] === "/" && sql[pos + 1] === "*") {
      depth++;
      pos += 2;
    } else if (sql[pos] === "*" && sql[pos + 1] === "/") {
      depth--;
      pos += 2;
    } else {
      pos++;
    }
  }
  if (depth > 0) {
    throw new ValidationError("Unterminated block comment in SQL");
  }
  return pos;
}

function scanWordToken(
  sql: string,
  start: number,
  firstCode: number,
): { token: PgToken; nextIndex: number } {
  let hasNonAscii = firstCode >= 0x80;
  let end = start + 1;
  while (end < sql.length) {
    const c = sql.charCodeAt(end);
    if (!isIdentPart(c)) break;
    if (c >= 0x80) hasNonAscii = true;
    end++;
  }
  const slice = sql.slice(start, end);
  const raw = hasNonAscii ? slice.normalize("NFC") : slice;
  return {
    token: { kind: "word", raw, upper: raw.toUpperCase(), lower: raw.toLowerCase() },
    nextIndex: end,
  };
}

const TOK_LPAREN: PgToken = Object.freeze({ kind: "lparen", raw: "(", upper: "(", lower: "(" });
const TOK_RPAREN: PgToken = Object.freeze({ kind: "rparen", raw: ")", upper: ")", lower: ")" });
const TOK_SEMI: PgToken = Object.freeze({ kind: "semi", raw: ";", upper: ";", lower: ";" });
const TOK_DOT: PgToken = Object.freeze({ kind: "dot", raw: ".", upper: ".", lower: "." });
const TOK_COMMA: PgToken = Object.freeze({ kind: "comma", raw: ",", upper: ",", lower: "," });

function isBlankSql(sql: string): boolean {
  for (let i = 0; i < sql.length; i++) {
    const c = sql.charCodeAt(i);
    if (c > 32 && (c <= 0x7f || !/\s/.test(sql[i] ?? ""))) return false;
  }
  return true;
}

function skipLiteralOrIdentEnd(
  sql: string,
  i: number,
  forbidComments: boolean,
): number | null {
  const ch = sql[i] ?? "";
  const next = sql[i + 1] ?? "";
  if ((ch === "U" || ch === "u") && next === "&") {
    const q = sql[i + 2];
    if (q === "'" || q === '"') {
      const scanned = scanQuotedSequence(sql, i + 2, q, false);
      return readOptionalUescape(sql, scanned.nextIndex, forbidComments).nextIndex;
    }
  }
  if (PREFIXED_QUOTE_CHARS.has(ch) && next === "'") {
    return scanQuotedSequence(sql, i + 1, "'", ch === "E" || ch === "e").nextIndex;
  }
  if (ch === "'" || ch === '"') {
    return scanQuotedSequence(sql, i, ch, false).nextIndex;
  }
  if (ch === "$") {
    const span = scanDollarTokenSpan(sql, i);
    return span !== null ? span.nextIndex : null;
  }
  return null;
}

/**
 * Find the index of the last top-level semicolon in a PostgreSQL SQL string
 * using the canonical lexer scanners (ignoring strings, dollar-quotes, and comments).
 * Throws `ValidationError` on malformed quoted literals, identifiers, or comments.
 * Returns -1 when no top-level semicolon is present.
 */
export function findLastTopLevelSemicolon(sql: string): number {
  let lastSemi = -1;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";
    if ((ch === "-" && next === "-") || (ch === "/" && next === "*")) {
      i = skipCommentOrThrow(sql, i, false, false);
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "$" || next === "'" || next === "&") {
      const nextIndex = skipLiteralOrIdentEnd(sql, i, false);
      if (nextIndex !== null) {
        i = nextIndex;
        continue;
      }
    }
    if (isIdentStart(sql.charCodeAt(i))) {
      i++;
      while (i < sql.length && isIdentPart(sql.charCodeAt(i))) i++;
      continue;
    }
    if (ch === ";") {
      lastSemi = i;
    }
    i++;
  }
  return lastSemi;
}

/**
 * Tokenize a PostgreSQL SQL string in a single linear pass.
 */
export function tokenizePgSql(
  sql: string,
  options?: LexOptions,
): PgToken[] {
  if (typeof sql !== "string" || isBlankSql(sql)) {
    throw new ValidationError("Query must be a non-empty string");
  }
  if (sql.includes("\x00")) {
    throw new ValidationError("Null bytes are not allowed in SQL");
  }
  const maxBytes = options?.maxBytes ?? MAX_SQL_BYTES;
  if (sql.length > maxBytes || (sql.length * 3 > maxBytes && Buffer.byteLength(sql, "utf8") > maxBytes)) {
    throw new ValidationError(`SQL exceeds maximum allowed length of ${String(maxBytes)} bytes`);
  }
  const forbidComments = options?.forbidComments === true;
  const tokens: PgToken[] = [];
  let parenDepth = 0;
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i] ?? "";
    const code = sql.charCodeAt(i);
    if (code <= 32 || (code > 0x7f && /\s/.test(ch))) {
      i++;
      continue;
    }
    const next = sql[i + 1] ?? "";
    if ((ch === "-" && next === "-") || (ch === "/" && next === "*")) {
      i = skipCommentOrThrow(sql, i, forbidComments, tokens.length > 0);
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "$" || next === "'" || next === "&") {
      const lit = tryScanLiteralOrIdent(sql, i, forbidComments);
      if (lit !== null) {
        tokens.push(lit.token);
        i = lit.nextIndex;
        continue;
      }
    }
    if (isIdentStart(code)) {
      const word = scanWordToken(sql, i, code);
      tokens.push(word.token);
      i = word.nextIndex;
      continue;
    }
    if (ch === "(") { parenDepth++; tokens.push(TOK_LPAREN); }
    else if (ch === ")") {
      if (--parenDepth < 0) throw new ValidationError("Unbalanced parentheses in SQL");
      tokens.push(TOK_RPAREN);
    } else if (ch === ";") tokens.push(TOK_SEMI);
    else if (ch === ".") tokens.push(TOK_DOT);
    else if (ch === ",") tokens.push(TOK_COMMA);
    // [INVARIANT]: ASCII digits (0-9) and multi-char operators emit single-char { kind: "op" } tokens (relied upon by assertSafeColumnType and scope-regtype-array-helpers.ts).
    else tokens.push({ kind: "op", raw: ch, upper: ch, lower: ch });
    i++;
  }
  if (parenDepth !== 0) throw new ValidationError("Unbalanced parentheses in SQL");
  return tokens;
}
