/**
 * PostgreSQL Core Tools - Error Helpers
 *
 * Shared helpers for formatting PostgreSQL errors into structured
 * responses. The actual error parsing logic lives in error-parser.ts.
 */

import { ErrorCategory } from "../../../../types/error-types.js";
import type { ErrorResponse } from "../../../../types/error-types.js";
import { PostgresMcpError, QueryError } from "../../../../types/errors.js";
import { sanitizeLogText } from "../../../../utils/log-sanitizer.js";
import { getErrnoCode } from "../../../../utils/type-guards.js";
import { parsePostgresError } from "./error-parser.js";
import type { ErrorContext } from "./error-parser.js";

const PG_ERROR_TEXT_FIELDS = ["detail", "hint", "where", "schema", "table", "column", "dataType", "constraint"] as const;

/**
 * Extract the underlying PostgreSQL SQLSTATE (or Node errno) from either a raw
 * driver error or a `QueryError` wrapping a sanitized `cause`.
 */
export function getPgSqlState(error: unknown): string | undefined {
  if (
    error instanceof Error &&
    error.name === "QueryError" &&
    error.cause !== undefined
  ) {
    return getErrnoCode(error.cause);
  }
  const direct = getErrnoCode(error);
  if (direct !== undefined) return direct;
  if (error instanceof Error && error.cause !== undefined) {
    return getErrnoCode(error.cause);
  }
  return undefined;
}

/**
 * [INVARIANT]: Produce a sanitized copy of a raw PG Error before attaching it as
 * `QueryError.cause` so unwrapping inside `formatHandlerErrorResponse` preserves PG
 * errno mapping without leaking inline DSNs, secrets, or C0/C1/BiDi control characters.
 */
export function sanitizePgErrorCause(error: Error): Error {
  const sanitized = new Error(sanitizeLogText(error.message));
  sanitized.name = error.name;
  const code: unknown = Reflect.get(error, "code");
  if (typeof code === "string") {
    Reflect.set(sanitized, "code", code);
  }
  for (const field of PG_ERROR_TEXT_FIELDS) {
    const val: unknown = Reflect.get(error, field);
    if (typeof val === "string") {
      Reflect.set(sanitized, field, sanitizeLogText(val));
    }
  }
  return sanitized;
}

const MAX_DETAILS_SANITIZE_DEPTH = 8;

function sanitizeErrorDetails(
  value: unknown,
  depth = 0,
  seen = new WeakSet(),
): unknown {
  if (typeof value === "string") {
    return sanitizeLogText(value);
  }
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_DETAILS_SANITIZE_DEPTH || seen.has(value)) {
    return "[TRUNCATED]";
  }
  seen.add(value);
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeErrorDetails(item, depth + 1, seen));
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    out[k] = sanitizeErrorDetails(v, depth + 1, seen);
  }
  return out;
}

function sanitizeErrorDetailsRecord(
  details: Record<string, unknown>,
): Record<string, unknown> {
  const seen = new WeakSet([details]);
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(details)) {
    if (k === "__proto__" || k === "constructor" || k === "prototype") continue;
    out[k] = sanitizeErrorDetails(v, 1, seen);
  }
  return out;
}

function sanitizeErrorResponse(resp: ErrorResponse): ErrorResponse {
  return {
    ...resp,
    error: sanitizeLogText(resp.error),
    ...(typeof resp.suggestion === "string"
      ? { suggestion: sanitizeLogText(resp.suggestion) }
      : {}),
    ...(resp.details !== undefined
      ? { details: sanitizeErrorDetailsRecord(resp.details) }
      : {}),
  };
}

export { parsePostgresError } from "./error-parser.js";
export type { ErrorContext } from "./error-parser.js";

/**
 * Check whether an error is a Zod-like validation error (duck-type detection).
 * Avoids importing zod in this shared module.
 */
function isZodLikeError(
  error: unknown,
): error is { issues: { message?: string; path?: unknown[] }[] } {
  return (
    typeof error === "object" &&
    error !== null &&
    "issues" in error &&
    Array.isArray((error as Record<string, unknown>)["issues"])
  );
}

/**
 * Format Zod validation issues into a human-readable semicolon-separated string.
 * Shared between formatPostgresError() and formatHandlerErrorResponse().
 */
function formatZodIssues(
  issues: { message?: string; path?: unknown[] }[],
): string {
  return issues
    .map((issue) => {
      const pathStr =
        Array.isArray(issue.path) && issue.path.length > 0
          ? issue.path.join(".")
          : "";
      const msg = issue.message ?? "Unknown validation error";
      return pathStr !== ""
        ? `Validation error: ${msg} (${pathStr})`
        : `Validation error: ${msg}`;
    })
    .join("; ");
}

/**
 * Wrapper around parsePostgresError that returns the structured error message
 * as a string instead of throwing. Use this in handler catch blocks where you
 * want to return `{ success: false, error: formatPostgresError(...) }`.
 *
 * parsePostgresError always throws — this function catches the throw and
 * extracts the message for structured error responses.
 */
export function formatPostgresError(
  error: unknown,
  context: ErrorContext,
): string {
  // Handle Zod validation errors: extract clean messages from issues array
  if (isZodLikeError(error)) {
    return sanitizeLogText(formatZodIssues(error.issues));
  }

  try {
    parsePostgresError(error, context);
    // parsePostgresError always throws, but fallback just in case
    return error instanceof Error ? sanitizeLogText(error.message) : sanitizeLogText(String(error));
  } catch (structured: unknown) {
    return structured instanceof Error
      ? sanitizeLogText(structured.message)
      : sanitizeLogText(String(structured));
  }
}

/**
 * Canonical error formatter returning a rich ErrorResponse.
 * Part of the harmonized error handling standard across MCP projects.
 *
 * Combines:
 * - PostgresMcpError.toResponse() for typed errors
 * - parsePostgresError() for PG-specific error code mapping
 * - Zod validation path extraction
 * - Fallback for unknown errors
 */
export function formatHandlerErrorResponse(
  error: unknown,
  context: ErrorContext,
): ErrorResponse {
  // Typed postgres-mcp errors — use toResponse() directly
  if (error instanceof PostgresMcpError) {
    // If it's a QueryError wrapping a raw PG error, unwrap it so
    // parsePostgresError gets a chance to format it first natively.
    if (error.name === "QueryError" && error.cause !== undefined) {
      error = error.cause;
    } else {
      return sanitizeErrorResponse(error.toResponse());
    }
  }

  // Zod validation errors — shared formatter
  if (isZodLikeError(error)) {
    return sanitizeErrorResponse({
      success: false,
      error: formatZodIssues(error.issues),
      code: "VALIDATION_ERROR",
      category: ErrorCategory.VALIDATION,
      suggestion: "Check the input parameters match the expected schema.",
      recoverable: false,
      details: undefined,
    });
  }

  // Raw PG errors — run through parsePostgresError for actionable messages
  try {
    parsePostgresError(error, context);
  } catch (structured: unknown) {
    if (structured instanceof PostgresMcpError) {
      return sanitizeErrorResponse(structured.toResponse());
    }
    const message =
      structured instanceof Error ? structured.message : String(structured);

    // Instantiate a QueryError to seamlessly apply auto-refinements via findSuggestion mapped to ERROR_SUGGESTIONS
    // This allows converting "Query error: Table X not found" into "TABLE_NOT_FOUND" code.
    const queryError = new QueryError(
      sanitizeLogText(message),
      undefined,
      structured instanceof Error
        ? { cause: sanitizePgErrorCause(structured) }
        : undefined,
    );

    return sanitizeErrorResponse(queryError.toResponse());
  }

  // Defensive fallback if parsePostgresError ever returns without throwing
  const message = error instanceof Error ? error.message : String(error);
  return sanitizeErrorResponse({
    success: false,
    error: message,
    code: "INTERNAL_ERROR",
    category: ErrorCategory.INTERNAL,
    suggestion: undefined,
    recoverable: false,
    details: undefined,
  });
}
