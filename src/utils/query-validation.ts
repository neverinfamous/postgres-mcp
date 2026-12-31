/**
 * postgres-mcp — Query Validation
 *
 * Spec-compliant PostgreSQL lexical query validation delegated to
 * `pg-sql-classifier.ts` (`classifySqlForRead` / `classifySqlForWrite`).
 */

import { ValidationError } from "../types/index.js";
import {
  classifySqlForRead,
  classifySqlForWrite,
} from "./pg-sql-classifier.js";

/**
 * Validate a SQL query string for safety.
 *
 * - Rejects multi-statement SQL (`;`), unterminated comments/strings, null bytes,
 *   trailing `--` truncation comments, and `COPY ... PROGRAM` (unless `ALLOW_COPY_PROGRAM=true`).
 * - When `isReadOnly` is `true`, enforces pure read-only statement grammar
 *   (`SELECT`, non-mutating `WITH`, `VALUES`, `TABLE`, `SHOW`, non-`ANALYZE` `EXPLAIN`)
 *   and blocks server-file/network/locking/DoS functions even when double-quoted.
 *
 * @param sql        SQL query to validate
 * @param isReadOnly Whether to enforce read-only restrictions
 * @param options    Optional `{ restrictToDml?: boolean }` enforcement when `isReadOnly` is `false`
 * @throws {ValidationError} on dangerous or disallowed patterns
 */
export function validateQuery(
  sql: string,
  isReadOnly: boolean,
  options?: { restrictToDml?: boolean },
): void {
  if (!sql || typeof sql !== "string") {
    throw new ValidationError("Query must be a non-empty string");
  }

  if (isReadOnly) {
    classifySqlForRead(sql);
    return;
  }

  classifySqlForWrite(sql, {
    ...(options?.restrictToDml !== undefined
      ? { restrictToDml: options.restrictToDml }
      : {}),
  });
}
