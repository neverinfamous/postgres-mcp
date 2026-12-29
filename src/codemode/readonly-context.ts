/**
 * postgres-mcp - Execution-Scoped Code Mode Readonly Context
 *
 * [BOUNDARY]: Provides an independent AsyncLocalStorage defense-in-depth barrier so that
 * when `pg_execute_code` runs with `readonly: true`, `PostgresAdapter` write
 * queries, mutating functions, and write transactions fail closed even if a
 * tool or alias were ever mis-annotated.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { QueryError } from "../types/index.js";
import { classifySqlForRead } from "../utils/pg-sql-classifier.js";

const readonlyStorage = new AsyncLocalStorage<boolean>();
const EMPTY_SQL_RE = /^[\s;]*$/;

// [INVARIANT]: Monotonic barrier — nested callers cannot downgrade an active readonly context to false.
export function runInReadonlyContext<T>(
  readonly: boolean,
  fn: () => T,
): T {
  const effectiveReadonly = readonly || readonlyStorage.getStore() === true;
  return readonlyStorage.run(effectiveReadonly, fn);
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

/**
 * Conservative read-only SQL check for PostgreSQL adapter defense-in-depth,
 * backed by the spec-compliant PostgreSQL lexer (`classifySqlForRead`).
 */
export function isReadOnlyPostgresStatement(sql: string): boolean {
  if (typeof sql !== "string") {
    return false;
  }
  if (EMPTY_SQL_RE.test(sql)) {
    return true;
  }
  try {
    classifySqlForRead(sql);
    return true;
  } catch {
    return false;
  }
}
