/**
 * postgres-mcp - Execution-Scoped Code Mode Readonly Context
 *
 * Provides an independent AsyncLocalStorage defense-in-depth barrier so that
 * when `pg_execute_code` runs with `readonly: true`, `PostgresAdapter` write
 * queries, mutating functions, and write transactions fail closed even if a
 * tool or alias were ever mis-annotated.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { QueryError } from "../types/index.js";

const readonlyStorage = new AsyncLocalStorage<boolean>();

export function runInReadonlyContext<T>(
  readonly: boolean,
  fn: () => T,
): T {
  return readonlyStorage.run(readonly, fn);
}

export function isReadonlyContextActive(): boolean {
  return readonlyStorage.getStore() === true;
}

export function assertWriteAllowedInContext(operation: string): void {
  if (readonlyStorage.getStore() === true) {
    throw new QueryError(
      `Readonly mode: ${operation} is blocked in Code Mode readonly context`,
    );
  }
}

/** Skip a quoted string or identifier starting at `start`, returning the next index and copied text. */
function readQuotedLiteral(
  sql: string,
  start: number,
  quote: string,
): { text: string; nextIndex: number } {
  const len = sql.length;
  let text = quote;
  let i = start + 1;
  while (i < len) {
    const c = sql[i] ?? "";
    text += c;
    if (c === quote) {
      if (sql[i + 1] === quote) {
        text += quote;
        i += 2;
        continue;
      }
      return { text, nextIndex: i + 1 };
    }
    i++;
  }
  return { text, nextIndex: i };
}

/**
 * Strip PostgreSQL `--` line comments and `/* ... * /` block comments while
 * preserving single-quoted strings, double-quoted identifiers, and `$$...$$`
 * dollar-quoted strings.
 */
function stripPgComments(sql: string): string {
  let out = "";
  const len = sql.length;
  let i = 0;

  while (i < len) {
    const ch = sql[i] ?? "";
    const next = sql[i + 1] ?? "";

    if (ch === "'" || ch === '"') {
      const lit = readQuotedLiteral(sql, i, ch);
      out += lit.text;
      i = lit.nextIndex;
      continue;
    }

    if (ch === "$") {
      const tagMatch = /^\$[a-zA-Z0-9_]*\$/.exec(sql.slice(i));
      if (tagMatch?.[0] !== undefined) {
        const tag = tagMatch[0];
        const endIdx = sql.indexOf(tag, i + tag.length);
        if (endIdx !== -1) {
          out += "''";
          i = endIdx + tag.length;
          continue;
        }
      }
    }

    if (ch === "-" && next === "-") {
      i += 2;
      while (i < len && sql[i] !== "\n") {
        i++;
      }
      continue;
    }

    if (ch === "/" && next === "*") {
      i += 2;
      let depth = 1;
      while (i < len && depth > 0) {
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
      out += " ";
      continue;
    }

    out += ch;
    i++;
  }

  return out;
}

const MUTATING_PG_KEYWORDS =
  /\b(?:INSERT|UPDATE|DELETE|MERGE|CREATE|ALTER|DROP|TRUNCATE|GRANT|REVOKE|COPY|CALL|DO|VACUUM|ANALYZE|REINDEX|CLUSTER|REFRESH|SET|RESET|DISCARD|LISTEN|NOTIFY|UNLISTEN|LOCK|COMMENT|SECURITY\s+LABEL|IMPORT|LOAD|CHECKPOINT|REASSIGN)\b/i;

const MUTATING_SELECT_CLAUSES =
  /\bINTO\s+(?:TEMP|TEMPORARY|UNLOGGED|TABLE)?\b|\bFOR\s+(?:UPDATE|NO\s+KEY\s+UPDATE|SHARE|KEY\s+SHARE)\b/i;

const MUTATING_PG_FUNCTIONS =
  /\b(?:pg_terminate_backend|pg_cancel_backend|pg_reload_conf|pg_rotate_logfile|set_config|lo_creat|lo_create|lo_unlink|lo_import|lo_export|dblink_exec|pg_advisory_lock)\s*\(/i;

function trimSemicolonsAndWhitespace(value: string): string {
  let start = 0;
  let end = value.length;
  while (start < end) {
    const ch = value.charCodeAt(start);
    if (ch === 59 || ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11) {
      start++;
    } else {
      break;
    }
  }
  while (end > start) {
    const ch = value.charCodeAt(end - 1);
    if (ch === 59 || ch === 32 || ch === 9 || ch === 10 || ch === 13 || ch === 12 || ch === 11) {
      end--;
    } else {
      break;
    }
  }
  return value.slice(start, end).trim();
}

/**
 * Conservative read-only SQL check for PostgreSQL adapter defense-in-depth.
 */
export function isReadOnlyPostgresStatement(sql: string): boolean {
  const cleaned = trimSemicolonsAndWhitespace(stripPgComments(sql));
  if (cleaned === "") {
    return true;
  }

  const withoutStrings = cleaned
    .replace(/'(?:''|[^'])*'/g, "''")
    .replace(/"(?:""|[^"])*"/g, '""');

  if (withoutStrings.includes(";")) {
    return false;
  }

  if (MUTATING_PG_FUNCTIONS.test(withoutStrings)) {
    return false;
  }

  if (/^SHOW\b/i.test(withoutStrings)) {
    return true;
  }

  if (/^EXPLAIN\b/i.test(withoutStrings)) {
    if (/\bANALYZE\b/i.test(withoutStrings)) {
      const strippedExplain = withoutStrings.replace(
        /^EXPLAIN\s*(?:\([^)]*\))?\s*(?:ANALYZE\b)?\s*(?:VERBOSE\b)?/i,
        "",
      );
      return !MUTATING_PG_KEYWORDS.test(strippedExplain);
    }
    return true;
  }

  if (/^(?:SELECT|VALUES|TABLE)\b/i.test(withoutStrings)) {
    return !MUTATING_SELECT_CLAUSES.test(withoutStrings);
  }

  if (/^WITH\b/i.test(withoutStrings)) {
    return (
      !MUTATING_PG_KEYWORDS.test(withoutStrings) &&
      !MUTATING_SELECT_CLAUSES.test(withoutStrings)
    );
  }

  return false;
}
