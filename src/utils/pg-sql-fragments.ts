/**
 * postgres-mcp - SQL Fragment, Multi-Statement Splitter, Relation Extractor & Shell Arg Guards
 *
 * [BOUNDARY]: Lexical helpers built on `pg-sql-lexer.ts` for:
 *   - Safe DDL / index / partition SQL fragment validation (`assertSafeSqlFragment`)
 *   - Comment/string/dollar-quote-aware top-level `;` splitting (`splitSqlStatements`)
 *   - OAuth `schema:*` / `table:*:*` relation extraction (`extractSqlRelations`)
 *   - Session-dirtying statement detection (`detectsSessionDirtyingSql`)
 *   - Fail-closed CLI command argument sanitization (`sanitizeShellDoubleQuotedArg`)
 */

import { ValidationError } from "../types/index.js";
import { MAX_WHERE_BYTES, tokenizePgSql, type PgToken } from "./pg-sql-lexer.js";
import {
  FORBIDDEN_READ_KEYWORDS,
  MUTATING_OR_DOS_FUNCTIONS,
} from "./pg-sql-sets.js";

export interface ExtractedSqlRelation {
  readonly schema?: string;
  readonly table: string;
}

const DDL_FRAGMENT_FORBIDDEN_FUNCTIONS = new Set(
  [...MUTATING_OR_DOS_FUNCTIONS].filter((fn) => fn !== "nextval"),
);

const SESSION_DIRTYING_VERBS = new Set([
  "SET",
  "RESET",
  "BEGIN",
  "START",
  "PREPARE",
  "LISTEN",
  "UNLISTEN",
  "DECLARE",
  "DISCARD",
]);

const SESSION_DIRTYING_FUNCTIONS = new Set([
  "set_config",
  "pg_advisory_lock",
  "pg_advisory_lock_shared",
  "pg_try_advisory_lock",
  "pg_try_advisory_lock_shared",
]);

const RELATION_PREDECESSORS = new Set([
  "FROM",
  "USING",
  "JOIN",
  "INTO",
  "UPDATE",
  "TABLE",
  "TRUNCATE",
  "COPY",
]);

const FROM_CLAUSE_BOUNDARIES = new Set([
  "WHERE",
  "JOIN",
  "INNER",
  "LEFT",
  "RIGHT",
  "FULL",
  "CROSS",
  "NATURAL",
  "ON",
  "USING",
  "GROUP",
  "ORDER",
  "LIMIT",
  "OFFSET",
  "FETCH",
  "HAVING",
  "WINDOW",
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "RETURNING",
  "SET",
  "FOR",
  "VALUES",
  "INTO",
]);

function findCalledBlockedFunction(
  tokens: readonly PgToken[],
  blockedSet: ReadonlySet<string>,
): string | null {
  for (let i = 1; i < tokens.length; i++) {
    if (tokens[i]?.kind !== "lparen") continue;
    const callee = tokens[i - 1];
    if (
      (callee?.kind === "word" || callee?.kind === "ident") &&
      blockedSet.has(callee.lower)
    ) {
      return callee.lower;
    }
  }
  return null;
}

/**
 * Validate a bounded DDL/expression SQL fragment (column type, DEFAULT, CHECK,
 * index expression, PARTITION BY key, or FOR VALUES bound).
 *
 * Enforces balanced parentheses, closed literals/comments, zero semicolons,
 * zero raw comments, zero SELECT subqueries, zero mutating/admin verbs,
 * and zero server-I/O or DoS functions.
 */
export function assertSafeSqlFragment(
  fragment: string,
  label: string,
  options?: { allowOnDeleteUpdate?: boolean },
): string {
  const trimmed = fragment.trim();
  if (trimmed === "" || trimmed.includes("\x00")) {
    throw new ValidationError(`Invalid ${label}: must be a non-empty SQL expression`);
  }
  if (trimmed.includes("--") || trimmed.includes("/*") || trimmed.includes("*/")) {
    throw new ValidationError(`Invalid ${label}: SQL comments are not permitted`);
  }

  const tokens = tokenizePgSql(trimmed, { maxBytes: MAX_WHERE_BYTES });
  if (tokens.length === 0) {
    throw new ValidationError(`Invalid ${label}: must be a non-empty SQL expression`);
  }

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    if (tok.kind === "semi") {
      throw new ValidationError(
        `Invalid ${label}: multiple statements or semicolons are not permitted`,
      );
    }
    if (tok.kind !== "word") continue;
    if (tok.upper === "SELECT") {
      throw new ValidationError(`Invalid ${label}: subqueries (SELECT) are not permitted`);
    }
    if (FORBIDDEN_READ_KEYWORDS.has(tok.upper)) {
      const prev = tokens[i - 1];
      const isForeignKeyAction =
        options?.allowOnDeleteUpdate === true &&
        (tok.upper === "DELETE" || tok.upper === "UPDATE") &&
        prev?.kind === "word" &&
        prev.upper === "ON";
      if (!isForeignKeyAction) {
        throw new ValidationError(
          `Invalid ${label}: disallowed SQL keyword ${tok.upper}`,
        );
      }
    }
  }

  const blockedFn = findCalledBlockedFunction(
    tokens,
    DDL_FRAGMENT_FORBIDDEN_FUNCTIONS,
  );
  if (blockedFn !== null) {
    throw new ValidationError(
      `Invalid ${label}: disallowed function ${blockedFn}()`,
    );
  }

  return trimmed;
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
  if ((ch === "E" || ch === "e") && next === "'") {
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

/**
 * Validate and wrap an argument interpolated into a double-quoted CLI command template
 * (`pg_dump`, `pg_restore`, `pg_basebackup`, `pg_verifybackup`).
 *
 * Fail-closed: rejects control characters, double quotes, backslashes, and POSIX shell
 * expansion/chaining metacharacters (`$`, `` ` ``, `!`, `;`, `|`, `&`, `<`, `>`, `(`, `)`),
 * and optionally leading `-` to block positional option-flag injection.
 */
export function sanitizeShellDoubleQuotedArg(
  val: string,
  label: string,
  options?: { rejectLeadingDash?: boolean },
): string {
  if (val === "") {
    throw new ValidationError(`Validation error: ${label} must be non-empty`);
  }
  for (let i = 0; i < val.length; i++) {
    const code = val.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new ValidationError(
        `Validation error: ${label} contains disallowed control characters`,
      );
    }
  }
  if (/["$\\`!;|<>()&]/.test(val)) {
    throw new ValidationError(
      `Validation error: ${label} contains disallowed shell metacharacters`,
    );
  }
  if (options?.rejectLeadingDash === true && val.startsWith("-")) {
    throw new ValidationError(
      `Validation error: ${label} must not start with '-'`,
    );
  }
  return `"${val}"`;
}

function skipParenGroup(tokens: readonly PgToken[], openIdx: number): number {
  let depth = 0;
  for (let i = openIdx; i < tokens.length; i++) {
    const kind = tokens[i]?.kind;
    if (kind === "lparen") depth++;
    else if (kind === "rparen") {
      depth--;
      if (depth === 0) return i + 1;
    }
  }
  return tokens.length;
}

function collectCteNames(tokens: readonly PgToken[]): Set<string> {
  const cteNames = new Set<string>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok?.kind !== "word" || tok.upper !== "WITH") continue;
    let pos = i + 1;
    if (tokens[pos]?.kind === "word" && tokens[pos]?.upper === "RECURSIVE") {
      pos++;
    }
    while (pos < tokens.length) {
      const nameTok = tokens[pos];
      if (nameTok?.kind !== "word" && nameTok?.kind !== "ident") break;
      pos++;
      if (tokens[pos]?.kind === "lparen") {
        pos = skipParenGroup(tokens, pos);
      }
      if (tokens[pos]?.kind !== "word" || tokens[pos]?.upper !== "AS") break;
      pos++;
      if (tokens[pos]?.kind === "word" && tokens[pos]?.upper === "NOT") pos++;
      if (tokens[pos]?.kind === "word" && tokens[pos]?.upper === "MATERIALIZED") {
        pos++;
      }
      if (tokens[pos]?.kind !== "lparen") break;
      cteNames.add(nameTok.lower);
      pos = skipParenGroup(tokens, pos);
      if (tokens[pos]?.kind === "comma") {
        pos++;
        continue;
      }
      break;
    }
  }
  return cteNames;
}

/**
 * Extract relation (`schema.table` or `table`) references from a SQL query for OAuth scope enforcement,
 * filtering out CTE names declared via `WITH name AS (...)`.
 */
export function extractSqlRelations(sql: string): ExtractedSqlRelation[] {
  const tokens = tokenizePgSql(sql);
  const cteNames = collectCteNames(tokens);

  const relations: ExtractedSqlRelation[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok?.kind !== "word" || !RELATION_PREDECESSORS.has(tok.upper)) continue;
    const isListClause = tok.upper === "FROM" || tok.upper === "USING";
    let idx = i + 1;
    let advancedTo = i;

    while (idx < tokens.length) {
      while (
        tokens[idx]?.kind === "word" &&
        (tokens[idx]?.upper === "ONLY" ||
          tokens[idx]?.upper === "IF" ||
          tokens[idx]?.upper === "EXISTS" ||
          tokens[idx]?.upper === "NOT" ||
          tokens[idx]?.upper === "LATERAL")
      ) {
        idx++;
      }
      const first = tokens[idx];
      if (first?.kind !== "word" && first?.kind !== "ident") break;
      if (first.kind === "word" && RELATION_PREDECESSORS.has(first.upper)) {
        break;
      }
      if (
        tokens[idx + 1]?.kind === "dot" &&
        (tokens[idx + 2]?.kind === "word" || tokens[idx + 2]?.kind === "ident")
      ) {
        const tbl = tokens[idx + 2];
        if (tbl !== undefined) {
          relations.push({ schema: first.raw, table: tbl.raw });
        }
        idx += 3;
      } else {
        if (!cteNames.has(first.lower)) {
          relations.push({ table: first.raw });
        }
        idx += 1;
      }
      advancedTo = idx - 1;
      if (!isListClause) break;

      // Skip optional table alias: `AS alias` or `alias` (not a clause boundary)
      const aliasTok = tokens[idx];
      if (aliasTok?.kind === "word" && aliasTok.upper === "AS") {
        const nameTok = tokens[idx + 1];
        if (nameTok?.kind === "word" || nameTok?.kind === "ident") {
          idx += 2;
          advancedTo = idx - 1;
        }
      } else if (
        aliasTok?.kind === "ident" ||
        (aliasTok?.kind === "word" && !FROM_CLAUSE_BOUNDARIES.has(aliasTok.upper))
      ) {
        idx += 1;
        advancedTo = idx - 1;
      }

      if (tokens[idx]?.kind !== "comma") break;
      idx++;
    }

    if (advancedTo > i) {
      i = advancedTo;
    }
  }
  return relations;
}

const SESSION_DIRTYING_FN_PRE_RE = /set_config|pg_(?:try_)?advisory_lock/i;

/**
 * Detect whether a SQL string may mutate session-level PostgreSQL connection state
 * (requiring `ROLLBACK` / `DISCARD ALL` before returning a `PoolClient` to the pool).
 */
export function detectsSessionDirtyingSql(
  sql: string,
  preTokenized?: readonly PgToken[],
): boolean {
  if (preTokenized === undefined && typeof sql === "string" && sql.length <= 8192) {
    // Fast-path for single-statement ASCII-prefixed queries without ';' or session-dirtying functions
    let i = 0;
    while (i < sql.length && sql.charCodeAt(i) <= 32) i++;
    const firstCode = i < sql.length ? sql.charCodeAt(i) : 0;
    if (
      ((firstCode >= 65 && firstCode <= 90) || (firstCode >= 97 && firstCode <= 122)) &&
      !sql.includes("\x00") &&
      !SESSION_DIRTYING_FN_PRE_RE.test(sql)
    ) {
      let end = i + 1;
      while (end < sql.length) {
        const c = sql.charCodeAt(end);
        if (
          (c >= 65 && c <= 90) ||
          (c >= 97 && c <= 122) ||
          (c >= 48 && c <= 57) ||
          c === 95
        ) {
          end++;
        } else {
          break;
        }
      }
      const firstUpper = sql.slice(i, end).toUpperCase();
      if (!SESSION_DIRTYING_VERBS.has(firstUpper) && !sql.includes(";")) {
        return false;
      }
    }
  }
  try {
    const tokens = preTokenized ?? tokenizePgSql(sql);
    for (let t = 0; t < tokens.length; t++) {
      if (t === 0 || tokens[t - 1]?.kind === "semi") {
        const tok = tokens[t];
        if (tok?.kind === "word" && SESSION_DIRTYING_VERBS.has(tok.upper)) {
          return true;
        }
      }
    }
    const fn = findCalledBlockedFunction(tokens, SESSION_DIRTYING_FUNCTIONS);
    return fn !== null;
  } catch {
    return true;
  }
}
