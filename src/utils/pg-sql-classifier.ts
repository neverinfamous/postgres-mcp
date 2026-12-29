/**
 * postgres-mcp - PostgreSQL Token Classifiers & Relation Extractors
 *
 * [BOUNDARY]: Consumes `PgToken[]` from `pg-sql-lexer.ts` to enforce:
 *   - Read-only statement grammar & side-effect function blocking (`classifySqlForRead`)
 *   - Default-deny `COPY ... PROGRAM` blocking (`hasCopyProgram`, `assertNoCopyProgram`, `classifySqlForWrite`; opt-in via `ALLOW_COPY_PROGRAM=true`)
 *   - Lexer-backed `WHERE` clause validation (`classifyWhereClause`)
 *   - Relation target extraction for OAuth `schema:*`/`table:*:*` (`extractSqlRelations`)
 *   - Session-dirtying statement detection (`detectsSessionDirtyingSql`)
 */

import { ValidationError } from "../types/index.js";
import { MAX_WHERE_BYTES, tokenizePgSql, type PgToken } from "./pg-sql-lexer.js";
import {
  ALLOWED_READ_VERBS,
  ALLOWED_NON_ADMIN_DML_VERBS,
  FORBIDDEN_NON_ADMIN_WRITE_KEYWORDS,
  FORBIDDEN_READ_KEYWORDS,
  MUTATING_OR_DOS_FUNCTIONS,
  SERVER_IO_FUNCTIONS,
} from "./pg-sql-sets.js";
export {
  assertSafeSqlFragment,
  detectsSessionDirtyingSql,
  extractSqlRelations,
  sanitizeShellDoubleQuotedArg,
  splitSqlStatements,
  type ExtractedSqlRelation,
} from "./pg-sql-fragments.js";

function stripTrailingSemicolons(tokens: readonly PgToken[]): PgToken[] {
  let end = tokens.length;
  while (end > 0 && tokens[end - 1]?.kind === "semi") {
    end--;
  }
  const trimmed = tokens.slice(0, end);
  if (trimmed.length === 0) {
    throw new ValidationError("Query must be a non-empty SQL statement");
  }
  if (trimmed.some((t) => t.kind === "semi")) {
    throw new ValidationError(
      "Query contains potentially dangerous patterns: multiple SQL statements are not allowed",
    );
  }
  return trimmed;
}

export function hasCopyProgram(tokens: readonly PgToken[]): boolean {
  let sawCopy = false;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok?.kind !== "word") continue;
    if (tok.upper === "COPY") {
      sawCopy = true;
      continue;
    }
    if (sawCopy && tok.upper === "PROGRAM") {
      const prev = tokens[i - 1];
      if (
        prev?.kind === "word" &&
        (prev.upper === "TO" || prev.upper === "FROM")
      ) {
        return true;
      }
    }
  }
  return false;
}

export function isCopyProgramAllowed(): boolean {
  return process.env["ALLOW_COPY_PROGRAM"] === "true";
}

/**
 * Default-deny `COPY ... PROGRAM` guard (opt-in via `ALLOW_COPY_PROGRAM=true`) safe for both single-statement and
 * multi-statement admin DDL paths (`executeQuery` / `executeOnConnection`).
 */
export function assertNoCopyProgram(sql: string): void {
  if (isCopyProgramAllowed()) return;
  const tokens = tokenizePgSql(sql);
  // Check each semicolon-delimited segment independently
  let segStart = 0;
  for (let i = 0; i <= tokens.length; i++) {
    if (i === tokens.length || tokens[i]?.kind === "semi") {
      if (hasCopyProgram(tokens.slice(segStart, i))) {
        throw new ValidationError(
          "Query contains potentially dangerous patterns: COPY ... PROGRAM is disabled by default (set ALLOW_COPY_PROGRAM=true to enable)",
        );
      }
      segStart = i + 1;
    }
  }
}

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

function hasLockingForClause(tokens: readonly PgToken[]): boolean {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok?.kind !== "word" || tok.upper !== "FOR") continue;
    const n1 = tokens[i + 1];
    const n2 = tokens[i + 2];
    const n3 = tokens[i + 3];
    if (n1?.kind !== "word") continue;
    if (n1.upper === "UPDATE" || n1.upper === "SHARE") return true;
    if (
      n1.upper === "KEY" &&
      n2?.kind === "word" &&
      n2.upper === "SHARE"
    ) {
      return true;
    }
    if (
      n1.upper === "NO" &&
      n2?.kind === "word" &&
      n2.upper === "KEY" &&
      n3?.kind === "word" &&
      n3.upper === "UPDATE"
    ) {
      return true;
    }
  }
  return false;
}

function stripLeadingExplainHeader(tokens: readonly PgToken[]): PgToken[] {
  if (tokens[0]?.kind !== "word" || tokens[0].upper !== "EXPLAIN") {
    return [...tokens];
  }
  let idx = 1;
  if (tokens[idx]?.kind === "lparen") {
    let depth = 1;
    idx++;
    while (idx < tokens.length && depth > 0) {
      if (tokens[idx]?.kind === "lparen") depth++;
      else if (tokens[idx]?.kind === "rparen") depth--;
      idx++;
    }
    return tokens.slice(idx);
  }
  while (
    tokens[idx]?.kind === "word" &&
    (tokens[idx]?.upper === "ANALYZE" ||
      tokens[idx]?.upper === "ANALYSE" ||
      tokens[idx]?.upper === "VERBOSE")
  ) {
    idx++;
  }
  return tokens.slice(idx);
}

function unwrapExplainReadBody(
  tokens: readonly PgToken[],
  allowExplainAnalyze: boolean,
): readonly PgToken[] {
  const explainBody = stripLeadingExplainHeader(tokens);
  if (!allowExplainAnalyze) {
    const headerSlice = tokens.slice(1, tokens.length - explainBody.length);
    if (
      headerSlice.some(
        (t) =>
          (t.kind === "word" || t.kind === "ident") &&
          (t.upper === "ANALYZE" || t.upper === "ANALYSE"),
      )
    ) {
      throw new ValidationError(
        "Read-only mode: EXPLAIN ANALYZE is not allowed in pg_read_query (use pg_explain_analyze)",
      );
    }
  }
  if (explainBody.length === 0) {
    throw new ValidationError("EXPLAIN requires a target SQL statement");
  }
  return explainBody;
}

function validateReadTokenStream(
  tokens: readonly PgToken[],
  allowExplainAnalyze: boolean,
): void {
  if (hasCopyProgram(tokens)) {
    throw new ValidationError(
      "Read-only mode: COPY statements (including COPY PROGRAM) are not allowed",
    );
  }
  const first = tokens[0];
  if (first?.kind !== "word") {
    throw new ValidationError(
      "Read-only mode: statement must start with SELECT, WITH, VALUES, TABLE, SHOW, or EXPLAIN",
    );
  }
  // [INVARIANT]: SET, RESET, and COMMENT stay out of FORBIDDEN_READ_KEYWORDS so read queries using them as identifiers (e.g., SELECT comment ...) remain valid.
  if (
    FORBIDDEN_READ_KEYWORDS.has(first.upper) ||
    first.upper === "SET" ||
    first.upper === "RESET" ||
    first.upper === "COMMENT" ||
    !ALLOWED_READ_VERBS.has(first.upper)
  ) {
    throw new ValidationError(
      `Read-only mode: ${first.upper} statements are not allowed`,
    );
  }

  if (first.upper === "EXPLAIN") {
    validateReadTokenStream(
      unwrapExplainReadBody(tokens, allowExplainAnalyze),
      false,
    );
    return;
  }

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok?.kind !== "word") continue;
    if (FORBIDDEN_READ_KEYWORDS.has(tok.upper)) {
      throw new ValidationError(
        `Read-only mode: ${tok.upper} statements are not allowed`,
      );
    }
    if (tok.upper === "INTO") {
      throw new ValidationError(
        "Read-only mode: SELECT INTO statements are not allowed",
      );
    }
    if (
      tok.upper === "COMMENT" &&
      tokens[i + 1]?.kind === "word" &&
      tokens[i + 1]?.upper === "ON"
    ) {
      throw new ValidationError(
        "Read-only mode: COMMENT statements are not allowed",
      );
    }
  }

  if (hasLockingForClause(tokens)) {
    throw new ValidationError(
      "Read-only mode: row-locking FOR UPDATE/SHARE clauses are not allowed",
    );
  }

  const blockedFn = findCalledBlockedFunction(tokens, MUTATING_OR_DOS_FUNCTIONS);
  if (blockedFn !== null) {
    throw new ValidationError(
      `Read-only mode: function '${blockedFn}()' is not allowed`,
    );
  }
}

/**
 * Validate a SQL query for read-only execution (`pg_read_query`, `executeReadQuery`, Code Mode readonly).
 */
export function classifySqlForRead(
  sql: string,
  options?: { allowExplainAnalyze?: boolean; tokens?: readonly PgToken[] },
): void {
  const tokens = stripTrailingSemicolons(options?.tokens ?? tokenizePgSql(sql));
  validateReadTokenStream(tokens, options?.allowExplainAnalyze === true);
}

/**
 * Validate a SQL query for write/admin execution.
 * Always blocks multi-statement SQL and `COPY ... PROGRAM` (unless `ALLOW_COPY_PROGRAM=true`).
 * When `restrictToDml === true` (non-admin `write` scope), requires a leading verb in
 * `ALLOWED_NON_ADMIN_DML_VERBS` and blocks non-admin keywords/server-file/admin functions.
 */
export function classifySqlForWrite(
  sql: string,
  options?: {
    restrictToDml?: boolean;
    allowCopyProgram?: boolean;
    tokens?: readonly PgToken[];
  },
): void {
  const tokens = stripTrailingSemicolons(options?.tokens ?? tokenizePgSql(sql));
  const allowProgram = options?.allowCopyProgram ?? isCopyProgramAllowed();
  if (!allowProgram && hasCopyProgram(tokens)) {
    throw new ValidationError(
      "Query contains potentially dangerous patterns: COPY ... PROGRAM is disabled by default (set ALLOW_COPY_PROGRAM=true to enable)",
    );
  }

  if (options?.restrictToDml === true) {
    // [INVARIANT]: Non-admin write scope enforces a leading DML-verb allowlist before keyword/function checks.
    const first = tokens[0];
    if (
      first?.kind !== "word" ||
      !ALLOWED_NON_ADMIN_DML_VERBS.has(first.upper)
    ) {
      const verb = first?.kind === "word" ? first.upper : "statement";
      throw new ValidationError(
        `Insufficient privileges: ${verb} requires admin scope`,
      );
    }
    for (const tok of tokens) {
      if (
        tok.kind === "word" &&
        FORBIDDEN_NON_ADMIN_WRITE_KEYWORDS.has(tok.upper)
      ) {
        throw new ValidationError(
          `Insufficient privileges: ${tok.upper} requires admin scope`,
        );
      }
    }
    const blockedFn = findCalledBlockedFunction(
      tokens,
      MUTATING_OR_DOS_FUNCTIONS,
    );
    if (blockedFn !== null) {
      throw new ValidationError(
        `Insufficient privileges: function '${blockedFn}()' requires admin scope`,
      );
    }
  }
}

const FORBIDDEN_WHERE_CLAUSES = new Set([
  "UNION",
  "INTERSECT",
  "EXCEPT",
  "INTO",
  "COPY",
  "INSERT",
  "UPDATE",
  "DELETE",
  "MERGE",
  "DROP",
  "CREATE",
  "ALTER",
  "TRUNCATE",
  "GRANT",
  "REVOKE",
  "DO",
  "CALL",
  "SET",
  "RESET",
]);

/**
 * Validate a SQL WHERE fragment lexically (`<= 10 KB`, zero comments, zero `;`,
 * balanced parens, zero set operations/DDL/trailing clauses, zero dangerous functions).
 */
export function classifyWhereClause(where: string): void {
  const tokens = tokenizePgSql(where, {
    maxBytes: MAX_WHERE_BYTES,
    forbidComments: true,
  });
  if (tokens.length === 0) {
    throw new ValidationError("WHERE clause must be a non-empty string");
  }
  if (tokens.some((t) => t.kind === "semi")) {
    throw new ValidationError("contains statement terminator (;)");
  }
  let parenDepth = 0;
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    if (tok.kind === "lparen") {
      parenDepth++;
      continue;
    }
    if (tok.kind === "rparen") {
      parenDepth--;
      continue;
    }
    if (tok.kind !== "word") continue;
    if (FORBIDDEN_WHERE_CLAUSES.has(tok.upper)) {
      throw new ValidationError(`contains disallowed keyword ${tok.upper}`);
    }
    if (
      parenDepth === 0 &&
      (tok.upper === "LIMIT" ||
        tok.upper === "OFFSET" ||
        tok.upper === "FETCH" ||
        tok.upper === "HAVING" ||
        tok.upper === "WINDOW" ||
        tok.upper === "RETURNING")
    ) {
      throw new ValidationError(`contains top-level ${tok.upper} clause`);
    }
    if (
      parenDepth === 0 &&
      tok.upper === "ORDER" &&
      tokens[i + 1]?.kind === "word" &&
      tokens[i + 1]?.upper === "BY"
    ) {
      throw new ValidationError("contains top-level ORDER BY clause");
    }
    if (
      parenDepth === 0 &&
      tok.upper === "GROUP" &&
      tokens[i + 1]?.kind === "word" &&
      tokens[i + 1]?.upper === "BY"
    ) {
      throw new ValidationError("contains top-level GROUP BY clause");
    }
  }
  if (hasLockingForClause(tokens)) {
    throw new ValidationError("contains row-locking FOR UPDATE/SHARE clause");
  }
  const blockedFn = findCalledBlockedFunction(
    tokens,
    MUTATING_OR_DOS_FUNCTIONS,
  );
  if (blockedFn !== null) {
    throw new ValidationError(`contains disallowed function ${blockedFn}()`);
  }
}

export { SERVER_IO_FUNCTIONS };
