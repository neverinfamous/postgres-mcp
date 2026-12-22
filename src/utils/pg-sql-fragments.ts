/**
 * postgres-mcp - SQL Fragment, Multi-Statement Splitter, Relation Extractor & Shell Arg Guards
 *
 * [BOUNDARY]: SQL guards (`pg-sql-lexer.ts` unless noted):
 *   - Safe DDL/column fragment validation (`assertSafeSqlFragment`, `assertSafeColumnType`, `assertSafeColumnDefault`)
 *   - Standalone top-level `;` splitter re-export (`splitSqlStatements`, `pg-sql-splitter.ts`; no 100 KB cap)
 *   - OAuth `schema:*` / `table:*:*` relation extraction (`extractSqlRelations`)
 *   - Session-dirtying statement detection (`detectsSessionDirtyingSql`)
 *   - Char/regex CLI argument sanitization (`sanitizeShellDoubleQuotedArg`, non-lexical)
 */

import { ValidationError } from "../types/index.js";
import { MAX_WHERE_BYTES, tokenizePgSql, type PgToken } from "./pg-sql-lexer.js";
import {
  FORBIDDEN_READ_KEYWORDS,
  MUTATING_OR_DOS_FUNCTIONS,
} from "./pg-sql-sets.js";

export {
  extractSqlRelations,
  type ExtractedSqlRelation,
} from "./pg-sql-relations.js";
export { splitSqlStatements } from "./pg-sql-splitter.js";

const DDL_FRAGMENT_FORBIDDEN_FUNCTIONS = new Set([
  ...[...MUTATING_OR_DOS_FUNCTIONS].filter((fn) => fn !== "nextval"),
  "currval",
  "pg_sequence_last_value",
  "pg_sequence_parameters",
]);

const DDL_FRAGMENT_STRICT_FORBIDDEN_FUNCTIONS = new Set([
  ...MUTATING_OR_DOS_FUNCTIONS,
  "nextval",
  "currval",
  "pg_sequence_last_value",
  "pg_sequence_parameters",
]);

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
  "DO",
  "CALL",
]);

const SESSION_DIRTYING_FUNCTIONS = new Set([
  "set_config",
  "pg_advisory_lock",
  "pg_advisory_lock_shared",
  "pg_try_advisory_lock",
  "pg_try_advisory_lock_shared",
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

function validateSafeSqlFragmentTokens(
  fragment: string,
  label: string,
  options?: { allowOnDeleteUpdate?: boolean; allowNextval?: boolean },
): { trimmed: string; tokens: PgToken[] } {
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
    options?.allowNextval === false
      ? DDL_FRAGMENT_STRICT_FORBIDDEN_FUNCTIONS
      : DDL_FRAGMENT_FORBIDDEN_FUNCTIONS,
  );
  if (blockedFn !== null) {
    throw new ValidationError(
      `Invalid ${label}: disallowed function ${blockedFn}()`,
    );
  }

  return { trimmed, tokens };
}

/**
 * Validate a bounded DDL/expression SQL fragment (column type, DEFAULT, CHECK,
 * index expression, PARTITION BY key, or FOR VALUES bound).
 *
 * Enforces balanced parentheses, closed literals/comments, zero semicolons,
 * zero raw comments, zero SELECT subqueries, zero mutating/admin verbs,
 * and zero server-I/O or DoS functions. `allowOnDeleteUpdate` defaults to `false`;
 * `allowNextval` defaults to `true` (`currval`/`setval`/`pg_sequence_*` are always blocked).
 */
export function assertSafeSqlFragment(
  fragment: string,
  label: string,
  options?: { allowOnDeleteUpdate?: boolean; allowNextval?: boolean },
): string {
  return validateSafeSqlFragmentTokens(fragment, label, options).trimmed;
}

const COLUMN_TYPE_FORBIDDEN_KEYWORDS = new Set([
  "REFERENCES",
  "DEFAULT",
  "CHECK",
  "CONSTRAINT",
  "GENERATED",
  "PRIMARY",
  "UNIQUE",
  "NOT",
  "NULL",
  "COLLATE",
  "DEFERRABLE",
  "INITIALLY",
  "MATCH",
  "ON",
  "FOREIGN",
  "KEY",
  "AS",
  "STORED",
  "ALWAYS",
  "BY",
  "IDENTITY",
  "COMPRESSION",
  "STORAGE",
  "ENFORCED",
  "LIKE",
  "INCLUDING",
  "EXCLUDING",
  "EXCLUDE",
  "INHERIT",
  "USING",
]);

/**
 * [INVARIANT]: Validate a PostgreSQL column data-type declaration (`col.type`)
 * strictly so constraint keywords (`REFERENCES`, `DEFAULT`, `CHECK`, `GENERATED`,
 * `LIKE`, `INCLUDING`, `EXCLUDING`, `EXCLUDE`, `INHERIT`, `USING`, etc.), string
 * literals, nested parentheses, top-level commas, and non-word/comma/ASCII-digit
 * tokens inside parentheses cannot be smuggled in `pg_create_table` or
 * `pg_create_partitioned_table`. `currval`/`setval`/`pg_sequence_*` are blocked
 * inline; bare or qualified `nextval(...)` calls are blocked by `extractColumnTypeTargets`.
 */
export function assertSafeColumnType(colType: string): string {
  const { trimmed, tokens } = validateSafeSqlFragmentTokens(
    colType,
    "column type",
  );
  let parenDepth = 0;

  for (const tok of tokens) {
    if (tok.kind === "string") {
      throw new ValidationError(
        "Invalid column type: string literals are not permitted",
      );
    }
    if (tok.kind === "word" && COLUMN_TYPE_FORBIDDEN_KEYWORDS.has(tok.upper)) {
      throw new ValidationError(
        `Invalid column type: disallowed constraint keyword ${tok.upper}`,
      );
    }
    if (tok.kind === "lparen") {
      if (parenDepth > 0) {
        throw new ValidationError(
          "Invalid column type: nested parentheses are not permitted",
        );
      }
      parenDepth++;
      continue;
    }
    if (tok.kind === "rparen") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (tok.kind === "comma" && parenDepth === 0) {
      throw new ValidationError(
        "Invalid column type: top-level commas are not permitted",
      );
    }
    const isAsciiDigitOp =
      tok.kind === "op" &&
      tok.raw.length === 1 &&
      tok.raw >= "0" &&
      tok.raw <= "9";
    if (
      parenDepth > 0 &&
      tok.kind !== "word" &&
      tok.kind !== "comma" &&
      !isAsciiDigitOp
    ) {
      throw new ValidationError(
        "Invalid column type: only word, digit, or comma modifiers are allowed inside parentheses",
      );
    }
  }
  return trimmed;
}

const COLUMN_DEFAULT_FORBIDDEN_KEYWORDS = new Set([
  "REFERENCES",
  "CONSTRAINT",
  "CHECK",
  "GENERATED",
  "PRIMARY",
  "UNIQUE",
  "LIKE",
  "INHERIT",
  "INCLUDING",
  "EXCLUDING",
  "EXCLUDE",
  "USING",
  "DEFERRABLE",
  "INITIALLY",
  "FOREIGN",
  "KEY",
  "ENFORCED",
]);

/**
 * [INVARIANT]: Validate a PostgreSQL column DEFAULT expression (`col.default`)
 * so top-level commas and DDL constraint keywords (`REFERENCES`, `CONSTRAINT`,
 * `CHECK`, `GENERATED`, `PRIMARY`, `UNIQUE`, etc.) cannot be smuggled into
 * `pg_create_table` to bypass OAuth `schema:*`/`table:*:*` checks or inject columns.
 */
export function assertSafeColumnDefault(defaultExpr: string): string {
  const { trimmed, tokens } = validateSafeSqlFragmentTokens(
    defaultExpr,
    "column default",
  );
  let parenDepth = 0;

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === undefined) continue;
    if (tok.kind === "lparen") {
      parenDepth++;
      continue;
    }
    if (tok.kind === "rparen") {
      parenDepth = Math.max(0, parenDepth - 1);
      continue;
    }
    if (parenDepth !== 0) continue;
    if (tok.kind === "comma") {
      throw new ValidationError(
        "Invalid column default: top-level commas are not permitted",
      );
    }
    if (tok.kind === "word" && COLUMN_DEFAULT_FORBIDDEN_KEYWORDS.has(tok.upper)) {
      throw new ValidationError(
        `Invalid column default: disallowed DDL keyword ${tok.upper}`,
      );
    }
    if (
      tok.kind === "word" &&
      tok.upper === "ON" &&
      (tokens[i + 1]?.upper === "DELETE" || tokens[i + 1]?.upper === "UPDATE")
    ) {
      throw new ValidationError(
        "Invalid column default: disallowed ON DELETE/UPDATE clause",
      );
    }
  }
  return trimmed;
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

const SESSION_DIRTYING_FN_PRE_RE = /set_config|pg_(?:try_)?advisory_lock/i;
const SESSION_DIRTYING_TEMP_PRE_RE = /\bTEMP(?:ORARY)?\b|\bpg_temp(?:_\d+)?\b/i;
const PG_TEMP_SCHEMA_RE = /^pg_temp_\d+$/;

function isTempObjectToken(tok: PgToken | undefined): boolean {
  return (
    tok?.kind === "word" && (tok.upper === "TEMP" || tok.upper === "TEMPORARY")
  );
}

function isPgTempSchemaPrefix(tokens: readonly PgToken[], idx: number): boolean {
  const tok = tokens[idx];
  return (
    tokens[idx + 1]?.kind === "dot" &&
    (tok?.kind === "word" || tok?.kind === "ident") &&
    (tok.lower === "pg_temp" || PG_TEMP_SCHEMA_RE.test(tok.lower))
  );
}

function isCreateTempStatement(
  tokens: readonly PgToken[],
  startIdx: number,
): boolean {
  if (tokens[startIdx]?.kind !== "word" || tokens[startIdx]?.upper !== "CREATE") {
    return false;
  }
  let k = startIdx + 1;
  while (
    tokens[k]?.kind === "word" &&
    (tokens[k]?.upper === "OR" ||
      tokens[k]?.upper === "REPLACE" ||
      tokens[k]?.upper === "GLOBAL" ||
      tokens[k]?.upper === "LOCAL")
  ) {
    k++;
  }
  return isTempObjectToken(tokens[k]);
}

function hasSessionDirtyingStatementToken(tokens: readonly PgToken[]): boolean {
  let inCreate = false;
  for (let t = 0; t < tokens.length; t++) {
    const tok = tokens[t];
    if (t === 0 || tokens[t - 1]?.kind === "semi") {
      inCreate = tok?.kind === "word" && tok.upper === "CREATE";
      if (tok?.kind === "word" && SESSION_DIRTYING_VERBS.has(tok.upper)) {
        return true;
      }
      if (isCreateTempStatement(tokens, t)) {
        return true;
      }
    }
    if (inCreate && isPgTempSchemaPrefix(tokens, t)) {
      return true;
    }
    if (tok?.kind === "word" && tok.upper === "INTO") {
      let intoTargetIdx = t + 1;
      if (
        tokens[intoTargetIdx]?.kind === "word" &&
        (tokens[intoTargetIdx]?.upper === "GLOBAL" ||
          tokens[intoTargetIdx]?.upper === "LOCAL")
      ) {
        intoTargetIdx++;
      }
      if (isTempObjectToken(tokens[intoTargetIdx])) {
        return true;
      }
      if (tokens[intoTargetIdx]?.kind === "word" && tokens[intoTargetIdx]?.upper === "UNLOGGED") {
        intoTargetIdx++;
      }
      if (tokens[intoTargetIdx]?.kind === "word" && tokens[intoTargetIdx]?.upper === "TABLE") {
        intoTargetIdx++;
      }
      if (isPgTempSchemaPrefix(tokens, intoTargetIdx)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Detect whether a SQL string may mutate session-level PostgreSQL connection state
 * (callers destroy committed `PoolClient`s when session-dirtying SQL ran rather than returning them to the pool).
 */
export function detectsSessionDirtyingSql(
  sql: string,
  preTokenized?: readonly PgToken[],
): boolean {
  if (preTokenized === undefined && typeof sql === "string" && sql.length <= 8192) {
    // Fast-path for ASCII-prefixed queries without ';', NUL, U&"...", or session-dirtying/TEMP tokens
    let i = 0;
    while (i < sql.length && sql.charCodeAt(i) <= 32) i++;
    const firstCode = i < sql.length ? sql.charCodeAt(i) : 0;
    if (
      ((firstCode >= 65 && firstCode <= 90) || (firstCode >= 97 && firstCode <= 122)) &&
      !sql.includes("\x00") &&
      !sql.includes('U&"') &&
      !sql.includes('u&"') &&
      !SESSION_DIRTYING_FN_PRE_RE.test(sql) &&
      !SESSION_DIRTYING_TEMP_PRE_RE.test(sql)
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
    if (hasSessionDirtyingStatementToken(tokens)) return true;
    return findCalledBlockedFunction(tokens, SESSION_DIRTYING_FUNCTIONS) !== null;
  } catch {
    return true;
  }
}
