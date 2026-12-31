/**
 * postgres-mcp - PostgreSQL SQL Lexer Escape & Quote Scanning Helpers
 *
 * [BOUNDARY]: Leaf helper module for `pg-sql-lexer.ts` handling Unicode (`U&`)
 * and PostgreSQL `E'...'` hex/octal/Unicode escape decoding plus quoted scans.
 */

import { ValidationError } from "../types/index.js";

const UNICODE_HEX6_RE = /^[0-9a-fA-F]{6}/;
const UNICODE_HEX4_RE = /^[0-9a-fA-F]{4}/;
export const DISALLOWED_UESCAPE_RE = /^[0-9a-fA-F+'"\s]$/;

function assertValidCodePoint(cp: number): void {
  if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    throw new ValidationError("Invalid Unicode escape code point in SQL identifier.");
  }
}

export function decodeUnicodeEscapes(raw: string, escChar: string): string {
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

export function scanQuotedSequence(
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
