/**
 * Leaf numeric-limit coercion helper shared between performance schema modules
 * without introducing a circular import.
 */

// [INTENT]: Non-numeric string limits intentionally fall back to defaults (tested in performance.test.ts).
export const coerceLimitFallback = (val: unknown): unknown => {
  if (typeof val !== "string") return val;
  const trimmed = val.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) return undefined;
  const n = Number(trimmed);
  return Number.isFinite(n) ? n : undefined;
};
