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

const UNICODE_HEX6_RE = /^[0-9a-fA-F]{6}/;
const UNICODE_HEX4_RE = /^[0-9a-fA-F]{4}/;
const DISALLOWED_UESCAPE_RE = /^[0-9a-fA-F+'"\s]$/;

function assertValidCodePoint(cp: number): void {
  if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    throw new ValidationError("Invalid Unicode escape code point in SQL identifier.");
  }
}

function decodeUnicodeEscapes(raw: string, escChar: string): string {
  let out = "";
  let i = 0;
  while (i < raw.length) {
    const ch = raw[i] ?? "";
    if (ch !== escChar) { out += ch; i++; continue; }
    const next = raw[i + 1] ?? "";
    if (next === escChar) { out += escChar; i += 2; continue; }
    if (next === "+" && UNICODE_HEX6_RE.test(raw.slice(i + 2, i + 8))) {
      const cp = Number.parseInt(raw.slice(i + 2, i + 8), 16);
      assertValidCodePoint(cp);
      out += String.fromCodePoint(cp);
      i += 8;
      continue;
    }
    if (UNICODE_HEX4_RE.test(raw.slice(i + 1, i + 5))) {
      const cp = Number.parseInt(raw.slice(i + 1, i + 5), 16);
      assertValidCodePoint(cp);
      out += String.fromCodePoint(cp);
      i += 5;
      continue;
    }
    throw new ValidationError("Invalid Unicode escape sequence in SQL identifier.");
  }
  return out;
}

const SIMPLE_PG_ESCAPES: ReadonlyMap<string, string> = new Map([
  ["b", "\b"], ["f", "\f"], ["n", "\n"], ["r", "\r"], ["t", "\t"],
]);
const HEX_ESCAPE_RE = /^[0-9a-fA-F]{1,2}/;
const OCTAL_ESCAPE_RE = /^[0-7]{1,3}/;
const HEX_ONLY_RE = /^[0-9a-fA-F]+$/;

function decodePostgresEscape(
  sql: string,
  slashIdx: number,
): { char: string; nextIndex: number; nonAscii: boolean } {
  const esc = sql[slashIdx + 1];
  if (esc === undefined) throw new ValidationError("Unterminated escape string literal in SQL");
  const simpleChar = SIMPLE_PG_ESCAPES.get(esc);
  if (simpleChar !== undefined) {
    return { char: simpleChar, nextIndex: slashIdx + 2, nonAscii: false };
  }
  if (esc === "x") {
    const m = HEX_ESCAPE_RE.exec(sql.slice(slashIdx + 2, slashIdx + 4));
    if (!m) throw new ValidationError("Invalid hex escape sequence in SQL");
    const cp = Number.parseInt(m[0], 16);
    if (cp === 0) throw new ValidationError("NUL byte escape in SQL is not allowed");
    return { char: String.fromCharCode(cp), nextIndex: slashIdx + 2 + m[0].length, nonAscii: cp > 0x7f };
  }
  if (esc >= "0" && esc <= "7") {
    const m = OCTAL_ESCAPE_RE.exec(sql.slice(slashIdx + 1, slashIdx + 4));
    const cp = Number.parseInt(m?.[0] ?? esc, 8);
    if (cp === 0 || cp > 0xff) throw new ValidationError("Invalid octal escape sequence in SQL");
    return { char: String.fromCharCode(cp), nextIndex: slashIdx + 1 + (m?.[0].length ?? 1), nonAscii: cp > 0x7f };
  }
  if (esc === "u" || esc === "U") {
    const len = esc === "u" ? 4 : 8;
    const hex = sql.slice(slashIdx + 2, slashIdx + 2 + len);
    if (hex.length !== len || !HEX_ONLY_RE.test(hex)) {
      throw new ValidationError("Invalid Unicode escape sequence in SQL");
    }
    const cp = Number.parseInt(hex, 16);
    if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
      throw new ValidationError("Invalid Unicode code point escape in SQL");
    }
    return { char: String.fromCodePoint(cp), nextIndex: slashIdx + 2 + len, nonAscii: cp > 0x7f };
  }
  return { char: esc, nextIndex: slashIdx + 2, nonAscii: esc.charCodeAt(0) > 0x7f };
}

function scanQuotedSequence(
  sql: string,
  startQuoteIdx: number,
  quote: "'" | '"',
  allowBackslashEscape: boolean,
): { content: string; nextIndex: number; hasNonAscii: boolean } {
  const start = startQuoteIdx + 1;
  let i = start;
  let lastClean = start;
  let content = "";
  let hasNonAscii = false;

  while (i < sql.length) {
    const code = sql.charCodeAt(i);
    if (code > 0x7f) {
      hasNonAscii = true;
    }
    const ch = sql[i] ?? "";
    if (allowBackslashEscape && ch === "\\") {
      // [INVARIANT]: Decode PostgreSQL E'...' hex/octal/Unicode escapes so
      // setval(E'secret\x2eseq', ...) cannot bypass OAuth schema:* isolation.
      const decoded = decodePostgresEscape(sql, i);
      if (decoded.nonAscii) hasNonAscii = true;
      if (i > lastClean) content += sql.slice(lastClean, i);
      content += decoded.char;
      i = decoded.nextIndex;
      lastClean = i;
      continue;
    }
    if (ch === quote) {
      if (sql[i + 1] === quote) {
        if (i > lastClean) {
          content += sql.slice(lastClean, i);
        }
        content += quote;
        i += 2;
        lastClean = i;
        continue;
      }
      const tail = i > lastClean ? sql.slice(lastClean, i) : "";
      return {
        content: content.length === 0 ? tail : content + tail,
        nextIndex: i + 1,
        hasNonAscii,
      };
    }
    i++;
  }
  throw new ValidationError(
    quote === '"'
      ? "Unterminated quoted identifier in SQL"
      : "Unterminated string literal in SQL",
  );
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

function tryScanDollarToken(
  sql: string,
  start: number,
): { token: PgToken; nextIndex: number } | null {
  const second = sql.charCodeAt(start + 1);
  if (second >= 48 && second <= 57) {
    let end = start + 2;
    while (end < sql.length) {
      const c = sql.charCodeAt(end);
      if (c < 48 || c > 57) break;
      end++;
    }
    const raw = sql.slice(start, end);
    return {
      token: { kind: "param", raw, upper: raw, lower: raw },
      nextIndex: end,
    };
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
  const content = sql.slice(tagEnd + 1, closeIdx);
  return {
    token: {
      kind: "string",
      raw: content,
      upper: content.toUpperCase(),
      lower: content.toLowerCase(),
    },
    nextIndex: closeIdx + tag.length,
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
    else tokens.push({ kind: "op", raw: ch, upper: ch, lower: ch });
    i++;
  }
  if (parenDepth !== 0) throw new ValidationError("Unbalanced parentheses in SQL");
  return tokens;
}
