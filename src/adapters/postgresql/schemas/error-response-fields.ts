/**
 * Shared Error Response Fields for Output Schemas
 *
 * Defines the ErrorResponseFields Zod schema fragment that gets merged into
 * every output schema. This ensures formatHandlerErrorResponse() responses pass
 * output schema validation (MCP SDK enforces additionalProperties: false).
 */

import { z } from "zod";

/**
 * Standard error response fields returned by formatHandlerErrorResponse().
 * Merge this into every output schema:
 * [INVARIANT]: `.extend(ErrorResponseFields.shape)` overwrites same-named keys
 * (e.g., turning required `success: z.boolean()` into `.optional()` and replacing
 * custom `.describe()` text); use `ErrorResponseFields.extend({ ... })` when
 * keeping `success` required or preserving custom descriptions.
 * @example
 * ```ts
 * export const MyOutputSchema = z.object({ ... }).extend(ErrorResponseFields.shape);
 * ```
 */
export const ErrorResponseFields = z.object({
  success: z
    .boolean()
    .optional()
    .describe("Whether the operation succeeded"),
  error: z
    .string()
    .optional()
    .describe("Error message if operation failed"),
  code: z
    .string()
    .optional()
    .describe("Error code (e.g. VALIDATION_ERROR, QUERY_ERROR)"),
  category: z
    .string()
    .optional()
    .describe("Error category (validation, query, connection, internal)"),
  recoverable: z
    .boolean()
    .optional()
    .describe("Whether the error is recoverable"),
  suggestion: z.string().optional().describe("Suggested fix for the error"),
  details: z
    .record(z.string(), z.unknown())
    .optional()
    .describe("Additional error context"),
});
