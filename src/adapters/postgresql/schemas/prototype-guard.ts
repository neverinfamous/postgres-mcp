/**
 * postgres-mcp - Prototype-Pollution Key Guard for Zod Record Schemas
 *
 * [INTENT]: Zod v4 `z.record()` silently strips own `'__proto__'` keys produced
 * by `JSON.parse()`. Wrap input `z.record()` schemas with this validator so
 * payloads carrying `'__proto__'`, `'constructor'`, or `'prototype'` fail closed.
 */

import { z } from "zod";

const FORBIDDEN_RECORD_KEYS = new Set([
  "__proto__",
  "constructor",
  "prototype",
]);

function hasForbiddenOwnKey(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  for (const key of Object.keys(value)) {
    if (FORBIDDEN_RECORD_KEYS.has(key)) return true;
  }
  return false;
}

/**
 * A `z.record(z.string(), z.unknown())` that rejects own `'__proto__'`,
 * `'constructor'`, and `'prototype'` keys prior to record parsing.
 */
export function safeUnknownRecordSchema(): z.ZodType<Record<string, unknown>> {
  return z.preprocess(
    (val, ctx) => {
      if (hasForbiddenOwnKey(val)) {
        ctx.addIssue({
          code: "custom",
          message:
            "Object contains forbidden prototype key ('__proto__', 'constructor', or 'prototype')",
        });
        return z.NEVER;
      }
      return val;
    },
    z.record(z.string(), z.unknown()),
  );
}
