/**
 * postgres-mcp - pgvector Input Schema Primitives
 *
 * Shared numeric coercion, positive-integer regex, and finite vector array
 * validators for pgvector input schemas.
 */

import { z } from "zod";

import { coerceStrictNumber } from "../../../../utils/query-helpers.js";

export const POSITIVE_INT_RE = /^[1-9]\d*$/;
export const coerceNumber = coerceStrictNumber;

/** Validates that a vector array (max 16,000 elements) contains only finite numbers (rejects Infinity, -Infinity, NaN). */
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
