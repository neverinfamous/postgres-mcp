/**
 * PostgreSQL Core Tools - Error Parser
 *
 * Maps raw PostgreSQL error codes and messages to structured,
 * high-signal error messages with actionable guidance.
 *
 * Rule families live in ./error-parser-rules.ts.
 */

import type { ErrorContext } from "../../../../types/error-types.js";
import {
  ConflictError,
  RateLimitError,
  TimeoutError,
} from "../../../../types/errors.js";
import { getErrnoCode } from "../../../../utils/type-guards.js";
import {
  checkConfigAndCronErrors,
  checkConstraintAndTransactionErrors,
  checkDuplicateAndSyntaxErrors,
  checkExtensionMissingErrors,
  checkPrivilegeAndMiscErrors,
  checkRelationNotFoundError,
  checkUndefinedObjectErrors,
} from "./error-parser-rules.js";

export type { ErrorContext } from "../../../../types/error-types.js";

/**
 * Parse a raw PostgreSQL error and always throw a structured Error with
 * actionable guidance. Non-PG errors (connection refused, auth, etc.)
 * are re-thrown unchanged to preserve their original stack trace.
 * Returns `Error` (rather than `never`) so `throw parsePostgresError(...)` call sites stay uniform.
 */
export function parsePostgresError(
  error: unknown,
  context: ErrorContext,
): Error {
  if (!(error instanceof Error)) {
    throw error;
  }

  const pgCode = getErrnoCode(error);

  // Idempotency guard: if the error has a `cause` but no PG error code,
  // it was already processed by a prior parsePostgresError call.
  if (error.cause !== undefined && pgCode === undefined) {
    throw error;
  }

  const msg = error.message;
  if (pgCode === "57014" || pgCode === "55P03") {
    throw new TimeoutError(
      pgCode === "55P03"
        ? `Lock acquisition timed out: ${msg}`
        : `Query execution timed out or was canceled: ${msg}`,
      { pgCode, tool: context.tool },
      {
        code: pgCode === "55P03" ? "LOCK_TIMEOUT" : "QUERY_TIMEOUT",
        cause: error,
      },
    );
  }
  if (pgCode === "40001" || pgCode === "40P01") {
    throw new ConflictError(
      pgCode === "40P01"
        ? `Deadlock detected: ${msg}`
        : `Serialization conflict: ${msg}`,
      { pgCode, tool: context.tool },
      {
        code: pgCode === "40P01" ? "DEADLOCK_DETECTED" : "SERIALIZATION_FAILURE",
        conflictType: pgCode === "40P01" ? "deadlock" : "serialization",
        cause: error,
      },
    );
  }
  if (pgCode === "53300") {
    throw new RateLimitError(
      `Connection limit exceeded: ${msg}`,
      { pgCode, tool: context.tool },
      {
        code: "TOO_MANY_CONNECTIONS",
        suggestion:
          "Release idle connections, reduce pool size, or increase PostgreSQL max_connections.",
        cause: error,
      },
    );
  }
  // [INVARIANT]: Order is load-bearing — specific "does not exist" rules must precede checkUndefinedObjectErrors's broad /does not exist/i catch-all.
  checkExtensionMissingErrors(error, msg, context);
  checkRelationNotFoundError(error, pgCode, msg, context);
  checkDuplicateAndSyntaxErrors(error, pgCode, msg, context);
  checkConstraintAndTransactionErrors(error, pgCode, msg, context);
  checkConfigAndCronErrors(error, pgCode, msg, context);
  checkUndefinedObjectErrors(error, pgCode, msg, context);
  checkPrivilegeAndMiscErrors(error, pgCode, msg, context);

  // Unrecognized error — re-throw unchanged to preserve original stack trace
  throw error;
}
