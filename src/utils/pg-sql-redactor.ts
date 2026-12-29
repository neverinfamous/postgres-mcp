/**
 * postgres-mcp — Non-Throwing PostgreSQL SQL Literal Redactor
 *
 * [INTENT]: Single-pass O(N) lexical scanner that masks PostgreSQL string
 * literals (`'...'`, `E'...'`, `B'...'`, `X'...'`, `N'...'`, `U&'...'`,
 * `$tag$...$tag$`) and strips/masks comments (`--`, nested `/* ... *\/`) inside
 * audited SQL arguments while preserving `"quoted identifiers"` and `$1` params.
 * [INVARIANT]: Never throws on malformed or truncated SQL — unterminated
 * string literals, dollar-quoted strings, and block comments are masked
 * fail-closed through EOF (`'***'` / `/*[REDACTED]*\/`).
 */

const PREFIXED_STRING_CHARS = new Set(["E", "e", "B", "b", "X", "x", "N", "n"]);

function isIdentStart(code: number): boolean {
  return (
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code >= 0x80
  );
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57) || code === 36;
}

function isDollarTagPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function findLineCommentEnd(sql: string, fromIdx: number): number {
  for (let k = fromIdx; k < sql.length; k++) {
    const code = sql.charCodeAt(k);
    if (code === 10 || code === 13) return k;
  }
  return -1;
}

/**
 * Advance past whitespace and SQL comments after a closing `'` to detect
 * PostgreSQL newline-separated string literal continuations.
 * Returns `{ nextIndex, sawNewline, unterminated }`.
 */
function skipContinuationTrivia(
  sql: string,
  fromIdx: number,
): { nextIndex: number; sawNewline: boolean; unterminated: boolean } {
  let j = fromIdx;
  let sawNewline = false;
  while (j < sql.length) {
    const c = sql[j];
    if (c === "\n" || c === "\r") {
      sawNewline = true;
      j++;
      continue;
    }
    if (c === " " || c === "\t" || c === "\f" || c === "\v") {
      j++;
      continue;
    }
    if (c === "-" && sql[j + 1] === "-") {
      const nlIdx = findLineCommentEnd(sql, j + 2);
      if (nlIdx === -1) return { nextIndex: sql.length, sawNewline, unterminated: false };
      sawNewline = true;
      j = sql[nlIdx] === "\r" && sql[nlIdx + 1] === "\n" ? nlIdx + 2 : nlIdx + 1;
      continue;
    }
    if (c === "/" && sql[j + 1] === "*") {
      const block = scanNestedBlockComment(sql, j);
      if (!block.terminated) {
        return { nextIndex: sql.length, sawNewline, unterminated: true };
      }
      if (block.hasNewline) sawNewline = true;
      j = block.end;
      continue;
    }
    break;
  }
  return { nextIndex: j, sawNewline, unterminated: false };
}

function scanSingleQuotedEnd(
  sql: string,
  startQuoteIdx: number,
  allowBackslashEscape: boolean,
): number {
  let i = startQuoteIdx + 1;
  while (i < sql.length) {
    const ch = sql[i];
    if (allowBackslashEscape && ch === "\\") {
      i += 2;
      continue;
    }
    if (ch === "'") {
      if (sql[i + 1] === "'") {
        i += 2;
        continue;
      }
      if (allowBackslashEscape) {
        const trivia = skipContinuationTrivia(sql, i + 1);
        if (trivia.unterminated) return sql.length;
        if (trivia.sawNewline && sql[trivia.nextIndex] === "'") {
          i = trivia.nextIndex + 1;
          continue;
        }
      }
      return i + 1;
    }
    i++;
  }
  return sql.length;
}

function scanDoubleQuotedIdentEnd(sql: string, startQuoteIdx: number): number {
  let i = startQuoteIdx + 1;
  while (i < sql.length) {
    if (sql[i] === '"') {
      if (sql[i + 1] === '"') {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  return -1;
}

function tryMatchDollarTag(sql: string, start: number): string | null {
  let tagEnd = start + 1;
  if (tagEnd < sql.length && sql[tagEnd] !== "$") {
    if (!isIdentStart(sql.charCodeAt(tagEnd))) return null;
    tagEnd++;
    while (tagEnd < sql.length && sql[tagEnd] !== "$") {
      if (!isDollarTagPart(sql.charCodeAt(tagEnd))) return null;
      tagEnd++;
    }
  }
  return sql[tagEnd] === "$" ? sql.slice(start, tagEnd + 1) : null;
}

function scanNestedBlockComment(
  sql: string,
  start: number,
): { end: number; terminated: boolean; hasNewline: boolean } {
  let pos = start + 2;
  let depth = 1;
  let hasNewline = false;
  while (pos < sql.length && depth > 0) {
    const ch = sql[pos];
    if (ch === "/" && sql[pos + 1] === "*") {
      depth++;
      pos += 2;
    } else if (ch === "*" && sql[pos + 1] === "/") {
      depth--;
      pos += 2;
    } else {
      if (ch === "\n" || ch === "\r") hasNewline = true;
      pos++;
    }
  }
  return { end: pos, terminated: depth === 0, hasNewline };
}

/**
 * Match and redact PostgreSQL quoted string literal tokens starting at `i`
 * (`U&'...'`, `E/B/X/N'...'`, `'...'`, and `$tag$...$tag$`).
 */
function tryRedactQuotedLiteral(
  sql: string,
  i: number,
  ch: string,
  next: string,
  atTokenBoundary: boolean,
): { replacement: string; nextIndex: number } | null {
  const atBoundary = atTokenBoundary || i === 0 || !isIdentPart(sql.charCodeAt(i - 1));

  // Unicode escape string literal `U&'...'` (preserve `U&"ident"`)
  if ((ch === "U" || ch === "u") && next === "&" && sql[i + 2] === "'" && atBoundary) {
    return {
      replacement: "U&'***'",
      nextIndex: scanSingleQuotedEnd(sql, i + 2, false),
    };
  }

  // Prefixed string literals `E'...'`, `B'...'`, `X'...'`, `N'...'`
  if (PREFIXED_STRING_CHARS.has(ch) && next === "'" && atBoundary) {
    return {
      replacement: `${ch}'***'`,
      nextIndex: scanSingleQuotedEnd(sql, i + 1, ch === "E" || ch === "e"),
    };
  }

  if (ch === "'") {
    return {
      replacement: "'***'",
      nextIndex: scanSingleQuotedEnd(sql, i, false),
    };
  }

  // Dollar-quoted string `$tag$...$tag$` (preserve positional params `$1` and identifiers like `foo$bar$`)
  if (ch === "$" && atBoundary) {
    const tag = tryMatchDollarTag(sql, i);
    if (tag !== null) {
      const closeIdx = sql.indexOf(tag, i + tag.length);
      return {
        replacement: `${tag}***${tag}`,
        nextIndex: closeIdx === -1 ? sql.length : closeIdx + tag.length,
      };
    }
  }

  return null;
}

/**
 * Redact all PostgreSQL string literals and block/line comment bodies in `sql`
 * in a single O(N) pass without throwing on malformed queries.
 */
export function redactPgSqlLiterals(sql: string): string {
  if (sql === "") return sql;
  let out = "";
  let lastClean = 0;
  let i = 0;

  while (i < sql.length) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";

    // Line comment: `-- ...` (mask body to prevent secrets hidden in comments)
    if (ch === "-" && next === "-") {
      out += sql.slice(lastClean, i);
      const nlIdx = findLineCommentEnd(sql, i + 2);
      if (nlIdx === -1) return `${out}-- [REDACTED]`;
      out += "-- [REDACTED]\n";
      i = sql[nlIdx] === "\r" && sql[nlIdx + 1] === "\n" ? nlIdx + 2 : nlIdx + 1;
      lastClean = i;
      continue;
    }

    // Nested PostgreSQL block comment: `/* ... */`
    if (ch === "/" && next === "*") {
      out += `${sql.slice(lastClean, i)}/*[REDACTED]*/`;
      i = scanNestedBlockComment(sql, i).end;
      lastClean = i;
      continue;
    }

    // Double-quoted identifier `"..."` — preserve closed identifier verbatim;
    // fail closed on unterminated quotes so trailing literals/comments never leak.
    if (ch === '"') {
      const end = scanDoubleQuotedIdentEnd(sql, i);
      if (end === -1) return `${out}${sql.slice(lastClean, i)}"[REDACTED]"`;
      i = end;
      continue;
    }

    const literal = tryRedactQuotedLiteral(sql, i, ch, next, i === lastClean);
    if (literal !== null) {
      out += `${sql.slice(lastClean, i)}${literal.replacement}`;
      i = literal.nextIndex;
      lastClean = i;
      continue;
    }

    i++;
  }

  if (lastClean === 0) return sql;
  return out + sql.slice(lastClean);
}
