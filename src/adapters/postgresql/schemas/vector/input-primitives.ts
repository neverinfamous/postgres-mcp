/**
 * postgres-mcp - pgvector Input Schema Primitives
 *
 * Shared numeric coercion, positive-integer regex, and finite vector array
 * validators for pgvector input schemas.
 */

import { z } from "zod";

const STRICT_DECIMAL_RE = /^-?\d+(?:\.\d+)?$/;
export const POSITIVE_INT_RE = /^[1-9]\d*$/;

export function coerceNumber(val: unknown): unknown {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "number") return val;
  if (typeof val === "string") {
    const trimmed = val.trim();
    if (!STRICT_DECIMAL_RE.test(trimmed)) return val;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : val;
  }
  return val;
}

/**
 * Validates that an array contains only finite numbers (rejects Infinity, -Infinity, NaN).
 * Provides clear error message instead of confusing "expected number, received number".
 */
export const FiniteNumberArray = z
  .array(z.number())
  .max(16_000)
  .superRefine((arr: number[], ctx) => {
    let invalidIndexes: number[] | undefined;
    for (let i = 0; i < arr.length; i++) {
      if (!Number.isFinite(arr[i])) {
        invalidIndexes ??= [];
        invalidIndexes.push(i);
      }
    }

    if (invalidIndexes !== undefined) {
      const invalidValues = invalidIndexes
        .map((i: number) => String(arr[i]))
        .join(", ");
      ctx.addIssue({
        code: "custom",
        message: `Vector contains invalid values at index ${invalidIndexes.join(", ")}: ${invalidValues}. Only finite numbers are allowed (no Infinity or NaN).`,
      });
    }
  });
