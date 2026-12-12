/**
 * PostgreSQL Core Tools - Error Parser
 *
 * Maps raw PostgreSQL error codes and messages to structured,
 * high-signal error messages with actionable guidance.
 *
 * Split from error-helpers.ts for modularity; rule families live in
 * ./error-parser-rules.ts.
 */

import type { ErrorContext } from "../../../../types/error-types.js";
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

// Re-export ErrorContext for consumers that previously imported from error-helpers
export type { ErrorContext } from "../../../../types/error-types.js";

/**
 * Parse a raw PostgreSQL error and return a structured Error with
 * actionable guidance. Non-PG errors (connection refused, auth, etc.)
 * are re-thrown unchanged to preserve their original stack trace.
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
  checkExtensionMissingErrors(error, msg, context);
  checkRelationNotFoundError(error, pgCode, msg, context);
  checkDuplicateAndSyntaxErrors(error, pgCode, msg, context);
  checkConstraintAndTransactionErrors(error, pgCode, msg, context);
  checkConfigAndCronErrors(error, pgCode, msg, context);
  checkUndefinedObjectErrors(error, pgCode, msg, context);
  checkPrivilegeAndMiscErrors(error, pgCode, msg, context);

  // Unrecognized PG error — re-throw with cause preserved
  throw error;
}
