/**
 * postgres-mcp - Lexical Multi-Statement SQL Splitter
 *
 * [BOUNDARY]: Splits multi-statement SQL strings (such as audit snapshot data INSERTs)
 * on top-level `;` tokens without breaking multi-line strings, quoted identifiers,
 * comments, or dollar-quoted blocks, and without applying the 100 KB user-query cap.
 */

function isIdentPart(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    (code >= 65 && code <= 90) ||
    (code >= 97 && code <= 122) ||
    code === 95 ||
    code === 36 ||
    code >= 128
  );
}

function advanceOverDollarTag(sql: string, pos: number): number | null {
  const len = sql.length;
  let end = pos + 1;
  while (end < len && sql[end] !== "$") {
    const code = sql.charCodeAt(end);
    const isTagChar =
      (code >= 65 && code <= 90) ||
      (code >= 97 && code <= 122) ||
      (code >= 48 && code <= 57 && end > pos + 1) ||
      code === 95 ||
      code >= 0x80;
    if (!isTagChar) return null;
    end++;
  }
  if (end >= len || sql[end] !== "$") return null;
  const tag = sql.slice(pos, end + 1);
  const closeIdx = sql.indexOf(tag, end + 1);
  return closeIdx === -1 ? len : closeIdx + tag.length;
}

function skipCommentOrQuotedSpan(sql: string, i: number): number | null {
  const len = sql.length;
  const ch = sql[i];
  const next = sql[i + 1];
  if (ch === "-" && next === "-") {
    const nl = sql.indexOf("\n", i + 2);
    return nl === -1 ? len : nl + 1;
  }
  if (ch === "/" && next === "*") {
    let depth = 1;
    let p = i + 2;
    while (p < len && depth > 0) {
      if (sql[p] === "/" && sql[p + 1] === "*") {
        depth++;
        p += 2;
      } else if (sql[p] === "*" && sql[p + 1] === "/") {
        depth--;
        p += 2;
      } else {
        p++;
      }
    }
    return p;
  }
  if (
    (ch === "E" || ch === "e") &&
    next === "'" &&
    (i === 0 || !isIdentPart(sql.charCodeAt(i - 1)))
  ) {
    let p = i + 2;
    while (p < len) {
      if (sql[p] === "\\") p += 2;
      else if (sql[p] === "'" && sql[p + 1] === "'") p += 2;
      else if (sql[p] === "'") return p + 1;
      else p++;
    }
    return p;
  }
  if (ch === "'" || ch === '"') {
    const quote = ch;
    let p = i + 1;
    while (p < len) {
      if (sql[p] === quote && sql[p + 1] === quote) p += 2;
      else if (sql[p] === quote) return p + 1;
      else p++;
    }
    return p;
  }
  if (ch === "$") {
    return advanceOverDollarTag(sql, i);
  }
  return null;
}

/**
 * Lexically split a multi-statement SQL string (such as audit snapshot data INSERTs)
 * on top-level `;` tokens without breaking multi-line strings, quoted identifiers,
 * comments, or dollar-quoted blocks, and without applying the 100 KB user-query cap.
 */
export function splitSqlStatements(sql: string): string[] {
  const statements: string[] = [];
  const len = sql.length;
  let stmtStart = 0;
  let i = 0;

  while (i < len) {
    const skipped = skipCommentOrQuotedSpan(sql, i);
    if (skipped !== null) {
      i = skipped;
      continue;
    }
    if (sql[i] === ";") {
      const candidate = sql.slice(stmtStart, i + 1).trim();
      if (candidate !== "" && candidate !== ";") {
        statements.push(candidate);
      }
      stmtStart = i + 1;
    }
    i++;
  }

  const trailing = sql.slice(stmtStart).trim();
  if (trailing !== "") {
    statements.push(trailing);
  }
  return statements;
}
