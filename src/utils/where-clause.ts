/**
 * postgres-mcp - WHERE Clause Validation
 *
 * Validates WHERE clause parameters using the PostgreSQL lexical scanner
 * (`classifyWhereClause`) to block multi-statement injection, comments,
 * unbalanced parentheses, set operations (`UNION`/`INTERSECT`/`EXCEPT`),
 * trailing clauses (`GROUP BY`/`ORDER BY`/`LIMIT`/`OFFSET`/`FOR UPDATE`/`FOR SHARE`), and dangerous functions
 * (including double-quoted and Unicode-escaped function identifiers).
 */

import { classifyWhereClause } from "./pg-sql-classifier.js";

/**
 * Error thrown when an unsafe WHERE clause is detected
 */
export class UnsafeWhereClauseError extends Error {
  constructor(reason: string) {
    super(`Unsafe WHERE clause: ${reason}`);
    this.name = "UnsafeWhereClauseError";
  }
}

/**
 * Validates a WHERE clause for dangerous SQL patterns.
 *
 * @param where - The WHERE clause to validate
 * @throws UnsafeWhereClauseError if a dangerous pattern is detected
 */
export function validateWhereClause(where: string): void {
  if (!where || typeof where !== "string" || where.trim().length === 0) {
    throw new UnsafeWhereClauseError("WHERE clause must be a non-empty string");
  }

  try {
    classifyWhereClause(where);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new UnsafeWhereClauseError(reason);
  }
}

/**
 * Validates and returns a safe WHERE clause.
 *
 * @param where - The WHERE clause to sanitize
 * @returns The validated WHERE clause (unchanged if safe)
 * @throws UnsafeWhereClauseError if a dangerous pattern is detected
 */
export function sanitizeWhereClause(where: string): string {
  // [BOUNDARY]: Returns the raw fragment unparenthesized; callers combining with AND must wrap `(${sanitizeWhereClause(...)})` to preserve OR precedence.
  validateWhereClause(where);
  return where;
}
