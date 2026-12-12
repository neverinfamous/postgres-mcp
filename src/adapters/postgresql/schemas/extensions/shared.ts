/**
 * postgres-mcp - Extension Schemas Shared Utilities
 *
 * Common helper functions used across extension schema modules.
 */

import { isRecord } from "../../../../utils/type-guards.js";

/**
 * Handle undefined/null params for tools with optional-only parameters
 */
export function normalizeOptionalParams(
  input: unknown,
): Record<string, unknown> {
  if (!isRecord(input)) {
    return {};
  }
  return input;
}
